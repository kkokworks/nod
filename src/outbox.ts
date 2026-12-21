import type { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Compilable, Generated } from 'kysely'
import { z } from 'zod'
import { type Ledger, now, queryBuilder, runQuery } from './ledger'
import type { Seat } from './todos'
import { clean } from './view'

// The outbox: what a session wants sent outside (a messenger post or reply, a code review or a
// comment on a pull request or an issue), kept in the ledger until the orchestrator, which with
// its helpers alone sends (sendsOutside), has judged it and sent it, or it is dropped. It sends
// without asking the person, but in the few cases nod's skill keeps for them (skills/nod/outbox.md).
// So sending is done in one place, and nothing sent or waiting is lost between sessions. nod sends
// nothing itself: the orchestrator or its helper sends with the person's own tools, then records
// where it went (`nod outbox sent`). The guard (guardMatch, guardDeny) is a PreToolUse hook of
// nod's (settings.ts) that stops any other session running what the person registered as a send.
// What decides is pure here; cli.ts reads and prints.

export const OUTBOX_STATUSES = ['added', 'sent', 'dropped'] as const
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number]

// `place`: where it goes, as the session wrote it: a channel, a thread, a message's link, a pull
// request's or an issue's link. `recipients`: the messenger's user IDs it is for, each once, sorted
// (recipientsOf); none for a post to a channel or a comment on a pull request. `requester`: who
// wanted it sent, `purpose`: what it is for, one line, `source`: a link to what it comes from, the
// same for what one piece of work puts in (a review and the reply that tells of it). `afterId`: the
// message it follows on purpose (--after). `sessionKey`: the Claude session that added it, null
// for a shell; `projectId`: that session's project, or the one given. `actor`: who added it, as a
// todo's change records (actorFromEnv). `sentUrl`: where it went once sent; `note`: why it was
// dropped. `closedBy`: who marked it sent or dropped.
export type OutboxItem = {
  id: number
  place: string
  recipients: string[]
  body: string
  requester: string
  purpose: string
  source: string | null
  afterId: number | null
  sessionKey: string | null
  projectId: number | null
  actor: string
  status: OutboxStatus
  sentUrl: string | null
  note: string | null
  createdAt: string
  closedAt: string | null
  closedBy: string | null
}
export type NewOutboxItem = Pick<
  OutboxItem,
  | 'place'
  | 'recipients'
  | 'body'
  | 'requester'
  | 'purpose'
  | 'source'
  | 'afterId'
  | 'sessionKey'
  | 'projectId'
>

type Row = Omit<OutboxItem, 'id' | 'recipients'> & { id: Generated<number>; recipients: string }
const q = queryBuilder<{ outbox: Row }>()

// The recipients as nod keeps and compares them: comma-separated or given apart, each once, sorted.
export const recipientsOf = (given: string[]): string[] =>
  [
    ...new Set(
      given
        .flatMap((g) => g.split(','))
        .map((r) => r.trim())
        .filter((r) => r !== ''),
    ),
  ].sort()

// How long a sent message still keeps another from going in beside it: the overlap it stops is two
// sessions putting in the same reply at about the same time, not a new post days later.
export const SENT_OVERLAP_SECS = 24 * 60 * 60

// The message in the outbox that a new one, `next`, would go beside at `now`: the latest added, or
// sent less than SENT_OVERLAP_SECS before `now`, to the same place for the same recipients, unless
// `next` follows that one on purpose (afterId). Null when `next` may go in. So two sessions putting
// in the same reply, or one putting it in twice, leave one; a reply that follows another (a result
// after "I'll check") names the one it follows, and only the latest, so two follow-ups of the same
// message do not both go in. One added counts however old, as it may still be sent.
// ponytail: the place compared as written; the same thread written two ways (its link, its
// channel and time) is two places.
export function overlap(
  items: readonly OutboxItem[],
  next: Pick<OutboxItem, 'place' | 'recipients' | 'afterId'>,
  now: Date,
): OutboxItem | null {
  const to = recipientsOf(next.recipients).join(',')
  const recent = (i: OutboxItem): boolean =>
    i.status === 'added' ||
    (i.status === 'sent' &&
      now.getTime() - Date.parse(i.closedAt ?? i.createdAt) < SENT_OVERLAP_SECS * 1000)
  const latest = items
    .filter(
      (i) =>
        recent(i) && i.place === next.place.trim() && recipientsOf(i.recipients).join(',') === to,
    )
    .reduce<OutboxItem | null>((a, i) => (a === null || i.id > a.id ? i : a), null)
  return latest === null || latest.id === next.afterId ? null : latest
}

// Each line of text the outbox keeps on one line.
function oneLineOf(what: string, value: string): string {
  const v = value.trim()
  if (v === '') throw new Error(`empty ${what}`)
  if (/[\r\n]/.test(v)) throw new Error(`${what} takes one line`)
  return v
}

export class Outbox {
  private readonly db: Database

  constructor(readonly ledger: Ledger) {
    this.db = ledger.db
  }

  // Puts a message in the outbox, refused, with the one it goes beside, when overlap finds one.
  add(n: NewOutboxItem, actor: string): OutboxItem {
    const item = {
      place: oneLineOf('place', n.place),
      recipients: recipientsOf(n.recipients),
      // Blank lines around it go; the first line keeps its indent, as a quote or code may have one.
      body: n.body.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd(),
      requester: oneLineOf('requester', n.requester),
      purpose: oneLineOf('purpose', n.purpose),
      source: n.source === null ? null : oneLineOf('source', n.source),
      afterId: n.afterId,
      sessionKey: n.sessionKey,
      projectId: n.projectId,
    }
    if (item.body === '') throw new Error('empty body')
    // Immediate (ledger.ts), so a session putting in the same message at once sees this one.
    return this.db.transaction(() => {
      if (item.afterId !== null) this.get(item.afterId)
      const at = now()
      const beside = overlap(this.list(), item, new Date(at))
      if (beside !== null) {
        const o = `o${beside.id}`
        throw new Error(
          `${o} (${beside.status}) already goes to ${clean(beside.place)}${clean(forWhom(beside))}: to follow it on purpose, add this with --after ${o}; to put this in its place, drop it first (nod outbox drop ${o})`,
        )
      }
      const id = this.insert(
        q
          .insertInto('outbox')
          .values({
            ...item,
            recipients: JSON.stringify(item.recipients),
            actor,
            status: 'added',
            sentUrl: null,
            note: null,
            createdAt: at,
            closedAt: null,
            closedBy: null,
          })
          .returning('id'),
      )
      return this.get(id)
    })()
  }

  get(id: number): OutboxItem {
    const row = this.first(q.selectFrom('outbox').selectAll().where('id', '=', id))
    if (!row) throw new Error(`no outbox message o${id}`)
    return item(row)
  }

  // Oldest first.
  list(statuses: readonly OutboxStatus[] = OUTBOX_STATUSES): OutboxItem[] {
    return this.run(
      q
        .selectFrom('outbox')
        .selectAll()
        .where('status', 'in', [...statuses])
        .orderBy('id'),
    ).map(item)
  }

  // Marks an added message sent, where it went `url`, or dropped, why `note` (null: not said). One
  // sent stays so; one dropped can still be marked sent, keeping why it was dropped: the session
  // that put it in may drop it while the orchestrator sends it or asks the person of it.
  close(
    id: number,
    to: { status: 'sent'; url: string } | { status: 'dropped'; note: string | null },
    actor: string,
  ): OutboxItem {
    const sentUrl = to.status === 'sent' ? oneLineOf('link', to.url) : null
    const note = to.status === 'dropped' && to.note?.trim() ? to.note.trim() : null
    return this.db.transaction(() => {
      const was = this.get(id)
      if (was.status === 'sent' || (was.status === 'dropped' && to.status === 'dropped')) {
        throw new Error(`o${id} is ${was.status} already`)
      }
      this.run(
        q
          .updateTable('outbox')
          .set({
            status: to.status,
            sentUrl,
            note: to.status === 'sent' ? was.note : note,
            closedAt: now(),
            closedBy: actor,
          })
          .where('id', '=', id),
      )
      return this.get(id)
    })()
  }

  private insert(query: Compilable<{ id: number }>): number {
    const row = this.first(query)
    if (!row) throw new Error('insert returned no id')
    return row.id
  }

  private run<O>(query: Compilable<O>): O[] {
    return runQuery(this.db, query)
  }

  private first<O>(query: Compilable<O>): O | null {
    return this.run(query)[0] ?? null
  }
}

const item = (row: Omit<Row, 'id'> & { id: number }): OutboxItem => ({
  ...row,
  recipients: JSON.parse(row.recipients) as string[],
})

// ` for U1, U2`, or nothing for a message to no one in particular.
export const forWhom = (i: Pick<OutboxItem, 'recipients'>): string =>
  i.recipients.length === 0 ? '' : ` for ${i.recipients.join(', ')}`

// ── the guard ──

// Where the person keeps what counts as a send (nod outbox guard): a pattern a line, in nod's home.
export const guardsFile = (home: string): string => join(home, 'outbox-guards')

export function readGuards(home: string): string[] {
  const file = guardsFile(home)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
}

// Whole or not at all, so a hook reading it meanwhile sees the old guards or the new.
// ponytail: no lock; two guard changes at once may lose one, which nod outbox guard then lists.
export const writeGuards = (home: string, guards: readonly string[]): void => {
  const file = guardsFile(home)
  mkdirSync(dirname(file), { recursive: true })
  const next = `${file}.${process.pid}`
  writeFileSync(next, guards.map((g) => `${g}\n`).join(''))
  renameSync(next, file)
}

// A guard that starts with `mcp__` names MCP tools: a regular expression the whole tool name must
// match (mcp__chat__post_message, mcp__chat__.*). Any other is one a Bash command is matched
// against, anywhere in it, `.` taking line breaks too, as a message's body may span lines. Null
// for one that is no regular expression, alone too: wrapped, `mcp__a)|(.*` would be one, matching
// every tool.
export function guardRegExp(guard: string): RegExp | null {
  try {
    const re = new RegExp(guard, 's')
    return guard.startsWith('mcp__') ? new RegExp(`^(?:${guard})$`) : re
  } catch {
    return null
  }
}

// What a guard may not match, as it would stop more than sends: a command of nothing (it matches
// every command), nod's own way to put a message in the outbox, and nod's decide tool.
const NOT_SENDS = [
  { tool: 'Bash', input: { command: '' } },
  {
    tool: 'Bash',
    input: {
      command:
        "nod outbox add --to https://example.com/c/1 --for U1,U2 --by U1 --why 'z' --source https://example.com/c/0 --after o1 'body'",
    },
  },
  { tool: 'mcp__nod__decide', input: {} },
]

// The guard a call of tool `tool` with input `input` matches, as the PreToolUse hook gets them;
// null for none. A guard that is no regular expression matches nothing.
export function guardMatch(
  guards: readonly string[],
  tool: string,
  input: Record<string, unknown>,
): string | null {
  const command = tool === 'Bash' && typeof input.command === 'string' ? input.command : null
  return (
    guards.find((g) => {
      const re = guardRegExp(g)
      if (re === null) return false
      return g.startsWith('mcp__') ? re.test(tool) : command !== null && re.test(command)
    }) ?? null
  )
}

// What the PreToolUse hook passes on stdin that the guard reads.
export const GuardEvent = z.object({
  session_id: z.string(),
  tool_name: z.string(),
  tool_input: z.record(z.string(), z.unknown()),
})

// The guards with `guard` added, as nod outbox guard add keeps it: one line, a regular expression.
export function guardsWith(guards: readonly string[], guard: string): string[] {
  if (guard.trim() === '') throw new Error('empty guard')
  if (/[\r\n]/.test(guard)) throw new Error('a guard takes one line')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: what it refuses
  if (/[\x00-\x1f\x7f]/.test(guard)) throw new Error('a guard takes no control characters')
  if (guardRegExp(guard) === null) throw new Error(`not a regular expression: ${guard}`)
  if (NOT_SENDS.some((c) => guardMatch([guard], c.tool, c.input) !== null)) {
    throw new Error(
      `${guard} matches more than sends (any command, nod outbox add, or nod's decide tool): give what only a send has`,
    )
  }
  return guards.includes(guard) ? [...guards] : [...guards, guard]
}

// A session as the outbox weighs it: its role and whom it helps (an orchestrator by its name, a
// project by its id); null for one nod knows by no role, a worker's or one nod open did not open
// among them.
export type Sender = Pick<Seat, 'role' | 'helps'> | null

// That a session sends outside: an orchestrator's, or a helper's of an orchestrator, which the
// person has beside it; not a project's own, its helper's, a relay's or one of no role.
export const sendsOutside = (s: Sender): boolean =>
  s !== null && (s.role === 'orchestrator' || (s.role === 'helper' && typeof s.helps === 'string'))

// That nod outbox sent may mark a message sent: from a shell, or from a session that sends; never
// from a worker (`worker`: NOD_TASK), whatever session it runs in. `claude`: a Claude session runs
// it (CLAUDECODE), `s` that session.
export const marksSent = (s: Sender, claude: boolean, worker: boolean): boolean =>
  !worker && (!claude || sendsOutside(s))

// The hook's answer to a call that matched `guard` in session `s`: none for one that sends
// (sendsOutside); a deny for any other's, whose reason Claude Code gives the model as the call's
// result. `worker`: the hook runs in a nod worker (NOD_TASK), which cannot reach the outbox.
export function guardDeny(guard: string, s: Sender, worker = false) {
  if (sendsOutside(s)) return null
  if (worker) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Not sent: this matches nod's outbox guard ${JSON.stringify(guard)}, and only the orchestrator session and its helpers send messages outside. Do not send it another way. A nod worker cannot reach nod's outbox: put the draft in your final report, with where it goes and who it is for, and the session that hears of your task puts it in the outbox.`,
      },
    }
  }
  const who = s === null ? 'a session nod knows by no role' : `a ${s.role} session`
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Not sent: this matches nod's outbox guard ${JSON.stringify(guard)}, and only the orchestrator session and its helpers send messages outside; this is ${who}. Do not send it another way, nor take the orchestrator role for it (nod session claim). Put it in nod's outbox instead: nod outbox add --to '<channel, thread, message, pull request or issue link>' [--for <user ID,...>] --by '<who wants it sent>' --why '<what it is for, one line>' [--source <link>] [--after o<n>] '<body>' (nod help shows it), and tell the person it waits there as o<n>. Even if the person approved it in this session, it goes to the outbox.`,
    },
  }
}
