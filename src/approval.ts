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
  }
export type Revocation = Pr & { id: number; at: string; actor: string }

// ── which pull request ──

const REPO = String.raw`(?<![\w./-])(?:https?:\/\/)?((?:[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+)`
const NAMED = new RegExp(String.raw`${REPO}(?:#|\/pulls?\/)(\d+)(?![0-9a-z])`, 'gi')
// What else may name one, once those are out (each left as TAKEN): #12, PR 12, 12번 PR, with the word
// before it if any (repo#12, owner/repo PR 12); a link of another shape; or a number listed after one
// (owner/repo#1, 2). Not a count (12개) or a commit's digits. Each part is bounded, or starts where no
// word goes on, so a long run of anything takes no longer than prose.
const TAKEN = '\u0000'
const N = String.raw`(\d{1,6})(?![0-9a-z]|\s?개|\s(?:files?|commits?)\b)`
const CALLED = String.raw`(?:PRs?|MRs?|pull requests?|merge requests?|풀\s?리퀘스트)`
const LOOSE = new RegExp(
  [
    String.raw`(?<![\w./-])([\w./-]*)[ \t]{0,2}(?:${CALLED}[\s:#-]{0,4}|[#!])${N}`,
    String.raw`(?<!\d)(\d{1,6})\s?번?\s{0,2}${CALLED}(?![a-z])`,
    String.raw`${TAKEN}[\x60*_)\]"']{0,4}(?:\s?\([^()\n]{0,60}\))?(?:-|\s{0,2}(?:[,·、&+~/]|과|와|및|이?랑|하고|그리고|and|or)\s{0,2}[\x60*_(["']{0,4})${N}`,
    String.raw`/(?:pulls?|merge_requests)/(\d+)`,
  ].join('|'),
  'gi',
)
// Words before a number that name no repo.
const PLAIN =
  /^(prs?|mrs?|pull|merge|squash|approve|land|ok|okay|yes|yep|sure|please|go|and|or|the|this|only|just|for|of|to|on|with|both)$/

// The same number, in the same repo; one that names no host is that repo on any.
const samePr = (a: Pr, b: Pr): boolean =>
  a.number === b.number &&
  (a.repo === b.repo || a.repo.endsWith(`/${b.repo}`) || b.repo.endsWith(`/${a.repo}`))

// What may name a pull request without saying its repo whole; `name`: the word before the number that
// may be a repo's; null for a link nod does not read, which is never the one asked about.
type Loose = { name: string | null; number: number }
const mayBe = (l: Loose, pr: Pr): boolean =>
  l.number === pr.number &&
  l.name !== null &&
  (l.name === '' || `/${pr.repo}`.endsWith(`/${l.name}`))

// The pull requests `text` names, each once, and what else in it may name one. An issue (#80,
// owner/repo#80) reads as one too, so it can only make nod refuse more.
function prsIn(text: string): { prs: Pr[]; loose: Loose[] } {
  const found: Pr[] = []
  const rest = text.replace(NAMED, (_, repo: string, n: string) => {
    found.push({ repo: repo.toLowerCase(), number: Number(n) })
    return TAKEN
  })
  const loose = [...rest.matchAll(LOOSE)].map(([, word, a, b, c, link]) => {
    const name = (word ?? '').toLowerCase()
    return {
      name: link !== undefined ? null : PLAIN.test(name) ? '' : name,
      number: Number(a ?? b ?? c ?? link),
    }
  })
  // Those with a host first, so owner/repo#1 beside its own link is one, and on two hosts two.
  found.sort((a, b) => b.repo.split('/').length - a.repo.split('/').length)
  const prs: Pr[] = []
  for (const p of found) if (!prs.some((x) => samePr(x, p))) prs.push(p)
  return { prs, loose }
}

export const prName = (p: Pr): string => `${p.repo}#${p.number}`

export function parsePr(ref: string): Pr {
  const { prs, loose } = prsIn(ref)
  const [pr] = prs
  if (pr === undefined || prs.length > 1 || loose.length > 0 || /\s/.test(ref)) {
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
// Claude asked about; any other number in words that name none may be a pull request too, so nod
// refuses rather than take them for a plain yes. Whether the words are a yes is not judged here.
export function notAbout(said: Pick<Said, 'words' | 'question'>, pr: Pr): string | null {
  const words = prsIn(said.words)
  if (words.prs.filter((p) => samePr(p, pr)).length === 1) return null
  const asked = prsIn(said.question ?? '')
  const others = asked.prs.filter((p) => !samePr(p, pr))
  const named = asked.prs.length - others.length === 1
  if (words.loose.some((l) => mayBe(l, pr)) && named) {
    const alike =
      others.some((p) => p.number === pr.number) ||
      asked.loose.some((l) => l.number === pr.number && !mayBe(l, pr))
    if (!alike) return null
  }
  if (words.prs.length > 0 || /\d/.test(said.words)) {
    return `the person's last words hold a number, or name a pull request, that nod cannot tell is ${prName(pr)}`
  }
  if (said.question === null) {
    return `the person's last words do not name ${prName(pr)}, and nod cannot tell which question of Claude's they answer (they were typed before it, or follow other words of theirs)`
  }
  if (asked.prs.length === others.length) {
    return `neither the person's last words nor what Claude wrote just before them name ${prName(pr)}`
  }
  if (!named || others.length > 0 || asked.loose.some((l) => !mayBe(l, pr))) {
    return "what Claude wrote just before the person's last words names more than one pull request (or issue), and the words do not say which"
  }
  return null
}

// ── who wrote it ──

const Entry = z.object({
  type: z.string(),
  uuid: z.string().optional(),
  parentUuid: z.string().nullable().optional(),
  // Of a compaction's first row, which has no parentUuid.
  logicalParentUuid: z.string().nullable().optional(),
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
  uuid: Entry.shape.uuid.catch(undefined),
  parentUuid: Entry.shape.parentUuid.catch(undefined),
  logicalParentUuid: Entry.shape.logicalParentUuid.catch(undefined),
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
      if (type === undefined || message) return null
      return { ...type, type: '', attachment: undefined }
    })

// The rows that wait in Claude Code's queue at the transcript's end, by where they went in: its own
// process takes them in turn (`dequeue`), or out of turn by their words (`remove`).
function waiting(rows: (Entry | null)[]): number[] {
  let queue: { at: number; words: string }[] = []
  for (const [at, row] of rows.entries()) {
    if (row?.type !== 'queue-operation') continue
    const words = textOf(row.content)
    if (row.operation === 'enqueue') queue.push({ at, words })
    else if (row.operation === 'popAll') queue = []
    else {
      const i = row.operation === 'remove' ? queue.findIndex((q) => q.words === words) : 0
      queue.splice(Math.max(i, 0), 1)
    }
  }
  return queue.map((q) => q.at)
}

// The rows row `at` follows from, by the ID each gives of the one before it: after a rewind the
// transcript still holds what the person went back on, which was not on their screen.
function before(rows: (Entry | null)[], at: number): Set<Entry> {
  const byId = new Map(rows.flatMap((r) => (r?.uuid === undefined ? [] : [[r.uuid, r] as const])))
  const line = new Set<Entry>()
  const prior = (r: Entry | null | undefined): Entry | undefined =>
    byId.get(r?.parentUuid ?? r?.logicalParentUuid ?? '')
  let row = prior(rows[at])
  while (row !== undefined && !line.has(row)) {
    line.add(row)
    row = prior(row)
  }
  return line
}

// The last message of a session's transcript that is not plainly another's, when the person typed it,
// with what Claude wrote just before it; or why there is none, and what to do. Only the last: an older
// yes may have been taken back since. A message that waited in the queue answers what Claude had written when it
// was typed, not what came before its turn, so its question is looked for before it went in the queue;
// one nod does not find there has none, nor has one that follows other words of the person's. One that
// came into the queue since, whoever's (its row does not say), may take the yes back: nod waits for it.
export function lastSaid(lines: string[]): Said | { refused: string } {
  const rows = entries(lines)
  const at = rows.findLastIndex((r) => r === null || writer(r) !== 'other')
  const row = rows[at]
  if (at === -1)
    return { refused: "the session's transcript holds no message of the person's: ask them" }
  if (!row || writer(row) !== 'person') {
    return {
      refused:
        "the session's last message is not marked as typed by the person (a command, a suggestion taken, a stopped turn, or a mark nod does not know): ask the person again",
    }
  }
  if (waiting(rows).some((i) => i > at)) {
    return {
      refused:
        "a message that came after the person's last one still waits in the session's queue: read it, then record again if it changes nothing",
    }
  }
  const words = textOf(row.attachment?.prompt ?? row.message?.content)
  if (words.trim() === '')
    return { refused: "the person's last message holds no words: ask them again" }
  if (/<\/?pasted_content\b/.test(words)) {
    return {
      refused:
        "the person's last message holds pasted text, which may be another's words: ask them again",
    }
  }
  let saidAt = row.timestamp ?? ''
  let question: string | null = null
  let typed = row.type === 'user' && row.promptSource === 'typed'
  const line = before(rows, at)
  for (const prior of rows.slice(0, at).reverse()) {
    if (prior?.uuid !== undefined && !line.has(prior)) continue
    if (prior === null || writer(prior) !== 'other') break
    if (!typed) {
      typed = prior.operation === 'enqueue' && textOf(prior.content) === words
      if (typed) saidAt = prior.timestamp ?? saidAt
      continue
    }
    // What Claude Code writes in Claude's place (an API error) is <synthetic>.
    const wrote =
      prior.type === 'assistant' && !prior.isSidechain && prior.message?.model !== '<synthetic>'
        ? textOf(prior.message?.content)
        : ''
    if (wrote.trim() !== '') {
      question = wrote
      break
    }
  }
  if (row.uuid === undefined || Number.isNaN(Date.parse(saidAt))) {
    return { refused: "the person's last message has no ID or no time: ask them again" }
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

// The revocation that takes back what the person said of `pr` at `saidAt`: any since.
const revokedSince = (revoked: readonly Revocation[], pr: Pr, saidAt: string) =>
  revoked.find((r) => samePr(r, pr) && r.at >= saidAt)

// Why the person's message `said` cannot be recorded now for `pr` at `head`, given what `all` and
// `revoked` hold; null when it can. One message stands for one head, so a commit pushed since needs the person again;
// and words from before a revocation do not bring back what it took.
export function notNow(
  all: readonly Approval[],
  revoked: readonly Revocation[],
  said: Said,
  pr: Pr,
  head: string,
  at: Date,
): string | null {
  const since = revokedSince(revoked, pr, said.saidAt)
  if (since) return `it was revoked after the person said it, by ${since.actor}`
  const other = all.find((a) => samePr(a, pr) && a.messageId === said.messageId && a.head !== head)
  if (other) return `the person's answer is recorded for head ${other.head} already, not ${head}`
  return tooOld(said.saidAt, at)
}

// The record that holds for `pr` at `head` now, the last said; or why none does.
export function approvalFor(
  all: readonly Approval[],
  revoked: readonly Revocation[],
  pr: Pr,
  head: string,
  at: Date,
): Approval | { refused: string } {
  const ofPr = all
    .filter((a) => samePr(a, pr))
    .sort((a, b) => b.saidAt.localeCompare(a.saidAt) || b.id - a.id)
  const [last] = ofPr
  if (last === undefined) return { refused: `no approval to merge ${prName(pr)} is recorded` }
  // The last said at this head: any older one is as old or older, and as revoked.
  const found = ofPr.find((a) => a.head === head)
  if (found === undefined) {
    return { refused: `the approval is for head ${last.head}, not ${head}` }
  }
  const since = revokedSince(revoked, found, found.saidAt)
  if (since) return { refused: `it was revoked ${since.at} by ${since.actor}` }
  const old = tooOld(found.saidAt, at)
  return old === null ? found : { refused: old }
}

const q = queryBuilder<{
  mergeApprovals: Omit<Approval, 'id'> & { id: number | null }
  mergeRevocations: Omit<Revocation, 'id'> & { id: number | null }
}>()

const refusal = (why: string): string => `nod recorded no approval: ${why}. Ask the person again`

export class Approvals {
  constructor(private readonly ledger: Ledger) {}

  all(): Approval[] {
    return runQuery(
      this.ledger.db,
      q.selectFrom('mergeApprovals').selectAll().orderBy('id'),
    ) as Approval[]
  }

  revocations(): Revocation[] {
    return runQuery(
      this.ledger.db,
      q.selectFrom('mergeRevocations').selectAll().orderBy('id'),
    ) as Revocation[]
  }

  // Keeps the person's message `said`, or throws why not; the same one again is kept once.
  record(
    said: Said,
    asked: Pr,
    head: string,
    by: Pick<Approval, 'sessionKey' | 'projectId'>,
  ): Approval {
    // Outside the transaction, which other nod commands wait on.
    const unnamed = notAbout(said, asked)
    if (unnamed !== null) throw new Error(refusal(unnamed))
    // Immediate (ledger.ts), so one revoked at once is seen.
    return this.ledger.db.transaction(() => {
      const at = now()
      // With the host the words or the question say, so it does not hold on another.
      const pr =
        prsIn(`${said.words}\n${said.question ?? ''}`).prs.find(
          (p) => samePr(p, asked) && p.repo.length > asked.repo.length,
        ) ?? asked
      const why = notNow(this.all(), this.revocations(), said, pr, head, new Date(at))
      if (why !== null) throw new Error(refusal(why))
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
      }
      runQuery(this.ledger.db, q.insertInto('mergeApprovals').values(row))
      const added = this.all().find(kept)
      if (!added) throw new Error('nod kept no approval')
      return added
    })()
  }

  // Takes back what the person said of `pr` until now, at any head, not recorded yet too.
  // How many records that stood it took back.
  revoke(pr: Pr, actor: string): number {
    return this.ledger.db.transaction(() => {
      const revoked = this.revocations()
      const stood = this.all().filter((a) => samePr(a, pr) && !revokedSince(revoked, a, a.saidAt))
      const row = { id: null, ...pr, at: now(), actor }
      runQuery(this.ledger.db, q.insertInto('mergeRevocations').values(row))
      return stood.length
    })()
  }
}
