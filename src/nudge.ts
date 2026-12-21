import { dayOf, localDay, localTime } from './days'
import { lands } from './done'
import { landed, ownCommits } from './gc'
import type { Ledger, Nudged, NudgeKind, Task } from './ledger'
import { forWhom, Outbox, type OutboxItem } from './outbox'
import { branchOf } from './place'
import { message, readAtOnce } from './proc'
import { type Change, SELF, type Todo, Todos } from './todos'
import { clean, oneLine } from './view'

// What nod tells of again by itself, from the tick, so what the person set for today or left
// waiting does not go by unseen: the todos due by today that nobody touched, at the start of the day
// to the session that can take each on and at its end to the orchestrator for the person; a
// succeeded task whose result went nowhere (unsentKind), to the session that hears of the task; a
// message the outbox has held unsent, to the orchestrator. (A decision only a person answers that a
// session answered goes to the orchestrator as it happens: noticeAgentAnswer in decisions.ts.) nod
// only tells: the session it tells delegates, asks, links or drops. What decides is pure here; nudge
// does the reading and the telling, through the notices (sendNotices in inbox.ts).

// The day as the person works it, local time: from DAY_START nod tells of the todos due by today that
// nobody touched today, and from DAY_END of those still untouched once more, for the person.
export const DAY_START = '09:00'
export const DAY_END = '17:00'
// When nod tells of what waits on a session: a succeeded task whose result went nowhere, first
// UNSENT_FIRST_MS after it succeeded; a message in the outbox, first OUTBOX_FIRST_MS after it was
// added; then each again every AGAIN_MS, at most AGAIN_PER_DAY times a day.
export const UNSENT_FIRST_MS = 10 * 60_000
export const OUTBOX_FIRST_MS = 30 * 60_000
export const AGAIN_MS = 30 * 60_000
export const AGAIN_PER_DAY = 3
// What a change to a todo has to touch for it to count as taken on today.
const TOUCHES = ['status', 'notes', 'due']
// A task of the todo in one of these is going on it.
const GOING: Task['status'][] = ['queued', 'running', 'needs_decision']

export type Slot = 'morning' | 'evening'

// Where `now` is in the person's day: the morning from DAY_START, the evening from DAY_END, and null
// before the day starts.
export function slotOf(now: Date): Slot | null {
  const time = localTime(now).slice(11)
  return time >= DAY_END ? 'evening' : time >= DAY_START ? 'morning' : null
}

// Where the local day of `now` starts, as an ISO time, as the ledger keeps times.
export const dayStart = (now: Date): string =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()

// Whether a todo was taken on today: a task of it is going (`tasks`, its tasks' statuses), or a
// change today (`changes`, of each change the fields it set) set its status, notes or due date.
export const touched = (tasks: Task['status'][], changes: string[][]): boolean =>
  tasks.some((s) => GOING.includes(s)) || changes.some((c) => c.some((f) => TOUCHES.includes(f)))

// Whether nod tells of a todo now: a next action or a waiting todo, due by `today`, not taken on
// today, and not told of yet in this slot of the day.
export const dueUntold = (t: Todo, today: string, isTouched: boolean, told: boolean): boolean =>
  (t.status === 'next' || t.status === 'waiting') &&
  t.due !== null &&
  dayOf(t.due) <= today &&
  !isTouched &&
  !told

// Who hears of a todo due by today: in the morning a next action in a project that has a session goes
// to that session, which can delegate it; any other, and all in the evening, to `orchestrator`, the
// one in charge of its project or else the one opened last; none when there is no orchestrator.
export type Target = { project: number } | { orchestrator: string }
export function dueTarget(
  t: Pick<Todo, 'status' | 'projectId'>,
  slot: Slot,
  hasSession: boolean,
  orchestrator: string | null,
): Target | null {
  if (slot === 'morning' && t.status === 'next' && t.projectId !== null && hasSession) {
    return { project: t.projectId }
  }
  return orchestrator === null ? null : { orchestrator }
}

// Whether what has waited since `since` (an ISO time) has waited `ms` by `now`.
export const waitedLong = (since: string, now: Date, ms: number): boolean =>
  now.getTime() - Date.parse(since) >= ms

// Whether to tell of what has waited since `since`, told of at `told` today (ISO times), at `now`:
// once it has waited `first`, then every AGAIN_MS, at most AGAIN_PER_DAY times a day.
export const tellAgain = (since: string, told: string[], now: Date, first: number): boolean =>
  waitedLong(since, now, first) &&
  told.length < AGAIN_PER_DAY &&
  told.every((t) => waitedLong(t, now, AGAIN_MS))

// How a succeeded task's result went nowhere: its commits are on no remote (`unpushed`); its branch
// is on a remote, but nod has no link to where it went, its pull request (`unlinked`); or it is a
// report, of no repo or with no commits of its own, that nobody marked as told (`untold`).
export type Unsent = 'unpushed' | 'unlinked' | 'untold'
export const UNSENT: Unsent[] = ['unpushed', 'unlinked', 'untold']

// What says whether a succeeded task's result went somewhere, as the ledger and git have it.
export type SentState = {
  status: Task['status']
  collected: boolean
  // A retrospective's: its result is the rule it proposes, which is a decision.
  retro: boolean
  // A link on the task: where its result went (a pull request, a posted review).
  linked: boolean
  // nod lands it (lands in done.ts), merged it, or its landing was stopped; or the default branch
  // has its tip already.
  landing: boolean
  // A task comes after it, not cancelled, which its work goes on in.
  followed: boolean
  // Someone but nod and its workers changed the task's todo since the task ended (dealtWith): its
  // session took it on, told the person or noted why it waits.
  dealt: boolean
  // Its branch's own commits (ownCommits in gc.ts): `none`, `unpushed`, `pushed`; `gone` once the
  // repo or the branch is; `no repo` for a task of none.
  commits: 'none' | 'unpushed' | 'pushed' | 'gone' | 'no repo'
}

// How a task's result went nowhere, or null where it went somewhere, or someone took it on. A
// branch on a remote waits for its link however its todo stands: nod follows a pull request it has
// a link to (its reviews and CI, gc once merged), and `nod link` is all it takes.
export function unsentKind(s: SentState): Unsent | null {
  if (s.status !== 'succeeded' || s.collected || s.retro || s.linked || s.landing || s.followed) {
    return null
  }
  if (s.commits === 'pushed') return 'unlinked'
  if (s.dealt || s.commits === 'gone') return null
  return s.commits === 'unpushed' ? 'unpushed' : 'untold'
}

// Whether a todo's changes (`changes`) show someone took on its task's result after `since`, the
// task's end: a change by anyone but nod itself (SELF, which moves a todo with its task) and the
// workers. One in the same millisecond is the delegation's, made as the task was added.
export const dealtWith = (changes: Pick<Change, 'actor' | 'at'>[], since: string): boolean =>
  changes.some((c) => c.at > since && c.actor !== SELF && !c.actor.startsWith('worker:'))

// A todo as a nudge lists it: its number, title, status, due date, project and whom it waits on.
export type DueRow = { todo: Todo; project: string | null; waitingOn: string | null }

const dueLine = ({ todo: t, project, waitingOn }: DueRow, today: string): string =>
  [
    `t${t.id} ${oneLine(t.title, 80)}`,
    t.status,
    `due ${t.due}${dayOf(t.due ?? today) < today ? ' (overdue)' : ''}`,
    project,
    waitingOn === null ? null : `waiting on ${waitingOn}`,
  ]
    .filter((x) => x !== null)
    .join(' · ')

// What a session hears of the todos due by today: a project's session in the morning delegates them
// or leaves why not; an orchestrator in the morning sees to them; in the evening it raises them with
// the person.
export function dueText(rows: DueRow[], slot: Slot, to: Target, now: Date): string {
  const today = localDay(now)
  const head =
    slot === 'evening'
      ? `still untouched at ${localTime(now)}: todos due by today that nobody took on today`
      : `due by today and untouched as of ${localTime(now)}: todos nobody took on today`
  const next =
    slot === 'evening'
      ? 'raise these with the person now, as the day ends with them untouched'
      : 'project' in to
        ? 'delegate each you can with nod add --todo t<n>; for one you cannot, leave why with nod todo set t<n> --add-note <why>'
        : "see to each: a next action goes to its project's session or nod add --todo t<n>, a waiting one to whom it waits on or the person; leave why one waits with nod todo set t<n> --add-note <why>"
  return [head, ...rows.map((r) => dueLine(r, today)), `next: ${next}`].join('\n')
}

// What the session that hears of a task hears once its result has waited, by how it went nowhere
// (`kind`): `pushed`, the remote branches holding it; `todo`, the todo it does, where a note marks
// what the person was told.
export function unsentText(
  task: Pick<Task, 'id' | 'brief' | 'finishedAt'>,
  kind: Unsent,
  pushed: string[],
  todo: number | null,
): string {
  const n = `n${task.id}`
  const noted =
    todo === null
      ? `nod link ${n} <where it went>`
      : `nod todo set t${todo} --add-note '<what the person was told, or why it waits>'`
  const [what, next] = {
    unpushed: [
      'its commits are on no remote and it has no link',
      `nod show ${n}, then push it, open its pull request and nod link ${n} <url>; or tell the person why it waits and say so with ${noted}`,
    ],
    unlinked: [
      `its branch is on ${pushed.join(', ')}, but nod has no link to its pull request`,
      `nod link ${n} <its pull request url, or wherever it went>, so nod follows its reviews, CI and merge`,
    ],
    untold: [
      'a report nobody has marked as told to the person',
      `nod show ${n}, tell the person what it found, then mark it told with ${noted}`,
    ],
  }[kind]
  const when = task.finishedAt === null ? '' : ` ${localTime(new Date(task.finishedAt))}`
  return [`${n} ${oneLine(task.brief, 80)}: succeeded${when}; ${what}`, `next: ${next}`].join('\n')
}

// How long something has waited, in minutes or hours.
export function age(since: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(since)) / 60_000)
  return minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`
}

// What the orchestrator hears of the messages the outbox has held unsent.
export function outboxText(items: OutboxItem[], now: Date): string {
  return [
    `in the outbox, added and not sent, as of ${localTime(now)}:`,
    ...items.map(
      (i) =>
        `o${i.id} ${clean(oneLine(i.place, 60))} · ${forWhom(i)} · ${clean(oneLine(i.purpose, 80))} · ${age(i.createdAt, now)}`,
    ),
    'next: nod outbox shows them whole; send each without asking the person (nod outbox sent), then tell the person of each in a line; one that holds a secret or personal data goes back to the session that put it in (nod outbox drop, then nod tell)',
  ].join('\n')
}

// A notice to a target, as addNudge takes it.
const toFields = (to: Target) =>
  'project' in to
    ? { taskId: null, projectId: to.project, helper: null }
    : { taskId: null, projectId: null, helper: to.orchestrator }

// The tick's part: reads the ledger as of `now`, and records a notice for each session to tell, with
// what it tells of, which sendNotices sends after. Nothing before DAY_START: what waits overnight
// is told of in the day, when someone may act on it, rather than spending the day's tellings at
// night. Git is read first, and only of the tasks due a telling; the rest is read and recorded in
// one transaction, so a tick and a nod tick at once do not both tell of the same.
export async function nudge(ledger: Ledger, now: Date): Promise<void> {
  const slot = slotOf(now)
  if (slot === null) return
  const told = ledger.nudgedSince(dayStart(now))
  const unsent = await unsentTasks(ledger, (t) => tellsUnsent(t, toldAt(told, 'unsent', t.id), now))
  ledger.db.transaction(() => nudgeIn(ledger, now, slot, unsent)).immediate()
}

const toldAt = (told: Nudged[], kind: NudgeKind, ref: number): string[] =>
  told.filter((n) => n.kind === kind && n.ref === ref).map((n) => n.at)

const tellsUnsent = (t: Task, told: string[], now: Date): boolean =>
  t.finishedAt !== null && tellAgain(t.finishedAt, told, now, UNSENT_FIRST_MS)

function nudgeIn(ledger: Ledger, now: Date, slot: Slot, unsent: UnsentTask[]): void {
  const todos = new Todos(ledger)
  const today = localDay(now)
  const since = dayStart(now)
  const told = ledger.nudgedSince(since)
  // What a notice still waits to tell, as its session is off, is not told of again meanwhile: it
  // would come all at once as the session opens.
  const unsentKeys = new Set(ledger.nudgesUnsent().map((n) => `${n.kind}:${n.ref}`))
  const waits = (kind: NudgeKind, ref: number): boolean => unsentKeys.has(`${kind}:${ref}`)
  const at = now.toISOString()
  const changes = todos.changesSince(since)
  const groups = new Map<string, { to: Target; rows: DueRow[] }>()
  for (const t of todos.openDue(today)) {
    const tasks = ledger.tasksOf(t.id).map((task) => task.status)
    const isTouched = touched(tasks, changes.get(t.id) ?? [])
    if (!dueUntold(t, today, isTouched, toldAt(told, slot, t.id).length > 0)) continue
    if (waits(slot, t.id)) continue
    const hasSession = t.projectId !== null && todos.latestSession(t.projectId) !== null
    const to = dueTarget(t, slot, hasSession, todos.orchestratorFor(t.projectId))
    if (to === null) continue
    const project = t.projectId === null ? null : todos.project(t.projectId)
    const row = {
      todo: t,
      project: project === null ? null : `p${project.id} ${project.title}`,
      waitingOn: t.status === 'waiting' ? todos.waitingFor(t) : null,
    }
    const key = JSON.stringify(to)
    groups.set(key, { to, rows: [...(groups.get(key)?.rows ?? []), row] })
  }
  for (const { to, rows } of groups.values()) {
    const refs = rows.map((r) => ({ kind: slot, ref: r.todo.id }))
    ledger.addNudge({ ...toFields(to), note: dueText(rows, slot, to, now) }, refs, at)
  }
  // Each again as the ledger stands in this transaction: since git was read, another tick may have
  // told of it, or it was linked, collected or sent on.
  for (const { task, kind, pushed } of unsent) {
    if (!tellsUnsent(task, toldAt(told, 'unsent', task.id), now) || waits('unsent', task.id)) {
      continue
    }
    const { status, collectedAt } = ledger.get(task.id)
    if (status !== 'succeeded' || collectedAt !== null || ledger.links(task.id).length > 0) continue
    const note = unsentText(task, kind, pushed, task.todoId)
    const refs = [{ kind: 'unsent' as const, ref: task.id }]
    ledger.addNudge({ taskId: task.id, projectId: null, helper: null, note }, refs, at)
  }
  const waiting = new Map<string, OutboxItem[]>()
  for (const item of new Outbox(ledger).list(['added'])) {
    if (!tellAgain(item.createdAt, toldAt(told, 'outbox', item.id), now, OUTBOX_FIRST_MS)) continue
    if (waits('outbox', item.id)) continue
    const to = todos.orchestratorFor(item.projectId)
    if (to !== null) waiting.set(to, [...(waiting.get(to) ?? []), item])
  }
  for (const [to, items] of waiting) {
    const refs = items.map((i) => ({ kind: 'outbox' as const, ref: i.id }))
    ledger.addNudge({ ...toFields({ orchestrator: to }), note: outboxText(items, now) }, refs, at)
  }
}

// A succeeded task whose result went nowhere, how (unsentKind), and for one on a remote, where.
export type UnsentTask = { task: Task; kind: Unsent; pushed: string[] }

// The succeeded tasks whose result went nowhere, of those `keep` keeps. The ledger first, then git
// for the repo tasks it leaves, several at once, as ls reads them. A repo git cannot read is told on
// stderr and left out this time.
export async function unsentTasks(
  ledger: Ledger,
  keep: (t: Task) => boolean,
): Promise<UnsentTask[]> {
  const todos = new Todos(ledger)
  const left = ledger
    .list()
    .filter(
      (t) =>
        t.status === 'succeeded' &&
        t.collectedAt === null &&
        t.retroId === null &&
        ledger.links(t.id).length === 0 &&
        keep(t),
    )
  const read = await readAtOnce(left, async (task): Promise<UnsentTask | null> => {
    const landing = ledger.landing(task.id)
    const own = await ownCommits(ledger, task).catch((error) => {
      console.error(`nod: could not read task n${task.id}'s branch: ${message(error)}`)
      return null
    })
    // A tip the default branch has already (merged elsewhere, or moved onto it with no commits of
    // its own, which reads as pushed there: ownCommits) has nothing left to land.
    const inMain =
      task.repo !== null &&
      own !== null &&
      own !== 'none' &&
      landed(task.repo, `refs/heads/${branchOf(task)}`)
    const state: SentState = {
      status: task.status,
      collected: false,
      retro: false,
      linked: false,
      landing:
        inMain || lands(ledger, task) || landing?.mergedAt != null || landing?.stopped != null,
      followed: ledger.followers(task.id).length > 0,
      dealt:
        task.todoId !== null &&
        task.finishedAt !== null &&
        dealtWith(todos.changes(task.todoId), task.finishedAt),
      commits:
        task.repo === null
          ? 'no repo'
          : own === null
            ? 'gone'
            : own === 'none'
              ? 'none'
              : own.pushed.length > 0
                ? 'pushed'
                : 'unpushed',
    }
    const kind = unsentKind(state)
    const pushed = own === null || own === 'none' ? [] : own.pushed
    return kind === null ? null : { task, kind, pushed }
  })
  return read.filter((r) => r !== null)
}
