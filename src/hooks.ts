import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { PermissionEvent } from './allow'
import {
  announce,
  asksOf,
  closeDecisions,
  decide,
  ended,
  goesOn,
  noticeAnswered,
  permissionQuestion,
  QUESTION_LIMIT,
} from './decisions'
import { askOnScreen } from './dialog'
import { followWork, lands } from './done'
import { landSoon } from './land'
import type { Attempt, Ledger } from './ledger'
import {
  CLAUDE_OPTION,
  PROMPTED_OPTION,
  SETTLING_OPTION,
  STALLED_OPTION,
  sessionName,
} from './place'
import { message } from './proc'
import { askedAgain } from './review'
import { movedTo, wentIn } from './sending'
import { pasted, running, type Terminals } from './tmux'
import { SELF, type Session } from './todos'
import { derivedFrom, HELD_BACK, PASTE_WRAP, promptMark, transcriptTail } from './transcript'
import {
  currentTurn,
  cutOff,
  endOfTurn,
  forgetHeldBack,
  openTurn,
  STOPPED_DIALOG,
  stoppedDialogs,
  TYPED,
  typedHere,
} from './turns'
import {
  continueAfter,
  dropHeld,
  restartDue,
  restartingClaude,
  type StopEvent,
  settle,
  startReady,
} from './worker'

// What nod does as a worker's Claude Code hooks come (`nod hook <event>` in cli.ts): what each
// hook passes on stdin, and the step of the worker's lifecycle (worker.ts, its turns and decisions
// in turns.ts and decisions.ts) it takes. Which hooks a session gets is settings.ts's; the
// PermissionRequest hook's answer is allow.ts's, a project session's inbox hook inbox.ts's; its
// question dialog's hook is here too (onAsk). worker.ts does not import this module.

// What a permission decision gets once the tool it asked for ran (onToolRan): the person allowed it
// in the worker's terminal, nod not having answered it.
const ALLOWED_HERE = '(allowed in the terminal)'
const unheard = (sent: string): string =>
  `Claude Code ended while nod checked its turn, so ${sent} reached no one.`

// What Claude Code's hooks pass on stdin (measured on 2.1.290); only the fields nod reads. The Stop
// hook's is StopEvent in worker.ts, which settle takes.
export const NotificationEvent = z.object({
  session_id: z.string(),
  notification_type: z.string(),
  message: z.string(),
})
// Sent instead of Stop when an API error ended the turn: a usage limit, a login (2.1.309), the API
// out of reach (`server_error`, 2.1.314). `last_assistant_message`: the error as Claude Code shows
// it, such as `API Error: Can't reach the API server … (ENOTFOUND)` (2.1.314).
export const StopFailureEvent = z.object({
  session_id: z.string(),
  error: z.string(),
  last_assistant_message: z.string().optional(),
})
// Sent as Claude Code takes in a message, before its turn (measured on 2.1.310 with `claude -p`:
// session_id, transcript_path, cwd, prompt_id, permission_mode, hook_event_name, prompt).
export const PromptEvent = z.object({
  session_id: z.string(),
  prompt: z.string(),
  transcript_path: z.string().optional(),
})

// `source`: why the session starts: startup, resume, clear or compact. A compacted conversation
// keeps its session ID (2.1.310).
export const SessionStartEvent = z.object({ session_id: z.string(), source: z.string() })

// Sent after a tool ran (PostToolUse) or ran and failed (PostToolUseFailure), with the input it
// ran with; a subagent's has its agent_id (2.1.312's binary).
export const ToolEvent = z.object({
  session_id: z.string(),
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()),
  agent_id: z.string().optional(),
})

// The task of the worker whose hook passed `event`: the one its session is of, or, for a session nod
// did not start, the one of the session Claude Code made it from (derivedFrom), whose open turn goes
// on in it from now on (moveSession), its stuck messages looked for there (movedTo). Claude Code
// makes one of a worker's session when the person picks to go on in a copy of it, as a session
// another account started asks as it is resumed (a worker started again as the account now in use,
// nod account): with nothing of its hooks in the ledger, its turns, their done too, went unrecorded,
// and a stuck message it took read as never in. Only the prompt and Stop hooks look: each turn
// starts with the one and ends with the other, and the hooks between go by the ledger as they left it.
// ponytail: a session Claude Code started anew in the worker's terminal (/clear) says it was made
// from none, and is still no task's.
export function taskOf(
  ledger: Ledger,
  home: string,
  event: { session_id: string; transcript_path?: string | undefined },
): number | null {
  const known = ledger.taskOfSession(event.session_id)
  if (known !== null || event.transcript_path === undefined) return known
  const made = derivedFrom(event.transcript_path)
  if (made === null) return null
  for (const from of made.sessions) {
    const taskId = ledger.taskOfSession(from)
    if (taskId === null) continue
    // In this order: failed between the two, the next hook does both again, and movedTo skips what
    // it moved.
    movedTo(ledger, home, taskId, from, event.session_id, made.at)
    ledger.moveSession(taskId, from, event.session_id)
    return taskId
  }
  return null
}

// Called by the Stop hook. Returns the hook's stdout: a "block" that makes Claude Code continue the
// same turn with a failed check's output, or null to let the worker stop.
// `landNow`: how the task's landing goes on once this turn made it succeed (landSoon), but in tests.
export async function onStop(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  event: z.infer<typeof StopEvent>,
  landNow: (home: string, repo: string) => unknown = landSoon,
): Promise<string | null> {
  const taskId = taskOf(ledger, home, event)
  if (taskId === null) return null
  // Of a turn the task's end closed (nod cancel, a decision dropped): it ended, so nothing of that
  // turn goes in, not as one typed into the terminal either (currentAttempt would open it).
  if (ended(ledger, taskId) && ledger.openAttempt(taskId) === null) return null
  // A turn nod or an answer started runs with the task running, landing work too (deliver); one
  // typed into the terminal of a finished task leaves it succeeded, and moves no landing on.
  const was = ledger.get(taskId).status
  // The turn went on after all (Claude Code continued it once the limit reset). From here to the
  // end, after nod has closed the turn, a restart would end this hook with Claude Code, so restarts
  // wait for it (settling, restartDue below). Hooks a test runs itself have no terminal.
  const name = sessionName(taskId)
  const live = terminals.alive(name)
  // Set first: a message that comes from here on runs as a turn of its own (deliver).
  if (live) terminals.setOption(name, SETTLING_OPTION, String(process.pid))
  // The Claude Code this hook answers; 0 for one keepWorker did not start.
  const claude = live ? Number(terminals.option(name, CLAUDE_OPTION)) : 0
  if (live) terminals.setOption(name, STALLED_OPTION, null)
  const attemptId = await currentAttempt(ledger, home, taskId, event.session_id)
  // And the turn it checks, so a message that finds another one open, the retry it starts, goes
  // into that one.
  if (live) terminals.setOption(name, SETTLING_OPTION, `${process.pid} ${attemptId}`)
  let out = await settle(ledger, home, terminals, ledger.get(taskId), attemptId, event).catch(
    (error) => {
      ledger.failAttempt(attemptId, message(error))
      // A task that ended meanwhile (dropped while this hook checked) stays as it ended.
      if (!ended(ledger, taskId)) ledger.error(taskId, message(error))
      return null
    },
  )
  // Claude Code ended while nod checked its turn, and keepWorker starts another: a failed check
  // sent back now reaches no one, so the turn it would have gone on in was cut off.
  if (out !== null && claude !== 0 && !running(claude)) {
    out = null
    const next = ledger.openAttempt(taskId)
    const sent =
      next?.kind === 'run' ? 'what came of the command nod ran' : 'the failed check nod sent back'
    if (next !== null) await cutOff(ledger, home, taskId, next, unheard(sent))
  }
  await followWork(ledger, SELF, null)
  // A task that just succeeded may let others start.
  await startReady(ledger, home, terminals)
  // And lands now, its first done or its landing work done, rather than at the tick's next fifth
  // minute; a landing that does not start is the tick's, as ever.
  const task = ledger.get(taskId)
  if (was !== 'succeeded' && task.status === 'succeeded' && task.repo !== null) {
    try {
      if (lands(ledger, task)) landNow(home, task.repo)
    } catch (error) {
      console.error(`nod: could not start landing task n${taskId}: ${message(error)}`)
    }
  }
  if (live && terminals.alive(name)) terminals.setOption(name, SETTLING_OPTION, null)
  // A restart that waited for this turn to end. One that cannot run must not change what the hook
  // answers; Claude Code keeps a hook's stderr in its debug log.
  await restartDue(ledger, home, terminals, taskId).catch((error) =>
    console.error(`nod: could not restart task n${taskId}: ${message(error)}`),
  )
  // Last, as the worker hears only now that nod did not take its done, and reports again. A command
  // it had nod run answers no done.
  if (out !== null && ledger.openAttempt(taskId)?.kind !== 'run') dropHeld(home, taskId)
  return out
}

// Called by the StopFailure hook. After a usage limit the turn stays open: Claude Code continues it
// by itself once the limit resets. A restart it waits on, as another account, runs now and
// continues it. Other errors (a login, the server out of reach) it does not go on from, so unless
// such a restart continues it, the turn is cut off as one whose Claude Code ended (cutOff): a
// decision, which the project session hears and `nod ls` shows, as the person decides how it goes
// on. Told only by <home>/notify, as before, it reached no session, and the task read as running
// for hours. Not a turn that a start under way (another process's restart, or Claude Code gone)
// goes on with, or raises as cut off once up (keepWorker); nor once no turn is open: a message
// went on past the error, and its Stop closed the turn.
// ponytail: Claude Code does not wait for this hook (2.1.314's binary), so a message that comes
// while it starts goes into the turn it then cuts off, where the review of the turn it runs does
// not see it; that turn's Stop closes the decision as gone on without an answer (currentTurn). A
// turn the ledger never had (its prompt hook failed) raises nothing.
export async function onStopFailure(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  event: z.infer<typeof StopFailureEvent>,
): Promise<void> {
  const taskId = ledger.taskOfSession(event.session_id)
  if (taskId === null) return
  const name = sessionName(taskId)
  if (terminals.alive(name)) terminals.setOption(name, STALLED_OPTION, event.error)
  const restarted = await restartDue(ledger, home, terminals, taskId).catch((error): number[] => {
    console.error(`nod: could not restart task n${taskId}: ${message(error)}`)
    return []
  })
  if (event.error === 'rate_limit' || restarted.includes(taskId)) return
  const live = terminals.alive(name)
  if ((live && restartingClaude(terminals, name)) || ledger.openAttempt(taskId) === null) return
  const turn = await currentAttempt(ledger, home, taskId, event.session_id)
  const why = `Its turn stopped on an API error (${event.error}), which Claude Code does not go on from by itself.`
  const shown = event.last_assistant_message?.trim().slice(0, QUESTION_LIMIT)
  await cutOff(ledger, home, taskId, ledger.attempt(turn), shown ? `${why}\n${shown}` : why)
  // The person decides how it goes on: a restart that comes later starts Claude Code as for a worker
  // between turns, not with "continue" past the decision (restart in worker.ts).
  if (live) terminals.setOption(name, STALLED_OPTION, null)
}

// Called by the UserPromptSubmit hook. A turn a person types into the worker's terminal is in the
// ledger from its start, with their words, as one nod sends is: until its Stop, nothing takes the
// worker for idle (closeFinished, restarts), and the review hears what they said (reviewBrief).
// Only the turn opens here; what it changes of the task waits for its Stop, as before
// (currentAttempt). Mostly the ledger, as the person's message waits on this: a turn still open,
// one they stopped say, takes this one too, as a message of its own, and its Stop closes what the
// stopped one left. A message nod pasted comes here too, into the turn deliver opened with its
// words before pasting it, and is not kept again. Words are kept only while a person is attached:
// Claude Code also runs this hook for a message it gives the worker by itself (another session's,
// as a background agent's result), which is not theirs, and that turn opens with no words, as one
// Claude Code went on to by itself.
// A command (/exit) or bash mode does not come here: it does not go through prompt.submit, as the
// 2.1.310 binary says of a prompt with no submit outcome. So a message that starts with `/` (a path)
// is a turn like any other. A permission dialog the person stopped with Escape closes here, as
// before nod's message (deliver): the message goes on past it at once, and the decision would
// otherwise hold the task and refuse nod's messages through the turn it goes on to.
// ponytail: not measured in an interactive session; a command that did come here would open a
// turn its Stop never closes, read as cut off once Claude Code starts again. It runs this hook for a
// background agent's report in the middle of a turn too, as others of the person's held some back
// there (2.1.312 to 2.1.330); not measured whether for one nod pasted, or how it passes that: words of
// nod's it changed read as the person's, and are kept twice. A message Claude Code gives by itself
// while a person is attached, in a shape OWN_MESSAGE misses, reads as theirs.
export async function onPrompt(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  event: z.infer<typeof PromptEvent>,
): Promise<void> {
  const taskId = taskOf(ledger, home, event)
  if (taskId === null) return
  const name = sessionName(taskId)
  // First, and whatever else fails: what sent the message waits on this (listen in sending.ts).
  if (terminals.alive(name)) terminals.setOption(name, PROMPTED_OPTION, promptMark(event.prompt))
  const typed = terminals.attached(name) && !OWN_MESSAGE.test(event.prompt)
  // What a restart after an API error left for the new start (restart), which nod keeps nowhere
  // else; the mark stays until a Stop, or the decision the error raises (onStopFailure).
  const stalled = typed ? terminals.option(name, STALLED_OPTION) : ''
  const left = stalled === '' ? [] : [continueAfter(stalled)]
  const said = `${TYPED}\n${event.prompt}`
  openTurn(ledger, taskId, event.session_id, typed ? said : TYPED, (open) => {
    if (!typed || pastedByNod(ledger, open, event.prompt, left)) return
    // What they typed before this, if a hook of theirs held it back, the review does not go by.
    const lines = transcriptTail(ledger, home, open)
    if (endOfTurn(ledger, open, lines) === HELD_BACK) forgetHeldBack(ledger, home, open)
    ledger.addMessage(taskId, open.id, said)
  })
  // After their words are in: closing the dialog's decision may fail (the ledger busy), and those
  // words are what the review and a question's answer go by. The turn stays the one it was.
  const stopped = typed ? stoppedDialogs(ledger, home, taskId) : []
  await announce(home, ledger.get(taskId), stopped, STOPPED_DIALOG)
  await wentIn(ledger, home, taskId, event.prompt)
}

// A message Claude Code gives the worker by itself, while a person may be attached: a background
// task's end, another session's message. ponytail: the tags as Claude Code shows such messages to
// the model (2.1.310); not measured as the prompt hook gets them.
const OWN_MESSAGE = /<(task-notification|agent-message)[\s>]/

// Whether `prompt`, a message Claude Code took in, holds only what nod sent into the open turn
// `open` (deliver, carryUnheard) or the start's first words (firstWords: on a fresh start, nextRun
// puts a message left for it after those), or `left` for a start: nod's own, come back through the
// prompt hook. A paste of several lines comes wrapped in `<pasted_content>`, as Claude Code keeps it
// in its transcript (heardOf).
function pastedByNod(ledger: Ledger, open: Attempt, prompt: string, left: string[]): boolean {
  const start = ledger.attempts(open.taskId).findLast((a) => a.kind === 'start')
  const told = ledger
    .messages(open.taskId)
    .filter((m) => (m.attemptId === open.id || m.attemptId === start?.id) && !typedHere(m.text))
  const sent = [
    start?.prompt,
    typedHere(open.prompt) ? undefined : open.prompt,
    ...told.map((m) => m.text),
    ...left,
  ]
    .flatMap((t) => (t === undefined || pasted(t).trim() === '' ? [] : [pasted(t).trim()]))
    // The longest first, so one inside another goes with it.
    .sort((a, b) => b.length - a.length)
  let rest = prompt.replace(PASTE_WRAP, '')
  for (const s of sent) rest = rest.replaceAll(s, '')
  return rest.trim() === ''
}

// Called by the PermissionRequest hook for a prompt nod does not answer itself (allow.ts). A permission
// prompt pauses the worker mid-turn, so it becomes a decision. Claude Code runs the hook as it shows
// the dialog (2.1.310's binary), some 6 s before the dialog's Notification, so the decision opens
// here: from then on deliver sends no message into the turn, whose Enter would answer the dialog.
// Each dialog opens its own, as each Notification did. The dialog may not be on the screen yet, so
// the question gives what the worker asked for. The decision goes in before what the turn's start
// closed is told, which may take a while (notify). Not a subagent's: a background one's runs this
// hook before its dialog (2.1.332's binary), which need not follow (2.1.310 denied it with none), so
// its decision waits for the Notification, which comes only for a dialog (askOnScreen).
// ponytail: beside the dialog, not before it: while the hook starts (Bun, the ledger), a message
// can still go in; only Claude Code could close that. A subagent's dialog keeps the 6 s to its
// Notification.
export async function onPermissionAsk(
  ledger: Ledger,
  home: string,
  event: z.infer<typeof PermissionEvent>,
): Promise<void> {
  if (event.agent_id !== undefined) return
  const taskId = ledger.taskOfSession(event.session_id)
  if (taskId === null) return
  const turn = currentTurn(ledger, taskId, event.session_id)
  await decide(
    ledger,
    home,
    taskId,
    turn.id,
    'permission',
    permissionQuestion(event.tool_name, event.tool_input),
  )
  await announce(home, ledger.get(taskId), turn.closed, turn.why)
}

// Called by the PostToolUse and PostToolUseFailure hooks: a tool ran, so the dialog that asked for
// it was answered yes, in the worker's terminal if nod did not answer it. Its decision closes, or
// nod's answer after would type Enter or Escape into a worker that went on (answer), and the task
// would wait on it to its turn's end. Only the first open one of the turn that asked for this tool
// with this input: the dialogs tools that ran at once queued may still show. Every tool run of
// every worker comes here, so with no permission decision open it ends at the first looks. Not a
// subagent's: its dialog's decision is worded from the screen (onNotification), and could match a
// main thread's by chance. Nor one whose turn has the same dialog nod answered: this run may be
// that one's, and the next such dialog still show, which a message's Enter would answer.
// ponytail: matched by the question onPermissionAsk words (asksOf); an input Claude Code changed
// between the two hooks (a hook's updatedInput), or the same command asked twice in a turn with
// one answered through nod, leaves the decision to close at its turn's end, as before.
export async function onToolRan(
  ledger: Ledger,
  home: string,
  event: z.infer<typeof ToolEvent>,
): Promise<void> {
  if (event.agent_id !== undefined) return
  const taskId = ledger.taskOfSession(event.session_id)
  if (taskId === null) return
  const open = ledger.openAttempt(taskId)
  if (open === null) return
  const same = ledger
    .decisions(taskId)
    .filter(
      (d) =>
        d.reason === 'permission' &&
        d.attemptId === open.id &&
        asksOf(d, event.tool_name, event.tool_input),
    )
  const ran = same.find((d) => d.answer === null)
  if (ran === undefined || same.some((d) => d.answeredAt !== null)) return
  const closed = closeDecisions(ledger, taskId, (d) => d.id === ran.id, ALLOWED_HERE)
  noticeAnswered(ledger, closed)
  // A dialog another tool queued still holds the task.
  if (ledger.decisions(taskId).every((d) => d.answer !== null)) goesOn(ledger, taskId, closed)
  await announce(home, ledger.get(taskId), closed, ALLOWED_HERE)
}

// Called by the Notification hook: a permission prompt still shown after some 6 s, or that waits
// behind one (2.1.330 on). The other notifications need nothing from nod.
export async function onNotification(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  event: z.infer<typeof NotificationEvent>,
): Promise<void> {
  if (event.notification_type !== 'permission_prompt') return
  const taskId = ledger.taskOfSession(event.session_id)
  if (taskId === null) return
  const attemptId = await currentAttempt(ledger, home, taskId, event.session_id)
  // The PermissionRequest hook opened the dialog's decision as it showed (onPermissionAsk). A
  // subagent's, one Claude Code runs no hook for, a prompt only a person may answer (2.1.310), and
  // one whose hook failed open here.
  await askOnScreen(ledger, home, terminals, taskId, attemptId, event.message)
}

// Called by the SessionStart hook once Claude Code has compacted a worker's conversation: what it
// was asked is a summary there now, while the review goes by the words themselves, so it hears them
// again (askedAgain). Returns the hook's stdout, which Claude Code adds to the conversation; null
// for a session of no task, and for any other start: startup and resume still have the words, and
// a clear is the person's.
export function onCompact(ledger: Ledger, event: z.infer<typeof SessionStartEvent>): string | null {
  if (event.source !== 'compact') return null
  const taskId = ledger.taskOfSession(event.session_id)
  return taskId === null ? null : askedAgain(ledger, ledger.get(taskId))
}

// A session's or prompt's ID as it names the file of the calls onAsk sent back, or heads it
// (askedFile): a UUID, so no other path and no other line.
const Id = z.string().regex(/^[\w-]+$/)

// Sent before AskUserQuestion runs (PreToolUse; in an interactive session of 2.1.346, measured:
// session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, effort, model,
// context_window, hook_event_name, tool_name, tool_input, tool_use_id); only what onAsk reads: the
// words the dialog shows and the options' previews. A question may come with no options (a typed
// answer, which 2.1.332's binary has a shape for), so none of them has a preview.
const Option = z.object({ label: z.unknown(), description: z.unknown(), preview: z.unknown() })
export const AskEvent = z.object({
  session_id: Id,
  prompt_id: Id.optional(),
  tool_use_id: Id.optional(),
  tool_input: z.object({
    questions: z.array(
      z
        .object({
          question: z.unknown(),
          header: z.unknown(),
          multiSelect: z.unknown(),
          options: z.array(Option.partial()),
        })
        .partial(),
    ),
  }),
})

// The hook's answer to a question dialog it sends back once: Claude Code shows no dialog for a
// PreToolUse deny, and gives the model the reason as the call's result, `PreToolUse:AskUserQuestion
// hook error: <reason>` (2.1.332 with `claude -p`, and an interactive 2.1.346).
export const SENT_BACK = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason:
      'Not asked yet: while a question dialog is open the person sees only the dialog, and what you wrote earlier in this turn is hidden from them. If you wrote something in this turn that they need to see to answer, such as a draft, ask in plain text without the dialog and end your turn. If you wrote nothing they need, call AskUserQuestion again with the same questions, unchanged, and it will be shown.',
  },
}

// Where the session `session` keeps the calls onAsk sent back in its latest prompt and the model has
// not called again: that prompt's ID on the first line, with the last call's ID and its answer
// (back or shown) when the hook was given one, then a digest a call.
const askedFile = (home: string, session: string): string => join(home, 'asked', session)

// Called by the PreToolUse hook of AskUserQuestion in a session nod open opens: the dialog hides
// what the model wrote before it in the same turn, and no hook tells what that was before the dialog
// shows (the transcript is written after this hook, and the MessageDisplay hook of the turn's last
// line runs beside it, 2.1.346, measured). So a dialog is sent back once (SENT_BACK): the model,
// which knows what it wrote, asks in plain text if it wrote a draft, or calls again with the same
// questions in the same prompt (`prompt_id`), which shows, and is forgotten: each dialog is sent
// back once, one asked again later too. The same questions are the same words the dialog shows, in
// whatever key order or with whatever default. A call with an option's preview on a single-select
// question gets no answer: an interactive session refuses it itself, `InputValidationError: Only an
// option's label and description are shown here, not previews` (2.1.346, measured), and the tool
// shows no preview of a multi-select question (its description, 2.1.332). Anything else gets no
// answer, never an allow. What is kept is a digest of each call sent back, no words of it.
// The same call again (`tool_use_id`) gets the answer it got: the hook set twice under two commands,
// by nod open's flags and by the account's settings of another nod or bun (nod setup claude), runs
// twice, and a second answer of its own would show the dialog the first sent back.
// ponytail: one file a session, never removed; it holds the latest prompt's digests only. Two hooks
// of a session at once may lose one, which sends that call back once more.
export function onAsk(home: string, event: z.infer<typeof AskEvent>): typeof SENT_BACK | null {
  const { questions } = event.tool_input
  const previews = questions
    .filter((q) => q.multiSelect !== true)
    .flatMap((q) => (q.options ?? []).map((o) => o.preview))
  if (previews.some((p) => typeof p === 'string' && p.trim() !== '')) return null
  const shows = questions.map((q) => [
    q.question,
    q.header,
    q.multiSelect === true,
    (q.options ?? []).map((o) => [o.label, o.description]),
  ])
  const digest = createHash('sha256').update(JSON.stringify(shows)).digest('hex')
  const file = askedFile(home, event.session_id)
  const kept = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const { back, keep } = askedBack(kept, event.prompt_id ?? '', event.tool_use_id, digest)
  if (keep !== kept) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, keep)
  }
  return back ? SENT_BACK : null
}

// Whether onAsk sends back call `call` (its tool_use_id, if the hook was given one) of prompt
// `prompt` whose questions digest to `digest`, by what the session's file holds (`kept`,
// askedFile), and what it holds after (`keep`). The same call again gets the answer it got and
// changes nothing.
export function askedBack(
  kept: string,
  prompt: string,
  call: string | undefined,
  digest: string,
): { back: boolean; keep: string } {
  const [head = '', ...digests] = kept === '' ? [] : kept.split('\n')
  const [was, lastCall, said] = head.split(' ')
  if (call !== undefined && call === lastCall) return { back: said === 'back', keep: kept }
  const sent = was === prompt ? digests : []
  const again = sent.indexOf(digest)
  const back = again < 0
  const mark = call === undefined ? prompt : `${prompt} ${call} ${back ? 'back' : 'shown'}`
  return { back, keep: [mark, ...(back ? [...sent, digest] : sent.toSpliced(again, 1))].join('\n') }
}

// Whether the question dialog hook acts in the session the ledger has as `session`: one nod open
// opens or nod knows by a role, but a relay's, which asks the person nothing (openSettings). Set for
// a whole account (nod setup claude) it runs in every session, a worker's too, whose dialogs show
// as they come.
export const asksBack = (session: Session | null): boolean =>
  session !== null && session.role !== 'relay'

// The attempt a hook event belongs to. A turn nod did not send, one a person typed straight into
// the worker's terminal or one Claude Code went on to by itself (once background agents it waited
// on finished), is recorded as a follow-up, and what the worker asked before it waits on nothing.
async function currentAttempt(
  ledger: Ledger,
  home: string,
  taskId: number,
  sessionId: string,
): Promise<number> {
  const turn = currentTurn(ledger, taskId, sessionId)
  await announce(home, ledger.get(taskId), turn.closed, turn.why)
  return turn.id
}
