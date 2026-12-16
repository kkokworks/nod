import {
  ASKED,
  announce,
  asking,
  closeDecisions,
  decide,
  goesOn,
  noticeAnswered,
  permissionQuestion,
  WENT_ON,
} from './decisions'
import type { Attempt, Decision, Ledger, Message } from './ledger'
import { withoutRebuilt } from './review'
import {
  endedWithoutStop,
  HELD_BACK,
  heardOf,
  lastHeldBack,
  onItsWay,
  PASTE_WRAP,
  STOPPED_TURN,
  spoken,
  toolCalls,
  transcriptLines,
  transcriptTail,
} from './transcript'
import { oneLine } from './view'

// A worker's turns in the ledger: the turn a hook belongs to (currentTurn, openTurn), a turn that
// ended without its Stop hook, as the person stopped it or a hook of theirs held their message back
// (endTurnWithoutStop, stoppedDialogs, forgetHeldBack, as its transcript shows) or as its Claude
// Code or terminal went (cutOff), and the dialogs of a turn that did end the person refused in its
// terminal (refusedDialogs), and a message a hook held back that nobody saw (unseenHeldBack), with the
// decisions they close or open (decisions.ts). What
// goes into the worker's terminal (deliver, carryUnheard) is worker.ts's. This module takes no
// terminal, and imports none of worker.ts, hooks.ts or land.ts.

// The prompt of a turn nod did not send: one a person typed into the worker's terminal, or one
// Claude Code went on to by itself. What a person typed follows it on the next line, as the prompt
// of a turn or as a message that went into one (onPrompt), so the reviewer reads it as theirs.
export const TYPED = '(typed into the terminal)'
export const typedHere = (text: string): boolean => text.startsWith(TYPED)
// What a decision a turn showed gets once that turn is cut off with its terminal or Claude Code.
export const CUT = '(the turn was cut off)'
// What a permission decision gets once the person stopped its turn with Escape (stoppedDialogs).
export const STOPPED_DIALOG = '(the person stopped its turn)'
// What a permission decision gets once its turn ended and its transcript shows the person refused
// the call in the worker's terminal (refusedDialogs).
export const DENIED_HERE = '(denied in the terminal)'

// Takes out of the ledger the last words a person typed into turn `open` once a hook of theirs held
// that message back (endedWithoutStop): Claude Code never took it in, so neither the review nor the
// worker goes by it, and what they type instead is what counts. Only if no message in the whole
// transcript has those words: a held-back message may also keep nod's hook from recording it, and
// then the last words recorded are ones Claude Code did take in, maybe long before. A transcript
// that cannot be read leaves them.
// ponytail: words Claude Code keeps otherwise than the hook got them read as never taken in (heardOf).
export function forgetHeldBack(ledger: Ledger, home: string, open: Attempt): void {
  const last = ledger
    .messages(open.taskId)
    .findLast((m) => m.attemptId === open.id && typedHere(m.text))
  const words = last?.text ?? (typedHere(open.prompt) ? open.prompt : TYPED)
  if (words === TYPED) return
  const lines = transcriptLines(ledger, home, open.taskId, open.sessionId)
  if (lines === null) return
  if (heardOf(lines, words.slice(TYPED.length + 1)) !== 'lost') return
  if (last === undefined) ledger.setPrompt(open.id, TYPED)
  else ledger.forgetMessage(last.id)
}

// currentAttempt's turn, in the ledger only, with what it closed and with what, for the caller to
// announce.
export function currentTurn(
  ledger: Ledger,
  taskId: number,
  sessionId: string,
): { id: number; closed: Decision[]; why: string } {
  const turn = openTurn(ledger, taskId, sessionId)
  // A turn nod sent closed these as it started (deliver). One the prompt hook opened leaves them
  // to here, the turn's end as before it was opened at its start, so a turn the person stops
  // (Escape, no Stop) leaves the question open and the task waiting on it. What the person typed in
  // it so far answers them, all of it, in order: the worker took it in after what it asked, and a
  // turn they stopped takes what they type next. One with no words of theirs (Claude Code went on
  // by itself, or a hook of theirs held them back) went on without an answer.
  if (!typedHere(turn.prompt)) return { id: turn.id, closed: [], why: WENT_ON }
  const said = ledger.messages(taskId).filter((m) => m.attemptId === turn.id)
  const words = [turn.prompt, ...said.map((m) => m.text)]
    .filter((t) => typedHere(t) && t !== TYPED)
    .map((t) => t.slice(TYPED.length + 1))
  const why = words.length === 0 ? WENT_ON : words.join('\n')
  const asked = (d: Decision) => ASKED.includes(d.reason) && d.attemptId !== turn.id
  const closed = closeDecisions(ledger, taskId, asked, why)
  if (words.length > 0) noticeAnswered(ledger, closed)
  goesOn(ledger, taskId, closed)
  return { id: turn.id, closed, why }
}

// The task's open turn, or one opened as a turn nod did not send, with `prompt`. In one transaction
// with the look, as deliver opens its turns in one, so of a hook and a message at once only one
// opens it. `taken`: what goes into the ledger with a turn found open, in that transaction.
export function openTurn(
  ledger: Ledger,
  taskId: number,
  sessionId: string,
  prompt = TYPED,
  taken: (open: Attempt) => void = () => {},
): Attempt {
  return ledger.db
    .transaction((): Attempt => {
      const open = ledger.openAttempt(taskId)
      if (open !== null) {
        taken(open)
        return open
      }
      const id = ledger.startAttempt({
        taskId,
        kind: 'followup',
        decisionId: null,
        sessionId,
        prompt,
      })
      return ledger.attempt(id)
    })
    .immediate()
}

// Ends the open turn a person typed in once its transcript shows it ended without a Stop hook: they
// stopped it with Escape (no Stop, measured on 2.1.290), or a hook of theirs held the message back
// before it became a turn. Open for good, it would keep its terminal, take the next message as one
// of its own, hold restarts back, and read as cut off once Claude Code starts again. Not one with a
// decision open, a permission dialog the person stopped say: closing that would leave its task
// waiting on nothing, so it goes as before, closed by the next turn's Stop, or cut off. Words of a
// message held back leave the ledger (forgetHeldBack), also from a turn nod sent that a person
// typed into, which is not theirs to end here. While another message is on its way in (onItsWay), one
// held back ends nothing: that may start the turn. Errors only go to stderr: what calls this goes on as
// before.
// ponytail: reads the transcript's end, in Claude Code's own format; a format that changes reads as
// not ended, which leaves the turn open as before.
export function endTurnWithoutStop(ledger: Ledger, home: string, taskId: number): void {
  const open = ledger.openAttempt(taskId)
  if (open === null) return
  const theirs = typedHere(open.prompt)
  const said = ledger.messages(taskId).some((m) => m.attemptId === open.id && typedHere(m.text))
  if (!theirs && !said) return
  const lines = transcriptTail(ledger, home, open)
  const why = endOfTurn(ledger, open, lines)
  if (why === HELD_BACK && onItsWay(lines)) return
  if (why === HELD_BACK) forgetHeldBack(ledger, home, open)
  if (!theirs || why === null) return
  if (ledger.decisions(taskId).some((d) => d.answer === null && d.attemptId === open.id)) return
  ledger.failOpenAttempt(open.id, why)
}

// nod's prompt hook, which puts a message into the ledger, runs beside the hook that holds it back, and
// may end after it (by up to 93 ms in nine measured, longer on a busy machine).
const HELD_SLACK_MS = 10_000

// How the open turn `open`, whose transcript ends with `lines` (transcriptTail), ended, if without a
// Stop hook (endedWithoutStop). A message a hook held back before the turn opened, or before it took
// its last message, is another's, and Claude Code has yet to write down what came since.
export function endOfTurn(ledger: Ledger, open: Attempt, lines: string[]): string | null {
  const opened = Date.parse(open.startedAt)
  const why = endedWithoutStop(lines, opened - HELD_SLACK_MS)
  if (why !== HELD_BACK) return why
  const took = Math.max(opened, ...messagesIn(ledger, open).map((m) => Date.parse(m.createdAt)))
  return (lastHeldBack(lines)?.at ?? Number.NaN) < took - HELD_SLACK_MS ? null : why
}

const messagesIn = (ledger: Ledger, turn: Attempt): Message[] =>
  ledger.messages(turn.taskId).filter((m) => m.attemptId === turn.id)

// What of the open turn `open`, whose transcript ends with `lines` (transcriptTail), the person is told
// once a hook of theirs held back its message as the worker rested: one Claude Code gave the worker by
// itself (a background agent's report), or nod's own. So no turn came, and nobody saw it. Null for any
// other turn, and for what a person typed, which they saw held back. Not what was held back or the
// hook's reason, which is for the person alone and may quote it: a decision's question goes to the
// project's session, past the same hook. Nor the hook's command, which what Claude Code shows does not
// tell apart from a reason.
// ponytail: a turn another of these closed first (endTurnWithoutStop, before the tick looks) is not
// told of; a task that waited on that report is asked about once it waited too long (overdueWaits).
// A message of nod's whose words the hook hides is told of as any quiet turn (restingTurns).
export function unseenHeldBack(
  ledger: Ledger,
  open: Attempt,
  lines: string[],
): { why: string; done: string } | null {
  const held = lastHeldBack(lines)
  if (held === null || onItsWay(lines)) return null
  if (endOfTurn(ledger, open, lines) !== HELD_BACK) return null
  const told = messagesIn(ledger, open).map((m) => m.text)
  const last = spoken(held.shown.replace(PASTE_WRAP, ''))
  const nods = [open.prompt, ...told].some(
    (text) => !typedHere(text) && spoken(text) !== '' && last.endsWith(spoken(text)),
  )
  if (!nods && (open.prompt !== TYPED || told.some(typedHere))) return null
  const whose = nods
    ? 'the message nod sent'
    : "a message Claude Code gave the worker by itself, such as a background agent's report"
  const how = nods
    ? 'Have the answer say it again without what the hook stops.'
    : 'Have the worker ask for it again without what the hook stops, or go on without it.'
  return {
    why: `A UserPromptSubmit hook held back ${whose}, so no turn came of it.`,
    done: `Nothing of it is done. ${how}`,
  }
}

// Closes the permission decisions of the open turn once its transcript shows the person stopped it
// with Escape: the dialog went with the turn (no Stop, 2.1.290). Since the dialog's decision opens
// as it shows (onPermissionAsk), one they answered so within seconds is a decision too. Only before
// a message, nod's (deliver) or one they type (onPrompt), which goes on past it at once: elsewhere
// the decision stays as before, so a typed turn it closes does not leave its task running with no
// turn. A transcript that cannot be read leaves it open (transcriptTail).
// ponytail: the prompt hook runs before Claude Code writes the message to the transcript, as a
// message a hook holds back leaves none (2.1.310), so its end still shows the stop; not measured
// with a dialog stopped.
// ponytail: reads the transcript's end as endTurnWithoutStop does; a format that changes leaves
// the decision open, as before.
export function stoppedDialogs(ledger: Ledger, home: string, taskId: number): Decision[] {
  const open = ledger.openAttempt(taskId)
  if (open === null || asking(ledger, taskId, open.id) === undefined) return []
  if (endedWithoutStop(transcriptTail(ledger, home, open)) !== STOPPED_TURN) return []
  const ofTurn = (d: Decision) => d.reason === 'permission' && d.attemptId === open.id
  const closed = closeDecisions(ledger, taskId, ofTurn, STOPPED_DIALOG)
  noticeAnswered(ledger, closed)
  goesOn(ledger, taskId, closed)
  return closed
}

// Closes the permission decisions of turn `attemptId`, which ended (its Stop), whose call the person
// refused in the worker's terminal, as its transcript's end shows: the last call of the worker's
// that the decision asks about (permissionQuestion) is one they refused (toolCalls). So the
// project's session hears they answered (noticeAnswered). The others are left to close as the turn
// ended: a dialog they let run that onToolRan did not match, or one nod cannot find a call of (a
// subagent's, worded from the screen), which nothing tells apart from one they refused. Reads the
// transcript only for a turn with such a decision open.
// ponytail: the last call of the same command decides, so a refused one run again and let through
// in the same turn reads as let through, and two dialogs of one command in a turn as one.
export function refusedDialogs(
  ledger: Ledger,
  home: string,
  taskId: number,
  attemptId: number,
): Decision[] {
  const ofTurn = (d: Decision) => d.reason === 'permission' && d.attemptId === attemptId
  if (!ledger.decisions(taskId).some((d) => d.answer === null && ofTurn(d))) return []
  const calls = toolCalls(transcriptTail(ledger, home, ledger.attempt(attemptId)))
  const refused = (d: Decision) =>
    calls.findLast((c) => permissionQuestion(c.name, c.input) === d.question)?.refused === true
  const closed = closeDecisions(ledger, taskId, (d) => ofTurn(d) && refused(d), DENIED_HERE)
  noticeAnswered(ledger, closed)
  return closed
}

// A turn a person typed that ended without a Stop (endTurnWithoutStop): it ran no turn of the
// worker's, or none that went anywhere.
export const noTurn = (a: Attempt): boolean =>
  typedHere(a.prompt) && (a.error === STOPPED_TURN || a.error === HELD_BACK)

// A turn that ended without its Stop hook, because its Claude Code or terminal went. It may have
// done part of its work, so the root session or the person decides how it goes on instead of nod
// running it again. A permission or trust prompt it was showing went with it. `done`: what of it may
// be done, for one that never took its message. `quoted`: whether the question shows the turn's
// message. Returns whether it raised the decision.
export async function cutOff(
  ledger: Ledger,
  home: string,
  taskId: number,
  attempt: Attempt,
  why: string,
  done = 'The turn did not finish, and part of it may be done.',
  quoted = true,
): Promise<boolean> {
  // Taken first, in one statement: of two that find the turn open at once (ticks, say), one raises
  // the decision. A message sent while Claude Code started again may have run it to its end since.
  if (!ledger.failOpenAttempt(attempt.id, why.split('\n')[0] ?? why)) return false
  const closed = closeDecisions(ledger, taskId, (d) => d.attemptId === attempt.id, CUT)
  await announce(home, ledger.get(taskId), closed, CUT)
  const owes = closed.some((d) => d.reason === 'stuck')
    ? '\nA message that had not gone in goes to the worker after the next turn.'
    : ''
  const on = quoted ? ` It was on:\n> ${oneLine(withoutRebuilt(attempt.prompt), 200)}` : ''
  await decide(
    ledger,
    home,
    taskId,
    attempt.id,
    'interrupted',
    `${why}\n${done}${on}\nAnswer with how to go on, such as to check what is done and carry on; the answer goes into the same conversation.${owes}`,
  )
  return true
}
