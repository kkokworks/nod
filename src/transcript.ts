import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { configDir, transcriptPath } from './account'
import type { Attempt, Ledger } from './ledger'
import { message } from './proc'
import { jsonOrNull } from './report'
import { pasted } from './tmux'

// Reading the transcript Claude Code keeps of a worker's session (JSONL): whether there is one, its
// lines or its end, how its last turn ended, whether a tool runs, what became of a message pasted in
// while a turn ran, which tool calls the person refused or auto mode denied, and whether a subagent
// runs in the background. It only reads: what nod changes in the ledger by it is turns.ts's
// (endTurnWithoutStop, forgetHeldBack, stoppedDialogs, refusedDialogs, unseenHeldBack), worker.ts's
// (carryUnheard, restingTurns) and allow.ts's (unjudged). This module imports none of worker.ts,
// hooks.ts or land.ts.

// How Claude Code marks a turn the person stopped (endTurnWithoutStop), how much of the
// transcript's end is read for it, and what a typed turn that ended without a Stop ends with in the
// ledger.
const STOP_MARK = '[Request interrupted by user'
const TRANSCRIPT_TAIL = 256 * 1024
export const STOPPED_TURN = 'the person stopped it (Escape)'
export const HELD_BACK = 'a hook held the message back'
// How long the hooks of a message may keep it on its way in (onItsWay): Claude Code's own limit for
// most of them.
const PROMPT_HOOKS_MS = 60_000

// The lines of the transcript of a task's session; null for one there is none of, or that cannot
// be read, which goes to stderr only.
export function transcriptLines(
  ledger: Ledger,
  home: string,
  taskId: number,
  sessionId: string,
): string[] | null {
  try {
    const file = transcriptOf(ledger, home, taskId, sessionId)
    return file === null ? null : readFileSync(file, 'utf8').split('\n')
  } catch (error) {
    console.error(`nod: could not read the transcript of task n${taskId}: ${message(error)}`)
    return null
  }
}

// The lines at the end (TRANSCRIPT_TAIL) of the transcript of turn `open`'s session; none for one
// there is none of, or that cannot be read, which goes to stderr only.
export function transcriptTail(ledger: Ledger, home: string, open: Attempt): string[] {
  try {
    const file = transcriptOf(ledger, home, open.taskId, open.sessionId)
    return file === null ? [] : fileTail(file)
  } catch (error) {
    console.error(`nod: could not read the transcript of task n${open.taskId}: ${message(error)}`)
    return []
  }
}

// The lines in the last `bytes` of the transcript `file`; the first may be cut.
export function fileTail(file: string, bytes = TRANSCRIPT_TAIL): string[] {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const end = Buffer.alloc(Math.min(size, bytes))
    readSync(fd, end, 0, end.length, size - end.length)
    return end.toString().split('\n')
  } finally {
    closeSync(fd)
  }
}

// How long the transcript of a task's session is, in bytes; 0 for one there is none of yet.
export function transcriptSize(
  ledger: Ledger,
  home: string,
  taskId: number,
  sessionId: string,
): number {
  const file = transcriptOf(ledger, home, taskId, sessionId)
  return file === null ? 0 : statSync(file).size
}

// The lines the transcript of a task's session got past `from` (transcriptSize); none for one there
// is none of, or that cannot be read, which goes to stderr only.
export function transcriptSince(
  ledger: Ledger,
  home: string,
  taskId: number,
  sessionId: string,
  from: number,
): string[] {
  try {
    const file = transcriptOf(ledger, home, taskId, sessionId)
    return file === null ? [] : readFileSync(file).subarray(from).toString().split('\n')
  } catch (error) {
    console.error(`nod: could not read the transcript of task n${taskId}: ${message(error)}`)
    return []
  }
}

// Where Claude Code keeps the transcript of the task's session `sessionId`: in the account its
// worker runs as, where '' is Claude Code's default folder and null an account nod never recorded.
export function transcriptOf(
  ledger: Ledger,
  home: string,
  taskId: number,
  sessionId: string,
): string | null {
  const { account } = ledger.get(taskId)
  return transcriptPath(account === null ? configDir(home) : account || null, sessionId)
}

// The transcripts of the subagents of the session whose transcript is the file `path`: in a folder
// beside it, and the folders in that (a workflow's).
export function subagentsOf(path: string): string[] {
  const beside = join(path.replace(/\.jsonl$/, ''), 'subagents')
  if (!existsSync(beside)) return []
  return readdirSync(beside, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(beside, f))
}

const DerivedFrom = z.object({
  type: z.literal('derived-from'),
  sessions: z.array(z.object({ id: z.string() })),
})
const ForkedFrom = z.object({ forkedFrom: z.object({ sessionId: z.string() }) })

// The sessions Claude Code made the session of the transcript `file` from, and where its own rows
// begin (madeFrom). Null for a session made from none, and for a file that cannot be read.
export function derivedFrom(file: string): { sessions: string[]; at: number } | null {
  let text: Buffer
  try {
    text = readFileSync(file)
  } catch {
    return null
  }
  return madeFrom(text)
}

// The sessions Claude Code made the session of the transcript `text` from, and where in it, in bytes,
// the new session's own rows begin; null for one made from none. Claude Code makes one as it goes on
// in a copy of a session another account started, the choice its dialog "This session belongs to
// another account" offers, under a new session ID, in one of two ways. Each row it copied says the
// new ID, and the one it had in its own `forkedFrom.sessionId`; its own rows begin after the last of
// those, which have none (56 copies of 2026-12, nod's sessions' and others', each naming one ID
// there: the latest it went on from). Or its last `derived-from` row, which comes after the rows it
// copied, those of a copy too, names them (`via: branch`), its own rows from there (2.1.340, whose
// copied rows keep the session ID they had). Most copies of 2026-12 (46 of the 56) have both, the
// derived-from row a few rows of no turn after the copied ones, naming the oldest first every session
// of the line it came down, those it compacted or resumed in too (`via: compact`, `resume`). So the
// forkedFrom IDs come first, the latest first, then those of the last derived-from row; and its own
// rows begin after the copied ones: a derived-from row may come later, as it compacts, and one of a
// copy that had none may name only the session itself (as one with no copy before it does).
export function madeFrom(text: Buffer): { sessions: string[]; at: number } | null {
  let at = -1
  const sessions = new Set<string>()
  // Inside a message's text the words are escaped, so only a row's own key matches.
  for (const { row, end } of rowsWith(text, '"forkedFrom":{')) {
    // Only one at the row's top: a row may hold one inside another object.
    const copied = ForkedFrom.safeParse(row)
    if (!copied.success) continue
    if (at === -1) at = Math.min(end + 1, text.length)
    sessions.add(copied.data.forkedFrom.sessionId)
  }
  for (const { row, start } of rowsWith(text, '"type":"derived-from"')) {
    const made = DerivedFrom.safeParse(row)
    if (!made.success) continue
    for (const { id } of made.data.sessions) sessions.add(id)
    if (at === -1) at = start
    break
  }
  return at === -1 ? null : { sessions: [...sessions], at }
}

// The rows of the JSONL `text` that hold `mark`, the last first, each once: where it starts and where
// its line break is (the end of `text` for none), and what it parses to.
function* rowsWith(text: Buffer, mark: string) {
  // From the end: lastIndexOf from -1 would start at the end again.
  for (let i = text.lastIndexOf(mark); i !== -1; i = i === 0 ? -1 : text.lastIndexOf(mark, i - 1)) {
    const start = text.lastIndexOf('\n', i) + 1
    const found = text.indexOf('\n', i)
    const end = found === -1 ? text.length : found
    yield { row: jsonOrNull(text.subarray(start, end).toString()), start, end }
    i = start
  }
}

// Whether Claude Code keeps a transcript of session `sessionId` in the config dir `config`.
export function hasTranscript(config: string | null, sessionId: string): boolean {
  return transcriptPath(config, sessionId) !== null
}

const TranscriptEntry = z.object({
  type: z.string(),
  subtype: z.string().optional().catch(undefined),
  timestamp: z.string().optional().catch(undefined),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional().catch(undefined),
  queueTranscriptOnly: z.boolean().optional().catch(undefined),
  interruptedByShutdown: z.boolean().optional(),
  // A reply Claude Code wrote for an API error that ended the turn (turnOver).
  isApiErrorMessage: z.boolean().optional().catch(undefined),
  promptSubmitEnding: z.object({ promptKept: z.unknown() }).partial().optional().catch({}),
  message: z.object({ content: z.unknown() }).optional(),
  // Of Claude Code's queue (heardOf); an entry they do not fit still reads.
  operation: z.string().optional().catch(undefined),
  content: z.unknown().optional(),
  attachment: z.object({ type: z.string(), prompt: z.unknown() }).optional().catch(undefined),
})
type Row = z.infer<typeof TranscriptEntry>

// The rows of a transcript's end `lines` (transcriptTail) that say how its last turn stands, the last
// first: the person's, the worker's and Claude Code's own (system) in the main thread, not a
// subagent's (sidechain). Not the person's rows that are no turn: a meta row; one Claude Code keeps
// for the record only (`queueTranscriptOnly`: the notice that a background agent finished, whose
// report comes as a message of its own, which Claude Code leaves out too as it looks for a turn,
// 2.1.328); what a local command such as /exit leaves.
function* turnRows(lines: string[]): Generator<Row> {
  for (const line of lines.toReversed()) {
    const parsed = TranscriptEntry.safeParse(jsonOrNull(line))
    if (!parsed.success || parsed.data.isSidechain === true) continue
    const row = parsed.data
    if (row.type === 'user') {
      if (row.isMeta === true || row.queueTranscriptOnly === true || localCommand(row)) continue
    }
    if (['user', 'assistant', 'system'].includes(row.type)) yield row
  }
}

// How the last turn in a transcript's end `lines` (transcriptTail) ended, if without a Stop hook;
// null if it did not, or for all this can tell. Read as Claude Code reads its own transcript
// (2.1.310's binary): the last message of the person's or the worker's (turnRows) decides. The
// person's stop
// is their message `[Request interrupted by user…]`, in a text block, so a tool's output holding
// the words is none, and not one Claude Code marks as written as it shut down
// (`interruptedByShutdown`), a turn cut off. A message a hook held back leaves no message of the
// person's but a system entry with `promptSubmitEnding` (measured on 2.1.310 with `claude -p`). So
// does one held back while a turn runs, a background agent's report say, which goes on past it: right
// after a tool's result, where Claude Code gives a turn what waits for it (read from nod's own
// workers, 2.1.312 to 2.1.330), or after a message that started the turn along with it (2.1.330's
// binary). So one after a row of the person's is none of its end, but for their stop, or a row from
// before `since`, when that turn began: a turn cut off there. Nor counts what bash mode left, or the
// held-back message itself, which a hook that stops it (`continue: false`) keeps in the conversation
// with no turn (`promptKept`, 2.1.330's binary).
export function endedWithoutStop(lines: string[], since = 0): string | null {
  let held = false
  let kept = 0
  for (const row of turnRows(lines)) {
    if (row.type === 'system') {
      held ||= row.promptSubmitEnding !== undefined
      if (row.promptSubmitEnding?.promptKept === true) kept++
      continue
    }
    const stopped = row.type === 'user' && says(row, STOP_MARK)
    if (held) {
      if (row.type === 'user' && says(row, '<bash-')) continue
      if (row.type === 'user' && resultsOf(row).length === 0 && kept-- > 0) continue
      const before = Date.parse(row.timestamp ?? '') < since
      return row.type === 'user' && !stopped && !before ? null : HELD_BACK
    }
    if (row.type === 'assistant') return null
    return stopped && row.interruptedByShutdown !== true ? STOPPED_TURN : null
  }
  return held ? HELD_BACK : null
}

// Whether the last turn in a transcript's end `lines` (fileTail) is over, so its session rests at
// the prompt: Claude Code wrote the turn's end (`turn_duration`, after its Stop hooks), the person
// stopped it, an API error ended it (an `isApiErrorMessage` reply, with no `turn_duration` after it
// in about half of 113 measured, and never a reply of the model's, 2.1.332), or a compaction came
// last (`compact_boundary` and its summary: /compact, or one Claude Code makes while idle; one made
// in a turn has the turn's rows after it). What bash mode (`!`) leaves is no turn. Any other row of
// the person's or the model's (turnRows) is a turn going on: a prompt, a tool's call or result, a
// reply whose Stop hooks run. Null when `lines` hold no such row (nothing said yet, too few lines).
// ponytail: a turn that ended with none of these written (its Claude Code ended in it, or the
// person stopped it before a word) reads as going on until the next, and one compacted in a turn as
// over until its next row; nod shows it so only while a Claude Code runs the session (sessionState
// in screens.ts).
export function turnOver(lines: string[]): boolean | null {
  for (const row of turnRows(lines)) {
    if (row.type === 'system') {
      if (row.subtype === 'turn_duration' || row.subtype === 'compact_boundary') return true
      continue
    }
    if (row.isCompactSummary === true || (row.type === 'user' && says(row, '<bash-'))) continue
    if (row.type === 'assistant') return row.isApiErrorMessage === true
    return says(row, STOP_MARK)
  }
  return null
}

// turnOver of the transcript `file`, read back from its end by four times as much each time until
// a row says (Claude Code writes what a /compact attached after it, 400 KB measured, 2.1.332).
// ponytail: one with no turn row reads it whole; one of 69 MB read whole took about 50 ms.
export function lastTurnOver(file: string): boolean | null {
  const size = statSync(file).size
  for (let bytes = TRANSCRIPT_TAIL; ; bytes *= 4) {
    const over = turnOver(fileTail(file, bytes))
    if (over !== null || bytes >= size) return over
  }
}

// Whether `lines` end with a message Claude Code queued, or took from its queue, with nothing written
// of what came of it: its prompt hooks run (2.1.314 to 2.1.330, about 100 ms). One from longer ago than
// they may take waits for something else, or went with its Claude Code.
export function onItsWay(lines: string[]): boolean {
  for (const line of lines.toReversed()) {
    const row = TranscriptEntry.safeParse(jsonOrNull(line)).data
    if (row?.type === 'queue-operation') {
      const age = Date.now() - Date.parse(row.timestamp ?? '')
      return ['enqueue', 'dequeue'].includes(row.operation ?? '') && age < PROMPT_HOOKS_MS
    }
    if (['user', 'assistant', 'system'].includes(row?.type ?? '')) return false
  }
  return false
}

// The last message a hook held back in `lines`: when, and what Claude Code shows of it, the hook's
// reason, then the message's words unless the hook hides them (2.1.328). NaN and '' once Claude Code
// keeps it otherwise.
export function lastHeldBack(lines: string[]): { at: number; shown: string } | null {
  for (const row of turnRows(lines)) {
    if (row.promptSubmitEnding === undefined) continue
    const shown = typeof row.content === 'string' ? row.content : ''
    return { at: Date.parse(row.timestamp ?? ''), shown }
  }
  return null
}

// A tool call with no result: the tool's name and when it was made (an ISO time; '' for a row that
// does not say). Never its input, which may hold a secret.
export type OpenCall = { tool: string; at: string }

// The oldest tool call of the last turn in `lines` that still has no result, not counting the tools
// `except`; null for none. It runs, or its dialog shows.
export const oldestOpenCall = (lines: string[], except: string[] = []): OpenCall | null =>
  lastTurnCalls(lines, except).oldest

// Whether a tool call of the last turn in `lines` still has no result (oldestOpenCall).
export const toolRuns = (lines: string[]): boolean => oldestOpenCall(lines) !== null

// oldestOpenCall, and whether `lines` reach back to where the last turn began. A turn's first message
// or the last one's end (`turn_duration`) is as far back as it looks.
// ponytail: a call whose result went with the Claude Code that ran it reads as running until the next
// turn; one before `lines` (results that long of calls run at once) reads as none, unless they are
// lastTurnLines.
function lastTurnCalls(
  lines: string[],
  except: string[] = [],
): { oldest: OpenCall | null; begun: boolean } {
  const done = new Set<unknown>()
  let oldest: OpenCall | null = null
  for (const row of turnRows(lines)) {
    if (row.type === 'system') {
      if (row.subtype === 'turn_duration') return { oldest, begun: true }
      continue
    }
    if (row.type === 'user') {
      const results = resultsOf(row)
      if (results.length === 0) return { oldest, begun: true }
      for (const id of results) done.add(id)
      continue
    }
    for (const b of blocksOf(row).toReversed()) {
      if (b?.type !== 'tool_use' || done.has(b.id) || except.includes(b.name)) continue
      oldest = { tool: typeof b.name === 'string' ? b.name : '', at: row.timestamp ?? '' }
    }
  }
  return { oldest, begun: false }
}

// The end of the transcript `file` back to where its last turn began, read by four times as much
// each time as lastTurnOver does.
// ponytail: parses a turn going on whole each time.
export function lastTurnLines(file: string): string[] {
  const size = statSync(file).size
  for (let bytes = TRANSCRIPT_TAIL; ; bytes *= 4) {
    const lines = fileTail(file, bytes)
    if (bytes >= size || lastTurnCalls(lines).begun) return lines
  }
}

// What became of a message pasted into a worker's Claude Code while a turn ran (heardOf).
type Fate = 'heard' | 'queued' | 'lost'

// What became of `text`, pasted into a worker's Claude Code while a turn ran, as the transcript
// `lines` show it (2.1.310, read from nod's own workers). Claude Code queues it (a
// `queue-operation` entry, `enqueue`, one of several lines wrapped in `<pasted_content>`), and
// takes it out of the queue (`remove`) as it gives it to the worker at the turn's next tool call,
// in an `attachment` entry of type `queued_command`, or (`dequeue`) as it runs it as a turn of its
// own once the turn ends. One that waited in the prompt file while Claude Code started again
// (deliver) is in the first message of that start, a `user` entry, with no queue. The last entry
// with the words decides, so words sent again count from their last. 'lost': no entry, so Claude
// Code never had it.
// ponytail: reads the whole transcript, parsing only the lines with the words; words Claude Code
// changed otherwise (spoken) read as lost and go twice.
export function heardOf(lines: string[], text: string): Fate {
  const sent = spoken(text)
  // Claude Code takes no blank message.
  if (sent === '') return 'heard'
  // Lines to parse: the longest piece no tab can have changed, as the line may hold either.
  const piece = sent.split(TAB_AS_PASTED).reduce((a, b) => (b.length > a.length ? b : a))
  const words = JSON.stringify(piece).slice(1, -1)
  let fate: Fate = 'lost'
  for (const line of lines) {
    if (!line.includes(words)) continue
    const parsed = TranscriptEntry.safeParse(jsonOrNull(line))
    if (!parsed.success || parsed.data.isSidechain === true || parsed.data.isMeta === true) continue
    const { type, operation, content, attachment, message } = parsed.data
    const said =
      type === 'queue-operation'
        ? [content]
        : type === 'user'
          ? textsOf(message?.content)
          : attachment?.type === 'queued_command'
            ? [attachment.prompt]
            : []
    const held = said.filter((s) => typeof s === 'string')
    if (!held.some((s) => holds(s, text))) continue
    fate = type === 'queue-operation' && operation === 'enqueue' ? 'queued' : 'heard'
  }
  return fate
}

// How a paste of several lines comes back: wrapped, in the transcript and in the prompt hook.
export const PASTE_WRAP = /<\/?pasted_content\b[^>]*>/g

// What Claude Code makes of a tab in a paste (2.1.319's binary). One message it started with, from
// its arguments, may keep its tabs, so both sides are read this way.
const TAB_AS_PASTED = '    '

// The words of a message as they show once Claude Code has it.
export const spoken = (text: string): string => pasted(text).trim().replaceAll('\t', TAB_AS_PASTED)

// Whether what Claude Code has of a message, `said`, is the message `text`: its words in whole lines,
// as a paste comes wrapped and a start's arguments hold it among others. The same words inside a
// longer sentence are another message, which a person may type with `text` still to go.
export const holds = (said: string, text: string): boolean =>
  `\n${spoken(said.replace(PASTE_WRAP, '\n'))}\n`.includes(`\n${spoken(text)}\n`)

// A short mark of a message, the same for what nod pastes and what the prompt hook gets of it.
export const promptMark = (prompt: string): string =>
  Bun.hash(spoken(prompt.replace(PASTE_WRAP, ''))).toString(36)

// What Claude Code gives the worker as a tool's result once the person refused it in its permission
// dialog, with or without words of theirs after it, and once they stopped it with Escape (2.1.316's
// binary: a turn's own dialog, not a subagent's, whose refusal says "Permission for this tool use
// was denied"; nor a rule's or a hook's, which say why).
const REFUSED = "The user doesn't want to proceed with this tool use."

// A tool call of the worker's, not a subagent's (sidechain), in a transcript's end `lines`
// (transcriptTail), oldest first, and whether the person refused it (REFUSED).
export type ToolCall = { name: string; input: Record<string, unknown>; refused: boolean }

const ToolUse = z.object({
  type: z.literal('tool_use'),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
})
const ToolResult = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z.unknown(),
})

// The worker's tool calls in `lines`, and which the person refused, as Claude Code keeps them: a
// `tool_use` block of an assistant message, and its `tool_result` in a user message after it.
// ponytail: matched by Claude Code's own words, undocumented; words it changes read as no refusal.
export function toolCalls(lines: string[]): ToolCall[] {
  const calls = new Map<string, ToolCall>()
  for (const line of lines) {
    const parsed = TranscriptEntry.safeParse(jsonOrNull(line))
    if (!parsed.success || parsed.data.isSidechain === true) continue
    const { type, message } = parsed.data
    const blocks = Array.isArray(message?.content) ? message.content : []
    for (const block of blocks) {
      const use = type === 'assistant' ? ToolUse.safeParse(block) : null
      if (use?.success) {
        const { id, name, input } = use.data
        calls.set(id, { name, input, refused: false })
      }
      const result = type === 'user' ? ToolResult.safeParse(block) : null
      const call = result?.success ? calls.get(result.data.tool_use_id) : undefined
      if (result?.success && call !== undefined && result.data.is_error === true) {
        call.refused = textsOf(result.data.content).some(
          (t) => typeof t === 'string' && t.startsWith(REFUSED),
        )
      }
    }
  }
  return [...calls.values()]
}

// How Claude Code words, and marks, a tool's result that auto mode's check denied as unsafe (2.1.331's
// binary; on all 13 such results of nod's workers' last two weeks, 2.1.321 to 2.1.331). One the check
// gave no verdict on has other words, and `classifier:auto-mode:unavailable`.
const DENIED =
  /^Permission for this action (was denied by the Claude Code auto mode classifier|has been denied)\b/
const MAY_BE_DENIED = /Permission for this action|"classifier:auto-mode"/
const Denied = z.object({
  permissionDecision: z.object({
    decision: z.literal('reject'),
    reasonCode: z.literal('classifier:auto-mode'),
  }),
})

// Whether auto mode's check denied a call as unsafe in the session whose transcript is the file
// `path`, or in a subagent of it, ever: what the check counts toward asking the person goes on past a
// turn. Throws when the transcript, or that of the subagent `agentId`, cannot be read.
// ponytail: a call denied beside the one asked about, in the same response, may not be in it yet.
export function autoModeDenied(path: string, agentId: string | undefined): boolean {
  const agents = subagentsOf(path)
  if (agentId !== undefined && !agents.some((f) => basename(f) === `agent-${agentId}.jsonl`)) {
    throw new Error(`no transcript of subagent ${agentId}`)
  }
  return [path, ...agents].some((file) => {
    const text = readFileSync(file, 'utf8')
    return MAY_BE_DENIED.test(text) && text.split('\n').some(denies)
  })
}

const SubagentMeta = z.object({ requestShape: z.string() })

// Whether the subagent `agentId` of the session whose transcript is the file `path` was started to run
// in the background, as Claude Code keeps it beside that subagent's transcript (2.1.326 to 2.1.332; of
// all 13 whose dialogs became decisions, read from nod's own workers). False for all this can tell.
export function inBackground(path: string, agentId: string): boolean {
  const transcript = subagentsOf(path).find((f) => basename(f) === `agent-${agentId}.jsonl`)
  const meta = transcript?.replace(/\.jsonl$/, '.meta.json')
  if (meta === undefined || !existsSync(meta)) return false
  const parsed = SubagentMeta.safeParse(jsonOrNull(readFileSync(meta, 'utf8')))
  return parsed.data?.requestShape === 'background'
}

// A line that may be one, and does not read, counts as one.
function denies(line: string): boolean {
  if (!MAY_BE_DENIED.test(line)) return false
  const json = jsonOrNull(line)
  const row = TranscriptEntry.safeParse(json)
  if (!row.success || Denied.safeParse(json).success) return true
  return blocksOf(row.data).some((block) => {
    const result = ToolResult.safeParse(block)
    return (
      result.success &&
      result.data.is_error === true &&
      textsOf(result.data.content).some((t) => typeof t === 'string' && DENIED.test(t))
    )
  })
}

// What a local command such as /exit leaves in the transcript, the command and its output.
const localCommand = (row: Row): boolean =>
  textsOf(row.message?.content).some(
    (t) => typeof t === 'string' && /^<(command-|local-command-)/.test(t),
  )

// The blocks of a transcript row's message, and the tool calls whose results it holds, by their ids.
const blocksOf = (row: Row) => (Array.isArray(row.message?.content) ? row.message.content : [])
const resultsOf = (row: Row): unknown[] =>
  blocksOf(row).flatMap((b) => (b?.type === 'tool_result' ? [b.tool_use_id] : []))

// Whether a text of a transcript row's message starts with `mark`.
const says = (row: Row, mark: string): boolean =>
  textsOf(row.message?.content).some((t) => typeof t === 'string' && t.startsWith(mark))

// The text of a transcript message's `content`: a string, or the text blocks of a list.
export const textsOf = (content: unknown): unknown[] =>
  Array.isArray(content)
    ? content.flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
    : [content]
