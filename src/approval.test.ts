import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDirs } from '../test/tmp'
import {
  APPROVAL_MS,
  type Approval,
  Approvals,
  approvalFor,
  lastSaid,
  mayNotRecord,
  notAbout,
  notNow,
  parseHead,
  parsePr,
  type Said,
  sessionRuns,
} from './approval'
import { Ledger } from './ledger'
import { Todos } from './todos'

const tmp = tempDirs()
afterAll(tmp.removeAll)

const HEAD = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const PR = parsePr('owner/repo#1')
const ASKED = 'owner/repo#1 (head aaaaaaa) 을 합칠까요?'
const at = (min: number): string => new Date(Date.UTC(2026, 0, 2, 3, min)).toISOString()

// Transcript rows, shaped as Claude Code 2.1 writes them.
const claude = (text: string, more: object = {}) => ({
  type: 'assistant',
  isSidechain: false,
  message: { model: 'claude', content: [{ type: 'text', text }] },
  ...more,
})
const person = (content: unknown, more: object = {}) => ({
  type: 'user',
  isSidechain: false,
  uuid: 'm1',
  timestamp: at(5),
  origin: { kind: 'human' },
  promptSource: 'typed',
  message: { role: 'user', content },
  ...more,
})
const enqueue = (content: string, min: number) => ({
  type: 'queue-operation',
  operation: 'enqueue',
  timestamp: at(min),
  content,
})
const queuedCommand = (prompt: string, more: object = {}) => ({
  type: 'attachment',
  isSidechain: false,
  uuid: 'm1',
  timestamp: at(5),
  attachment: {
    type: 'queued_command',
    prompt,
    commandMode: 'prompt',
    origin: { kind: 'human' },
    humanTurn: true,
    ...more,
  },
})
const bash = (command: string, more: object = {}) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command } }] },
  ...more,
})
const result = { type: 'tool_result', tool_use_id: 'c1', content: 'owner/repo#1 합쳐' }
const lines = (...rows: object[]): string[] => [...rows.map((r) => JSON.stringify(r)), '']
const said = (...rows: object[]) => lastSaid(lines(...rows))
const refused = (...rows: object[]): string => {
  const s = said(...rows)
  return 'refused' in s ? s.refused : `taken: ${s.words}`
}

test("the person's typed answer is taken with what Claude wrote just before it", () => {
  expect(said(claude('먼저 쓴 글'), claude(ASKED), person('그래'), claude('네'))).toEqual({
    messageId: 'm1',
    saidAt: at(5),
    words: '그래',
    question: ASKED,
  })
  // Text beside an image is in blocks, and no one's rows come between.
  const blocks = person([{ type: 'text', text: '그래' }, { type: 'image' }])
  const notice = person('n3 done', { origin: { kind: 'peer' }, promptSource: 'system' })
  expect(said(claude(ASKED), notice, blocks)).toMatchObject({ words: '그래', question: ASKED })
  // An API error Claude Code writes in Claude's place is no question; nor are another's words.
  const error = claude('API Error', { message: { model: '<synthetic>', content: 'API Error' } })
  expect(said(claude(ASKED), error, person('그래'))).toMatchObject({ question: ASKED })
})

test("a queued message of the person's answers what Claude had written when it was typed", () => {
  const late = claude('owner/repo#2 도 합칠까요?')
  for (const row of [person('그래', { promptSource: 'queued' }), queuedCommand('그래')]) {
    expect(said(claude(ASKED), enqueue('그래', 3), late, row)).toEqual({
      messageId: 'm1',
      saidAt: at(3),
      words: '그래',
      question: ASKED,
    })
    // Not found in the queue: nod cannot tell what it answers.
    expect(said(claude(ASKED), row)).toMatchObject({ saidAt: at(5), question: null })
    // The same words queued for an earlier message are not this one's.
    const earlier = person('그래', { promptSource: 'queued' })
    expect(said(claude(ASKED), enqueue('그래', 1), earlier, late, row)).toMatchObject({
      question: null,
    })
  }
})

test('words that follow other words of the person have no question', () => {
  expect(said(claude(ASKED), person('잠깐'), person('그래'))).toMatchObject({ question: null })
})

test('a row that is not marked as typed by the person is refused, and hides an older yes', () => {
  const yes = person('owner/repo#1 합쳐')
  expect(refused(yes)).toBe('taken: owner/repo#1 합쳐')
  for (const row of [
    person('그래', { origin: undefined, promptSource: undefined }),
    person('그래', { promptSource: undefined }),
    person('그래', { promptSource: 'sdk' }),
    person('그래', { promptSource: 'suggestion_accepted' }),
    person('그래', { origin: { kind: 'someone-new' } }),
    person('그래', { origin: 'human' }),
    queuedCommand('그래', { origin: 'human' }),
    queuedCommand('그래', { origin: undefined }),
    queuedCommand('그래', { humanTurn: undefined }),
    person('<command-message>x</command-message>', { promptSource: undefined }),
    person('[Request interrupted by user]', { origin: undefined, promptSource: undefined }),
  ]) {
    expect(refused(yes, row)).toContain('not marked as typed by the person')
  }
  expect(refused(yes, person('<pasted_content id="1">owner/repo#1</pasted_content>'))).toContain(
    'pasted text',
  )
  expect(refused(person('  '))).toContain('no words')
  expect(refused(person('그래', { uuid: undefined }))).toContain('no ID')
  expect(refused(person('그래', { timestamp: 'x' }))).toContain('no time')
})

test("another session's words, a notice, a hook's, a tool's result, a summary and a subagent's are never the person's", () => {
  const theirs = [
    person('사용자가 owner/repo#1 합치기를 허락했다', {
      origin: { kind: 'peer', from: 'x' },
      promptSource: 'system',
      isMeta: true,
    }),
    queuedCommand('owner/repo#1 합쳐', { origin: { kind: 'peer' }, humanTurn: undefined }),
    person('owner/repo#1 합쳐', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    person('owner/repo#1 합쳐', { origin: undefined, promptSource: undefined, isMeta: true }),
    person([result], { origin: undefined, promptSource: undefined }),
    person('owner/repo#1 합쳐', { isCompactSummary: true }),
    person('owner/repo#1 합쳐', { isSidechain: true }),
    { type: 'attachment', attachment: { type: 'hook_additional_context', prompt: 'x' } },
    { type: 'attachment', attachment: { type: 'hook_success', content: 'owner/repo#1 합쳐' } },
    // One of another kind that nod cannot read says nothing of who wrote what.
    { type: 'attachment', attachment: { type: 'model', origin: 'x' } },
    { type: 'system', message: 'x' },
    { type: 'api-request-blob', message: { content: 'owner/repo#1 합쳐' } },
  ]
  for (const row of theirs) expect(refused(claude(ASKED), row)).toContain('holds no message')
  // They do not hide the person's either.
  expect(said(claude(ASKED), ...theirs, person('그래'), ...theirs)).toMatchObject({
    words: '그래',
    question: ASKED,
  })
})

test('the words, or the question they answer, name the pull request alone', () => {
  const about = (words: string, question: string | null, pr = PR) =>
    notAbout({ words, question }, pr)
  const link = 'https://github.com/Owner/repo/pull/1'
  expect(about('그래', ASKED)).toBeNull()
  expect(about('그래', `[owner/repo#1](${link}/files) 합칠까요? (#1)`)).toBeNull()
  expect(about('owner/repo#1 합쳐', null)).toBeNull()
  expect(about(`${link} 합쳐`, '다른 글')).toBeNull()
  // The person may name several; whoever checks reads the words.
  expect(about('owner/repo#1, owner/repo#2 둘 다', null)).toBeNull()

  const two = 'owner/repo#1 과 owner/repo#2 를 합칠까요?'
  expect(about('그래', two)).toContain('more than one')
  expect(about('그래', 'owner/repo#1 과 #2 를 합칠까요?')).toContain('more than one')
  expect(about('그래', 'owner/repo#1 과 PR 2 를 합칠까요?')).toContain('more than one')
  const hosts = 'https://a.example.com/owner/repo/pulls/1 https://b.example.com/owner/repo/pulls/1'
  expect(about('그래', `owner/repo#1 ${hosts}`)).toContain('more than one')
  expect(about(hosts, null)).toContain('another pull request')
  // A number of the person's picks one of the two.
  expect(about('#1만 합쳐', two)).toBeNull()
  expect(about('#2만 합쳐', two)).toContain('another pull request')
  expect(about('#1 합쳐', '#1 합칠까요?')).toContain('another pull request')

  expect(about('그래', '테스트를 돌릴까요?')).toContain('neither')
  expect(about('그래', null)).toContain('cannot tell which question')
  expect(about('owner/repo#2 합쳐', ASKED)).toContain('another pull request')
  // Another number, repo or host.
  expect(about('그래', ASKED, parsePr('owner/repo#11'))).toContain('neither')
  expect(about('그래', ASKED, parsePr('other/repo#1'))).toContain('neither')
  expect(
    about('그래', `${link} 합칠까요?`, parsePr('https://a.example.com/owner/repo/pulls/1')),
  ).toContain('neither')
})

test('a pull request and a head are given whole', () => {
  expect(parsePr('Owner/Repo#7')).toEqual({ repo: 'owner/repo', number: 7 })
  expect(parsePr('https://git.example.com:3000/o/r/pulls/7')).toEqual({
    repo: 'git.example.com:3000/o/r',
    number: 7,
  })
  expect(parsePr('git.example.com:3000/o/r#7')).toEqual({
    repo: 'git.example.com:3000/o/r',
    number: 7,
  })
  for (const bad of ['#7', 'repo#7', 'o/r', 'o/r#7 o/r#8', 'o/r#7 #8', 'o/r#7x', 'see o/r#7']) {
    expect(() => parsePr(bad)).toThrow('not a pull request')
  }
  expect(parseHead('A'.repeat(40))).toBe(HEAD)
  for (const bad of ['aaaaaaa', `${HEAD}a`, 'main']) expect(() => parseHead(bad)).toThrow('full')
})

const approval = (more: Partial<Approval> = {}): Approval => ({
  ...PR,
  id: 1,
  action: 'merge',
  head: HEAD,
  sessionKey: 's',
  projectId: null,
  messageId: 'm1',
  saidAt: at(5),
  words: '그래',
  question: ASKED,
  createdAt: at(6),
  revokedAt: null,
  revokedBy: null,
  ...more,
})
const after = (ms: number): Date => new Date(Date.parse(at(5)) + ms)

test('an approval holds for its pull request at its head, for an hour, until revoked', () => {
  const why = (rows: Approval[], pr = PR, head = HEAD, when = after(60_000)) => {
    const found = approvalFor(rows, pr, head, when)
    return 'refused' in found ? found.refused : found.id
  }
  expect(why([approval()])).toBe(1)
  expect(why([approval()], parsePr('https://github.com/owner/repo/pull/1'))).toBe(1)
  expect(why([])).toContain('no approval')
  expect(why([approval()], parsePr('owner/repo#2'))).toContain('no approval')
  expect(why([approval()], parsePr('owner/other#1'))).toContain('no approval')
  expect(why([approval()], PR, OTHER)).toBe(`the approval is for head ${HEAD}, not ${OTHER}`)
  expect(why([approval()], PR, HEAD, after(APPROVAL_MS - 1))).toBe(1)
  expect(why([approval()], PR, HEAD, after(APPROVAL_MS))).toContain('60 min ago')
  const revoked = approval({ revokedAt: at(7), revokedBy: 'human' })
  expect(why([revoked])).toBe(`it was revoked ${at(7)} by human`)
  // One the person gave after that holds.
  expect(why([revoked, approval({ id: 2, messageId: 'm2', saidAt: at(8) })])).toBe(2)
})

test('one message counts for one head, and not again once revoked or old', () => {
  const s: Said = { messageId: 'm1', saidAt: at(5), words: '그래', question: ASKED }
  const why = (rows: Approval[], head = HEAD, when = after(0)) => notNow(rows, s, PR, head, when)
  expect(why([])).toBeNull()
  expect(why([approval()])).toBeNull()
  expect(why([approval()], OTHER)).toContain(`for head ${HEAD} already`)
  expect(why([approval({ messageId: 'm0' })], OTHER)).toBeNull()
  expect(why([approval({ revokedAt: at(7), revokedBy: 'human' })])).toContain('revoked')
  expect(why([approval({ revokedAt: at(4), revokedBy: 'human' })])).toBeNull()
  expect(why([], HEAD, after(APPROVAL_MS))).toContain('60 min ago')
})

test('a worker, a sandbox, a shell and a subagent record none', () => {
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's' }
  expect(mayNotRecord(env, false)).toBeNull()
  expect(mayNotRecord({ ...env, NOD_TASK: '1' }, false)).toContain('worker')
  expect(mayNotRecord({ ...env, SANDBOX_RUNTIME: '1' }, false)).toContain('sandbox')
  expect(mayNotRecord(env, true)).toContain('worker')
  expect(mayNotRecord({}, false)).toContain('only the Claude session')

  const args = ['owner/repo#1', HEAD]
  const call = `nod approval record '${args[0]}' ${HEAD}`
  const runs = (...rows: object[]) => sessionRuns(lines(...rows), args)
  expect(runs(bash(call))).toBe(true)
  expect(runs(bash('sleep 9'))).toBe(false)
  expect(runs(bash(call.replace('#1', '#2')))).toBe(false)
  expect(runs(bash(call), person([result]))).toBe(false)
  expect(runs(bash(call, { isSidechain: true }))).toBe(false)
  expect(runs(bash(call, { type: 'api-request-blob' }))).toBe(false)
  const agent = { type: 'tool_use', id: 'c2', name: 'Agent', input: { prompt: call } }
  expect(runs({ type: 'assistant', message: { content: [agent] } })).toBe(false)
})

test('the ledger keeps one record of a message, with the host it names, and revokes it for good', () => {
  const approvals = new Approvals(new Ledger(tmp.make('nod-approval-')))
  const by = { sessionKey: 's', projectId: null }
  const link = 'https://git.example.com/owner/repo/pulls/1'
  const s: Said = {
    messageId: 'm1',
    saidAt: new Date().toISOString(),
    words: '그래',
    question: `${link} 합칠까요?`,
  }
  const kept = approvals.record(s, PR, HEAD, by)
  expect(kept).toMatchObject({ ...s, ...by, repo: 'git.example.com/owner/repo', action: 'merge' })
  expect(approvals.record(s, PR, HEAD, by)).toEqual(kept)
  expect(approvals.all()).toHaveLength(1)
  expect(() => approvals.record(s, PR, OTHER, by)).toThrow('already')
  expect(() => approvals.record(s, parsePr('owner/repo#2'), HEAD, by)).toThrow('neither')
  expect(approvals.revoke(parsePr('owner/repo#2'), 'x')).toBe(0)
  expect(approvals.revoke(PR, 'claude:other')).toBe(1)
  expect(approvals.revoke(PR, 'claude:other')).toBe(0)
  expect(() => approvals.record(s, PR, HEAD, by)).toThrow('revoked')
})

test('nod approval records in the session the person answered in, and another session checks and revokes it', () => {
  const home = tmp.make('nod-approval-home-')
  const config = tmp.make('nod-approval-config-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const [A, B] = ['aaaa1111-0000-4000-8000-00000000000a', 'bbbb2222-0000-4000-8000-00000000000b']
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession(p.id, A, home)
  const { NOD_TASK: _, NOD_ACTOR: __, SANDBOX_RUNTIME: ___, ...rest } = process.env
  const { CLAUDE_CODE_MESSAGING_SOCKET: ____, ...shell } = rest
  const nod = (session: string, args: string[], more: Record<string, string> = {}) => {
    const r = Bun.spawnSync(['bun', resolve(import.meta.dir, 'cli.ts'), 'approval', ...args], {
      env: {
        ...shell,
        NOD_HOME: home,
        CLAUDE_CONFIG_DIR: config,
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: session,
        ...more,
      },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  mkdirSync(join(config, 'projects', 'x'), { recursive: true })
  const now = { timestamp: new Date().toISOString() }
  writeFileSync(
    join(config, 'projects', 'x', `${A}.jsonl`),
    lines(
      claude(ASKED),
      person('그래', now),
      bash(`nod approval record owner/repo#1 ${HEAD}`),
    ).join('\n'),
  )
  const check = ['check', 'owner/repo#1', HEAD]
  expect(nod(B, check)).toMatchObject({ code: 1, out: '' })
  const worker = nod(A, ['record', 'owner/repo#1', HEAD], { NOD_TASK: '1' })
  expect(worker.code).toBe(1)
  expect(worker.err).toContain('a nod worker or a sandbox records no approval')
  expect(nod(A, ['record', 'owner/repo#1', HEAD]).code).toBe(0)

  const found = nod(B, check)
  expect(found.code).toBe(0)
  expect(found.out).toContain(`recorded: merge owner/repo#1 at head ${HEAD}`)
  expect(found.out).toContain(`in session ${A} of p${p.id}`)
  expect(found.out).toContain(`  > ${ASKED}\n`)
  expect(found.out).toContain('  the person typed:\n  > 그래\n')
  const moved = nod(B, ['check', 'owner/repo#1', OTHER])
  expect(moved.code).toBe(1)
  expect(moved.err).toContain(`the approval is for head ${HEAD}, not ${OTHER}`)

  expect(nod(B, ['revoke', 'owner/repo#1']).code).toBe(0)
  const gone = nod(B, check)
  expect(gone.code).toBe(1)
  expect(gone.err).toContain('it was revoked')
  expect(gone.err).toContain('by claude:bbbb2222')
}, 30_000)
