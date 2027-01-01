import { byAgent } from './audit'
import { type Decision, type DecisionReason, type Ledger, ROOT_ANSWERS, type Task } from './ledger'
import { notify, taskRef } from './notify'
import { message } from './proc'
import { Todos } from './todos'
import { clean, cutLine, oneLine } from './view'

// The decisions a task asks the person, in the ledger: opening one (decide), closing those nothing
// waits on any more (closeDecisions) and the task going on past them (goesOn), telling a to-do list
// that mirrors them (announce) and the project's session what a person answered (noticeAnswered),
// and whether the task ended, so a decision left open on it only
// closes (ended, finished). What an answer does in the worker's terminal is worker.ts's (answer).
// This module takes no terminal, and imports none of worker.ts, hooks.ts or land.ts.

// What a worker asks as its turn ends, which an answer goes on from in its conversation. Once it
// goes on without one, nothing waits on them. Permission, trust and rule decisions are about other
// things, and close where those end; every decision closes once the task does.
export const ASKED: readonly DecisionReason[] = ['question', 'check_failed', 'interrupted']
export const WENT_ON = '(it went on without an answer)'
// The answeredBy of a decision nod closed itself (closeDecisions).
export const NOD = 'nod'
// How much of what a worker said or would run a decision's question takes, at most.
export const QUESTION_LIMIT = 2000

// A decision on landing the task (land.ts), on its last turn: `land` for what only the person can
// clear, `check_failed` for a gate that failed, whose answer goes to the worker as landing work.
export async function askToLand(
  ledger: Ledger,
  home: string,
  taskId: number,
  reason: 'land' | 'check_failed',
  question: string,
): Promise<void> {
  const last = ledger.lastAttempt(taskId)
  if (last === null) throw new Error(`task n${taskId} has not started`)
  await decide(ledger, home, taskId, last.id, reason, question)
}

// Every decision opens here, so the human hears about each one. Returns whether it opened; a task
// that ended takes none.
export async function decide(
  ledger: Ledger,
  home: string,
  taskId: number,
  attemptId: number,
  reason: DecisionReason,
  question: string,
  // What goes into the ledger with the decision, in its transaction, and what keeps it from opening.
  along: () => void = () => {},
  unless: () => boolean = () => false,
): Promise<boolean> {
  // What the worker asks as a turn ends replaces what it asked as an earlier one ended, and a
  // retrospective's proposal the one before it. A task that ended takes none (ended).
  const rule = reason === 'rule'
  const why = rule ? '(a newer proposal replaced it)' : WENT_ON
  const same = (d: Decision): boolean => (rule ? d.reason === 'rule' : ASKED.includes(d.reason))
  const made = ledger.db
    .transaction(() => {
      if (ended(ledger, taskId) || unless()) return null
      along()
      const replaced =
        rule || ASKED.includes(reason) ? closeDecisions(ledger, taskId, same, why) : []
      return { id: ledger.ask(taskId, attemptId, reason, question), replaced }
    })
    .immediate()
  if (made === null) return false
  const { id, replaced } = made
  const task = ledger.get(taskId)
  await announce(home, task, replaced, why)
  await notify(home, { event: 'decision', task: taskRef(task), decision: { id, reason, question } })
  return true
}

// The worker went on past decisions that held its task (`closed`), so the task runs again, unless
// it ended (ended).
export function goesOn(ledger: Ledger, taskId: number, closed: Decision[]): void {
  if (closed.length === 0) return
  ledger.db
    .transaction(() => {
      const task = ledger.get(taskId)
      if (task.status !== 'needs_decision' || task.workspace === null) return
      if (!ended(ledger, taskId)) ledger.setRunning(taskId, task.workspace)
    })
    .immediate()
}

// Closes the task's open decisions that `which` picks with `why`, so nobody waits on one nothing
// acts on any more. In one transaction, so one a person answers at the same time is left to them.
// Leaves the task's status to the caller. Returns them, to announce once the change is in. nod
// closes them, whoever's act it follows (a tell, a drop, a cancel), so `nod` is their answeredBy.
export function closeDecisions(
  ledger: Ledger,
  taskId: number,
  which: (d: Decision) => boolean,
  why: string,
): Decision[] {
  return ledger.db
    .transaction(() => {
      const open = ledger.decisions(taskId).filter((d) => d.answer === null && which(d))
      for (const d of open) ledger.dismiss(d.id, why, NOD)
      return open
    })
    .immediate()
}

// The turn's open permission decision: a dialog of that turn that may be on the screen.
export const asking = (ledger: Ledger, taskId: number, attemptId: number): Decision | undefined =>
  ledger
    .decisions(taskId)
    .find((d) => d.answer === null && d.reason === 'permission' && d.attemptId === attemptId)

// A task that ended for good: dropped, or a retrospective that has its outcome. A turn that ends
// after (one its Stop hook still checked as it was dropped, or one typed into its terminal) is only
// recorded, and changes nothing else.
export function ended(ledger: Ledger, taskId: number): boolean {
  const task = ledger.get(taskId)
  if (task.status === 'cancelled') return true
  return task.retroId !== null && ledger.retro(task.retroId).outcome !== null
}

// A task that ended, or succeeded: a decision left open on it only closes (answer, drop).
export const finished = (ledger: Ledger, taskId: number): boolean =>
  ledger.get(taskId).status === 'succeeded' || ended(ledger, taskId)

const asksFor = (tool: string): string =>
  `Claude needs your permission to use ${tool}. Answer yes to allow; anything else denies.`
// How the first line ends when the worker's description of its command comes before the command. In
// nod's own line, so no command reads as one with a description, whatever its first line says.
const DESCRIBED = `${asksFor('Bash')} What its worker says of it, then the command:\n`
const DESCRIPTION_LIMIT = 200

// What a permission decision asks, from the tool and the input it would run with: a Bash call's
// description, if it has one, on one line as the worker's words, then its command.
export function permissionQuestion(tool: string, input: Record<string, unknown>): string {
  const { command, description } = input
  const asked = (typeof command === 'string' ? command : JSON.stringify(input)).slice(
    0,
    QUESTION_LIMIT,
  )
  const says =
    tool === 'Bash' && typeof command === 'string' && typeof description === 'string'
      ? cutLine(clean(description).replace(/\s+/g, ' '), DESCRIPTION_LIMIT)
      : ''
  return says === '' ? `${asksFor(tool)}\n${asked}` : `${DESCRIBED}Worker: ${says}\n${asked}`
}

// A decision's question without the worker's description: as permissionQuestion words the same call
// with none. What nod reads as the command is read from this.
export const undescribed = (question: string): string =>
  question.startsWith(DESCRIBED)
    ? asksFor('Bash') + question.slice(question.indexOf('\n', DESCRIBED.length))
    : question

// Whether permission decision `d` asks for this call: how the decision of the dialog a tool's run
// answered is found again (onToolRan), as is the one the person refused in the worker's terminal
// (refusedDialogs). Whatever the descriptions: the dialog a yes goes to is told by its command
// alone (isFor), so two calls of one command are one here too.
export const asksOf = (
  d: Pick<Decision, 'question'>,
  tool: string,
  input: Record<string, unknown>,
): boolean => undescribed(d.question) === undescribed(permissionQuestion(tool, input))

// `by` for what no person said: a nod worker's nod d<n>, nod drop or nod tell (NOD_TASK), or a tell
// of nod's own (a watch that passed, triggers.ts).
export const NO_PERSON = 'no person'

// A person answered or dropped these, with nod d<n> or nod drop (a shell, a Claude session, the web
// UI), in the worker's terminal, or went on past them with nod tell: the session that heard each
// open hears it (sendNotices in inbox.ts), so it does not ask the person again; one not heard yet
// goes to the session nod tells of the work (Todos.listener). Not when that session did it itself
// (`by`, the Claude session that did, sessionFromEnv), nor when no person did
// (NO_PERSON), nor of what nod closed itself (a turn that ended or went on, a newer proposal, a task
// dropped), which callers do not hand here. `note`: what the line shows in place of the answer the
// decision keeps, as a tell's words for one closed as gone on past. Recorded right after the close,
// with no await between; one the ledger cannot take (busy) only goes to stderr, as the close
// stands and what follows it still has to run.
export function noticeAnswered(
  ledger: Ledger,
  closed: Decision[],
  by: string | null = null,
  note: string | null = null,
): void {
  for (const d of closed) noticeAgentAnswer(ledger, d.id, by)
  if (by === NO_PERSON) return
  for (const d of closed) {
    try {
      const todos = new Todos(ledger)
      const task = ledger.get(d.taskId)
      const heard =
        ledger.decisionHeardBy(d.id) ?? todos.listener(todos.projectOf(task), task)?.sessionKey
      if (by !== null && heard === by) continue
      ledger.addNotice({
        taskId: d.taskId,
        decisionId: d.id,
        attemptId: d.attemptId,
        event: 'answered',
        note,
      })
    } catch (error) {
      console.error(
        `nod: could not record d${d.id}'s answer for the project's session: ${message(error)}`,
      )
    }
  }
}

// Whether a closed decision is one only a person answers (all but ROOT_ANSWERS: permission, trust,
// stuck, rule, land) that a Claude session or a worker answered or dropped, as nod audit's first
// group has it.
export const agentAnswered = (d: Decision): boolean =>
  d.answer !== null && byAgent(d.answeredBy) && !ROOT_ANSWERS.includes(d.reason)

// What the orchestrator hears of it: who, which decision, and what they said.
export function agentAnsweredText(d: Decision, task: Pick<Task, 'id' | 'brief'>): string {
  const said = clean(oneLine(d.answer ?? '', 200))
  return [
    `decision d${d.id} ${d.reason} on n${task.id} (${oneLine(task.brief, 60)}) was answered by ${clean(d.answeredBy ?? '')}, not the person: ${said}`,
    'next: tell the person in a line; nod audit lists these too',
  ].join('\n')
}

// As a session or a worker answers or drops a decision only a person answers (agentAnswered), the
// orchestrator hears of it at once, with the next send (nudge.ts): the one whose work a task in no
// project is, else the one in charge of the task's project or opened last (Todos.orchestratorFor).
// Not when that orchestrator's session did it itself (`by`). Like noticeAnswered, one the ledger
// cannot take only goes to stderr.
export function noticeAgentAnswer(ledger: Ledger, decisionId: number, by: string | null): void {
  try {
    const d = ledger.decision(decisionId)
    if (!agentAnswered(d)) return
    const todos = new Todos(ledger)
    const task = ledger.get(d.taskId)
    const projectId = todos.projectOf(task)
    const own = projectId === null ? (todos.noProjectWork(task)?.orchestrator ?? null) : null
    const to = own ?? todos.orchestratorFor(projectId)
    if (to === null || (by !== null && todos.latestNamed(to)?.sessionKey === by)) return
    ledger.addNotice({ event: 'nudge', helper: to, note: agentAnsweredText(d, task) })
  } catch (error) {
    console.error(
      `nod: could not tell the orchestrator who answered d${decisionId}: ${message(error)}`,
    )
  }
}

// Tells a to-do list that mirrors open decisions that these closed.
export async function announce(
  home: string,
  task: Task,
  closed: Decision[],
  why: string,
): Promise<void> {
  for (const d of closed) {
    await notify(home, {
      event: 'answered',
      task: taskRef(task),
      decision: { id: d.id, reason: d.reason, answer: why },
    })
  }
}

// An ended retrospective keeps what became of it; going on, or another answer, would write over it.
export function refuseEnded(ledger: Ledger, task: Task): void {
  if (task.retroId === null) return
  const { outcome } = ledger.retro(task.retroId)
  if (outcome !== null) {
    throw new Error(`task n${task.id} is retrospective r${task.retroId}, which ended (${outcome})`)
  }
}
