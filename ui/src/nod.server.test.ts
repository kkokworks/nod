import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Todos } from '../../src/todos'
import { runDirs } from '../../test/tmp'

// Test files share the loaded server module, and another may use this home's ledger after this file is
// done, so the home goes when the run does.
const tmp = runDirs

// The module opens the ledger at $NOD_HOME as it loads, so it is loaded once that points at an
// empty home, which other test files then do not see.
const before = process.env.NOD_HOME
process.env.NOD_HOME = tmp.make('nod-ui-server-')
const { detail, ledger, overview, rules } = await import('./nod.server')
const { editTodo, todoPage } = await import('./todos.server')
if (before === undefined) delete process.env.NOD_HOME
else process.env.NOD_HOME = before

test('a number no task or todo has gets no page, which the page shows as not found', () => {
  const todo = new Todos(ledger).capture(
    { title: 'x', notes: null, source: 'cli', sourceKey: null, url: null },
    'human',
  ).todo.id
  const task = ledger.add({
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  expect(todoPage(todo)?.todo.id).toBe(todo)
  expect(detail(task)?.task.id).toBe(task)
  expect(todoPage(Math.max(todo, task) + 1)).toBeNull()
  expect(detail(Math.max(todo, task) + 1)).toBeNull()
})

test('the task page gets the report of its work turn and of its landing turn, each with its turn', () => {
  const task = ledger.add({
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  for (const [kind, report] of [
    ['start', 'the work report'],
    ['land', 'the pull request'],
  ] as const) {
    const id = ledger.startAttempt({
      taskId: task,
      kind,
      decisionId: null,
      sessionId: 'session',
      prompt: 'x',
    })
    ledger.endAttempt(id, { outcome: 'succeeded', summary: 'done', report })
  }
  expect(detail(task)?.attempts.map((a) => [a.kind, a.report])).toEqual([
    ['start', 'the work report'],
    ['land', 'the pull request'],
  ])
  // And what nod ran for its worker, with the turn that asked.
  const attemptId = ledger.attempts(task)[0]?.id ?? 0
  const run = { taskId: task, attemptId, repo: '/r', asked: 'pg', command: 'bun test', pid: 1 }
  ledger.endRun(ledger.startRun(run, '', () => false) ?? 0, 'exit code 1 after 2s', 'it failed')
  expect(detail(task)?.runs).toEqual([
    {
      id: expect.any(Number),
      attemptId,
      line: 'nod ran `bun test` (pg): exit code 1 after 2s',
      output: 'it failed',
    },
  ])
})

test('a status sent from the web goes in only from the status the page showed', () => {
  const todos = new Todos(ledger)
  const { id } = todos.capture(
    { title: 'x', notes: null, source: 'ui', sourceKey: null, url: null },
    'human',
  ).todo
  editTodo(id, { status: 'next' }, 'inbox')
  expect(todos.get(id).status).toBe('next')
  todos.finish([id], 'done', 'claude:closer')
  expect(() => editTodo(id, { status: 'waiting' }, 'next')).toThrow(`t${id} is done, not next`)
  expect(() => editTodo(id, { status: 'next' })).toThrow('reopening it takes --from done')
  expect(() => editTodo(id, { status: 'next' }, 'later')).toThrow('a todo status is one of')
  expect(todos.get(id).status).toBe('done')
  editTodo(id, { status: 'next' }, 'done')
  expect(todos.get(id).status).toBe('next')
})

test('the Settings page lists every rule with its retrospective task, and the task page the rule its retrospective added', () => {
  const of = ledger.add({
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const retroTask = ledger.addRetro(ledger.get(of), 'look back')
  const retroId = ledger.get(retroTask).retroId ?? 0
  ledger.proposeRule(retroId, 'check first')
  const proposed = ledger.addRule('check first', retroId, 'human')
  ledger.setRule(proposed.id, 'off', 'human')
  ledger.addRule('keep it short', null, 'human')

  expect(rules()).toMatchObject([
    { text: 'check first', state: 'off', retroId, retroTaskId: retroTask },
    { text: 'keep it short', state: 'on', retroId: null, retroTaskId: null },
  ])
  expect(detail(retroTask)?.retro?.rules).toMatchObject([{ id: proposed.id, state: 'off' }])
})

test('the task page names as its root the project session whose task it is, with the command that reopens it and who added it', () => {
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  // Made-up session ids: A and then B opened for the project, S never by nod open.
  const [A, B, S] = [
    'aaaa1111-0000-4000-8000-00000000000a',
    'bbbb2222-0000-4000-8000-00000000000b',
    'ffff6666-0000-4000-8000-00000000000f',
  ]
  todos.addSession(p.id, A, '/work/release')
  const brief = {
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  }
  // A task in no project, or in the project.
  const loose = (rootSession: string | null) => ledger.add({ ...brief, rootSession })
  const inProject = (rootSession: string | null) =>
    todos.delegateNew({ ...brief, rootSession }, p.id, 'human')
  const opened = loose(A)
  const fromA = inProject(A)
  const fromS = inProject(S)

  const latest = { project: p, command: `nod open p${p.id}` }
  expect(detail(opened)?.root).toEqual({ ...latest, addedFrom: null })
  expect(detail(fromS)?.root).toEqual({ ...latest, addedFrom: S })
  expect(detail(inProject(null))?.root).toEqual({ ...latest, addedFrom: null })
  expect(detail(loose(S))?.root).toBeNull()
  expect(detail(loose(null))?.root).toBeNull()
  // A new session of the project carries on with its tasks; one in no project stays with A.
  todos.addSession(p.id, B, '/work/release 2')
  expect(detail(fromA)?.root).toEqual({ ...latest, addedFrom: A })
  expect(detail(fromS)?.root).toEqual({ ...latest, addedFrom: S })
  expect(detail(opened)?.root).toEqual({
    project: p,
    command: `cd '/work/release' && claude --resume ${A}`,
    addedFrom: null,
  })
})

test("the sidebar's groups carry each project's sessions, and a project with no task in it shows while a session of it runs", () => {
  const todos = new Todos(ledger)
  const dir = tmp.make('nod-ui-server-side-')
  // The Claude account nod open's sessions are in: none of them has a transcript there.
  const config = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'account')
  // Running as this process does, at a socket of its own.
  const on = (key: string) => {
    mkdirSync(join(dir, key))
    const socket = join(dir, key, `${process.pid}.sock`)
    writeFileSync(socket, '')
    todos.setSocket(key, socket)
    return socket
  }
  const brief = {
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  }
  try {
    const [busy, alone, ended, crashed, unopened] = [
      'Busy',
      'Alone',
      'Ended',
      'Crashed',
      'Unopened',
    ].map((title) => todos.addProject({ title, outcome: null }, 'human'))
    if (!busy || !alone || !ended || !crashed || !unopened) throw new Error('no project')
    todos.delegateNew(brief, busy.id, 'human')
    todos.delegateNew(brief, unopened.id, 'human')
    ledger.add(brief)
    todos.addSession(busy.id, 'server-busy', dir)
    on('server-busy')
    todos.addSession({ role: 'helper', name: 'notekeeper', project: busy.id }, 'server-notes', dir)
    todos.addSession({ role: 'helper', name: 'sentry', project: alone.id }, 'server-sentry', dir)
    const sentry = on('server-sentry')
    // Its session said where it takes messages, then ended: no Claude Code runs it.
    todos.addSession(ended.id, 'server-ended', dir)
    on('server-ended')
    todos.setSocket('server-ended', null)
    // Its Claude Code crashed, leaving its socket's file named after a process that ended.
    todos.addSession(crashed.id, 'server-crashed', dir)
    const gone = Bun.spawnSync(['true']).pid
    mkdirSync(join(dir, 'server-crashed'))
    writeFileSync(join(dir, 'server-crashed', `${gone}.sock`), '')
    todos.setSocket('server-crashed', join(dir, 'server-crashed', `${gone}.sock`))

    const groups = () => overview().groups
    const of = (id: number) => groups().find((g) => g.project?.id === id)
    expect(of(busy.id)?.sessions).toEqual([
      { kind: 'project', name: `p${busy.id}`, turn: 'on', screen: null },
      { kind: 'helper', name: 'notekeeper', turn: 'off', screen: null },
    ])
    expect(of(unopened.id)?.sessions).toEqual([
      { kind: 'project', name: `p${unopened.id}`, turn: 'none', screen: null },
    ])
    expect(of(alone.id)).toEqual({
      project: alone,
      tasks: [],
      sessions: [
        { kind: 'project', name: `p${alone.id}`, turn: 'none', screen: null },
        { kind: 'helper', name: 'sentry', turn: 'on', screen: null },
      ],
    })
    expect(of(ended.id)).toBeUndefined()
    expect(of(crashed.id)).toBeUndefined()
    // After every group with tasks, the one of no project too.
    const ids = groups().map((g) => g.project?.id ?? null)
    expect(ids.indexOf(alone.id)).toBe(ids.length - 1)
    expect(ids).toContain(null)
    // The helper's Claude Code exits, its socket with it: the project goes too.
    rmSync(sentry)
    expect(of(alone.id)).toBeUndefined()
  } finally {
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = config
  }
})
