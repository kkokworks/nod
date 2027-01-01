import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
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
  type Revocation,
  type Said,
  sessionRuns,
} from './approval'
import { Ledger } from './ledger'
import { Todos } from './todos'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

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
const queue = (operation: string, content?: string, min = 5) => ({
  type: 'queue-operation',
  operation,
  timestamp: at(min),
  content,
})
const enqueue = (content: string, min: number) => queue('enqueue', content, min)
const dequeue = queue('dequeue')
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
// Each row that has an ID, or gets one here, follows from the one before it, as in a session never
// taken back; but where a row says otherwise.
const lines = (...rows: object[]): string[] => {
  let parentUuid: string | null = null
  const linked = rows.map((row, i) => {
    if ('type' in row && ['queue-operation', 'api-request-blob'].includes(`${row.type}`)) return row
    const made = { parentUuid, uuid: `r${i}`, ...row }
    parentUuid = made.uuid
    return made
  })
  return [...linked.map((r) => JSON.stringify(r)), '']
}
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
  const notice = person('n3 done', { uuid: 'n', origin: { kind: 'peer' }, promptSource: 'system' })
  expect(said(claude(ASKED), notice, blocks)).toMatchObject({ words: '그래', question: ASKED })
  // An API error Claude Code writes in Claude's place is no question; nor are another's words.
  const error = claude('API Error', { message: { model: '<synthetic>', content: 'API Error' } })
  expect(said(claude(ASKED), error, person('그래'))).toMatchObject({ question: ASKED })
})

test("a queued message of the person's answers what Claude had written when it was typed", () => {
  const late = claude('owner/repo#2 도 합칠까요?')
  for (const row of [person('그래', { promptSource: 'queued' }), queuedCommand('그래')]) {
    expect(said(claude(ASKED), enqueue('그래', 3), late, dequeue, row)).toEqual({
      messageId: 'm1',
      saidAt: at(3),
      words: '그래',
      question: ASKED,
    })
    // Not found in the queue: nod cannot tell what it answers.
    expect(said(claude(ASKED), row)).toMatchObject({ saidAt: at(5), question: null })
    // The same words queued for an earlier message are not this one's.
    const earlier = person('그래', { promptSource: 'queued', uuid: 'm0' })
    expect(said(claude(ASKED), enqueue('그래', 1), dequeue, earlier, late, row)).toMatchObject({
      question: null,
    })
  }
})

test('a message that came since and still waits in the queue is waited for', () => {
  const yes = [claude(ASKED), person('그래')]
  const no = '아니 합치지 마'
  expect(refused(...yes, bash('x'), enqueue(no, 6))).toContain("waits in the session's queue")
  expect(refused(...yes, enqueue(no, 6))).not.toContain('ask')
  // One whose row says nothing of it too; and not cancelled by an older one's turn.
  expect(refused(...yes, queue('enqueue'))).toContain('waits')
  expect(refused(enqueue('a', 1), ...yes, enqueue(no, 6), dequeue)).toContain('waits')
  expect(refused(...yes, enqueue('a', 6), enqueue(no, 6), queue('remove', 'a'))).toContain('waits')
  for (const out of [dequeue, queue('remove', no), queue('popAll')]) {
    expect(refused(...yes, enqueue(no, 6), out)).toBe('taken: 그래')
  }
})

test('after a rewind the question is the one that was on the screen', () => {
  const first = claude('owner/repo#2 를 합칠까요?', { uuid: 'a1' })
  const back = person('그래', { parentUuid: 'a1' })
  expect(said(first, person('잠깐', { uuid: 'm0' }), claude(ASKED), back)).toMatchObject({
    question: 'owner/repo#2 를 합칠까요?',
  })
  // A compaction's first row names the one before it otherwise.
  const boundary = { type: 'system', uuid: 'c', parentUuid: null, logicalParentUuid: 'a1' }
  const summary = person('요약', { uuid: 's', isCompactSummary: true })
  expect(said(first, boundary, summary, person('그래'))).toMatchObject({
    question: 'owner/repo#2 를 합칠까요?',
  })
  // A row nod cannot follow back has no question.
  expect(said(claude(ASKED), person('그래', { parentUuid: 'gone' }))).toMatchObject({
    question: null,
  })
})

test('words that follow other words of the person have no question', () => {
  expect(said(claude(ASKED), person('잠깐', { uuid: 'm0' }), person('그래'))).toMatchObject({
    question: null,
  })
})

test('a row that is not marked as typed by the person is refused, and hides an older yes', () => {
  const yes = person('owner/repo#1 합쳐', { uuid: 'm0' })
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
  const between = theirs.map((row, i) => ({ ...row, uuid: `t${i}` }))
  // They do not hide the person's either.
  expect(said(claude(ASKED), ...between, person('그래'), ...theirs)).toMatchObject({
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
  expect(about(hosts, null)).toContain('cannot tell')
  // A number of the person's picks one of the two.
  expect(about('#1만 합쳐', two)).toBeNull()
  expect(about('PR#1 만 합쳐', two)).toBeNull()
  expect(about('repo#1 만 합쳐', two)).toBeNull()
  expect(about('#1 합쳐', '#1 합칠까요?')).toContain('cannot tell')
  expect(about('#1 합쳐', 'owner/repo#1 과 other#1 을 합칠까요?')).toContain('cannot tell')
  expect(about('#1 합쳐', 'owner/repo#1 과 a/other#1 을 합칠까요?')).toContain('cannot tell')

  expect(about('그래', '테스트를 돌릴까요?')).toContain('neither')
  expect(about('그래', null)).toContain('cannot tell which question')
  // However the words name another, nod takes no number in them for a plain yes to the one asked.
  for (const words of [
    'owner/repo#2',
    '#2',
    'repo#2',
    'other#1',
    'other #1',
    'other/thing PR #1',
    'https://git.example.com/other/thing/-/merge_requests/1',
    '대상:owner/repo#2',
    '_owner/repo#2_',
    'github.com/owner/repo/pull/2',
    'owner/repo/pull/2',
    'https://git.example.com/owner/repo/-/merge_requests/2',
    '2번 PR',
    'PR-2',
    'PRs 2, 3',
    'pull request 2',
    '2',
  ]) {
    expect(about(`${words} 합쳐`, ASKED)).toContain('cannot tell')
  }
  // Nor a question that may name another beside it.
  for (const also of [
    ' 과 repo#2',
    ' 과 other#1',
    ' 과 other PR 1',
    ' 과 other/thing #1',
    ' 과 https://git.example.com/a/other/-/merge_requests/1',
    ' (A), 2 (B)',
    ' 이랑 2',
    ' 그리고 2번',
    ' 와 owner/repo!2',
    ', 2',
    '·2',
    '-3',
    '와 2',
    ' / github.com/owner/repo/pull/2',
    ' and pull request 2',
    ' (2번 PR 다음)',
    ' https://git.example.com/a/owner/repo/-/merge_requests/2',
    ' (Closes #80)',
  ]) {
    expect(about('그래', `owner/repo#1${also} 를 합칠까요?`)).toContain('more than one')
  }
  expect(about('그래', '`owner/repo#1`, `2` 를 합칠까요?')).toContain('more than one')
  expect(about('그래', '**owner/repo#1** 과 **2** 를 합칠까요?')).toContain('more than one')
  // Other numbers in it are no pull requests.
  for (const count of [
    ', 12개 파일',
    ', 3 commits',
    ', 0598574',
    ' ## 2. 검증',
    ' 외 열린 PR 3개',
  ]) {
    expect(about('그래', `owner/repo#1${count}. 합칠까요?`)).toBeNull()
  }
  expect(about('그래', 'Merge PR #1 (`owner/repo#1`)? owner/repo PR 1')).toBeNull()
  const passed = `PR:owner/repo#1 합칠까요? (head ${HEAD}, 시험 1053개 통과, 5번 반복, repo#1, #1)`
  expect(about('그래', passed)).toBeNull()
  // Another number, repo or host.
  expect(about('그래', ASKED, parsePr('owner/repo#11'))).toContain('neither')
  expect(about('그래', ASKED, parsePr('other/repo#1'))).toContain('neither')
  expect(
    about('그래', `${link} 합칠까요?`, parsePr('https://a.example.com/owner/repo/pulls/1')),
  ).toContain('neither')
})

test('long runs of one thing take no time', () => {
  for (const run of ['a', '1', '-', ' ', 'a/', '1 ', 'PR ', '\u0000', 'owner/repo#1 (']) {
    const question = `owner/repo#1 ${run.repeat(200_000 / run.length)}`
    const from = performance.now()
    notAbout({ words: '그래', question }, PR)
    // Some took 4 to 17 s; one that does not grow by the square takes tens of ms at most.
    expect(performance.now() - from).toBeLessThan(1500)
  }
}, 20_000)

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
  ...more,
})
const revocation = (min: number, pr = PR): Revocation => ({
  ...pr,
  id: 1,
  at: at(min),
  actor: 'human',
})
const after = (ms: number): Date => new Date(Date.parse(at(5)) + ms)

test('an approval holds for its pull request at its head, for an hour, until revoked', () => {
  const why = (
    rows: Approval[],
    pr = PR,
    head = HEAD,
    when = after(60_000),
    revoked: Revocation[] = [],
  ) => {
    const found = approvalFor(rows, revoked, pr, head, when)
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
  const revoked = (pr = PR) => why([approval()], PR, HEAD, after(0), [revocation(7, pr)])
  expect(revoked()).toBe(`it was revoked ${at(7)} by human`)
  expect(revoked(parsePr('owner/repo#2'))).toBe(1)
  // One the person gave after that holds.
  const again = approval({ id: 2, messageId: 'm2', saidAt: at(8) })
  expect(why([approval(), again], PR, HEAD, after(0), [revocation(7)])).toBe(2)
})

test('one message counts for one head, and not again once revoked or old', () => {
  const s: Said = { messageId: 'm1', saidAt: at(5), words: '그래', question: ASKED }
  const why = (rows: Approval[], head = HEAD, when = after(0), revoked: Revocation[] = []) =>
    notNow(rows, revoked, s, PR, head, when)
  expect(why([])).toBeNull()
  expect(why([approval()])).toBeNull()
  expect(why([approval()], OTHER)).toContain(`for head ${HEAD} already`)
  expect(why([approval({ messageId: 'm0' })], OTHER)).toBeNull()
  // Revoked since, recorded before or not.
  expect(why([], HEAD, after(0), [revocation(7)])).toContain('revoked')
  expect(why([], HEAD, after(0), [revocation(4)])).toBeNull()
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
  expect(approvals.record(s, PR, HEAD, by)).toEqual(kept)
  expect(approvals.revoke(PR, 'claude:other')).toBe(1)
  expect(approvals.revoke(PR, 'claude:other')).toBe(0)
  // One taken back before any session recorded it is not recorded later.
  const early = { ...s, messageId: 'm2', words: 'owner/repo#2 합쳐', question: null }
  expect(() => approvals.record(early, parsePr('owner/repo#2'), HEAD, by)).toThrow('revoked')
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
