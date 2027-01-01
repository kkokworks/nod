import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import type { Compilable, Generated } from 'kysely'
import { z } from 'zod'
import {
  type Dates,
  dayOf,
  localDay,
  localTime,
  nextDates,
  parseWhen,
  REPEATS,
  type Repeat,
} from './days'
import {
  type Decision,
  type Ledger,
  type NewTask,
  now,
  queryBuilder,
  runQuery,
  type Task,
  type TaskStatus,
} from './ledger'
import { readAtOnce } from './proc'
import { REVIEW_SOURCE, type Trust, trust } from './trust'
import { oneLine } from './view'

// The person's own todos, kept the GTD way: captured into the inbox, clarified into a next action,
// something waited on, or someday, and grouped into projects. A todo is not a task: it is something
// to do, which a task may later do for the person.

export const TODO_STATUSES = ['inbox', 'next', 'waiting', 'someday', 'done', 'dropped'] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]
export const PROJECT_STATUSES = ['active', 'someday', 'done', 'dropped'] as const
export type ProjectStatus = (typeof PROJECT_STATUSES)[number]
// What a session nod open opened is for: one project; `orchestrator`, which has none and hears of
// the work in no project it adds; `relay`, which has none and passes what comes from outside to the
// project session it is for; or `helper`, a project's besides its own, which hears of the project's
// tasks it added or was handed, or an orchestrator's, which hears so of the work in no project
// (Todos.listener). The table's CHECK holds the same values (v35 in ledger.ts).
export const SESSION_ROLES = ['project', 'orchestrator', 'relay', 'helper'] as const
export type SessionRole = (typeof SESSION_ROLES)[number]
// The roles of no project, which a session takes with a name of its own (nod open --role).
export type OpenRole = Exclude<SessionRole, 'project' | 'helper'>
export const OPEN_ROLES = SESSION_ROLES.filter(
  (r): r is OpenRole => r !== 'project' && r !== 'helper',
)
// What nod open --role opens: a role of no project, or a helper of a project or an orchestrator,
// each by a name of its own.
export type NamedRole = Exclude<SessionRole, 'project'>
export const NAMED_ROLES = SESSION_ROLES.filter((r): r is NamedRole => r !== 'project')
// A session of a named role, with the project of a helper, or the name of the orchestrator it helps.
export type NamedSeat =
  | { role: OpenRole; name: string }
  | { role: 'helper'; name: string; project: number }
  | { role: 'helper'; name: string; orchestrator: string }
// Whom a session helps, as nod tells helpers apart: a project by its id, an orchestrator by its
// name; null for none. A project's own session goes by its project's id too.
export type Helps = number | string | null
// A session of a name as the rules of names and of hearing weigh it (nameRefusal, workOf).
export type Seat = { role: SessionRole; name: string; helps: Helps }
// Whose work a task in no project is, by name (workOf): the orchestrator's, and its helper's, null
// for the orchestrator's own.
export type Work = { orchestrator: string; helper: string | null }
// Todos that still ask something of the person.
export const OPEN: TodoStatus[] = ['inbox', 'next', 'waiting']
const FINISHED: TodoStatus[] = ['done', 'dropped']
export const CLOSED_PROJECT: ProjectStatus[] = ['done', 'dropped']
// Who moves a delegated todo along with its task, or a watched one once its watch passes: nod
// itself. Not the environment's actor, which in a worker's hook is that worker.
export const SELF = 'nod'
// A delegated todo's tasks that may still go on: one in error can be resumed.
export const UNFINISHED: TaskStatus[] = ['queued', 'running', 'needs_decision', 'error']

export type Todo = {
  id: number
  title: string
  notes: string | null
  status: TodoStatus
  projectId: number | null
  // Who the todo waits on while it is `waiting`. Empty while it waits on the tasks it was
  // delegated to.
  waitingOn: string | null
  // Dates are local days, `YYYY-MM-DD`, with ` HH:MM` where a time is allowed (days.ts).
  // The day, or the time, it must be done by.
  due: string | null
  // A day- or time-specific action: the day, or the time, to do it. With the calendar's events,
  // these are what a day holds for certain.
  scheduled: string | null
  // The lists leave it out before this day.
  start: string | null
  // Done makes the next one, dated whole periods on (nextDates).
  repeat: Repeat | null
  // The day it was picked to focus on.
  focus: string | null
  // While it is `waiting`, a shell command that exits 0 once what it waits on has happened; nod's
  // tick runs it and then makes the todo a next action again.
  watch: string | null
  // Where it was captured: `cli`, or the channel a scan read it from. With a key, that channel's
  // id for it, so the same item is captured only once.
  source: string
  sourceKey: string | null
  createdAt: string
  // When the status last changed: since when it has waited, or when it was done.
  statusAt: string
  // The end of its latest task that nod last moved it by, leaving it open on that task's work:
  // waiting on its pull request or landing, or next for commits the default branch lacks
  // (followTasks). Null otherwise; a change of status clears it.
  followed: string | null
}

// Where a succeeded task's work leaves its todo (workLeft in done.ts): done, waiting on the
// branch's pull request (linked to the todo when known) or nod's landing, or next for the person.
export type Left = { status: 'done' | 'next' } | { status: 'waiting'; pr: string | null }

export type Project = {
  id: number
  title: string
  // What done looks like, so whoever proposes the next action knows what it is for.
  outcome: string | null
  // What it is about, so a session with work from outside can tell the work is this project's.
  description: string | null
  status: ProjectStatus
  createdAt: string
  statusAt: string
}

// What clarifying and organizing a todo may change.
export type TodoEdit = Partial<
  Pick<
    Todo,
    | 'title'
    | 'notes'
    | 'status'
    | 'projectId'
    | 'waitingOn'
    | 'due'
    | 'scheduled'
    | 'start'
    | 'repeat'
    | 'focus'
    | 'watch'
  >
>
// `orchestrator`: the orchestrator in charge, by its session's name; null for none.
export type ProjectEdit = Partial<Pick<Project, 'title' | 'outcome' | 'description' | 'status'>> & {
  orchestrator?: string | null
}
export type TodoLink = { url: string; title: string | null }
// A task doing a todo, with its last one-line report and where its result went.
export type TodoTask = { task: Task; summary: string | null; links: string[] }
// An open decision, which is a next action for the person, with the todo its task does.
export type TodoDecision = { decision: Decision; task: Task; todo: Todo | null }
// One change to a todo or a project: who made it, and each field's value before and after.
export type Change = { actor: string; change: Record<string, [unknown, unknown]>; at: string }
export type TodoFilter = {
  statuses: TodoStatus[]
  projectId: number | null
  // Leaves out the todos of someday projects: putting a project off puts off its actions.
  hideSomedayProjects: boolean
  // Leaves out the todos that start after this day; null shows them.
  day: string | null
}
// What a number names (`nod search`, the UI's search box): the ref it is shown by, a one-line
// title, its status, and, for what a task page shows, that task.
export type Found = { id: number; ref: string; title: string; status: string } & (
  | { kind: 'todo' }
  | { kind: 'project' }
  | { kind: 'task' | 'retro' | 'decision'; taskId: number }
)
// What a search ref's prefix finds; a bare number finds every kind. `#` is how nod wrote a task
// before `n`, kept for the refs already written down.
const FINDS = {
  t: 'todo',
  n: 'task',
  '#': 'task',
  r: 'retro',
  p: 'project',
  d: 'decision',
} as const
// What a watch said when it last ran: its exit code and the end of its output.
export type WatchCheck = { watch: string; at: string; code: number; output: string }
// A Claude session `nod open` opened or that claimed a role, by the ID Claude Code knows it by
// (`sessionKey`), and the folder it was opened in, where Claude Code keeps its transcript and so
// where it is reopened. `name`: what `claude --name` gets, the project's for a project session
// (sessionTitle), and what nod open knows it by in a role of no project, where the latest of a name
// stands for it, so sessions of other names run beside it; a helper's name is the same, and the
// project's session name, or the orchestrator's, goes before it only in `claude --name`
// (helperTitle). `socket`: where it takes
// messages while it runs, as its hooks last said (inbox.ts); null before they said, and once it
// ended. `screen`: where its terminal shows it, as JSON (screens.ts), as its SessionStart hook or a
// nod command run in it last found it; null before one did, and once its socket changed or went
// with neither to say it again (setSocket). A `project` session, or a project's helper, has a row
// in project_sessions, an orchestrator's helper one in orchestrator_helpers, and no other session
// has either (addSession, claimSession).
export type Session = {
  id: number
  sessionKey: string
  role: SessionRole
  name: string
  cwd: string
  socket: string | null
  createdAt: string
  screen: string | null
}
// A Claude session nod can tell: one nod open opened or that claimed a role (Session), or one nod
// knows only as the session that added a task (`id` null, named by its ID; Todos.adder).
export type Hearer = Pick<Session, 'sessionKey' | 'name' | 'socket'> & { id: number | null }
// The project a session was opened for, and whether it is still the one `nod open` goes back into:
// the project's latest session, for a helper the latest of its name.
export type SessionPlace = { session: Session; project: Project; latest: boolean }
// A helper, a project's or an orchestrator's, as nod project shows it: the latest session of its
// name, what it is for (null for nothing said), and how many of its tasks are UNFINISHED.
export type ProjectHelper = { session: Session; description: string | null; unfinished: number }
// What a day holds besides its events, each todo once, in the first group it is in.
export type DayTodos = { overdue: Todo[]; scheduled: Todo[]; due: Todo[]; focus: Todo[] }

type ChangeRow = { id: Generated<number>; actor: string; change: string; at: string }
type Tables = {
  todos: Omit<Todo, 'id'> & { id: Generated<number> }
  projects: Omit<Project, 'id'> & { id: Generated<number> }
  todoLinks: { todoId: number; url: string; title: string | null; createdAt: string }
  todoChanges: ChangeRow & { todoId: number }
  watchChecks: { todoId: number } & WatchCheck
  projectChanges: ChangeRow & { projectId: number }
  sessions: Omit<Session, 'id'> & { id: Generated<number> }
  projectSessions: { sessionId: number; projectId: number }
  projectOrchestrators: { projectId: number; orchestrator: string }
  taskHands: { taskId: number; helper: string | null; orchestrator: string | null }
  helperDescriptions: { projectId: number; name: string; description: string }
  orchestratorHelpers: { sessionId: number; orchestrator: string }
  orchestratorHelperDescriptions: { orchestrator: string; name: string; description: string }
  rootSockets: { sessionKey: string; socket: string | null }
  boardSeat: { id: number; seat: string }
}

const q = queryBuilder<Tables>()
// How long a session's name (`claude --name`) may be: it shows in the prompt box and the terminal
// title.
const SESSION_NAME_CHARS = 40
const ChangeJson = z.record(z.string(), z.tuple([z.unknown(), z.unknown()]))

const REF_NAMES = {
  t: 'todo',
  p: 'project',
  r: 'retrospective',
  n: 'task',
  d: 'decision',
  o: 'message in the outbox',
} as const

// `t12` for a todo, `p3` for a project, `r2` for a retrospective, `n5` for a task, `d7` for a
// decision, `o4` for a message in the outbox (outbox.ts). A bare number is refused unless `bare`:
// tasks and decisions took one before nod wrote their letters, and still do; `nod 12` answers a
// decision and `nod drop 12` ends a task, so a number meant for a todo must not read as either.
export function parseRef(ref: string, prefix: keyof typeof REF_NAMES, bare = false): number {
  const m = new RegExp(`^${prefix}${bare ? '?' : ''}(\\d+)$`).exec(ref)
  if (m?.[1] === undefined) {
    throw new Error(`not a ${REF_NAMES[prefix]}: ${ref} (write ${prefix}<n>)`)
  }
  return Number(m[1])
}

// Text up to its first newline, as it is: a brief or question as a title. view.ts firstLine also
// trims it and takes out control characters.
export const firstLineOf = (s: string): string => s.replace(/\n[\s\S]*/, '')

// Reads the tasks and decisions through the ledger and writes only the todo tables, so nothing in
// the ledger depends on todos.
export class Todos {
  private readonly db: Database

  constructor(readonly ledger: Ledger) {
    this.db = ledger.db
  }

  // Puts a new todo in the inbox, in the project when one is given. When the source has already
  // given this key, returns that todo as it is.
  capture(
    t: {
      title: string
      notes: string | null
      source: string
      sourceKey: string | null
      url: string | null
      projectId?: number | null
    },
    actor: string,
  ): { todo: Todo; created: boolean } {
    filled('title', t.title)
    filled('source', t.source)
    if (t.sourceKey !== null) filled('key', t.sourceKey)
    return this.db.transaction(() => {
      if (t.sourceKey !== null) {
        const found = this.first(
          q
            .selectFrom('todos')
            .selectAll()
            .where('source', '=', t.source)
            .where('sourceKey', '=', t.sourceKey),
        )
        if (found) return { todo: found, created: false }
      }
      const at = now()
      const id = this.insert(
        q
          .insertInto('todos')
          .values({
            title: t.title,
            notes: t.notes,
            status: 'inbox',
            source: t.source,
            sourceKey: t.sourceKey,
            createdAt: at,
            statusAt: at,
          })
          .returning('id'),
      )
      const created = { title: t.title, notes: t.notes, status: 'inbox', source: t.source }
      this.recordTodo(id, actor, diff({}, { ...created, sourceKey: t.sourceKey }), at)
      if (t.url !== null) this.link(id, t.url, null, actor)
      const { projectId = null } = t
      if (projectId !== null) this.set(id, { projectId }, actor)
      return { todo: this.get(id), created: true }
    })()
  }

  get(id: number): Todo {
    const todo = this.first(q.selectFrom('todos').selectAll().where('id', '=', id))
    if (!todo) throw new Error(`no todo t${id}`)
    return todo
  }

  list(f: TodoFilter): Todo[] {
    const { projectId } = f
    const query = q
      .selectFrom('todos')
      .selectAll()
      .where((eb) =>
        eb.and([
          eb('status', 'in', f.statuses),
          ...(projectId === null ? [] : [eb('projectId', '=', projectId)]),
          ...(f.day === null ? [] : [eb.or([eb('start', 'is', null), eb('start', '<=', f.day)])]),
          ...(f.hideSomedayProjects
            ? [
                eb.or([
                  eb('projectId', 'is', null),
                  eb(
                    'projectId',
                    'not in',
                    eb.selectFrom('projects').select('id').where('status', '=', 'someday'),
                  ),
                ]),
              ]
            : []),
        ]),
      )
      .orderBy('id')
    const order = (t: Todo) => TODO_STATUSES.indexOf(t.status)
    return this.run(query).sort((a, b) => order(a) - order(b))
  }

  // Changes what the edit names, adds the links, and records who changed what, all or nothing.
  // Fields equal to the current value are not changes. With `from`, only while the todo's status is
  // still that, the one the caller read: what it planned from may be stale (settle).
  set(id: number, edit: TodoEdit, actor: string, links: string[] = [], from?: TodoStatus): Todo {
    // Immediate (ledger.ts), so the status settle compares holds until this writes.
    return this.db.transaction(() => {
      const before = this.get(id)
      const after = this.settle(before, edit, from)
      const change = diff(before, after)
      if (Object.keys(change).length > 0) {
        const at = now()
        const moved = 'status' in change
        this.run(
          q
            .updateTable('todos')
            .set({
              ...after,
              statusAt: moved ? at : before.statusAt,
              followed: moved ? null : before.followed,
            })
            .where('id', '=', id),
        )
        this.recordTodo(id, actor, change, at)
        if (moved && after.status === 'done') this.repeatNext(id, actor)
        // A new watch, or none, has not run yet.
        if ('watch' in change) this.run(q.deleteFrom('watchChecks').where('todoId', '=', id))
      }
      for (const url of links) this.link(id, url, null, actor)
      return this.get(id)
    })()
  }

  // Refuses the edit as `set` would, changing nothing, so slow work for it can wait until it holds.
  check(id: number, edit: TodoEdit, from?: TodoStatus): void {
    this.settle(this.get(id), edit, from)
  }

  // Marks every todo done or dropped, or none of them when one does not exist or, with `from`, is
  // in another status. One named twice is one todo: it left `from` the first time.
  finish(ids: number[], status: 'done' | 'dropped', actor: string, from?: TodoStatus): Todo[] {
    return this.db.transaction(() =>
      [...new Set(ids)].map((id) => this.set(id, { status }, actor, [], from)),
    )()
  }

  // The same address twice is kept once.
  link(id: number, url: string, title: string | null, actor: string): void {
    filled('link', url)
    this.db.transaction(() => {
      this.get(id)
      const added = this.first(
        q
          .insertInto('todoLinks')
          .orIgnore()
          .values({ todoId: id, url, title, createdAt: now() })
          .returning('url'),
      )
      if (added) this.recordTodo(id, actor, { link: [null, url] }, now())
    })()
  }

  links(id: number): TodoLink[] {
    return this.run(
      q
        .selectFrom('todoLinks')
        .select(['url', 'title'])
        .where('todoId', '=', id)
        .orderBy('createdAt'),
    )
  }

  changes(id: number): Change[] {
    return this.run(
      q
        .selectFrom('todoChanges')
        .select(['actor', 'change', 'at'])
        .where('todoId', '=', id)
        .orderBy('id'),
    ).map(parsed)
  }

  // Hands the todo to a new task. It then waits on nod, with no one in `waitingOn` and no watch,
  // until followTasks moves it on. `projectId` puts it in that project as it goes; null leaves it
  // where it is.
  delegate(id: number, task: NewTask, actor: string, projectId: number | null = null): number {
    return this.db.transaction(() => {
      const todo = this.get(id)
      if (todo.status === 'done' || todo.status === 'dropped') {
        throw new Error(`t${id} is ${todo.status}; reopen it before delegating it`)
      }
      const taskId = this.ledger.addTodoTask(task, id)
      const placed = projectId === null ? {} : { projectId }
      this.set(id, { status: 'waiting', waitingOn: null, watch: null, ...placed }, actor)
      return taskId
    })()
  }

  // Gives a task the person hands over without a todo one of its own, so every such task waits in
  // their lists, in the project when one is given. The brief's first line is its title.
  delegateNew(task: NewTask, projectId: number | null, actor: string): number {
    return this.db.transaction(() => {
      const title = firstLineOf(task.brief)
      const { todo } = this.capture(
        { title, notes: null, source: 'nod', sourceKey: null, url: null, projectId },
        actor,
      )
      return this.delegate(todo.id, task, actor)
    })()
  }

  // A task by its number (`n5`, or `5`), by the todo it does (`t12`): that todo's latest task, so
  // the person can name their work by the todo alone, or by the retrospective it runs (`r3`), as ls
  // shows it.
  taskRef(ref: string): number {
    if (/^n?\d+$/.test(ref)) return parseRef(ref, 'n', true)
    if (ref.startsWith('r')) {
      const id = parseRef(ref, 'r')
      const task = this.ledger.list().find((t) => t.retroId === id)
      if (task === undefined) throw new Error(`r${id} not found`)
      return task.id
    }
    if (!ref.startsWith('t')) {
      // A number as Number reads it, as before (` 12`); `d5` or `c5` names no task.
      const n = Number(ref)
      if (ref.trim() !== '' && Number.isInteger(n)) return n
      throw new Error(`not a task: ${ref} (write n<n>, t<n> or r<n>)`)
    }
    const id = parseRef(ref, 't')
    const last = this.ledger.tasksOf(id).at(-1)
    if (last === undefined)
      throw new Error(`t${id} has no task; hand it over with nod add --todo t${id}`)
    return last.id
  }

  // What `t<n>`, `n<n>` (or `#<n>`), `r<n>`, `p<n>` or `d<n>` names, or, for a bare `<n>`, all that
  // n numbers: the todo, task, retrospective, project and decision, in that order. Anything else
  // names nothing. `status` names a task's state; callers that see the terminals pass taskStatus
  // (view.ts).
  find(ref: string, status: (t: Task) => string = (t) => t.status): Found[] {
    const m = /^([tn#rpd]?)(\d+)$/.exec(ref.trim())
    if (m === null) return []
    const prefix = m[1] as keyof typeof FINDS | ''
    const n = Number(m[2])
    const todo = this.first(q.selectFrom('todos').selectAll().where('id', '=', n))
    const project = this.first(q.selectFrom('projects').selectAll().where('id', '=', n))
    const { task, retro, decision } = this.ledger.numbered(n)
    const all: (Found | null)[] = [
      todo && { kind: 'todo', id: n, ref: `t${n}`, title: todo.title, status: todo.status },
      task && {
        kind: 'task',
        id: n,
        ref: `n${n}`,
        title: firstLineOf(task.brief),
        status: status(task),
        taskId: n,
      },
      retro && {
        kind: 'retro',
        id: n,
        ref: `r${n}`,
        title: `of n${retro.retro.ofTaskId}: ${firstLineOf(this.ledger.get(retro.retro.ofTaskId).brief)}`,
        status: retro.retro.outcome ?? status(retro.task),
        taskId: retro.task.id,
      },
      project && {
        kind: 'project',
        id: n,
        ref: `p${n}`,
        title: project.title,
        status: project.status,
      },
      decision && {
        kind: 'decision',
        id: n,
        ref: `d${n}`,
        title: firstLineOf(decision.question),
        status:
          decision.answer === null ? 'open' : decision.answeredAt === null ? 'closed' : 'answered',
        taskId: decision.taskId,
      },
    ]
    return all.filter((f): f is Found => f !== null && (prefix === '' || f.kind === FINDS[prefix]))
  }

  // Moves each todo waiting on nod along once none of its tasks can go on: back to next when the
  // last one was cancelled, so the person takes it back; when it succeeded, where `left` says its
  // work leaves it (workLeft in done.ts), with the pull request it waits on linked. One left open,
  // waiting or next, is followed: each end is looked at once, so the hooks read git once a task
  // ends, not at every call, and again when it ends again; `again` looks again at those left as
  // they were (gc, the tick), until the work is in the default branch. `left` gives null when it
  // cannot tell yet; several are read at once (readAtOnce), as a git service may take a while on
  // each. Every such todo is looked at, so those of tasks a cancel cascaded to move too. One with a
  // watch waits on its watch, even when its task is told more and ends again, and one whose status
  // the person changed is theirs.
  async followTasks(
    actor: string,
    left: (task: Task) => Promise<Left | null>,
    again = false,
  ): Promise<void> {
    const waiting = this.run(
      q
        .selectFrom('todos')
        .selectAll()
        .where((eb) => eb.or([eb('status', '=', 'waiting'), eb('followed', 'is not', null)]))
        .where('waitingOn', 'is', null)
        .where('watch', 'is', null),
    )
    const due = waiting.flatMap((todo) => {
      const tasks = this.ledger.tasksOf(todo.id)
      const last = tasks.at(-1)
      if (last === undefined || tasks.some((t) => UNFINISHED.includes(t.status))) return []
      const { finishedAt } = last
      if (finishedAt === null) return []
      // An end not looked at yet. One before the todo began waiting is not: the person has set it
      // waiting since, on no task.
      const fresh =
        todo.followed === null ? finishedAt >= todo.statusAt : finishedAt !== todo.followed
      return fresh || (again && todo.followed !== null) ? [{ todo, last, finishedAt }] : []
    })
    const read = await readAtOnce(
      due,
      async ({ last }): Promise<Left | null> =>
        last.status === 'succeeded' ? left(last) : { status: 'next' },
    )
    for (const [i, { todo, last, finishedAt }] of due.entries()) {
      const to = read[i]
      if (to === null || to === undefined) continue
      // Immediate: what it checks holds until it writes, whoever else moves the todo.
      this.db
        .transaction(() => {
          // Only as it was read: `left` takes a while, and the person may have moved it meanwhile,
          // handed it to another task, or the task gone on.
          const now = this.get(todo.id)
          const same = (['status', 'statusAt', 'followed', 'waitingOn', 'watch'] as const).every(
            (k) => now[k] === todo[k],
          )
          const tasksNow = this.ledger.tasksOf(todo.id)
          const lastNow = tasksNow.at(-1)
          if (!same || lastNow?.id !== last.id || lastNow.finishedAt !== finishedAt) return
          if (tasksNow.some((t) => UNFINISHED.includes(t.status))) return
          const pr = to.status === 'waiting' ? to.pr : null
          this.set(todo.id, { status: to.status }, actor, pr === null ? [] : [pr])
          const open = last.status === 'succeeded' && to.status !== 'done'
          this.run(
            q
              .updateTable('todos')
              .set({ followed: open ? finishedAt : null })
              .where('id', '=', todo.id),
          )
        })
        .immediate()
    }
  }

  // The waiting todos with a watch, which the tick runs.
  watched(): (Todo & { watch: string })[] {
    return this.run(
      q.selectFrom('todos').selectAll().where('status', '=', 'waiting').orderBy('id'),
    ).filter((t): t is Todo & { watch: string } => t.watch !== null)
  }

  // Keeps what a watch said when it ran, in place of what it said before.
  recordCheck(id: number, watch: string, code: number, output: string): void {
    const check = { watch, at: now(), code, output }
    this.run(
      q
        .insertInto('watchChecks')
        .values({ todoId: id, ...check })
        .onConflict((oc) => oc.column('todoId').doUpdateSet(check)),
    )
  }

  // What the todo's watch said when it last ran; null before it has run. One that ran while the
  // watch was changed is for the old watch, not this one.
  lastCheck(t: Todo): WatchCheck | null {
    if (t.watch === null) return null
    return this.first(
      q
        .selectFrom('watchChecks')
        .select(['watch', 'at', 'code', 'output'])
        .where('todoId', '=', t.id)
        .where('watch', '=', t.watch),
    )
  }

  // Makes a watched todo a next action again once its watch has ended, with a line in its notes
  // saying when and how: `passed`, or `cannot run (<why>)`. A todo that left waiting or got another
  // watch while the command ran is left as it is. Returns whether this one moved it.
  endWatch(id: number, watch: string, outcome: string, actor: string): boolean {
    return this.db.transaction(() => {
      const t = this.get(id)
      if (t.status !== 'waiting' || t.watch !== watch) return false
      const line = `${localTime(new Date())} watch ${outcome}: ${watch}`
      this.set(id, { status: 'next', notes: withLine(t.notes, line) }, actor)
      return true
    })()
  }

  // Whom a waiting todo waits on: a person, or the tasks it was delegated to that can still go on.
  waitingFor(t: Todo): string | null {
    if (t.waitingOn !== null) return t.waitingOn
    const tasks = this.tasks(t.id).filter(({ task }) => UNFINISHED.includes(task.status))
    if (tasks.length === 0) return null
    return tasks.map(({ task }) => `task n${task.id} (${task.status})`).join(', ')
  }

  // The tasks doing the todo, oldest first.
  tasks(id: number): TodoTask[] {
    return this.ledger.tasksOf(id).map((task) => ({
      task,
      summary: this.ledger.lastAttempt(task.id)?.summary ?? null,
      links: this.ledger.links(task.id),
    }))
  }

  // Open decisions, oldest first.
  decisions(): TodoDecision[] {
    return this.ledger.openDecisions().map((decision) => {
      const task = this.ledger.get(decision.taskId)
      return { decision, task, todo: task.todoId === null ? null : this.get(task.todoId) }
    })
  }

  // The day's open todos: overdue (due or scheduled before the day), then those scheduled for it,
  // due on it, and picked for its focus.
  day(day: string): DayTodos {
    const open = this.run(
      q.selectFrom('todos').selectAll().where('status', 'in', OPEN).orderBy('id'),
    )
    const shown = new Set<number>()
    const group = (when: (t: Todo) => string | null, on: (when: string) => boolean): Todo[] => {
      const picked = open
        .flatMap((t) => {
          const w = when(t)
          return w !== null && on(w) && !shown.has(t.id) ? [{ t, w }] : []
        })
        .sort((a, b) => a.w.localeCompare(b.w))
        .map(({ t }) => t)
      for (const t of picked) shown.add(t.id)
      return picked
    }
    return {
      overdue: group(
        (t) => [t.due, t.scheduled].filter((w) => w !== null).sort()[0] ?? null,
        (w) => dayOf(w) < day,
      ),
      scheduled: group(
        (t) => t.scheduled,
        (w) => dayOf(w) === day,
      ),
      due: group(
        (t) => t.due,
        (w) => dayOf(w) === day,
      ),
      focus: group(
        (t) => t.focus,
        (w) => w === day,
      ),
    }
  }

  // The next actions and waiting todos due on `day` or before, oldest first (nudge.ts).
  openDue(day: string): Todo[] {
    return this.run(
      q
        .selectFrom('todos')
        .selectAll()
        .where('status', 'in', ['next', 'waiting'])
        .where('due', 'is not', null)
        .orderBy('id'),
    ).filter((t) => t.due !== null && dayOf(t.due) <= day)
  }

  // Of each todo changed since `since` (an ISO time), the fields each change set (nudge.ts).
  changesSince(since: string): Map<number, string[][]> {
    const rows = this.run(
      q
        .selectFrom('todoChanges')
        .select(['todoId', 'actor', 'change', 'at'])
        .where('at', '>=', since)
        .orderBy('id'),
    )
    const changed = new Map<number, string[][]>()
    for (const r of rows) {
      changed.set(r.todoId, [...(changed.get(r.todoId) ?? []), Object.keys(parsed(r).change)])
    }
    return changed
  }

  // What says whether the lists can be trusted, as of a day (trust.ts).
  trust(day: string): Trust {
    const changed = this.run(
      q
        .selectFrom('todoChanges')
        .select(['todoId', q.fn.max('at').as('at')])
        .groupBy('todoId'),
    )
    const reviewed = this.first(
      q
        .selectFrom('todos')
        .select(q.fn.max('statusAt').as('at'))
        .where('source', '=', REVIEW_SOURCE)
        .where('status', '=', 'done'),
    )
    const input = {
      open: this.run(q.selectFrom('todos').selectAll().where('status', 'in', OPEN).orderBy('id')),
      projects: this.projects(['active']),
      lastChange: new Map(changed.map((c) => [c.todoId, c.at])),
      lastReview: reviewed?.at ?? null,
      day: this.day(day),
      unsent: this.ledger.unsentNotices().flatMap((n) => {
        // A decision answered before its opening went is told to none (sendNotices).
        const asked = n.event === 'decision' && n.decisionId !== null ? n.decisionId : null
        if (asked !== null && this.ledger.decision(asked).answer !== null) return []
        const task = n.taskId === null ? null : this.ledger.get(n.taskId)
        const id = n.projectId ?? (task === null ? null : this.projectOf(task))
        if (id === null) return []
        const project = this.project(id)
        // Nobody may open a closed project's session again (tellProject).
        if (CLOSED_PROJECT.includes(project.status)) return []
        return [{ project, words: n.event === 'tell', createdAt: n.createdAt }]
      }),
    }
    return trust(input, day, new Date())
  }

  // ── projects ──

  addProject(
    p: { title: string; outcome: string | null; description?: string | null },
    actor: string,
  ): Project {
    projectTitle(p.title)
    return this.db.transaction(() => {
      const at = now()
      const id = this.insert(
        q
          .insertInto('projects')
          .values({ ...p, status: 'active', createdAt: at, statusAt: at })
          .returning('id'),
      )
      this.recordProject(id, actor, diff({}, { ...p, status: 'active' }), at)
      return this.project(id)
    })()
  }

  project(id: number): Project {
    const p = this.first(q.selectFrom('projects').selectAll().where('id', '=', id))
    if (!p) throw new Error(`no project p${id}`)
    return p
  }

  // Whether findProject looks `ref` up as a project: `p3`, or a project's title.
  namesProject(ref: string): boolean {
    if (/^p?\d+$/.test(ref)) return true
    return this.first(q.selectFrom('projects').select('id').where('title', '=', ref)) !== null
  }

  // `p3`, or a project's exact title. Titles never look like `p3` or `3` (projectTitle), so a bare
  // number is refused as a ref rather than looked up as a title.
  findProject(ref: string): Project {
    if (/^p?\d+$/.test(ref)) return this.project(parseRef(ref, 'p'))
    const found = this.run(q.selectFrom('projects').selectAll().where('title', '=', ref))
    const [one, ...more] = found
    if (!one) throw new Error(`no project titled "${ref}"`)
    if (more.length > 0) {
      throw new Error(`${found.map((p) => `p${p.id}`).join(', ')} are all titled "${ref}"`)
    }
    return one
  }

  // With how many next actions and waiting todos each has, so projects with no next action show.
  // An open decision on a task doing one of its todos counts as a next action: answering it is.
  projects(statuses: ProjectStatus[]): (Project & { next: number; waiting: number })[] {
    const open = this.run(
      q
        .selectFrom('todos')
        .select(['projectId', 'status'])
        .where('projectId', 'is not', null)
        .where('status', 'in', ['next', 'waiting']),
    )
    const decided = this.decisions().map((d) => ({ projectId: d.todo?.projectId, status: 'next' }))
    const counted = (id: number, status: TodoStatus) =>
      [...open, ...decided].filter((t) => t.projectId === id && t.status === status).length
    return this.run(
      q.selectFrom('projects').selectAll().where('status', 'in', statuses).orderBy('id'),
    ).map((p) => ({ ...p, next: counted(p.id, 'next'), waiting: counted(p.id, 'waiting') }))
  }

  // A project is finished only once nothing in it still asks something of the person, so no open
  // todo is left hanging under a closed project. An orchestrator is named by a session of that role.
  setProject(id: number, edit: ProjectEdit, actor: string): Project {
    if (edit.title !== undefined) projectTitle(edit.title)
    if (edit.status !== undefined) oneOf('project status', edit.status, PROJECT_STATUSES)
    const { orchestrator, ...fields } = edit
    if (
      typeof orchestrator === 'string' &&
      this.latestNamed(orchestrator)?.role !== 'orchestrator'
    ) {
      throw new Error(`no orchestrator session is named ${orchestrator}`)
    }
    return this.db.transaction(() => {
      const before = this.project(id)
      if (edit.status !== undefined && CLOSED_PROJECT.includes(edit.status)) {
        const open = this.list({
          statuses: OPEN,
          projectId: id,
          hideSomedayProjects: false,
          day: null,
        })
        if (open.length > 0) {
          const ids = open.map((t) => `t${t.id}`).join(', ')
          throw new Error(`p${id} still has open todos ${ids}; finish or move them first`)
        }
      }
      const change = diff({ ...before, orchestrator: this.orchestratorOf(id) }, edit)
      if (Object.keys(change).length === 0) return before
      const at = now()
      const statusAt = 'status' in change ? at : before.statusAt
      this.run(
        q
          .updateTable('projects')
          .set({ ...fields, statusAt })
          .where('id', '=', id),
      )
      if (orchestrator !== undefined) {
        this.run(q.deleteFrom('projectOrchestrators').where('projectId', '=', id))
      }
      if (typeof orchestrator === 'string') {
        this.run(q.insertInto('projectOrchestrators').values({ projectId: id, orchestrator }))
      }
      this.recordProject(id, actor, change, at)
      return this.project(id)
    })()
  }

  projectChanges(id: number): Change[] {
    return this.run(
      q
        .selectFrom('projectChanges')
        .select(['actor', 'change', 'at'])
        .where('projectId', '=', id)
        .orderBy('id'),
    ).map(parsed)
  }

  // The name of the orchestrator in charge of the project; null for none. No session need go by it
  // still: one may have taken another name or role since.
  orchestratorOf(projectId: number): string | null {
    const row = this.first(
      q
        .selectFrom('projectOrchestrators')
        .select('orchestrator')
        .where('projectId', '=', projectId),
    )
    return row?.orchestrator ?? null
  }

  // The orchestrator nod tells of a project's work by itself (nudge.ts, noticeAgentAnswer), or of
  // what is in no project (null): the one in charge of the project, else the orchestrator nod open
  // opened last (the latest session of that role); null when there is none.
  orchestratorFor(projectId: number | null): string | null {
    const charge = projectId === null ? null : this.orchestratorOf(projectId)
    return charge ?? this.namedSessions('orchestrator')[0]?.name ?? null
  }

  // The projects the orchestrator of that name is in charge of, finished ones too.
  projectsInCharge(orchestrator: string): Project[] {
    return this.run(
      q
        .selectFrom('projects')
        .innerJoin('projectOrchestrators', 'projectOrchestrators.projectId', 'projects.id')
        .selectAll('projects')
        .where('orchestrator', '=', orchestrator)
        .orderBy('projects.id'),
    )
  }

  // The session the person picked to show the board (nod board, mods/nod-board): a named session's
  // name, or p<n> for a project's sessions; null for none, when each orchestrator's shows it.
  boardSeat(): string | null {
    return this.first(q.selectFrom('boardSeat').select('seat'))?.seat ?? null
  }

  // Picks the session `ref` names to show the board, as nod open finds one: a project (its sessions,
  // as p<n>) first, else the latest session of that name; null picks none. Returns what it keeps.
  setBoardSeat(ref: string | null): string | null {
    if (ref === null) {
      this.run(q.deleteFrom('boardSeat'))
      return null
    }
    const seat = this.namesProject(ref)
      ? `p${this.findProject(ref).id}`
      : (this.latestNamed(ref)?.name ?? null)
    if (seat === null) {
      throw new Error(
        `no project or session named ${ref}: nod board <session> takes a project (p<n>) or the name of a session nod open opened`,
      )
    }
    this.run(
      q
        .insertInto('boardSeat')
        .values({ id: 1, seat })
        .onConflict((c) => c.column('id').doUpdateSet({ seat })),
    )
    return seat
  }

  // ── sessions (nod open) ──

  // Records a Claude session opened in `cwd`, for the project, in a role of no project, or as the
  // helper of a project or an orchestrator; from now on it is that one's. Its role and its
  // project_sessions or orchestrator_helpers row go in here alone, so they agree.
  addSession(of: number | NamedSeat, sessionKey: string, cwd: string): Session {
    return this.db.transaction(() => {
      const row = {
        sessionKey,
        ...this.seat(of),
        cwd,
        socket: null,
        createdAt: now(),
        screen: null,
      }
      const id = this.insert(q.insertInto('sessions').values(row).returning('id'))
      this.placeSession(id, of)
      return { id, ...row }
    })()
  }

  // The role and name a session of `of` goes by: a project's (`of` its id) is the project's title.
  private seat(of: number | NamedSeat): { role: SessionRole; name: string } {
    return typeof of === 'number'
      ? { role: 'project', name: sessionTitle(this.project(of)) }
      : { role: of.role, name: of.name }
  }

  // The row that puts a session in its project, or with the orchestrator it helps, in place of any
  // it had.
  private placeSession(id: number, of: number | NamedSeat): void {
    this.run(q.deleteFrom('projectSessions').where('sessionId', '=', id))
    this.run(q.deleteFrom('orchestratorHelpers').where('sessionId', '=', id))
    const helps = seatHelps(of)
    if (typeof helps === 'number') {
      this.run(q.insertInto('projectSessions').values({ sessionId: id, projectId: helps }))
    } else if (helps !== null) {
      this.run(q.insertInto('orchestratorHelpers').values({ sessionId: id, orchestrator: helps }))
    }
  }

  // Gives the Claude session running now the role and name of `of`, or makes it the session of the
  // project `of` names, its conversation going on: one nod does not know goes in as opened in `cwd`,
  // and so is the latest, and one of a project, its own or as a helper, or an orchestrator's helper,
  // leaves it for the project or orchestrator `of` gives or none. Its id stays, so the latest of the
  // name, or of the project, may still be another. So the latest session of an orchestrator becomes
  // another orchestrator's helper by the same name (nameRefusal), what it added staying its own. A
  // helper leaving its orchestrator leaves its work there (keepWork), as a project's helper leaves
  // its tasks in the project.
  // ponytail: a session claiming a name or project another holds under a higher id does not stand
  // for it; renumbering it would take the notices sent to it along.
  claimSession(of: number | NamedSeat, sessionKey: string, cwd: string): Session {
    return this.db.transaction(() => {
      if (typeof of !== 'number') this.checkName(of, sessionKey)
      const had = this.session(sessionKey)
      if (had === null) return this.addSession(of, sessionKey, cwd)
      if (typeof of === 'number') {
        const refusal = leavingRefusal(null, this.leaving(had, null))
        if (refusal !== null) throw new Error(refusal)
      }
      // Its work stays its own while it helps the same orchestrator, by any name, and as it goes
      // back to being an orchestrator by its name; only the latest of a name stands for its work.
      const left = had.role === 'helper' ? this.helps(had.id) : null
      const stays =
        typeof of !== 'number' &&
        ((of.role === 'helper' && seatHelps(of) === left) ||
          (of.role === 'orchestrator' && of.name === had.name))
      const latest = this.latestNamed(had.name)?.id === had.id
      if (typeof left === 'string' && !stays && latest) this.keepWork(had.name, left)
      const seat = this.seat(of)
      this.run(q.updateTable('sessions').set(seat).where('id', '=', had.id))
      this.placeSession(had.id, of)
      return { ...had, ...seat }
    })()
  }

  // Writes the orchestrator into each of its tasks in no project that the sessions of `name` added
  // (task_hands.orchestrator), as the latest of that name leaves it: their orchestrator was that of
  // the latest session of the name (noProjectWork), which helps it no more. Who they were handed to
  // stays; a retrospective handed nowhere follows the task it looks back on, which gets it.
  private keepWork(name: string, orchestrator: string): void {
    const hands = new Map(
      this.run(q.selectFrom('taskHands').select(['taskId', 'helper'])).map((h) => [h.taskId, h]),
    )
    for (const t of this.ledger.list()) {
      const root = t.rootSession === null ? null : this.session(t.rootSession)
      if (root?.name !== name || (t.retroId !== null && !hands.has(t.id))) continue
      if (this.projectOf(t) !== null || this.noProjectWork(t)?.orchestrator !== orchestrator)
        continue
      const helper = hands.get(t.id)?.helper ?? null
      this.run(
        q
          .insertInto('taskHands')
          .values({ taskId: t.id, helper, orchestrator })
          .onConflict((c) => c.column('taskId').doUpdateSet({ orchestrator })),
      )
    }
  }

  // Refuses the name of `want` when nameRefusal does, all read here. `sessionKey`: the session asking,
  // which may give up the name for another role, or take it to another project's or orchestrator's
  // helper, itself.
  checkName(want: NamedSeat, sessionKey = ''): void {
    const { name } = want
    filled('name', name)
    const rows = this.run(
      q
        .selectFrom('sessions')
        .selectAll()
        .where('name', '=', name)
        .where('role', '!=', 'project')
        .orderBy('id', 'desc'),
    )
    const seatOf = (s: Session): Seat => ({ role: s.role, name: s.name, helps: this.helps(s.id) })
    const [latest] = rows
    const helps = seatHelps(want)
    const helped = typeof helps === 'string' ? this.latestNamed(helps) : null
    const asking = sessionKey === '' ? null : this.session(sessionKey)
    const refusal = nameRefusal(
      { role: want.role, name, helps },
      {
        latest:
          latest === undefined
            ? null
            : { ...seatOf(latest), asking: latest.sessionKey === sessionKey },
        others: rows.filter((s) => s.sessionKey !== sessionKey).map(seatOf),
        namesProject: this.namesProject(name),
        inCharge: typeof helps === 'string' ? this.projectsInCharge(name).map((p) => p.id) : [],
        leaving: asking === null ? null : this.leaving(asking, want),
        // The session asking is no orchestrator for its own helper: it leaves the name.
        orchestrator: helped === null || helped.sessionKey === sessionKey ? null : helped.role,
      },
    )
    if (refusal !== null) throw new Error(refusal)
  }

  // The orchestrator name a session stands for (the latest of it) and would leave for `want` (null:
  // a project), with the projects in its charge and its helpers; null when it stands for none, or
  // stays that orchestrator.
  private leaving(
    session: Session,
    want: NamedSeat | null,
  ): { name: string; inCharge: number[]; helpers: string[] } | null {
    const { role, name } = session
    if (role !== 'orchestrator' || this.latestNamed(name)?.id !== session.id) return null
    if (want?.role === 'orchestrator' && want.name === name) return null
    return {
      name,
      inCharge: this.projectsInCharge(name).map((p) => p.id),
      helpers: this.helperSessions(name).map((s) => s.name),
    }
  }

  // Writes the session's name, as nod open does each time it opens one.
  setSessionName(id: number, name: string): void {
    this.run(q.updateTable('sessions').set({ name }).where('id', '=', id))
  }

  // Where a session takes messages now; null once it ended. Nothing for a session nod open did not
  // open. With `from`, only while it is still that: one that started again since keeps the socket
  // it has now. A socket is one Claude Code process's, so the session there now takes it from any
  // other that had it: one that ended unheard, or went on under a new ID after /clear, whose old ID
  // the socket drops. Where the session shows (`screen`, JSON, screens.ts) goes with the socket, as
  // it is that process's terminal: a SessionStart hook (onInbox) or a nod command run in it
  // (onCommand) says it, in the same write, so of two terminals opening the session at once the
  // last leaves its socket with its own screen; a session that ended, or that another process runs
  // now whose nod command found no screen plugin's variable, shows nowhere nod knows rather than in
  // a terminal that may show something else by now. The same goes for one nod knows only as the
  // session that added work (rootSockets).
  setSocket(
    sessionKey: string,
    socket: string | null,
    from?: string,
    screen: string | null = null,
  ): void {
    this.db.transaction(() => {
      const set = q
        .updateTable('sessions')
        .set({ socket, screen })
        .where('sessionKey', '=', sessionKey)
      this.run(from === undefined ? set : set.where('socket', '=', from))
      const root = q.updateTable('rootSockets').set({ socket }).where('sessionKey', '=', sessionKey)
      this.run(from === undefined ? root : root.where('socket', '=', from))
      if (socket === null) return
      this.run(
        q
          .updateTable('sessions')
          .set({ socket: null, screen: null })
          .where('socket', '=', socket)
          .where('sessionKey', '!=', sessionKey),
      )
      this.run(
        q
          .updateTable('rootSockets')
          .set({ socket: null })
          .where('socket', '=', socket)
          .where('sessionKey', '!=', sessionKey),
      )
    })()
  }

  // Where a session shows (`screen`, JSON; null for nowhere), for the process at `socket` alone:
  // one that took the socket since keeps its own (setSocket). A null socket is a row whose
  // SessionStart hook ran before Claude Code had a socket (onInbox, onCommand).
  setScreen(sessionKey: string, socket: string | null, screen: string | null): void {
    this.run(
      q
        .updateTable('sessions')
        .set({ screen })
        .where('sessionKey', '=', sessionKey)
        .where('socket', socket === null ? 'is' : '=', socket),
    )
  }

  // Where a Claude session nod open did not open takes messages, as it adds work (nod add), or at its
  // first nod command after it added work before nod kept this (onCommand in inbox.ts): that work's
  // notices reach it while nobody else hears them (hearer). Each nod command it runs after says it
  // again (setSocket). Nothing for a session nod knows: its row has it.
  addRootSocket(sessionKey: string, socket: string): void {
    if (this.session(sessionKey) !== null) return
    this.run(
      q
        .insertInto('rootSockets')
        .values({ sessionKey, socket: null })
        .onConflict((c) => c.column('sessionKey').doNothing()),
    )
    this.setSocket(sessionKey, socket)
  }

  // The session nod knows only as one that added work whose socket is `socket`; null for none.
  rootSessionAt(socket: string): string | null {
    const row = this.first(
      q.selectFrom('rootSockets').select('sessionKey').where('socket', '=', socket),
    )
    return row?.sessionKey ?? null
  }

  // Where a session nod knows only as one that added work said it takes messages: undefined for one
  // that never added any here, null once that socket is not its (setSocket).
  rootSocket(sessionKey: string): string | null | undefined {
    const row = this.first(
      q.selectFrom('rootSockets').select('socket').where('sessionKey', '=', sessionKey),
    )
    return row === null ? undefined : row.socket
  }

  // The session nod tells at `socket`; null for none.
  sessionAt(socket: string): Session | null {
    return this.first(q.selectFrom('sessions').selectAll().where('socket', '=', socket))
  }

  // The session of that Claude ID, whatever its role; null for one nod open did not open.
  session(sessionKey: string): Session | null {
    return this.first(q.selectFrom('sessions').selectAll().where('sessionKey', '=', sessionKey))
  }

  // The project's latest session of its own, no helper; null before nod open opened one.
  latestSession(projectId: number): Session | null {
    return this.first(
      q
        .selectFrom('sessions')
        .innerJoin('projectSessions', 'projectSessions.sessionId', 'sessions.id')
        .selectAll('sessions')
        .where('projectSessions.projectId', '=', projectId)
        .where('sessions.role', '=', 'project')
        .orderBy('sessions.id', 'desc')
        .limit(1),
    )
  }

  // The sessions of projects, their own or helpers, that said where they take messages and did not
  // end since, each with its project: those a Claude Code may run (running tells), as the web
  // page's sidebar looks.
  socketSessions(): (Session & { projectId: number })[] {
    return this.run(
      q
        .selectFrom('sessions')
        .innerJoin('projectSessions', 'projectSessions.sessionId', 'sessions.id')
        .selectAll('sessions')
        .select('projectSessions.projectId')
        .where('sessions.socket', 'is not', null)
        .orderBy('projectSessions.projectId'),
    )
  }

  // The sessions of every role that said where they take messages and did not end since, as
  // socketSessions, a name's older ones too.
  openSessions(): Session[] {
    return this.run(
      q.selectFrom('sessions').selectAll().where('socket', 'is not', null).orderBy('id'),
    )
  }

  // The project a session (by its row) is of, its own or as a helper; null for one of no project.
  private sessionProject(id: number): number | null {
    const row = this.first(
      q.selectFrom('projectSessions').select('projectId').where('sessionId', '=', id),
    )
    return row?.projectId ?? null
  }

  // Whom a session (by its row) helps: its project (a project session's own too), or the
  // orchestrator it helps; null for none.
  helps(id: number): Helps {
    const row = this.first(
      q.selectFrom('orchestratorHelpers').select('orchestrator').where('sessionId', '=', id),
    )
    return this.sessionProject(id) ?? row?.orchestrator ?? null
  }

  private seatOf(s: Session): Seat {
    return { role: s.role, name: s.name, helps: this.helps(s.id) }
  }

  // The latest session of that name in a named role (one of no project, or a helper), the one that
  // stands for it; null before there was one. Another role cannot have the name, nor a helper of
  // another project or orchestrator (checkName), but for the older sessions of an orchestrator whose
  // latest became a helper; a project's session may.
  latestNamed(name: string): Session | null {
    return this.first(
      q
        .selectFrom('sessions')
        .selectAll()
        .where('name', '=', name)
        .where('role', '!=', 'project')
        .orderBy('id', 'desc')
        .limit(1),
    )
  }

  // The session that stands for each name in that role (latestNamed), the one made last first: not
  // a name whose latest session took another role since.
  namedSessions(role: OpenRole): Session[] {
    const latest = q
      .selectFrom('sessions')
      .select(q.fn.max('id').as('id'))
      .where('role', '!=', 'project')
      .groupBy('name')
    return this.run(
      q
        .selectFrom('sessions')
        .selectAll()
        .where('id', 'in', latest)
        .where('role', '=', role)
        .orderBy('id', 'desc'),
    )
  }

  // The session nod tells of a task's work, or of a project's with no task (`task` null): in a
  // project, its helper while that takes messages (helperOf), else the project's latest session, so
  // what comes while the helper is off is not lost; in no project, the same of an orchestrator's
  // work (noProjectWork): its helper's latest session while that takes messages, else the latest of
  // the orchestrator's name, running or not. None for work in no project anyone else added (a
  // shell, a relay, any other session): no session that does not know the work hears of it, to
  // answer its decisions. Words for a helper (`helper`, nod tell <helper>) wait for it, on or off,
  // while it is the project's; once it is not, the project's session hears them. Words for an
  // orchestrator or its helper (no project, `helper` its name, nod tell <orchestrator>) wait for the
  // latest session of that name, on or off.
  listener(
    projectId: number | null,
    task: Task | null,
    helper: string | null = null,
  ): Session | null {
    if (projectId === null && task === null && helper !== null) return this.latestNamed(helper)
    if (projectId !== null) {
      const told = helper === null ? null : this.helperNamed(helper, projectId)
      if (told !== null) return told
      const helps = task === null ? null : this.helperOf(task, projectId)
      return takesMessages(helps) ? helps : this.latestSession(projectId)
    }
    const work = task === null ? null : this.noProjectWork(task)
    if (work === null) return null
    const helps = work.helper === null ? null : this.latestNamed(work.helper)
    return takesMessages(helps) ? helps : this.latestNamed(work.orchestrator)
  }

  // The session that hears a task's notices now, or a project's with no task (`task` null): the one
  // nod tells of the work (listener) while that takes messages; else the session that added the task
  // (adder) while that does, as it knows the work, so a project session that is off, or an
  // orchestrator's latest session, does not leave it unheard; else the listener, which they wait for,
  // or none. A person's words (nod tell) have no task, so they wait for the listener alone; work in
  // no project of no orchestrator (noProjectWork) goes to none, as before.
  hearer(projectId: number | null, task: Task | null, helper: string | null = null): Hearer | null {
    const told = this.listener(projectId, task, helper)
    // Work in no project of no orchestrator has no listener: nobody hears of it.
    if (takesMessages(told) || (projectId === null && told === null)) return told
    const added = this.adder(task)
    return takesMessages(added) ? added : told
  }

  // The Claude session that added a task (`rootSession`): its row when nod open opened it or it
  // claimed a role, else where it said it takes messages (addRootSocket); null for a shell's, a
  // relay's, which hears of no task, or one that said nothing since nod kept that.
  adder(task: Task | null): Hearer | null {
    const key = task?.rootSession ?? null
    if (key === null) return null
    const known = this.session(key)
    if (known !== null) return known.role === 'relay' ? null : known
    const socket = this.rootSocket(key)
    return socket === undefined ? null : { id: null, sessionKey: key, name: key, socket }
  }

  // The helper whose work a task in `projectId` is, by the latest session of its name, on or off:
  // the one nod hand last handed it to, else the helper that added it (`rootSession`); a
  // retrospective's is that of the task it looks back on, unless handed itself. Null for the
  // project's own session: a task handed back to it, one a helper did not add, and one whose helper
  // is of another project (its todo moved since).
  helperOf(task: Task, projectId: number): Session | null {
    const hand = this.first(
      q.selectFrom('taskHands').select('helper').where('taskId', '=', task.id),
    )
    if (hand === null && task.retroId !== null) {
      return this.helperOf(this.ledger.get(this.ledger.retro(task.retroId).ofTaskId), projectId)
    }
    const root = hand !== null || task.rootSession === null ? null : this.session(task.rootSession)
    const name = hand?.helper ?? (root?.role === 'helper' ? root.name : null)
    return name === null ? null : this.helperNamed(name, projectId)
  }

  // Whose work a task in no project is (workOf), by the latest session of the name of the session
  // that added it (`rootSession`) while that was an orchestrator or a helper, and of the name nod
  // hand last handed it to; a retrospective's is that of the task it looks back on, unless handed
  // itself. Null for work no orchestrator has: a shell's, a relay's, any other session's.
  noProjectWork(task: Task): Work | null {
    const hand = this.first(
      q.selectFrom('taskHands').select(['helper', 'orchestrator']).where('taskId', '=', task.id),
    )
    if (hand === null && task.retroId !== null) {
      return this.noProjectWork(this.ledger.get(this.ledger.retro(task.retroId).ofTaskId))
    }
    const root = task.rootSession === null ? null : this.session(task.rootSession)
    const named = root?.role === 'orchestrator' || root?.role === 'helper'
    const adder = named ? this.latestNamed(root.name) : null
    const handed = hand?.helper == null ? null : this.latestNamed(hand.helper)
    return workOf(
      adder === null ? null : this.seatOf(adder),
      hand === null ? undefined : handed === null ? null : this.seatOf(handed),
      hand?.orchestrator ?? null,
    )
  }

  // The latest session of the name while it is a helper of `helps` (a project by its id, an
  // orchestrator by its name), on or off; null once it went to another project, orchestrator or
  // role, or before there was one.
  helperNamed(name: string, helps: number | string): Session | null {
    const helper = this.latestNamed(name)
    if (helper?.role !== 'helper' || this.helps(helper.id) !== helps) return null
    return helper
  }

  // Hands a task to a helper of that name, or back (null): in a project, to its helper or its own
  // session; in no project, to a helper of the orchestrator whose work it is (noProjectWork) or to
  // that orchestrator, which it stays the work of. Its notices not sent yet, and all after, go there
  // (listener).
  handTask(taskId: number, helper: string | null): void {
    const task = this.ledger.get(taskId)
    const project = this.projectOf(task)
    const orchestrator = project === null ? (this.noProjectWork(task)?.orchestrator ?? null) : null
    const helps = project ?? orchestrator
    if (helps === null) {
      throw new Error(
        `n${taskId} is in no project, and no orchestrator or helper of one added it, so no session or helper takes it`,
      )
    }
    if (helper !== null && this.helperNamed(helper, helps) === null) {
      throw noHelper(helps, helper)
    }
    this.run(
      q
        .insertInto('taskHands')
        .values({ taskId, helper, orchestrator })
        .onConflict((c) => c.column('taskId').doUpdateSet({ helper, orchestrator })),
    )
  }

  // Says what the helper of that name of `helps` (a project by its id, an orchestrator by its name)
  // is for, or nothing (null, or only blanks). It goes by the name, so a new session of it has it
  // too, and so does the name back in the project, or with the orchestrator, after it helped
  // another.
  describeHelper(helps: number | string, name: string, said: string | null): void {
    const description = said?.trim() || null
    if (typeof helps === 'string') {
      const orchestrator = helps
      this.run(
        description === null
          ? q
              .deleteFrom('orchestratorHelperDescriptions')
              .where('orchestrator', '=', orchestrator)
              .where('name', '=', name)
          : q
              .insertInto('orchestratorHelperDescriptions')
              .values({ orchestrator, name, description })
              .onConflict((c) => c.columns(['orchestrator', 'name']).doUpdateSet({ description })),
      )
      return
    }
    const projectId = helps
    this.run(
      description === null
        ? q
            .deleteFrom('helperDescriptions')
            .where('projectId', '=', projectId)
            .where('name', '=', name)
        : q
            .insertInto('helperDescriptions')
            .values({ projectId, name, description })
            .onConflict((c) => c.columns(['projectId', 'name']).doUpdateSet({ description })),
    )
  }

  // The helpers of `helps` (a project by its id, an orchestrator by its name) by name, each by the
  // latest session of it as helperNamed finds it: one whose latest session went to another project,
  // orchestrator or role since is not this one's any more.
  helperSessions(helps: number | string): Session[] {
    const names = this.run(
      typeof helps === 'number'
        ? q
            .selectFrom('sessions')
            .innerJoin('projectSessions', 'projectSessions.sessionId', 'sessions.id')
            .select('sessions.name')
            .distinct()
            .where('projectSessions.projectId', '=', helps)
            .where('sessions.role', '=', 'helper')
            .orderBy('sessions.name')
        : q
            .selectFrom('sessions')
            .innerJoin('orchestratorHelpers', 'orchestratorHelpers.sessionId', 'sessions.id')
            .select('sessions.name')
            .distinct()
            .where('orchestratorHelpers.orchestrator', '=', helps)
            .where('sessions.role', '=', 'helper')
            .orderBy('sessions.name'),
    )
    return names.flatMap(({ name }) => this.helperNamed(name, helps) ?? [])
  }

  // helperSessions, each with what it is for and its unfinished tasks: a project's of the project,
  // an orchestrator's of the work in no project.
  helpers(helps: number | string): ProjectHelper[] {
    const sessions = this.helperSessions(helps)
    if (sessions.length === 0) return []
    const project = typeof helps === 'number' ? helps : null
    const helperOf = (t: Task): string | null => {
      if (project !== null) return this.helperOf(t, project)?.name ?? null
      const work = this.noProjectWork(t)
      return work?.orchestrator === helps ? work.helper : null
    }
    const tasks = this.ledger
      .list()
      .filter((t) => UNFINISHED.includes(t.status) && this.projectOf(t) === project)
      .map(helperOf)
    return sessions.map((session) => {
      const unfinished = tasks.filter((name) => name === session.name).length
      return { session, description: this.helperDescription(helps, session.name), unfinished }
    })
  }

  // What the helper of that name of `helps` is for (describeHelper), or null when nothing is said.
  helperDescription(helps: number | string, name: string): string | null {
    const said = this.first(
      typeof helps === 'number'
        ? q
            .selectFrom('helperDescriptions')
            .select('description')
            .where('projectId', '=', helps)
            .where('name', '=', name)
        : q
            .selectFrom('orchestratorHelperDescriptions')
            .select('description')
            .where('orchestrator', '=', helps)
            .where('name', '=', name),
    )
    return said?.description ?? null
  }

  // Where a Claude session belongs, a project's own or its helper; null for one of no project.
  sessionPlace(sessionKey: string): SessionPlace | null {
    const row = this.first(
      q
        .selectFrom('sessions')
        .innerJoin('projectSessions', 'projectSessions.sessionId', 'sessions.id')
        .selectAll('sessions')
        .select('projectSessions.projectId')
        .where('sessionKey', '=', sessionKey),
    )
    if (row === null) return null
    const { projectId, ...session } = row
    const latest =
      session.role === 'helper' ? this.latestNamed(session.name) : this.latestSession(projectId)
    return { session, project: this.project(projectId), latest: latest?.id === session.id }
  }

  // ── whose work a task is ──

  // The project a task's work is in: its todo's; a retrospective's is that of the task it looks
  // back on.
  projectOf(task: Task): number | null {
    if (task.todoId !== null) return this.get(task.todoId).projectId
    if (task.retroId === null) return null
    return this.projectOf(this.ledger.get(this.ledger.retro(task.retroId).ofTaskId))
  }

  // Whether a task is the work of Claude session `session`: what --mine lists and watches, and the
  // session the task page names as its root. For a session nod open opened for a project, every
  // task in that project, whoever added it, so a new session for the project (another account,
  // --new, a long context) carries on with its tasks and decisions; the helpers' too, whose notices
  // it takes while they are off. For a helper, the project's tasks whose helper has its name
  // (helperOf), so a new session of the name carries on with them the same way; for an
  // orchestrator's helper, so, the tasks in no project whose helper has its name (noProjectWork),
  // and none of a project. For an orchestrator, what it added, and what came back to it of its
  // helpers' work: handed back, or left by a helper that went. Otherwise, a task the session added.
  // rootSession keeps who added a task either way.
  isMine(session: string, task: Task): boolean {
    const project = this.projectOf(task)
    const place = this.sessionPlace(session)
    if (place !== null && project !== null) {
      if (project !== place.project.id) return false
      return (
        place.session.role !== 'helper' || this.helperOf(task, project)?.name === place.session.name
      )
    }
    const me = place === null ? this.session(session) : null
    if (me?.role === 'helper' && typeof this.helps(me.id) === 'string') {
      return project === null && this.noProjectWork(task)?.helper === me.name
    }
    if (project === null && me?.role === 'orchestrator' && task.rootSession !== session) {
      // What the other sessions of its own name added stays theirs, as it always was.
      const root = task.rootSession === null ? null : this.session(task.rootSession)
      const own = root?.role === 'orchestrator' && root.name === me.name
      const work = root !== null && !own ? this.noProjectWork(task) : null
      return work?.orchestrator === me.name && work.helper === null
    }
    return task.rootSession === session
  }

  // Whether the workers of two tasks may tell each other (NOD: tell): both in one project, which is
  // all one work for any session of it (isMine), or both added by one session.
  sameWork(a: Task, b: Task): boolean {
    const project = this.projectOf(a)
    if (project !== null && project === this.projectOf(b)) return true
    return a.rootSession !== null && a.rootSession === b.rootSession
  }

  // The session whose work a task is now, as nod show and the task page name its root: its helper
  // (helperOf), else the latest session of its project, else the session that added it while the
  // task is still its work; null when that is no project session.
  rootPlace(task: Task): SessionPlace | null {
    const project = this.projectOf(task)
    const owner =
      project === null ? null : (this.helperOf(task, project) ?? this.latestSession(project))
    const root = owner?.sessionKey ?? task.rootSession
    return root !== null && this.isMine(root, task) ? this.sessionPlace(root) : null
  }

  // The todo as the edit leaves it, checked: a known status, a title, a project that is not
  // closed while the todo is open, a watch only while waiting. Leaving `waiting` forgets whom it
  // waited on, unless the edit names someone, and its watch. With `from`, the status must still be
  // that; without it, a finished todo is not reopened, since a status read before it was finished
  // would bring it back unseen. Either refusal says who last moved it, and when.
  private settle(before: Todo, edit: TodoEdit, from?: TodoStatus): TodoEdit {
    if (edit.status !== undefined) oneOf('todo status', edit.status, TODO_STATUSES)
    if (edit.title !== undefined) filled('title', edit.title)
    if (typeof edit.watch === 'string') filled('watch', edit.watch)
    const status = edit.status ?? before.status
    const was = `t${before.id} is ${before.status}`
    if (from !== undefined && from !== before.status) {
      throw new Error(
        `${was}, not ${from}${this.movedBy(before.id)}; nothing changed: read it again before changing it`,
      )
    }
    if (from === undefined && FINISHED.includes(before.status) && !FINISHED.includes(status)) {
      throw new Error(
        `${was}${this.movedBy(before.id)}; reopening it takes --from ${before.status}, so a status read before it was finished does not bring it back`,
      )
    }
    if (typeof edit.watch === 'string' && status !== 'waiting') {
      throw new Error('a watch is for a waiting todo; give --status waiting with it')
    }
    // Its task's end moves it on; a watch passing first would leave the task's end nothing to move.
    if (
      typeof edit.watch === 'string' &&
      this.ledger.tasksOf(before.id).some((t) => UNFINISHED.includes(t.status))
    ) {
      throw new Error(`t${before.id} waits on its task, which moves it on when it ends`)
    }
    const projectId = edit.projectId === undefined ? before.projectId : edit.projectId
    if (projectId !== null && OPEN.includes(status)) {
      const p = this.project(projectId)
      if (CLOSED_PROJECT.includes(p.status)) {
        throw new Error(`p${p.id} is ${p.status}; an open todo cannot be in it`)
      }
    }
    if (edit.repeat !== undefined && edit.repeat !== null) oneOf('repeat', edit.repeat, REPEATS)
    const today = localDay(new Date())
    const when = (v: string | null | undefined, time: boolean) =>
      typeof v === 'string' ? parseWhen(v, today, time) : v
    const dates = {
      due: when(edit.due, true),
      scheduled: when(edit.scheduled, true),
      start: when(edit.start, false),
      focus: when(edit.focus, false),
    }
    const kept = (k: keyof Dates) => (dates[k] === undefined ? before[k] : dates[k])
    const repeat = edit.repeat === undefined ? before.repeat : edit.repeat
    if (
      repeat !== null &&
      kept('due') === null &&
      kept('scheduled') === null &&
      kept('start') === null
    ) {
      throw new Error('a repeating todo needs a due, on or start day to date its next one from')
    }
    const leftWaiting = before.status === 'waiting' && status !== 'waiting'
    return {
      ...edit,
      ...dates,
      ...(leftWaiting && edit.waitingOn === undefined ? { waitingOn: null } : {}),
      ...(leftWaiting ? { watch: null } : {}),
    }
  }

  // The next one of a repeating todo just done; made once, however often this one is reopened and
  // done again. It keeps the source, so a series is known by its channel (the weekly review's is
  // `review`), and its key is the todo it follows.
  private repeatNext(id: number, actor: string): void {
    const done = this.get(id)
    if (done.repeat === null) return
    const sourceKey = `t${id}`
    const made = this.first(
      q
        .selectFrom('todos')
        .select('id')
        .where('source', '=', done.source)
        .where('sourceKey', '=', sourceKey),
    )
    if (made) return
    const fields = {
      title: done.title,
      notes: done.notes,
      status: 'next' as const,
      projectId: done.projectId,
      ...nextDates(done, done.repeat, localDay(new Date()), this.earlier(done)),
      repeat: done.repeat,
      source: done.source,
      sourceKey,
    }
    const at = now()
    const next = this.insert(
      q
        .insertInto('todos')
        .values({ ...fields, waitingOn: null, focus: null, createdAt: at, statusAt: at })
        .returning('id'),
    )
    this.recordTodo(next, actor, diff({}, fields), at)
  }

  // The todos of a monthly series before this one, latest first, through the key each next one
  // has (repeatNext); only a monthly series needs them (nextDates).
  // ponytail: reads the whole series though a date asks at most a few back; a series of years is
  // a few dozen rows.
  private earlier(t: Todo): Todo[] {
    if (t.repeat !== 'monthly') return []
    const before: Todo[] = []
    for (let at = t; ; ) {
      // A next one is made after the one it follows, so the walk only goes down, and ends.
      const id = Number(/^t(\d+)$/.exec(at.sourceKey ?? '')?.[1])
      if (!(id < at.id)) break
      const prev = this.first(
        q.selectFrom('todos').selectAll().where('id', '=', id).where('source', '=', at.source),
      )
      if (prev === null) break
      before.push(prev)
      at = prev
    }
    return before
  }

  // ` (moved by <actor> <time>)`: the latest change of the todo's status, as its history has it.
  private movedBy(id: number): string {
    const last = this.changes(id)
      .filter((c) => 'status' in c.change)
      .at(-1)
    return last === undefined ? '' : ` (moved by ${last.actor} ${localTime(new Date(last.at))})`
  }

  private recordTodo(id: number, actor: string, change: Change['change'], at: string): void {
    this.run(
      q.insertInto('todoChanges').values({ todoId: id, actor, change: JSON.stringify(change), at }),
    )
  }

  private recordProject(id: number, actor: string, change: Change['change'], at: string): void {
    const row = { projectId: id, actor, change: JSON.stringify(change), at }
    this.run(q.insertInto('projectChanges').values(row))
  }

  private insert(query: Compilable<{ id: number }>): number {
    const row = this.first(query)
    if (!row) throw new Error('insert returned no id')
    return row.id
  }

  private run<O>(query: Compilable<O>): O[] {
    return runQuery(this.db, query)
  }

  private first<O>(query: Compilable<O>): O | null {
    return this.run(query)[0] ?? null
  }
}

const parsed = (r: { actor: string; change: string; at: string }): Change => ({
  ...r,
  change: ChangeJson.parse(JSON.parse(r.change)),
})

function filled(what: string, value: string): void {
  if (value.trim() === '') throw new Error(`empty ${what}`)
}

// Whether `nod tell` reads `ref` as a task (Todos.taskRef: n<n>, t<n>, r<n> or a number), which a
// helper of that name does not take over: nod tell reaches that one as nod open does (helperOpens).
export const namesTask = (ref: string): boolean =>
  /^[ntr]?\d+$/.test(ref) || Number.isInteger(Number(ref))

// What nod hand and nod tell say of a helper the project, or orchestrator, lacks (helperNamed).
export const noHelper = (helps: number | string, name: string): Error =>
  new Error(
    typeof helps === 'number'
      ? `p${helps} has no helper named ${name}; nod open ${name} --role helper --project p${helps} opens one`
      : `the orchestrator ${helps} has no helper named ${name}; nod open ${name} --role helper --orchestrator ${helps} opens one`,
  )

// Whom a session of `of` helps (Helps): the project of a project's session or helper, the
// orchestrator of an orchestrator's helper.
export const seatHelps = (of: number | NamedSeat): Helps =>
  typeof of === 'number'
    ? of
    : 'project' in of
      ? of.project
      : 'orchestrator' in of
        ? of.orchestrator
        : null

// What a helper of `helps` is said to be of: `p3`, or `the orchestrator lead`.
export const helpsText = (helps: number | string): string =>
  typeof helps === 'number' ? `p${helps}` : `the orchestrator ${helps}`

// Why the name may not go to a session of `want`, or null when it may (Todos.checkName reads the
// rest): nod open could not tell it apart, from what it reads as or what the name's sessions are.
// `latest`: the name's latest session, which stands for it, and whether it is the one asking;
// `others`: the name's sessions but the one asking, a project's left out, as nod open finds those by
// the project, so an old one goes on after a retitle; `namesProject`: it reads as a project, which
// nod open looks for first; `inCharge`: the projects in the charge of an orchestrator of the name;
// `orchestrator`: for an orchestrator's helper, the role of the latest session of that
// orchestrator's name, none when that is the session asking; `leaving`: the orchestrator name the
// session asking stands for and would leave (leavingRefusal). A name its seat already goes by stays
// usable, whatever project took that title since, or whatever became of its orchestrator. Another
// named role refuses it, and a helper of another project or orchestrator; but an orchestrator's
// latest session may become another orchestrator's helper by its name, its older sessions staying
// as they were. Not while a project is in the charge of that name, or of the one it leaves, so its
// talk with a project does not go to a helper.
export function nameRefusal(
  want: Seat,
  seen: {
    latest: (Seat & { asking: boolean }) | null
    others: Seat[]
    namesProject: boolean
    inCharge: number[]
    leaving?: Leaving | null
    orchestrator: SessionRole | null
  },
): string | null {
  const { name, helps } = want
  const leaving = seen.leaving ?? null
  const same = seen.latest?.role === want.role && seen.latest.helps === helps
  if (typeof helps === 'string' && (leaving !== null || !same)) {
    if (helps === name) return `${name} cannot help itself; give the helper another name`
    if (helps === leaving?.name) {
      return `this session is the orchestrator ${helps}, which cannot help itself; give the helper another orchestrator`
    }
    if (seen.orchestrator !== 'orchestrator') return `no orchestrator session is named ${helps}`
  }
  const left = leavingRefusal(helps, leaving)
  if (left !== null) return left
  if (same) return null
  if (seen.namesProject)
    return `${name} names a project, which nod open opens first; give another name`
  const becomes =
    typeof helps === 'string' && seen.latest?.asking === true && seen.latest.role === 'orchestrator'
  const taken = seen.others.find(
    (s) => s.role !== want.role && !(becomes && s.role === 'orchestrator'),
  )
  if (taken !== undefined) return `the name ${name} is taken by role ${taken.role}`
  const helping =
    want.role === 'helper'
      ? (seen.others.find((s) => s.role === 'helper' && s.helps !== helps)?.helps ?? null)
      : null
  if (helping !== null) return `the name ${name} is taken by a helper of ${helpsText(helping)}`
  if (typeof helps === 'string' && seen.inCharge.length > 0) {
    return chargedText(name, seen.inCharge, helps)
  }
  return null
}

// The orchestrator name a session stands for and would leave (Todos.leaving): its name, the
// projects in its charge and its helpers.
export type Leaving = { name: string; inCharge: number[]; helpers: string[] }

// Why a session may not leave the orchestrator name it stands for, for a seat of `helps` (an
// orchestrator's helper: its name; else a project, or null for none), or null when it may: its
// helpers would be left with no orchestrator, whatever it becomes; and as an orchestrator's helper,
// the projects in its charge with none.
export function leavingRefusal(helps: Helps, leaving: Leaving | null): string | null {
  if (leaving === null) return null
  if (leaving.helpers.length > 0) {
    return `${leaving.name} has helpers ${leaving.helpers.join(', ')}, which would be left with no orchestrator; give each another first: nod session claim <helper> --role helper --orchestrator <name>, run in that helper's session`
  }
  if (typeof helps === 'string' && leaving.inCharge.length > 0) {
    return chargedText(leaving.name, leaving.inCharge, helps)
  }
  return null
}

// That `who` is in charge of projects, and how to put `to` in charge of them.
function chargedText(who: string, projects: number[], to: string): string {
  const ps = projects.map((p) => `p${p}`)
  return `${who} is the orchestrator in charge of ${ps.join(', ')}; put ${to} in charge of each first: nod project set ${ps[0]} --orchestrator ${to}`
}

// Whose work a task in no project is (Todos.noProjectWork), from the latest sessions of the name of
// the session that added it (`adder`; null when that was no orchestrator nor helper) and of the name
// nod hand last handed it to (`handed`: undefined when it never was, null when handed back to the
// orchestrator), and the orchestrator written for it (`kept`: by nod hand, or as a helper left it):
// that orchestrator's, else the one the adder is or helps; and as its helper the one handed it
// while that helps the orchestrator still, else the adder when it is that helper, else none. Null
// for work of no orchestrator, so no session hears of it (Todos.listener).
export function workOf(
  adder: Seat | null,
  handed: Seat | null | undefined,
  kept: string | null = null,
): Work | null {
  const orchestrator =
    kept ??
    (adder?.role === 'orchestrator'
      ? adder.name
      : adder?.role === 'helper' && typeof adder.helps === 'string'
        ? adder.helps
        : null)
  if (orchestrator === null) return null
  const helper = handed === undefined ? adder : handed
  const helps = helper?.role === 'helper' && helper.helps === orchestrator
  return { orchestrator, helper: helps ? helper.name : null }
}

// A project session's name: the project's title, or `p<n>` and the start of it when that is long.
export function sessionTitle(p: Project): string {
  const name = p.title.length <= SESSION_NAME_CHARS ? p.title : `p${p.id} ${p.title}`
  return oneLine(name, SESSION_NAME_CHARS).trim()
}

// What `claude --name` gets for a helper, which other sessions see it by (ListAgents): the
// project's session name, or the orchestrator's name, cut short so the helper's name after it stays
// whole.
export function helperTitle(of: Project | string, name: string): string {
  const room = Math.max(SESSION_NAME_CHARS - name.length - 3, 1)
  const head = typeof of === 'string' ? of : sessionTitle(of)
  return `${oneLine(head, room).trim()} · ${name}`
}

// Whether a session is on, as far as nod can tell: it said where it takes messages, and that socket
// is there.
export const takesMessages = <S extends Hearer>(session: S | null): session is S =>
  session !== null && session.socket !== null && existsSync(session.socket)

// A project title that reads as a ref (`p3`) or a number could not be found by its title.
function projectTitle(title: string): void {
  filled('title', title)
  if (/^p?\d+$/.test(title)) throw new Error(`a project title cannot look like p<n>: ${title}`)
}

// value as one of allowed, which narrows its type; anything else is refused.
export function oneOf<T extends string>(what: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((a) => a === value)
  if (found === undefined) throw new Error(`a ${what} is one of ${allowed.join(', ')}`)
  return found
}

// A field or option given as an empty string clears it; one not given leaves it alone.
export const cleared = (v: string | undefined): string | null | undefined => (v === '' ? null : v)

// The notes with line added below what they hold.
export const withLine = (notes: string | null, line: string): string =>
  [notes, line].filter((x) => x !== null).join('\n')

// Each field the edit sets to a value other than the current one, as [before, after]. Unset
// (undefined) fields are left out; a field set to null is a change when it was not null.
function diff(before: Record<string, unknown>, edit: Record<string, unknown>): Change['change'] {
  return Object.fromEntries(
    Object.entries(edit)
      .filter(([k, v]) => v !== undefined && v !== (before[k] ?? null))
      .map(([k, v]) => [k, [before[k] ?? null, v]]),
  )
}
