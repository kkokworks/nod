import { z } from 'zod'
import { type Ledger, now, queryBuilder, runQuery } from './ledger'
import { jsonOrNull } from './report'
import { textsOf } from './transcript'

// `nod approval`: the person's yes to merging one pull request at one head, recorded from the session
// they gave it in, so another session need not ask again. nod takes no session's word for it: it reads
// the person's words, and what Claude asked just before them, from that session's transcript, and
// shows both to whoever checks, who judges whether they are a yes. nod merges nothing by it.
// What decides is pure here; cli.ts reads and prints. How the transcript marks who wrote a row, as
// measured, is in docs/design.md.

// How long the person's words count, from when they typed them. The head is pinned, so what ages is
// all around it (the default branch, what the person knows): long enough to wait out a CI run and to
// ask in another window, too short to carry over to another day's work.
export const APPROVAL_MS = 60 * 60_000

// `repo`: owner/repo, or host/owner/repo when a link or the words say the host, in lower case.
export type Pr = { repo: string; number: number }
export type Said = { messageId: string; saidAt: string; words: string; question: string | null }
export type Approval = Said &
  Pr & {
    id: number
    action: 'merge'
    head: string
    sessionKey: string
    projectId: number | null
    createdAt: string
    revokedAt: string | null
    revokedBy: string | null
  }

// ── which pull request ──

const LINK = /https?:\/\/([^\s/]+\/[\w.-]+\/[\w.-]+)\/pulls?\/(\d+)\b/gi
const SHORT = /(?<![\w./:-])((?:[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+)#(\d+)\b/g
const BARE = /(?<!\w)#(\d+)\b|\bPR\s*#?(\d+)\b/gi

// The same number, in the same repo; one that names no host is that repo on any.
const samePr = (a: Pr, b: Pr): boolean =>
  a.number === b.number &&
  (a.repo === b.repo || a.repo.endsWith(`/${b.repo}`) || b.repo.endsWith(`/${a.repo}`))

// The pull requests `text` names, each once, and the numbers it gives with no repo (#12, PR 12).
// An issue written owner/repo#80 reads as one too, so it can only make nod refuse more.
function prsIn(text: string): { prs: Pr[]; bare: number[] } {
  const found: Pr[] = []
  const take = (_: string, repo: string, n: string): string => {
    found.push({ repo: repo.toLowerCase(), number: Number(n) })
    return ' '
  }
  const rest = text.replace(LINK, take).replace(SHORT, take)
  const bare = [...rest.matchAll(BARE)].map((m) => Number(m[1] ?? m[2]))
  // Those with a host first, so owner/repo#1 beside its own link is one, and on two hosts two.
  found.sort((a, b) => b.repo.split('/').length - a.repo.split('/').length)
  const prs: Pr[] = []
  for (const p of found) if (!prs.some((x) => samePr(x, p))) prs.push(p)
  return { prs, bare }
}

export const prName = (p: Pr): string => `${p.repo}#${p.number}`

export function parsePr(ref: string): Pr {
  const { prs, bare } = prsIn(ref)
  const [pr] = prs
  if (pr === undefined || prs.length > 1 || bare.length > 0 || /\s/.test(ref)) {
    throw new Error(`not a pull request: ${ref} (write owner/repo#1, or its link)`)
  }
  return pr
}

export function parseHead(ref: string): string {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
    throw new Error(`not a full commit SHA: ${ref} (the pull request's head now, all of it)`)
  }
  return ref.toLowerCase()
}

// Why the person's words are not tied to pull request `pr`; null when they are: they name it, or name
// none and what Claude asked just before names it alone. A number with no repo picks one of those
// Claude asked about. Whether the words are a yes is not judged here.
export function notAbout(said: Pick<Said, 'words' | 'question'>, pr: Pr): string | null {
  const words = prsIn(said.words)
  if (words.prs.filter((p) => samePr(p, pr)).length === 1) return null
  const asked = prsIn(said.question ?? '')
  if (words.bare.includes(pr.number)) {
    const picked = asked.prs.filter((p) => p.number === pr.number)
    if (picked.length === 1 && picked.some((p) => samePr(p, pr))) return null
  }
  if (words.prs.length + words.bare.length > 0) {
    return `the person's last words name another pull request, or none that reads as ${prName(pr)}`
  }
  if (said.question === null) {
    return `the person's last words do not name ${prName(pr)}, and nod cannot tell which question of Claude's they answer (they were typed before it, or follow other words of theirs)`
  }
  if (!asked.prs.some((p) => samePr(p, pr))) {
    return `neither the person's last words nor what Claude wrote just before them name ${prName(pr)}`
  }
  if (asked.prs.length > 1 || asked.bare.some((n) => n !== pr.number)) {
    return "what Claude wrote just before the person's last words names more than one pull request (or issue), and the words do not say which"
  }
  return null
}

// ── who wrote it ──

const Entry = z.object({
  type: z.string(),
  uuid: z.string().optional(),
  timestamp: z.string().optional(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  queueTranscriptOnly: z.boolean().optional(),
  origin: z.object({ kind: z.string() }).optional(),
  promptSource: z.string().optional(),
  message: z.object({ content: z.unknown().optional(), model: z.string().optional() }).optional(),
  // Of Claude Code's queue.
  operation: z.string().optional(),
  content: z.unknown().optional(),
  // A message the turn took from the queue as it ran (queued_command), among others.
  attachment: z
    .object({
      type: z.string(),
      prompt: z.unknown().optional(),
      commandMode: z.string().optional(),
      origin: z.object({ kind: z.string() }).optional(),
      humanTurn: z.boolean().optional(),
    })
    .optional(),
})
type Entry = z.infer<typeof Entry>
const Kind = z.object({
  type: z.string(),
  attachment: z.object({ type: z.string() }).optional().catch(undefined),
})

// Another session's or agent's words (nod tell's too), and a background task's report.
const NOT_PERSONS = ['peer', 'task-notification']
const TYPED = ['typed', 'queued']

// Whose a row is: the person's, typed; plainly another's or none's (Claude's, a tool's result, a
// hook's, a summary, a subagent's); or `unsure`, which nod takes for nobody's: no mark of who wrote
// it, one nod does not know, a slash command, a suggestion the person took, whose words are Claude's.
function writer(row: Entry): 'person' | 'other' | 'unsure' {
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.queueTranscriptOnly) {
    return 'other'
  }
  const queued = row.type === 'attachment' ? row.attachment : undefined
  if (row.type !== 'user' && queued?.type !== 'queued_command') return 'other'
  const kind = (queued ?? row).origin?.kind
  if (kind !== undefined && NOT_PERSONS.includes(kind)) return 'other'
  if (queued !== undefined) {
    const typed = kind === 'human' && queued.commandMode === 'prompt' && queued.humanTurn === true
    return typed ? 'person' : 'unsure'
  }
  const content = row.message?.content
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) return 'other'
  return kind === 'human' && TYPED.includes(row.promptSource ?? '') ? 'person' : 'unsure'
}

const textOf = (content: unknown): string =>
  textsOf(content)
    .filter((t) => typeof t === 'string')
    .join('\n')

// The rows of a transcript. One that may be a message and does not read is null: cut off, or of a
// shape nod does not know. Any other that does not read says nothing of who wrote what.
const entries = (lines: string[]): (Entry | null)[] =>
  lines
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const json = jsonOrNull(l)
      const row = Entry.safeParse(json)
      if (row.success) return row.data
      const type = Kind.safeParse(json).data
      const message = type?.type === 'user' || type?.attachment?.type === 'queued_command'
      return type === undefined || message ? null : { type: '' }
    })

// The last message of a session's transcript that is not plainly another's, when the person typed it,
// with what Claude wrote just before it; or why there is none. Only the last: an older yes may have
// been taken back since. A message that waited in the queue answers what Claude had written when it
// was typed, not what came before its turn, so its question is looked for before it went in the queue;
// one nod does not find there has none, nor has one that follows other words of the person's.
export function lastSaid(lines: string[]): Said | { refused: string } {
  const rows = entries(lines)
  const at = rows.findLastIndex((r) => r === null || writer(r) !== 'other')
  const row = rows[at]
  if (at === -1) return { refused: "the session's transcript holds no message of the person's" }
  if (!row || writer(row) !== 'person') {
    return {
      refused:
        "the session's last message is not marked as typed by the person (a command, a suggestion taken, a stopped turn, or a mark nod does not know)",
    }
  }
  const words = textOf(row.attachment?.prompt ?? row.message?.content)
  if (words.trim() === '') return { refused: "the person's last message holds no words" }
  if (/<\/?pasted_content\b/.test(words)) {
    return { refused: "the person's last message holds pasted text, which may be another's words" }
  }
  let saidAt = row.timestamp ?? ''
  let question: string | null = null
  let typed = row.type === 'user' && row.promptSource === 'typed'
  for (const before of rows.slice(0, at).reverse()) {
    if (before === null || writer(before) !== 'other') break
    if (!typed) {
      typed = before.operation === 'enqueue' && textOf(before.content) === words
      if (typed) saidAt = before.timestamp ?? saidAt
      continue
    }
    // What Claude Code writes in Claude's place (an API error) is <synthetic>.
    const wrote =
      before.type === 'assistant' && !before.isSidechain && before.message?.model !== '<synthetic>'
        ? textOf(before.message?.content)
        : ''
    if (wrote.trim() !== '') {
      question = wrote
      break
    }
  }
  if (row.uuid === undefined || Number.isNaN(Date.parse(saidAt))) {
    return { refused: "the person's last message has no ID or no time" }
  }
  return { messageId: row.uuid, saidAt: new Date(saidAt).toISOString(), words, question }
}

// Whether the session itself, not a subagent of it, runs `nod approval record` with `args` now: a
// Bash call in its own transcript's end `lines` that holds them and has no result yet. A subagent's
// calls are in a transcript of its own, and nothing in its environment tells it from the session.
// Only the rows of the turn itself: Claude Code keeps copies of what it sent there too
// (`api-request-blob`).
export function sessionRuns(lines: string[], args: string[]): boolean {
  const done = new Set<unknown>()
  for (const row of entries(lines).reverse()) {
    if (row === null || row.isSidechain || !Array.isArray(row.message?.content)) continue
    for (const b of row.message.content) {
      if (row.type === 'user' && b?.type === 'tool_result') done.add(b.tool_use_id)
      const calls = row.type === 'assistant' && b?.type === 'tool_use' && b.name === 'Bash'
      const command = calls ? b.input?.command : null
      if (typeof command !== 'string' || done.has(b.id)) continue
      if (['approval record', ...args].every((a) => command.includes(a))) return true
    }
  }
  return false
}

// Why whoever runs nod with `env` may record none; null for a Claude session of the person's.
// `worker`: whether nod started that session for a task.
export function mayNotRecord(
  env: Record<string, string | undefined>,
  worker: boolean,
): string | null {
  if (env.NOD_TASK !== undefined || env.SANDBOX_RUNTIME === '1' || worker) {
    return "a nod worker or a sandbox records no approval: what is typed there may be nod's"
  }
  if (!env.CLAUDECODE || !env.CLAUDE_CODE_SESSION_ID) {
    return 'only the Claude session the person answered in records it: nod reads their words from its transcript'
  }
  return null
}

// ── the record ──

const minutes = (ms: number): string => `${Math.floor(ms / 60_000)} min`
const tooOld = (saidAt: string, at: Date): string | null => {
  const age = at.getTime() - Date.parse(saidAt)
  return age < APPROVAL_MS
    ? null
    : `the person said it ${minutes(age)} ago, and it counts for ${minutes(APPROVAL_MS)}`
}

// Why the person's message `said` cannot be recorded now for `pr` at `head`, given what `all` holds;
// null when it can. One message stands for one head, so a commit pushed since needs the person again;
// and words from before a revocation do not bring back what it took.
export function notNow(
  all: readonly Approval[],
  said: Said,
  pr: Pr,
  head: string,
  at: Date,
): string | null {
  const ofPr = all.filter((a) => samePr(a, pr))
  const revoked = ofPr.find((a) => a.revokedAt !== null && a.revokedAt >= said.saidAt)
  if (revoked) return `it was revoked after the person said it, by ${revoked.revokedBy}`
  const other = ofPr.find((a) => a.messageId === said.messageId && a.head !== head)
  if (other) return `the person's answer is recorded for head ${other.head} already, not ${head}`
  return tooOld(said.saidAt, at)
}

// The record that holds for `pr` at `head` now, the last said; or why none does.
export function approvalFor(
  all: readonly Approval[],
  pr: Pr,
  head: string,
  at: Date,
): Approval | { refused: string } {
  const ofPr = all
    .filter((a) => samePr(a, pr))
    .sort((a, b) => b.saidAt.localeCompare(a.saidAt) || b.id - a.id)
  const [last] = ofPr
  if (last === undefined) return { refused: `no approval to merge ${prName(pr)} is recorded` }
  const atHead = ofPr.filter((a) => a.head === head)
  if (atHead.length === 0) {
    return { refused: `the approval is for head ${last.head}, not ${head}` }
  }
  const live = atHead.find((a) => a.revokedAt === null)
  if (live === undefined) {
    return { refused: `it was revoked ${atHead[0]?.revokedAt} by ${atHead[0]?.revokedBy}` }
  }
  const old = tooOld(live.saidAt, at)
  return old === null ? live : { refused: old }
}

const q = queryBuilder<{ mergeApprovals: Omit<Approval, 'id'> & { id: number | null } }>()

export class Approvals {
  constructor(private readonly ledger: Ledger) {}

  all(): Approval[] {
    return runQuery(
      this.ledger.db,
      q.selectFrom('mergeApprovals').selectAll().orderBy('id'),
    ) as Approval[]
  }

  // Keeps the person's message `said`, or throws why not; the same one again is kept once.
  record(
    said: Said,
    asked: Pr,
    head: string,
    by: Pick<Approval, 'sessionKey' | 'projectId'>,
  ): Approval {
    // Immediate (ledger.ts), so one revoked at once is seen.
    return this.ledger.db.transaction(() => {
      const at = now()
      // With the host the words or the question say, so it does not hold on another.
      const pr =
        prsIn(`${said.words}\n${said.question ?? ''}`).prs.find(
          (p) => samePr(p, asked) && p.repo.length > asked.repo.length,
        ) ?? asked
      const why = notAbout(said, asked) ?? notNow(this.all(), said, pr, head, new Date(at))
      if (why !== null) throw new Error(`nod recorded no approval: ${why}. Ask the person again`)
      const kept = (a: Approval): boolean =>
        a.messageId === said.messageId && a.head === head && samePr(a, pr)
      const was = this.all().find(kept)
      if (was) return was
      const row = {
        ...said,
        ...pr,
        ...by,
        id: null,
        action: 'merge' as const,
        head,
        createdAt: at,
        revokedAt: null,
        revokedBy: null,
      }
      runQuery(this.ledger.db, q.insertInto('mergeApprovals').values(row))
      const added = this.all().find(kept)
      if (!added) throw new Error('nod kept no approval')
      return added
    })()
  }

  // Takes back every approval of `pr`, at any head; how many there were.
  revoke(pr: Pr, actor: string): number {
    return this.ledger.db.transaction(() => {
      const live = this.all().filter((a) => a.revokedAt === null && samePr(a, pr))
      for (const { id } of live) {
        runQuery(
          this.ledger.db,
          q
            .updateTable('mergeApprovals')
            .set({ revokedAt: now(), revokedBy: actor })
            .where('id', '=', id),
        )
      }
      return live.length
    })()
  }
}
