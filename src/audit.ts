import { type Attempt, type Decision, ROOT_ANSWERS, type Task } from './ledger'
import { forWhom, type OutboxItem } from './outbox'
import { decidedLines } from './report'
import { clean, firstLine } from './view'

// `nod audit`: what a person looks over the next morning of the decisions answered or closed
// without them, instead of being asked each. Pure: the ledger's rows and now in, groups out; cli.ts
// reads the ledger and prints.

// A decision that waited longer than this is worth a look.
export const LONG_WAIT_SECS = 2 * 60 * 60
// So is a message the outbox has held unsent this long (outbox.ts).
export const STALE_OUTBOX_SECS = 24 * 60 * 60

// A Claude session or a nod worker (actorFromEnv's `claude`, `claude:<session>`, `worker:<n>`),
// not a person (`human`, NOD_ACTOR's value such as `human:ui`) nor nod itself.
export const byAgent = (by: string | null): boolean =>
  by !== null && /^(claude|worker)(:|$)/.test(by)

export type Answered = {
  decision: number
  task: number
  reason: Decision['reason']
  question: string
  answer: string
  by: string
}
export type Waited = {
  decision: number
  task: number
  reason: Decision['reason']
  question: string
  // Until answered, or until now for one open.
  waitSecs: number
  open: boolean
  by: string | null
}
// A choice a worker made itself instead of asking, from a `Decided:` line of its report
// (decidedLines), as of the turn that first reported it.
export type Decided = { task: number; at: string; text: string }
// A turn's report: those of the tasks a turn of which ended in the period (Ledger.reportsSince).
export type TurnReport = Pick<Attempt, 'id' | 'taskId' | 'finishedAt' | 'report'>
export type Ended = {
  task: number
  title: string
  at: string
  // `dropped`: a decision on it was, by `by` (null: before nod kept who), which leaves no error.
  // `cancelled`: nod cancel, whose `note` says by whom and why, or with a task it came after, which
  // `note` names. A drop that only stopped its landing earlier, which left it succeeded, is neither.
  how: 'dropped' | 'cancelled'
  by: string | null
  note: string | null
}
// A message added to the outbox that waited STALE_OUTBOX_SECS or more, neither sent nor dropped.
export type Unsent = {
  item: number
  place: string
  recipients: string[]
  purpose: string
  actor: string
  waitSecs: number
}
export type Audit = {
  since: string
  // ① What only a person answers (all but ROOT_ANSWERS: permission, trust, stuck, rule, land) that
  // a session or a worker answered.
  personsByAgent: Answered[]
  // ② What the root session answers itself (ROOT_ANSWERS) that a session or a worker answered.
  agentAnswers: Answered[]
  // ③ What workers decided themselves, with no decision.
  decided: Decided[]
  // ④ What waited longer than LONG_WAIT_SECS for its answer, and every decision open now.
  waited: Waited[]
  // ⑤ The tasks dropped or cancelled since.
  ended: Ended[]
  // ⑥ The messages that wait in the outbox, added a day ago or more.
  unsent: Unsent[]
}

// Where the period of the last `days` days starts.
export const auditSince = (now: Date, days: number): string =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()

const ms = (from: string, to: string): number => Date.parse(to) - Date.parse(from)

// `decisions`: those open now and those answered since (Ledger.decisionsSince), or more; `tasks`:
// any, of which the cancelled ones count; `reports`: every turn's of the tasks that had one end in
// the period, or more; `outbox`: any, of which those still added count, whenever added.
export function audit(
  decisions: readonly Decision[],
  tasks: readonly Task[],
  reports: readonly TurnReport[],
  outbox: readonly OutboxItem[],
  now: Date,
  days: number,
): Audit {
  const since = auditSince(now, days)
  // ponytail: one nod dismissed has no answeredAt (a turn went on, the task ended), so nothing here
  // tells when it closed: the period leaves it out, a person's answer on a task that ended with it.
  const answered = decisions.filter(
    (d): d is Decision & { answer: string; answeredAt: string } =>
      d.answer !== null && d.answeredAt !== null && d.answeredAt >= since,
  )
  const byAgents = answered
    .filter((d): d is typeof d & { answeredBy: string } => byAgent(d.answeredBy))
    .map((d) => ({
      decision: d.id,
      task: d.taskId,
      reason: d.reason,
      question: firstLine(d.question),
      answer: firstLine(d.answer),
      by: d.answeredBy,
    }))
  const waited: Waited[] = [
    ...answered
      .filter((d) => ms(d.createdAt, d.answeredAt) > LONG_WAIT_SECS * 1000)
      .map((d) => ({ d, waited: ms(d.createdAt, d.answeredAt), open: false })),
    ...decisions
      .filter((d) => d.answer === null)
      .map((d) => ({ d, waited: Math.max(0, ms(d.createdAt, now.toISOString())), open: true })),
  ]
    .sort((a, b) => a.d.id - b.d.id)
    .map(({ d, waited, open }) => ({
      decision: d.id,
      task: d.taskId,
      reason: d.reason,
      question: firstLine(d.question),
      waitSecs: Math.floor(waited / 1000),
      open,
      by: d.answeredBy,
    }))
  const ended = tasks
    .filter(
      (t): t is Task & { finishedAt: string } =>
        t.status === 'cancelled' && t.finishedAt !== null && t.finishedAt >= since,
    )
    .map((t) => {
      const dropped = t.error === null
      const by = dropped
        ? (answered.findLast((d) => d.taskId === t.id && d.answer === '(dropped)')?.answeredBy ??
          null)
        : null
      return {
        task: t.id,
        title: firstLine(t.brief),
        at: t.finishedAt,
        how: dropped ? ('dropped' as const) : ('cancelled' as const),
        by,
        note: t.error,
      }
    })
  // A worker may say again in a later report what it decided before: each line counts once a task,
  // in the period only if the turn that first reported it ended there.
  const seen = new Set<string>()
  const decided = reports
    .toSorted((a, b) => a.id - b.id)
    .flatMap(({ taskId, finishedAt, report }) =>
      finishedAt === null || report === null
        ? []
        : decidedLines(report).flatMap((text) => {
            const key = `${taskId}\n${text}`
            if (seen.has(key)) return []
            seen.add(key)
            return finishedAt >= since ? [{ task: taskId, at: finishedAt, text }] : []
          }),
    )
  const unsent = outbox
    .map((i) => ({ i, waited: ms(i.createdAt, now.toISOString()) }))
    .filter(({ i, waited }) => i.status === 'added' && waited >= STALE_OUTBOX_SECS * 1000)
    .sort((a, b) => a.i.id - b.i.id)
    .map(({ i, waited }) => ({
      item: i.id,
      place: i.place,
      recipients: i.recipients,
      purpose: i.purpose,
      actor: i.actor,
      waitSecs: Math.floor(waited / 1000),
    }))
  return {
    since,
    personsByAgent: byAgents.filter((x) => !ROOT_ANSWERS.includes(x.reason)),
    agentAnswers: byAgents.filter((x) => ROOT_ANSWERS.includes(x.reason)),
    decided,
    waited,
    ended,
    unsent,
  }
}

// `2h05m`, `45m`, `3d4h`.
export function span(s: number): string {
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  if (m < 24 * 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
  return `${Math.floor(m / (24 * 60))}d${Math.floor((m % (24 * 60)) / 60)}h`
}

// What nod audit prints: each group that has anything, or one line that none does.
// Who and a cancel's note are as given (NOD_ACTOR, --reason), so control characters show as spaces.
export function auditLines(a: Audit, days: number): string[] {
  const who = (by: string | null): string => (by === null ? '?' : clean(by))
  const period = `the last ${days} day${days === 1 ? '' : 's'}`
  // Each group's head and its lines, a decision or task's next lines indented under its first.
  const groups: [string, string[]][] = [
    [
      'decisions only a person answers, answered by a session or a worker',
      a.personsByAgent.flatMap((x) => [
        `d${x.decision} ${x.reason} n${x.task} by ${who(x.by)}: ${x.answer}`,
        `  ${x.question}`,
      ]),
    ],
    [
      'decisions a session or a worker answered',
      a.agentAnswers.flatMap((x) => [
        `d${x.decision} ${x.reason} n${x.task} by ${who(x.by)}`,
        `  asked: ${x.question}`,
        `  answer: ${x.answer}`,
      ]),
    ],
    [
      'what workers decided themselves instead of asking',
      a.decided.map((x) => `n${x.task} ${clean(x.text)}`),
    ],
    [
      `decisions that waited over ${span(LONG_WAIT_SECS)}, and those open`,
      a.waited.map((x) => {
        const wait = x.open
          ? `open ${span(x.waitSecs)}`
          : `answered after ${span(x.waitSecs)} by ${who(x.by)}`
        return `d${x.decision} ${x.reason} n${x.task} ${wait}: ${x.question}`
      }),
    ],
    [
      'tasks dropped or cancelled',
      a.ended.map((x) => {
        const how = x.how === 'dropped' ? `dropped by ${who(x.by)}` : clean(x.note ?? 'cancelled')
        return `n${x.task} ${how}: ${x.title}`
      }),
    ],
    [
      `messages in the outbox ${span(STALE_OUTBOX_SECS)} or longer, neither sent nor dropped`,
      a.unsent.flatMap((x) => [
        `o${x.item} waiting ${span(x.waitSecs)}, to ${clean(x.place)}${clean(forWhom(x))}, added by ${who(x.actor)}`,
        `  for: ${clean(x.purpose)}`,
      ]),
    ],
  ]
  const shown = groups.filter(([, lines]) => lines.length > 0)
  if (shown.length === 0) return [`nothing to look at in ${period}`]
  return [
    `nod audit, ${period} (since ${a.since})`,
    ...shown.flatMap(([head, lines]) => ['', `${head}:`, ...lines.map((l) => `  ${l}`)]),
  ]
}
