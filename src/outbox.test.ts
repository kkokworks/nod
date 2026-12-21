import { afterAll, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDirs } from '../test/tmp'
import { Ledger } from './ledger'
import {
  guardDeny,
  guardMatch,
  guardsFile,
  guardsWith,
  marksSent,
  type NewOutboxItem,
  Outbox,
  type OutboxItem,
  overlap,
  readGuards,
  recipientsOf,
  type Sender,
  sendsOutside,
  writeGuards,
} from './outbox'
import { Todos } from './todos'

const tmp = tempDirs()
afterAll(tmp.removeAll)

// Made-up places and messenger user IDs.
const THREAD = 'https://chat.example.com/archives/C100/p1700000000000100'
const OTHER_THREAD = 'https://chat.example.com/archives/C100/p1700000000000200'

let ids = 0
const item = (o: Partial<OutboxItem> = {}): OutboxItem => ({
  id: ++ids,
  place: THREAD,
  recipients: ['U1'],
  body: 'On it.',
  requester: 'U1',
  purpose: 'say we are on it',
  source: null,
  afterId: null,
  sessionKey: null,
  projectId: null,
  actor: 'claude:aaaa1111',
  status: 'added',
  sentUrl: null,
  note: null,
  createdAt: '2026-12-17T09:00:00.000Z',
  closedAt: null,
  closedBy: null,
  ...o,
})
// A made-up now, an hour after the fixtures were put in, and a time that many hours before it.
const NOW = new Date('2026-12-17T10:00:00.000Z')
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 60 * 60 * 1000).toISOString()
const sentAgo = (h: number, o: Partial<OutboxItem> = {}): OutboxItem =>
  item({ status: 'sent', sentUrl: `${THREAD}#reply`, closedAt: hoursAgo(h), ...o })
const next = (o: Partial<Pick<OutboxItem, 'place' | 'recipients' | 'afterId'>> = {}) => ({
  place: THREAD,
  recipients: ['U1'],
  afterId: null,
  ...o,
})

test('recipients are kept each once, trimmed and sorted, comma-separated or apart', () => {
  expect(recipientsOf(['U2, U1', 'U3', ' U1 ', ',,', ''])).toEqual(['U1', 'U2', 'U3'])
  expect(recipientsOf([])).toEqual([])
})

test('a message to the same place for the same recipients goes beside the latest added or lately sent there, unless it follows that one on purpose', () => {
  ids = 0
  expect(overlap([], next(), NOW)).toBeNull()
  const added = item()
  expect(overlap([added], next(), NOW)).toBe(added)
  // The same people in another order or spelled twice, and the place with spaces around it.
  expect(overlap([added], next({ recipients: [' U1', 'U1,'], place: ` ${THREAD} ` }), NOW)).toBe(
    added,
  )
  const sent = sentAgo(0.5)
  expect(overlap([sent], next(), NOW)).toBe(sent)
  // A dropped one is gone; another place or other recipients are another message.
  expect(overlap([item({ status: 'dropped' })], next(), NOW)).toBeNull()
  expect(overlap([added], next({ place: OTHER_THREAD }), NOW)).toBeNull()
  expect(overlap([added], next({ recipients: ['U1', 'U2'] }), NOW)).toBeNull()
  expect(overlap([added], next({ recipients: [] }), NOW)).toBeNull()
  expect(overlap([item({ recipients: [] })], next({ recipients: [] }), NOW)).not.toBeNull()
  // A follow-up names the latest, in any order of the list; naming an earlier one is beside it.
  const followed = sentAgo(0.2, { afterId: sent.id })
  expect(overlap([followed, sent], next({ afterId: followed.id }), NOW)).toBeNull()
  expect(overlap([followed, sent], next({ afterId: sent.id }), NOW)).toBe(followed)
  expect(overlap([sent], next({ afterId: 999 }), NOW)).toBe(sent)
  // Following a message elsewhere is no follow-up of this one.
  const elsewhere = item({ place: OTHER_THREAD })
  expect(overlap([elsewhere, sent], next({ afterId: elsewhere.id }), NOW)).toBe(sent)
})

test('a sent message counts for a day after it was sent, an added one however old', () => {
  ids = 0
  const within = sentAgo(23)
  expect(overlap([within], next(), NOW)).toBe(within)
  expect(overlap([sentAgo(25)], next(), NOW)).toBeNull()
  // A day to the millisecond is past it; a clock a little behind the one that marked it sent still counts it.
  expect(overlap([sentAgo(24)], next(), NOW)).toBeNull()
  const ahead = sentAgo(-1)
  expect(overlap([ahead], next(), NOW)).toBe(ahead)
  // Sent when marked, not when put in.
  const putInLongAgo = sentAgo(1, { createdAt: hoursAgo(72) })
  expect(overlap([putInLongAgo], next(), NOW)).toBe(putInLongAgo)
  const old = item({ createdAt: hoursAgo(24 * 30) })
  expect(overlap([old], next(), NOW)).toBe(old)
  // Past the day, the latest that still counts is the one to follow.
  expect(overlap([old, sentAgo(25, { afterId: old.id })], next(), NOW)).toBe(old)
  expect(overlap([sentAgo(48), sentAgo(25)], next(), NOW)).toBeNull()
})

test('a review of a pull request goes beside one there for no one in particular, not beside the reply that tells of it', () => {
  ids = 0
  const pr = 'https://git.example.com/o/r/pulls/7'
  const review = item({ place: pr, recipients: [], source: pr })
  expect(overlap([review], next({ place: pr, recipients: [] }), NOW)).toBe(review)
  expect(overlap([review], next({ place: pr, recipients: [], afterId: review.id }), NOW)).toBeNull()
  // The messenger reply of the same work, from the same source, goes to its thread.
  const reply = item({ source: pr })
  expect(overlap([review, reply], next({ place: pr, recipients: [] }), NOW)).toBe(review)
  expect(overlap([review], next(), NOW)).toBeNull()
})

const message = (o: Partial<NewOutboxItem> = {}): NewOutboxItem => ({
  place: THREAD,
  recipients: ['U2', 'U1'],
  body: 'The fix is merged.\n\nIt ships on Friday.',
  requester: 'U1',
  purpose: 'answer the question in the thread',
  source: 'https://chat.example.com/archives/C100/p1700000000000150',
  afterId: null,
  sessionKey: 'f3a1c2d4-0000-4000-8000-000000000001',
  projectId: null,
  ...o,
})

test('the outbox keeps a message as given, refuses the same one twice with the one it goes beside, and takes a follow-up of the latest', () => {
  const box = new Outbox(new Ledger(tmp.make('nod-outbox-')))
  const first = box.add(message(), 'claude:aaaa1111')
  expect(first).toMatchObject({
    id: 1,
    place: THREAD,
    recipients: ['U1', 'U2'],
    body: 'The fix is merged.\n\nIt ships on Friday.',
    status: 'added',
    actor: 'claude:aaaa1111',
    sentUrl: null,
    closedAt: null,
  })
  expect(box.get(1)).toEqual(first)
  expect(() => box.add(message({ recipients: ['U1', 'U2'] }), 'claude:bbbb2222')).toThrow(
    `o1 (added) already goes to ${THREAD} for U1, U2: to follow it on purpose, add this with --after o1; to put this in its place, drop it first (nod outbox drop o1)`,
  )
  const second = box.add(message({ afterId: 1, body: 'Shipped.' }), 'claude:bbbb2222')
  expect(second.afterId).toBe(1)
  expect(() => box.add(message({ afterId: 1 }), 'claude:cccc3333')).toThrow('o2 (added)')
  expect(() => box.add(message({ afterId: 9 }), 'human')).toThrow('no outbox message o9')
  expect(box.list().map((i) => i.id)).toEqual([1, 2])
  // What goes on one line, and what may not be empty.
  expect(() => box.add(message({ place: 'a\nb' }), 'human')).toThrow('place takes one line')
  expect(() => box.add(message({ purpose: 'a\nb' }), 'human')).toThrow('purpose takes one line')
  expect(() => box.add(message({ requester: ' ' }), 'human')).toThrow('empty requester')
  expect(() => box.add(message({ body: ' \n' }), 'human')).toThrow('empty body')
  // Blank lines around the body go, the first line's indent stays.
  const indented = box.add(
    message({ place: OTHER_THREAD, body: '\n \n    code\nmore\n\n' }),
    'human',
  )
  expect(indented.body).toBe('    code\nmore')
  expect(box.list()).toHaveLength(3)
})

test('an added message is marked sent with its link or dropped with why, once, by whom and when', () => {
  const box = new Outbox(new Ledger(tmp.make('nod-outbox-')))
  const a = box.add(message(), 'claude:aaaa1111')
  const b = box.add(message({ place: OTHER_THREAD }), 'claude:aaaa1111')
  const sent = box.close(a.id, { status: 'sent', url: `${THREAD}#reply` }, 'claude:dddd4444')
  expect(sent).toMatchObject({ status: 'sent', sentUrl: `${THREAD}#reply`, note: null })
  expect(sent.closedBy).toBe('claude:dddd4444')
  expect(sent.closedAt).not.toBeNull()
  expect(() => box.close(a.id, { status: 'dropped', note: null }, 'human')).toThrow(
    'o1 is sent already',
  )
  expect(() => box.close(b.id, { status: 'sent', url: ' ' }, 'human')).toThrow('empty link')
  const dropped = box.close(b.id, { status: 'dropped', note: ' the person said no ' }, 'human')
  expect(dropped).toMatchObject({ status: 'dropped', note: 'the person said no', sentUrl: null })
  expect(box.list(['added'])).toEqual([])
  // Sent, it still keeps the same reply from going in again; dropped, it does not.
  expect(() => box.add(message(), 'human')).toThrow('o1 (sent)')
  const c = box.add(message({ place: OTHER_THREAD }), 'human')
  expect(c.id).toBe(3)
  // Dropped while the orchestrator asked, then sent: marked sent, keeping why it was dropped; one
  // dropped is not dropped again.
  box.close(c.id, { status: 'dropped', note: 'not needed' }, 'claude:aaaa1111')
  expect(() => box.close(c.id, { status: 'dropped', note: null }, 'human')).toThrow(
    'o3 is dropped already',
  )
  expect(box.close(c.id, { status: 'sent', url: `${OTHER_THREAD}#1` }, 'human')).toMatchObject({
    status: 'sent',
    sentUrl: `${OTHER_THREAD}#1`,
    note: 'not needed',
    closedBy: 'human',
  })
  expect(() => box.add(message({ place: OTHER_THREAD }), 'human')).toThrow('o3 (sent)')
})

test('a guard matches a Bash command anywhere in it, or an MCP tool by its whole name, never one for the other', () => {
  const command = 'chat-script (post|reply|edit|dm) .*--yes'
  const tool = 'mcp__chat__(post|reply).*'
  const guards = [command, tool]
  const bash = (command: unknown) => guardMatch(guards, 'Bash', { command })
  expect(bash('chat-script reply C100 1700.1 "ok" --yes')).toBe(command)
  expect(bash('chat-script post C100 "hi" --yes && echo done')).toBe(command)
  // A body of several lines between the verb and --yes.
  expect(bash('chat-script reply C100 1700.1 "Done.\n\nIt ships Friday." --yes')).toBe(command)
  // Without --yes, a read, or the tool's name in a command: no send.
  expect(bash('chat-script post C100 "hi"')).toBeNull()
  expect(bash('chat-script read C100 --yes')).toBeNull()
  expect(bash('grep -rn mcp__chat__post_message .')).toBeNull()
  expect(bash(undefined)).toBeNull()
  expect(guardMatch(guards, 'mcp__chat__post_message', { text: 'hi' })).toBe(tool)
  expect(guardMatch(guards, 'mcp__chat__reply', {})).toBe(tool)
  // The whole name: a tool that only starts or ends the same is another.
  expect(guardMatch(guards, 'mcp__chat__read_history', {})).toBeNull()
  expect(guardMatch(guards, 'mcp__other__mcp__chat__post', {})).toBeNull()
  // A command pattern never reads a tool name, nor another tool's input.
  expect(guardMatch(['post'], 'mcp__chat__post_message', {})).toBeNull()
  expect(guardMatch(['--yes'], 'Write', { command: 'chat-script post --yes' })).toBeNull()
  // One that is no regular expression matches nothing; the rest still do.
  expect(guardMatch(['(', 'chat-script post'], 'Bash', { command: 'chat-script post x' })).toBe(
    'chat-script post',
  )
  expect(guardMatch([], 'Bash', { command: 'chat-script post x --yes' })).toBeNull()
})

// Sessions as the outbox weighs them: the orchestrator north and its helper, a project's own
// session and its helper, a relay, and one nod knows by no role.
const ORCHESTRATOR_SEAT: Sender = { role: 'orchestrator', helps: null }
const ORCHESTRATOR_HELPER: Sender = { role: 'helper', helps: 'north' }
const SENDERS = [ORCHESTRATOR_SEAT, ORCHESTRATOR_HELPER]
const NOT_SENDERS: Sender[] = [
  { role: 'project', helps: 4 },
  { role: 'helper', helps: 4 },
  { role: 'relay', helps: null },
  null,
]

test('the orchestrator and its helpers send, and mark sent from a Claude session; a shell marks sent too, a worker never', () => {
  for (const s of SENDERS) {
    expect(sendsOutside(s)).toBe(true)
    expect(marksSent(s, true, false)).toBe(true)
    expect(marksSent(s, true, true)).toBe(false)
  }
  for (const s of NOT_SENDERS) {
    expect(sendsOutside(s)).toBe(false)
    expect(marksSent(s, true, false)).toBe(false)
  }
  // A shell: no Claude session, whatever its ID would say; a worker's shell is still a worker.
  expect(marksSent(null, false, false)).toBe(true)
  expect(marksSent(null, false, true)).toBe(false)
})

test("the guard stops a matching call in every session but an orchestrator's or its helper's, a session nod does not know and a worker's too, and says where it goes instead", () => {
  for (const s of SENDERS) expect(guardDeny('chat-script post', s)).toBeNull()
  for (const s of NOT_SENDERS) {
    const role = s?.role ?? null
    const deny = guardDeny('chat-script post', s)
    expect(deny?.hookSpecificOutput.permissionDecision).toBe('deny')
    const why = deny?.hookSpecificOutput.permissionDecisionReason ?? ''
    expect(why).toContain('"chat-script post"')
    expect(why).toContain('nod outbox add --to ')
    expect(why).toContain('pull request or issue link')
    expect(why).toContain('Even if the person approved it in this session, it goes to the outbox')
    expect(why).toContain('nor take the orchestrator role for it (nod session claim)')
    expect(why).toContain(role === null ? 'nod knows by no role' : `a ${role} session`)
    expect(why).not.toContain('worker')
  }
  // A worker hears what it can do instead, as it cannot reach the outbox.
  const worker = guardDeny('chat-script post', null, true)?.hookSpecificOutput
  expect(worker?.permissionDecision).toBe('deny')
  expect(worker?.permissionDecisionReason).toContain("A nod worker cannot reach nod's outbox")
  expect(worker?.permissionDecisionReason).not.toContain('nod outbox add')
  expect(guardDeny('chat-script post', ORCHESTRATOR_SEAT, true)).toBeNull()
  expect(guardDeny('chat-script post', ORCHESTRATOR_HELPER, true)).toBeNull()
})

test('a guard is added once, on one line, only as a regular expression, and never one that stops more than sends', () => {
  expect(guardsWith([], 'chat-script post')).toEqual(['chat-script post'])
  expect(guardsWith(['chat-script'], 'chat-script')).toEqual(['chat-script'])
  expect(guardsWith(['chat-script'], 'mcp__chat__post.*')).toEqual([
    'chat-script',
    'mcp__chat__post.*',
  ])
  expect(() => guardsWith([], ' ')).toThrow('empty guard')
  expect(() => guardsWith([], 'a\nb')).toThrow('one line')
  expect(() => guardsWith([], 'post(')).toThrow('not a regular expression: post(')
  expect(() => guardsWith([], 'mcp__chat__(')).toThrow('not a regular expression')
  // Unbalanced alone, though wrapped it would read as one matching every tool.
  expect(() => guardsWith([], 'mcp__a)|(.*')).toThrow('not a regular expression')
  expect(guardMatch(['mcp__a)|(.*'], 'mcp__chat__read', {})).toBeNull()
  // Any command, nod's own way into the outbox, or nod's decide tool.
  for (const broad of [
    '.*',
    'x*',
    '|',
    '^',
    'outbox add',
    'nod',
    '--source',
    '--for',
    '--after',
    'e',
    'mcp__.*',
    'mcp__nod__.*',
  ]) {
    expect(() => guardsWith([], broad)).toThrow('matches more than sends')
  }
  expect(() => guardsWith([], 'chat\u001b[2Jscript')).toThrow('no control characters')
})

// The environment of a shell, or of a Claude session `session`, or of a worker, for home `home`:
// what this test runs in may itself be any of them.
const {
  CLAUDECODE: _,
  CLAUDE_CODE_SESSION_ID: __,
  NOD_TASK: ___,
  NOD_ACTOR: ____,
  CLAUDE_CODE_MESSAGING_SOCKET: _____,
  ...shell
} = process.env
const cli = resolve(import.meta.dir, 'cli.ts')
const runner = (home: string) => {
  const env = (session: string | null, more: Record<string, string> = {}) =>
    session === null
      ? { ...shell, NOD_HOME: home, ...more }
      : { ...shell, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, ...more }
  return (
    session: string | null,
    args: string[],
    o: { stdin?: string; more?: Record<string, string> } = {},
  ) => {
    const r = Bun.spawnSync(['bun', cli, ...args], {
      env: env(session, o.more),
      stdin: o.stdin === undefined ? 'ignore' : new Blob([o.stdin]),
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
}
const PROJECT = 'f3a1c2d4-0000-4000-8000-0000000000a1'
const ORCHESTRATOR = 'f3a1c2d4-0000-4000-8000-0000000000a2'
const RELAY = 'f3a1c2d4-0000-4000-8000-0000000000a3'
const HELPER = 'f3a1c2d4-0000-4000-8000-0000000000a4'
const PROJECT_HELPER = 'f3a1c2d4-0000-4000-8000-0000000000a5'
const UNKNOWN = 'f3a1c2d4-0000-4000-8000-0000000000a9'
// A home whose ledger knows a project session and its helper, an orchestrator and its helper, and
// a relay.
const seated = (): { home: string; project: number } => {
  const home = tmp.make('nod-outbox-cli-')
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession(p.id, PROJECT, home)
  todos.addSession({ role: 'orchestrator', name: 'north' }, ORCHESTRATOR, home)
  todos.addSession({ role: 'relay', name: 'mail' }, RELAY, home)
  todos.addSession({ role: 'helper', name: 'desk', orchestrator: 'north' }, HELPER, home)
  todos.addSession({ role: 'helper', name: 'web', project: p.id }, PROJECT_HELPER, home)
  return { home, project: p.id }
}

test("nod hook guard prints the deny for a registered send in any session but an orchestrator's or its helper's, nothing else, and reads no ledger with no guard", async () => {
  const bare = tmp.make('nod-outbox-cli-')
  const event = (session: string, tool: string, input: object) =>
    JSON.stringify({
      session_id: session,
      transcript_path: '/t.jsonl',
      cwd: '/w',
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_input: input,
      tool_use_id: 'toolu_1',
    })
  const send = { command: 'chat-script reply C100 1700.1 "ok" --yes', description: 'Reply' }
  const hook = (home: string, stdin: string) => runner(home)(null, ['hook', 'guard'], { stdin })
  // No guard: nothing, and no ledger made.
  expect(hook(bare, event(PROJECT, 'Bash', send))).toEqual({ code: 0, out: '', err: '' })
  expect(existsSync(join(bare, 'nod.db'))).toBe(false)

  const { home } = seated()
  writeGuards(home, ['chat-script (post|reply) .*--yes', 'mcp__chat__post.*'])
  const denied = (stdin: string) => {
    const r = hook(home, stdin)
    expect(r.code).toBe(0)
    return r.out === '' ? null : JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason
  }
  expect(denied(event(PROJECT, 'Bash', send))).toContain('this is a project session')
  expect(denied(event(RELAY, 'Bash', send))).toContain('this is a relay session')
  expect(denied(event(PROJECT_HELPER, 'Bash', send))).toContain('this is a helper session')
  expect(denied(event(UNKNOWN, 'Bash', send))).toContain('nod knows by no role')
  expect(denied(event(PROJECT, 'mcp__chat__post_message', { text: 'hi' }))).toContain(
    '"mcp__chat__post.*"',
  )
  expect(denied(event(ORCHESTRATOR, 'Bash', send))).toBeNull()
  expect(denied(event(HELPER, 'Bash', send))).toBeNull()
  expect(denied(event(HELPER, 'mcp__chat__post_message', { text: 'hi' }))).toBeNull()
  // A worker's hook has NOD_TASK.
  const worker = runner(home)(null, ['hook', 'guard'], {
    stdin: event('f3a1c2d4-0000-4000-8000-0000000000b1', 'Bash', send),
    more: { NOD_TASK: '7' },
  })
  expect(JSON.parse(worker.out).hookSpecificOutput.permissionDecisionReason).toContain(
    "A nod worker cannot reach nod's outbox",
  )
  expect(denied(event(PROJECT, 'Bash', { command: 'chat-script read C100' }))).toBeNull()
  expect(denied('not json')).toBeNull()
}, 30_000)

test('nod outbox takes a message from any session with where it came from, refuses the same one twice, and only the orchestrator, its helper or a shell marks one sent', () => {
  const { home, project } = seated()
  const nod = runner(home)
  expect(nod(null, ['outbox']).out).toBe('nothing waits in the outbox\n')
  const add = (session: string | null, ...more: string[]) =>
    nod(session, [
      'outbox',
      'add',
      '--to',
      THREAD,
      '--for',
      'U2',
      '--for',
      'U1,U3',
      '--by',
      'U1',
      '--why',
      'answer the question in the thread',
      ...more,
    ])
  const first = add(PROJECT, '--source', OTHER_THREAD, 'The fix', 'is merged.')
  expect(first.code).toBe(0)
  expect(first.out).toContain(`o1 added `)
  expect(first.out).toContain(
    ` to ${THREAD} for U1, U2, U3, added by claude:f3a1c2d4 p${project}\n`,
  )
  expect(first.out).toContain('  > The fix is merged.\n')
  expect(first.out).toEndWith(
    'o1 waits in the outbox: the orchestrator sends it without asking the person, or hands it back if it holds a secret or personal data\n',
  )
  const box = new Outbox(new Ledger(home))
  expect(box.get(1)).toMatchObject({
    sessionKey: PROJECT,
    projectId: project,
    source: OTHER_THREAD,
  })
  // The same again, from another session too, is refused with the one there.
  const again = add(UNKNOWN, 'Merged.')
  expect([again.code, again.err]).toEqual([
    1,
    expect.stringContaining('o1 (added) already goes to'),
  ])
  // A follow-up, its body from stdin; a project session's message is its project's.
  const follow = nod(
    PROJECT,
    [
      'outbox',
      'add',
      '--to',
      THREAD,
      '--for',
      'U1,U2,U3',
      '--by',
      'U1',
      '--why',
      'the result',
      '--after',
      'o1',
      '-',
    ],
    { stdin: 'Shipped.\nIt is live.\n' },
  )
  expect(follow.code).toBe(0)
  expect(box.get(2)).toMatchObject({ afterId: 1, body: 'Shipped.\nIt is live.' })
  expect(add(PROJECT, '--project', 'p99', 'x').err).toContain('no project')
  expect(nod(null, ['outbox', 'add', '--to', THREAD, 'x']).err).toContain('--to <place> --by <who>')
  // Only the orchestrator and its helpers send, so only they or a shell mark one sent.
  const refused = 'only the orchestrator and its helpers send'
  for (const session of [PROJECT, PROJECT_HELPER, RELAY, UNKNOWN]) {
    expect(nod(session, ['outbox', 'sent', 'o1', `${THREAD}#1`]).err).toContain(refused)
  }
  expect(
    nod(null, ['outbox', 'sent', 'o1', `${THREAD}#1`], { more: { NOD_TASK: '7' } }).err,
  ).toContain(refused)
  expect(
    nod(HELPER, ['outbox', 'sent', 'o1', `${THREAD}#1`], { more: { NOD_TASK: '7' } }).err,
  ).toContain(refused)
  // NOD_ACTOR makes no Claude session a shell.
  expect(
    nod(PROJECT, ['outbox', 'sent', 'o1', `${THREAD}#1`], { more: { NOD_ACTOR: 'x' } }).err,
  ).toContain(refused)
  const sent = nod(ORCHESTRATOR, ['outbox', 'sent', 'o1', `${THREAD}#1`])
  expect(sent.out).toContain(`  sent by claude:f3a1c2d4 `)
  expect(sent.out).toContain(`: ${THREAD}#1\n`)
  expect(nod(null, ['outbox', 'drop', 'o2', '--reason', 'said already']).out).toContain(
    '  dropped by human ',
  )
  expect(nod(null, ['outbox', 'drop', 'o2']).err).toContain('o2 is dropped already')
  expect(nod(null, ['outbox', 'sent', '2', `${THREAD}#2`]).err).toContain(
    'not a message in the outbox: 2 (write o<n>)',
  )
  expect(nod(null, ['outbox']).out).toBe('nothing waits in the outbox\n')
  // The orchestrator's helper sent one the person saw whole in its window, not from the outbox:
  // put in, then marked sent, it keeps the same reply from going in again for a day.
  const direct = [
    'outbox',
    'add',
    '--to',
    OTHER_THREAD,
    '--for',
    'U9',
    '--by',
    'U9',
    '--why',
    'reply',
  ]
  expect(nod(HELPER, [...direct, 'Done.']).code).toBe(0)
  const helperSent = nod(HELPER, ['outbox', 'sent', 'o3', `${OTHER_THREAD}#1`])
  expect([helperSent.code, helperSent.out]).toEqual([0, expect.stringContaining('  sent by ')])
  expect(nod(PROJECT, [...direct, 'Done.']).err).toContain('o3 (sent) already goes to')
  const json = nod(null, ['outbox', '--all', '--json'])
    .out.trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  expect(json.map((i) => [i.ref, i.status, i.sentUrl])).toEqual([
    ['o1', 'sent', `${THREAD}#1`],
    ['o2', 'dropped', null],
    ['o3', 'sent', `${OTHER_THREAD}#1`],
  ])
}, 30_000)

test('nod outbox guard keeps a pattern a line in nod home, changed from a shell alone, not a Claude session or a worker', () => {
  const home = tmp.make('nod-outbox-cli-')
  const nod = runner(home)
  expect(nod(null, ['outbox', 'guard']).out).toBe('no outbox guard: the hook stops nothing\n')
  expect(nod(PROJECT, ['outbox', 'guard', 'add', 'post']).err).toContain(
    'the person sets the outbox guard, from a shell of their own',
  )
  expect(nod(null, ['outbox', 'guard', 'add', 'chat-script post']).out).toBe(
    'chat-script post  (Bash commands)\n',
  )
  expect(nod(null, ['outbox', 'guard', 'add', 'mcp__chat__post.*']).out).toBe(
    'chat-script post  (Bash commands)\nmcp__chat__post.*  (MCP tools)\n',
  )
  expect(readGuards(home)).toEqual(['chat-script post', 'mcp__chat__post.*'])
  expect(nod(PROJECT, ['outbox', 'guard', 'rm', 'chat-script post']).err).toContain(
    'a Claude session or a worker changes none',
  )
  expect(nod(null, ['outbox', 'guard', 'add', 'x'], { more: { NOD_TASK: '7' } }).err).toContain(
    'a Claude session or a worker changes none',
  )
  expect(nod(null, ['outbox', 'guard', 'add', 'post(']).err).toContain('not a regular expression')
  expect(nod(null, ['outbox', 'guard', 'add', '.*']).err).toContain('matches more than sends')
  expect(nod(null, ['outbox', 'guard', 'rm', 'nope']).err).toContain('no outbox guard nope')
  expect(nod(null, ['outbox', 'guard', 'rm', 'chat-script post']).out).toBe(
    'mcp__chat__post.*  (MCP tools)\n',
  )
  expect(readFileSync(guardsFile(home), 'utf8')).toBe('mcp__chat__post.*\n')
  // A file edited by hand with CRLF lines and blank ones reads the same.
  writeFileSync(guardsFile(home), 'chat-script post\r\n\r\nmcp__chat__post.*\r\n')
  expect(readGuards(home)).toEqual(['chat-script post', 'mcp__chat__post.*'])
}, 30_000)
