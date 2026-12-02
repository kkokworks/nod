// The todo pages' data, and the changes a person makes there. Server only, like nod.server.ts, and
// through the same ledger.
import { type CalendarEvent, readEvents } from '../../src/calendar'
import { localDay, REPEATS } from '../../src/days'
import { message } from '../../src/proc'
import { cannotSend, peekSession, sendSession } from '../../src/screens'
import {
  cleared,
  oneOf,
  PROJECT_STATUSES,
  type Project,
  TODO_STATUSES,
  type Todo,
  type TodoEdit,
  type TodoLink,
  type TodoStatus,
  Todos,
  type TodoTask,
  withLine,
} from '../../src/todos'
import type { Trust } from '../../src/trust'
import { changeText } from '../../src/view'
import type { DoneShown, RawEdit, RawProjectEdit, SessionMessage, SessionRef } from './input'
import {
  ACTOR,
  collected,
  home,
  ledger,
  type SessionLine,
  type Shown,
  sessionLines,
  type TaskRow,
} from './nod.server'

// Reading the calendar launches an app, and the pages reload every few seconds.
const CALENDAR_TTL_MS = 5 * 60_000
// Today's focus holds this many: few enough that picking means choosing (Mindwtr's default is 3).
const FOCUS_LIMIT = 6

const todos = new Todos(ledger)

// A todo with what its row shows: its project's title, and whom it waits on.
export type TodoItem = Todo & { project: string | null; waitingFor: string | null }

export type Lists = {
  // The server's day, so the page marks today's focus as the ledger counts it.
  today: string
  inbox: TodoItem[]
  waiting: TodoItem[]
  someday: TodoItem[]
}

export type DonePage = {
  today: string
  done: Shown<TodoItem>
  dropped: Shown<TodoItem>
  // The tasks gc collected, which the sidebar shows only the latest of.
  collected: Shown<TaskRow>
}

export type TodoPage = {
  today: string
  todo: TodoItem
  links: TodoLink[]
  tasks: TodoTask[]
  // As `nod todo <todo>` prints them.
  changes: { actor: string; at: string; text: string }[]
  projects: Project[]
}

export type EventsRead =
  | { kind: 'events'; events: CalendarEvent[] }
  | { kind: 'none' }
  | { kind: 'error'; error: string }

// Mindwtr's Focus screen, which is also the day's first screen: the calendar and what keeps the
// lists from being trusted (`nod today`, `nod todo check`) sit above the todos.
export type FocusPage = {
  today: string
  limit: number
  events: EventsRead
  trust: Trust
  focus: TodoItem[]
  // Overdue, scheduled for today or due today, and not in the focus.
  day: TodoItem[]
  // The other next actions, those focused on an earlier day first: to pick again or let go.
  next: TodoItem[]
  // Next actions that start after today, the soonest first.
  upcoming: TodoItem[]
}

export type ProjectsPage = {
  today: string
  projects: (Project & {
    next: number
    waiting: number
    todos: TodoItem[]
    sessions: SessionLine[]
  })[]
}

// What a session's terminal shows now, or why nod cannot read it, in nod peek's words.
export type ScreenRead = { screen: string } | { error: string }

// Whether what the person typed went into a session's terminal, or why not (sendSession).
export type Sent = { sent: true } | { error: string }

// A project's session or helper on a page of its own: its project, how it stands as Projects lists
// it, and why its page cannot type into it when its screen plugin has no send commands (null else:
// reading its screen says what else keeps it from it).
export type SessionPage = { project: Project; line: SessionLine; typing: string | null }

const item = (t: Todo): TodoItem => ({
  ...t,
  project: t.projectId === null ? null : todos.project(t.projectId).title,
  waitingFor: t.status === 'waiting' ? todos.waitingFor(t) : null,
})

// As `nod todo` lists them: todos that start later and those of someday projects stay out.
export function lists(): Lists {
  const day = localDay(new Date())
  const of = (status: TodoStatus): TodoItem[] =>
    todos.list({ statuses: [status], projectId: null, hideSomedayProjects: true, day }).map(item)
  return {
    today: day,
    inbox: of('inbox'),
    waiting: of('waiting'),
    someday: of('someday'),
  }
}

// What was finished or dropped, the latest first, so a todo closed by mistake can be found and
// moved back; and the tasks collected. `shown` says how many of each the page asked for.
// ponytail: the page asks for more a hundred at a time; a search of older ones when that is outgrown.
export function donePage(shown: DoneShown): DonePage {
  const of = (status: 'done' | 'dropped'): Shown<TodoItem> => {
    const all = todos
      .list({ statuses: [status], projectId: null, hideSomedayProjects: false, day: null })
      .sort((a, b) => b.statusAt.localeCompare(a.statusAt))
    return { items: all.slice(0, shown[status]).map(item), total: all.length }
  }
  return {
    today: localDay(new Date()),
    done: of('done'),
    dropped: of('dropped'),
    collected: collected(shown.collected),
  }
}

// null for a number no todo has, as an old link may name: the page says it is not there.
export function todoPage(id: number): TodoPage | null {
  if (todos.find(`t${id}`).length === 0) return null
  return {
    today: localDay(new Date()),
    todo: item(todos.get(id)),
    links: todos.links(id),
    tasks: todos.tasks(id),
    changes: todos.changes(id).map((c) => ({ actor: c.actor, at: c.at, text: changeText(c) })),
    projects: todos.projects(['active', 'someday']),
  }
}

// One read per day at a time, kept for a while; a failed read is kept too, so the page says why.
const calendar = new Map<string, { at: number; read: Promise<EventsRead> }>()

function events(day: string): Promise<EventsRead> {
  const hit = calendar.get(day)
  if (hit !== undefined && Date.now() - hit.at < CALENDAR_TTL_MS) return hit.read
  const read = readEvents(home, day, 1).then(
    (events): EventsRead => (events === null ? { kind: 'none' } : { kind: 'events', events }),
    (error: unknown): EventsRead => ({ kind: 'error', error: message(error) }),
  )
  calendar.set(day, { at: Date.now(), read })
  return read
}

export async function focusPage(): Promise<FocusPage> {
  const today = localDay(new Date())
  const d = todos.day(today)
  // The day's groups do not overlap, and a focused todo that is also due today sits under due.
  const ofDay = [...d.overdue, ...d.scheduled, ...d.due, ...d.focus]
  const shown = new Set(ofDay.map((t) => t.id))
  const of = (status: TodoStatus, day: string | null): Todo[] =>
    todos.list({ statuses: [status], projectId: null, hideSomedayProjects: true, day })
  const earlier = (t: Todo): number => (t.focus !== null && t.focus < today ? 0 : 1)
  return {
    today,
    limit: FOCUS_LIMIT,
    events: await events(today),
    trust: todos.trust(today),
    focus: ofDay.filter((t) => t.focus === today).map(item),
    day: ofDay.filter((t) => t.focus !== today).map(item),
    next: of('next', today)
      .filter((t) => !shown.has(t.id))
      .sort((a, b) => earlier(a) - earlier(b))
      .map(item),
    upcoming: of('next', null)
      .filter((t) => t.start !== null && t.start > today)
      .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
      .map(item),
  }
}

export function projectsPage(): ProjectsPage {
  return {
    today: localDay(new Date()),
    // Finished ones too, which the page shows only when a link picks one (the search box).
    // ponytail: every finished project on each 5-second reload (~8ms and 84KB at 490), with its
    // sessions (a few queries each, and a transcript read for one that runs); send only the picked
    // one if that grows.
    projects: todos.projects([...PROJECT_STATUSES]).map((p) => ({
      ...p,
      todos: todos
        .list({
          statuses: ['inbox', 'next', 'waiting'],
          projectId: p.id,
          hideSomedayProjects: false,
          day: null,
        })
        .map(item),
      sessions: sessionLines(todos, p.id),
    })),
  }
}

// The line sessionLines gives the project's own session, or its helper of that name; null when there
// is no such project, or no such helper of it.
export function sessionPage({ project, helper }: SessionRef): SessionPage | null {
  if (todos.find(`p${project}`).length === 0) return null
  const line = sessionLines(todos, project).find((s) =>
    helper === null ? s.kind === 'project' : s.kind === 'helper' && s.name === helper,
  )
  if (line === undefined) return null
  const typing = line.screen === null ? null : cannotSend(home, line.screen)
  return { project: todos.project(project), line, typing }
}

// `nod peek p<n>` or `nod peek <helper>` of the project, which runs the screen plugin's command in
// a process of its own, without holding the server up meanwhile (readScreen).
export async function sessionScreen({ project, helper }: SessionRef): Promise<ScreenRead> {
  try {
    return { screen: (await peekSession(home, todos, project, helper)).trimEnd() }
  } catch (error) {
    return { error: message(error) }
  }
}

// What the person typed on the session's page, typed into its terminal (sendSession), with
// sessionScreen's wait.
export async function sessionSend({ project, helper, text }: SessionMessage): Promise<Sent> {
  try {
    await sendSession(home, todos, project, helper, text)
    return { sent: true }
  } catch (error) {
    return { error: message(error) }
  }
}

export const capture = (title: string): number =>
  todos.capture({ title, notes: null, source: 'ui', sourceKey: null, url: null }, ACTOR).todo.id

export function editTodo(id: number, raw: RawEdit, from?: string): void {
  // A line added below the notes leaves what was there alone, as `nod todo set --add-note`.
  const added = raw.addNote?.trim() ?? ''
  if (added !== '' && raw.notes !== undefined) throw new Error('replace the notes or add a line')
  const edit: TodoEdit = {
    title: raw.title,
    notes: added === '' ? cleared(raw.notes) : withLine(todos.get(id).notes, added),
    status: raw.status === undefined ? undefined : oneOf('todo status', raw.status, TODO_STATUSES),
    projectId: raw.projectId,
    waitingOn: cleared(raw.waitingOn),
    due: cleared(raw.due),
    scheduled: cleared(raw.scheduled),
    start: cleared(raw.start),
    repeat:
      raw.repeat === undefined
        ? undefined
        : raw.repeat === ''
          ? null
          : oneOf('repeat', raw.repeat, REPEATS),
    focus: cleared(raw.focus),
  }
  const was = from === undefined ? undefined : oneOf('todo status', from, TODO_STATUSES)
  todos.set(id, edit, ACTOR, [], was)
}

export const addProject = (title: string, outcome: string): number =>
  todos.addProject({ title, outcome: outcome.trim() === '' ? null : outcome }, ACTOR).id

export function editProject(id: number, raw: RawProjectEdit): void {
  const status =
    raw.status === undefined ? undefined : oneOf('project status', raw.status, PROJECT_STATUSES)
  todos.setProject(id, { title: raw.title, outcome: cleared(raw.outcome), status }, ACTOR)
}
