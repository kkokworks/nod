// What the pages show, read from the ledger, and the messages they send to workers. Server only:
// the routes reach it through server functions, so the ledger and tmux never ship to the browser.
import { AUTOCOMPACT_PCT, compactOn } from '../../src/env'
import { takesMessages } from '../../src/inbox'
import {
  type Attempt,
  type Decision,
  Ledger,
  nodHome,
  type Retro,
  type Rule,
  type Stats,
  type Task,
} from '../../src/ledger'
import { sessionName } from '../../src/place'
import { runLine } from '../../src/runs'
import { running, type SessionStand, sessionStand } from '../../src/screens'
import { Tmux } from '../../src/tmux'
import {
  type Found,
  firstLineOf,
  type Project,
  type Session,
  type Todo,
  Todos,
} from '../../src/todos'
import { reopenCommand, taskNote, taskStatus } from '../../src/view'
import { answer, tell } from '../../src/worker'
import { BUILD } from './build'

export const home = nodHome()
// One connection for the server's life, shared with the todo pages (todos.server.ts); WAL lets nod
// write while this reads.
export const ledger = new Ledger(home)
const terminals = Tmux.of(home)
// Changes made here record this actor. The server may run inside a Claude session, where the
// environment would make them claude's.
export const ACTOR = 'human:ui'

export type TaskRow = {
  id: number
  status: string
  // What the task is: its todo's title, else the brief's first line. The note is how it went last.
  title: string
  note: string
  issue: string | null
  todoId: number | null
  retroId: number | null
  projectId: number | null
}

// Where a task sits in the person's lists: the todo it does and that todo's project.
export type Place = { todo: Todo | null; project: Project | null }

export type OpenDecision = Decision & {
  brief: string
  issue: string | null
  todoId: number | null
  retroId: number | null
}

// The start of a list that only grows, and how long the whole list is.
export type Shown<T> = { items: T[]; total: number }

// The sidebar's collected tasks; the rest are on the Done page.
const SIDE_COLLECTED = 20

// A session nod open opened for a project: its own (named p<n>, as nod peek takes it) or a helper,
// standing as nod project shows it (sessionStand); `none` for a project with no session of its own.
export type SessionLine = {
  kind: 'project' | 'helper'
  name: string
  turn: SessionStand['turn'] | 'none'
  screen: string | null
}

export type Overview = {
  decisions: OpenDecision[]
  // Tasks by the project of the todo they do, with the project's sessions. What needs the person
  // comes first, in a group and between groups; the tasks in no project come after the others with
  // tasks. A project with no task here is in only while a session of it runs, after every group
  // with tasks, for the sidebar (the home page leaves it out).
  groups: { project: Project | null; tasks: TaskRow[]; sessions: SessionLine[] }[]
  // What gc collected, which `nod ls` lists only with --all.
  collected: Shown<TaskRow>
  stats: Stats
  // For the sidebar's link to the todos.
  inbox: number
  // The server's build (build.ts), for a page from another to load itself again.
  build: string
}

export type Detail = {
  task: Task
  status: string
  links: string[]
  after: { id: number; status: string }[]
  // Each turn with its report. The prompt is left out, as in `nod show`.
  attempts: Omit<Attempt, 'prompt'>[]
  // The commands nod ran for its worker, under the turn that asked.
  runs: { id: number; attemptId: number; line: string; output: string | null }[]
  decisions: Decision[]
  place: Place
  // With the rule it added, on or off now.
  retro: (Retro & { rules: Rule[] }) | null
  // The worker's terminal right now, while its session is alive.
  screen: string | null
  // The project session whose task it is now (Todos.rootPlace), with the command that goes back
  // into it, and the session that added the task when that was another; null when it is no
  // session nod open opened.
  root: { project: Project; command: string; addedFrom: string | null } | null
}

export function overview(): Overview {
  const todos = new Todos(ledger)
  const tasks = ledger.list()
  const live = terminals.sessions()
  const rows = tasks.filter((t) => t.collectedAt === null).map((t) => row(todos, t, live))
  const grouped = Map.groupBy(rows, (t) => t.projectId)
  // Only those with a session that runs are looked at, not every project, nor each whose crashed
  // Claude Code left its socket (docs/design.md, 「웹 화면 왼쪽 목록의 세션」).
  for (const s of todos.socketSessions().filter(running)) {
    if (!grouped.has(s.projectId)) grouped.set(s.projectId, [])
  }
  // Math.min of no task is Infinity: a group of sessions alone goes after those with tasks, and two
  // of them (NaN) by their projects.
  const first = (g: { tasks: TaskRow[] }) => Math.min(...g.tasks.map(rank))
  return {
    decisions: ledger.openDecisions().map((d) => {
      const t = ledger.get(d.taskId)
      return { ...d, brief: t.brief, issue: t.issue, todoId: t.todoId, retroId: t.retroId }
    }),
    groups: [...grouped]
      .map(([id, ts]) => ({
        project: id === null ? null : todos.project(id),
        tasks: ts.sort((a, b) => rank(a) - rank(b)),
        sessions: id === null ? [] : sessionLines(todos, id),
      }))
      .filter((g) => g.tasks.length > 0 || g.sessions.some((s) => s.turn.startsWith('on')))
      .sort(
        (a, b) =>
          first(a) - first(b) ||
          Number(a.project === null) - Number(b.project === null) ||
          (a.project?.id ?? 0) - (b.project?.id ?? 0),
      ),
    collected: latestCollected(todos, tasks, SIDE_COLLECTED, live),
    stats: ledger.stats(),
    inbox: todos.list({
      statuses: ['inbox'],
      projectId: null,
      hideSomedayProjects: false,
      day: null,
    }).length,
    build: BUILD,
  }
}

// The project's own session first, then its helpers by name: on the Projects page, and in the
// sidebar under the project.
export function sessionLines(todos: Todos, projectId: number): SessionLine[] {
  const own = todos.latestSession(projectId)
  const project: SessionLine = {
    kind: 'project',
    name: `p${projectId}`,
    ...(own === null ? { turn: 'none', screen: null } : sessionStand(own)),
  }
  const helpers = todos
    .helperSessions(projectId)
    .map((s): SessionLine => ({ kind: 'helper', name: s.name, ...sessionStand(s) }))
  return [project, ...helpers]
}

// The sidebar's search, as `nod search` finds.
export const find = (ref: string): Found[] =>
  new Todos(ledger).find(ref, (t) => taskStatus(t, terminals.sessions()))

export const collected = (limit: number): Shown<TaskRow> =>
  latestCollected(new Todos(ledger), ledger.list(), limit, terminals.sessions())

// The latest collected first; a row is made only for those shown. `live`: the sessions there are.
function latestCollected(
  todos: Todos,
  tasks: Task[],
  limit: number,
  live: ReadonlySet<string>,
): Shown<TaskRow> {
  const all = tasks
    .filter((t) => t.collectedAt !== null)
    .sort((a, b) => (b.collectedAt ?? '').localeCompare(a.collectedAt ?? '') || b.id - a.id)
  return { items: all.slice(0, limit).map((t) => row(todos, t, live)), total: all.length }
}

// null for a number no task has, as an old link may name: the page says it is not there.
export function detail(id: number): Detail | null {
  const { task } = ledger.numbered(id)
  if (task === null) return null
  const attempts = ledger.attempts(id)
  const name = sessionName(id)
  const live = terminals.sessions()
  const todos = new Todos(ledger)
  const root = todos.rootPlace(task)
  const added = task.rootSession === root?.session.sessionKey ? null : task.rootSession
  return {
    task,
    status: taskStatus(task, live),
    links: ledger.links(id),
    after: ledger.after(id).map((a) => ({ id: a.id, status: a.status })),
    attempts: attempts.map(({ prompt: _, ...a }) => a),
    runs: ledger.runs(id).map((r) => ({
      id: r.id,
      attemptId: r.attemptId,
      line: runLine(r),
      output: r.output,
    })),
    decisions: ledger.decisions(id),
    place: place(todos, task),
    retro: task.retroId === null ? null : retroOf(task.retroId),
    screen: live.has(name) ? terminals.screen(name).trimEnd() : null,
    root:
      root === null
        ? null
        : { project: root.project, command: reopenCommand(root), addedFrom: added },
  }
}

function retroOf(id: number): Detail['retro'] {
  return { ...ledger.retro(id), rules: ledger.rules().filter((r) => r.retroId === id) }
}

// A rule on the Settings page, with the task its retrospective ran in; null for one the person
// wrote.
export type RuleRow = Rule & { retroTaskId: number | null }

// Every rule, on or off.
export function rules(): RuleRow[] {
  const retroTask = new Map(ledger.list().map((t) => [t.retroId, t.id]))
  return ledger.rules().map((r) => ({
    ...r,
    retroTaskId: r.retroId === null ? null : (retroTask.get(r.retroId) ?? null),
  }))
}

// Whether the Claude Code nod starts compacts early (`nod compact`), and at what percent.
export const compact = (): { on: boolean; pct: string } => ({
  on: compactOn(home),
  pct: AUTOCOMPACT_PCT,
})

// A name on its role's Settings page, by the session that stands for it. `projects`: those in its
// charge, for an orchestrator.
export type SessionRow = Pick<Session, 'name' | 'cwd' | 'createdAt'> & {
  on: boolean
  projects?: Pick<Project, 'id' | 'title' | 'status'>[]
}

const sessionRow = (s: Session): SessionRow => ({
  name: s.name,
  cwd: s.cwd,
  createdAt: s.createdAt,
  on: takesMessages(s),
})

export function orchestrators(): SessionRow[] {
  const todos = new Todos(ledger)
  return todos.namedSessions('orchestrator').map((s) => ({
    ...sessionRow(s),
    projects: todos
      .projectsInCharge(s.name)
      .map(({ id, title, status }) => ({ id, title, status })),
  }))
}

export const relays = (): SessionRow[] => new Todos(ledger).namedSessions('relay').map(sessionRow)

export type Message = { taskId: number; decisionId: number | null; text: string }

// What `nod tell` and `nod <decision> <answer>` do. While a decision is open the worker waits on
// it, so a message answers it; a tell then could land on a permission dialog, where Enter means
// yes.
export async function send(m: Message): Promise<void> {
  // A message reaches a worker in auto mode, so another site open in the same browser must not
  // send one. TanStack Start already refuses that: with no src/start.ts it puts its CSRF middleware
  // (Sec-Fetch-Site, else Origin, must be this page) in front of every server function. A
  // src/start.ts must keep createCsrfMiddleware in its requestMiddleware.
  const task = ledger.get(m.taskId)
  const open = ledger.decisions(task.id).find((d) => d.answer === null)
  if (m.decisionId === null) {
    if (open !== undefined) throw new Error(`answer decision d${open.id} first`)
    // A person's: what it goes on past, should a question open meanwhile, is their answer.
    await tell(ledger, home, terminals, task.id, m.text, null)
    return
  }
  if (open?.id !== m.decisionId)
    throw new Error(`decision d${m.decisionId} is not open on n${task.id}`)
  await answer(ledger, home, terminals, m.decisionId, m.text, ACTOR)
}

// Decisions first, then tasks that went wrong, then those at work.
const RANK: Record<string, number> = {
  needs_decision: 0,
  error: 1,
  'session ended': 1,
  running: 2,
  queued: 3,
  succeeded: 4,
}
const rank = (t: TaskRow): number => RANK[t.status] ?? 5

// A retrospective does no todo of its own; it sits in the project of the task it looks back on.
function place(todos: Todos, t: Task): Place {
  const todo = t.todoId === null ? null : todos.get(t.todoId)
  const projectId = todo === null ? todos.projectOf(t) : todo.projectId
  return { todo, project: projectId === null ? null : todos.project(projectId) }
}

function row(todos: Todos, t: Task, live: ReadonlySet<string>): TaskRow {
  const { todo, project } = place(todos, t)
  return {
    id: t.id,
    status: taskStatus(t, live),
    title: todo?.title ?? firstLineOf(t.brief),
    note: taskNote(ledger, t),
    issue: t.issue,
    todoId: todo?.id ?? null,
    retroId: t.retroId,
    projectId: project?.id ?? null,
  }
}
