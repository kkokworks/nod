import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { projectFolder, tempFolder } from '../test/projects'
import { git } from '../test/remote'
import { tempDirs } from '../test/tmp'
import { Ledger } from './ledger'
import { Outbox } from './outbox'
import { workspaceOf } from './place'
import { DEFAULT_SCREENS } from './screens'
import { BOARD, openMcp, openSettings } from './settings'
import { OPEN_ROLES, Todos } from './todos'
import { trustedFile } from './worker'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

const tmp = tempDirs()
afterAll(tmp.removeAll)

const cli = resolve(import.meta.dir, 'cli.ts')
// The default screen plugins' variables, which the terminal these tests run in may set: a session
// a nod command records would show there.
const TERMINAL_VARS = DEFAULT_SCREENS.flatMap((d) => [d.env, ...(d.pass ?? [])])

test('the decision list with --issue keeps to those issues, so roots split the work', () => {
  const home = tmp.make('nod-issue-')
  const ledger = new Ledger(home)
  const env = { ...process.env, NOD_HOME: home }
  const running = (issue: string | null): number => {
    const taskId = ledger.add({
      brief: 'some task',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue,
    })
    ledger.setRunning(taskId, home)
    return taskId
  }
  const ask = (issue: string | null, question: string): void => {
    const taskId = running(issue)
    const attemptId = ledger.startAttempt({
      taskId,
      kind: 'start',
      decisionId: null,
      sessionId: 's',
      prompt: 'some task',
    })
    ledger.ask(taskId, attemptId, 'question', question)
  }
  ask('A-2', 'mine')
  ask('B-1', 'theirs')
  ask(null, 'no issue')

  const ours = Bun.spawnSync(['bun', cli, '--issue', 'A-1,A-2'], { env }).stdout.toString()
  expect(ours).toContain('mine')
  expect(ours).not.toContain('theirs')
  expect(ours).not.toContain('no issue')
  const list = Bun.spawnSync(['bun', cli, '--issue', 'B-1'], { env }).stdout.toString()
  expect(list).toContain('theirs')
  expect(list).not.toContain('mine')
}, 20_000)

test('each root session sees in show the tasks it added, and with --mine lists only those and their decisions', () => {
  const home = tmp.make('nod-root-')
  const ledger = new Ledger(home)
  // Made-up session ids, of two orchestrators: work in no project is theirs to hand over.
  const [A, B] = ['aaaa1111-0000-4000-8000-00000000000a', 'bbbb2222-0000-4000-8000-00000000000b']
  const todos = new Todos(ledger)
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, home)
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, home)
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  const envOf = (session: string | null) =>
    session === null
      ? { ...shell, NOD_HOME: home }
      : { ...shell, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }
  const nod = (session: string | null, ...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env: envOf(session) })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  // Each comes after a task that never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (session: string | null, brief: string): number =>
    Number(nod(session, 'add', brief, '--after', String(never)).out.trim())
  const ofA = add(A, 'from a')
  const ofB = add(B, 'from b')
  const ofShell = add(null, 'from the shell')

  expect(nod(A, 'show', String(ofA)).out).toContain(`  root: ${A}\n`)
  expect(nod(A, 'show', String(ofB)).out).toContain(`  root: ${B}\n`)
  expect(nod(null, 'show', String(ofShell)).out).not.toContain('root:')
  expect(ledger.get(ofShell).rootSession).toBeNull()
  expect(nod(A, 'ls', '--mine').out).toContain('from a')
  expect(nod(A, 'ls', '--mine').out).not.toContain('from b')
  expect(nod(A, 'ls').out).toContain('from the shell')
  for (const args of [['ls', '--mine'], ['--mine']]) {
    const r = nod(null, ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("--mine picks a Claude session's tasks")
  }

  // The tasks wait on `never`; running, each can ask.
  for (const id of [ofA, ofB, ofShell]) ledger.setRunning(id, home)
  const ask = (taskId: number, question: string): void => {
    const attemptId = ledger.startAttempt({
      taskId,
      kind: 'start',
      decisionId: null,
      sessionId: 's',
      prompt: 'p',
    })
    ledger.ask(taskId, attemptId, 'question', question)
  }
  ask(ofA, 'for a')
  ask(ofB, 'for b')
  ask(ofShell, 'for the shell')
  const out = nod(A, '--mine').out
  expect(out).toContain('for a')
  expect(out).not.toContain('for b')
  expect(out).not.toContain('for the shell')
}, 30_000)

test("in a helper session add hands over its project's work as the helper's, which --mine and show name; nod hand moves a task to a helper and back, and refuses one no helper of its project can take", () => {
  const home = tmp.make('nod-helper-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  // Made-up session ids: the project's own session, and its helper.
  const [A, H] = ['aaaa1111-0000-4000-8000-00000000000a', 'bbbb2222-0000-4000-8000-00000000000b']
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(p.id, A, home)
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, H, home)
  // The helper's socket is there, so it takes messages; nothing is sent to it here.
  const socket = join(home, 'h.sock')
  writeFileSync(socket, '')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  const envOf = (session: string | null): Record<string, string | undefined> => {
    if (session === null) return { ...shell, NOD_HOME: home }
    const claude = { ...shell, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }
    return session === H ? { ...claude, CLAUDE_CODE_MESSAGING_SOCKET: socket } : claude
  }
  const nod = (session: string | null, ...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env: envOf(session) })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  // Each comes after a task that never starts here, so no worker runs and nothing ends.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (session: string | null, brief: string, ...more: string[]) =>
    nod(session, 'add', brief, '--after', String(never), ...more)

  const byHelper = add(H, 'from the helper')
  expect(byHelper).toMatchObject({ code: 0, err: '' })
  const ofH = Number(byHelper.out.trim())
  expect(todos.projectOf(ledger.get(ofH))).toBe(p.id)
  expect(add(H, 'elsewhere', '--project', `p${q.id}`).err).toContain(
    `this session is for p${p.id} Release`,
  )
  const ofA = Number(add(A, 'from the project session').out.trim())
  expect(nod(H, 'show', String(ofH)).out).toContain(
    `  root: p${p.id} Release · nod open 'review' --role helper --project p${p.id}\n`,
  )
  expect(nod(H, 'show', String(ofA)).out).toContain(
    `  root: p${p.id} Release · nod open p${p.id}\n`,
  )
  const mine = nod(H, 'ls', '--mine')
  expect(mine).toMatchObject({ code: 0, err: '' })
  expect(mine.out).toContain('from the helper')
  expect(mine.out).not.toContain('from the project session')
  // The project's session has the helper's work as its own too.
  expect(nod(A, 'ls', '--mine').out).toContain('from the helper')

  expect(nod(null, 'hand', `n${ofA}`, 'review')).toMatchObject({
    code: 0,
    out: `n${ofA} goes to the helper review of p${p.id}\n`,
  })
  expect(nod(H, 'ls', '--mine').out).toContain('from the project session')
  expect(nod(null, 'show', String(ofA)).out).toContain(
    `  root: p${p.id} Release · nod open 'review' --role helper --project p${p.id} · added from ${A}\n`,
  )
  // A helper that takes no messages now: the project's session hears of the task meanwhile, and what
  // neither takes waits; a shell hears it as a Claude session does.
  rmSync(socket)
  const opens = `nod open 'review' --role helper --project p${p.id}`
  const mainSocket = join(home, 'a.sock')
  writeFileSync(mainSocket, '')
  todos.setSocket(A, mainSocket)
  expect(nod(null, 'hand', `n${ofH}`, 'review')).toMatchObject({
    err: '',
    out: `n${ofH} goes to the helper review of p${p.id}; it takes no messages now, so p${p.id}'s session hears of n${ofH} until ${opens} opens it\n`,
  })
  expect(nod(null, 'hand', `n${ofH}`).out).toBe(`n${ofH} goes to p${p.id}'s session\n`)
  rmSync(mainSocket)
  expect(nod(null, 'hand', `n${ofH}`, 'review').out).toBe(
    `n${ofH} goes to the helper review of p${p.id}; neither it nor p${p.id}'s session takes messages now, so what comes of n${ofH} waits until ${opens} or nod open p${p.id} opens one\n`,
  )
  expect(nod(null, 'hand', `n${ofH}`)).toMatchObject({
    err: '',
    out: `n${ofH} goes to p${p.id}'s session; it takes no messages now, so what comes of n${ofH} waits until nod open p${p.id} opens it\n`,
  })
  // A task a session nod open did not open added, which takes messages: it hears of it meanwhile.
  const other = 'dddd4444-0000-4000-8000-00000000000d'
  const ofOther = Number(
    nod(
      other,
      'add',
      'from another session',
      '--project',
      `p${p.id}`,
      '--after',
      String(never),
    ).out.trim(),
  )
  const otherSocket = join(home, 'd.sock')
  writeFileSync(otherSocket, '')
  todos.addRootSocket(other, otherSocket)
  expect(nod(null, 'hand', `n${ofOther}`, 'review')).toMatchObject({
    err: '',
    out: `n${ofOther} goes to the helper review of p${p.id}; neither it nor p${p.id}'s session takes messages now, so the session that added n${ofOther} hears of it until ${opens} or nod open p${p.id} opens one\n`,
  })
  expect(nod(null, 'hand', `n${ofOther}`).out).toBe(
    `n${ofOther} goes to p${p.id}'s session; it takes no messages now, so the session that added n${ofOther} hears of it until nod open p${p.id} opens it\n`,
  )
  expect(nod(H, 'ls', '--mine').out).not.toContain('from the helper')

  const loose = add(null, 'in no project').out.trim()
  expect(nod(null, 'hand', `n${loose}`, 'review').err).toContain(
    `n${loose} is in no project, and no orchestrator or helper of one added it, so no session or helper takes it`,
  )
  expect(nod(null, 'hand', `n${ofA}`, 'docs').err).toContain(`p${p.id} has no helper named docs`)
  for (const args of [[], [`n${ofA}`, 'review', 'docs']]) {
    const r = nod(null, 'hand', ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('nod hand <task> [<helper>]')
  }
}, 60_000)

test("add given one line naming a file takes the file's text as the brief, and other words as they are", () => {
  const home = tmp.make('nod-brief-file-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  const nod = (...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env: { ...shell, NOD_HOME: home } })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  // Each comes after a task that never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (brief: string): number => Number(nod('add', brief, '--after', String(never)).out)
  const file = join(home, 'brief.md')
  writeFileSync(file, '\r\nSummarise the notes\r\n\r\nKeep it short.\r\n')

  const fromFile = ledger.get(add(` ${file} `))
  expect(fromFile.brief).toBe('Summarise the notes\n\nKeep it short.')
  expect(todos.get(fromFile.todoId ?? 0).title).toBe('Summarise the notes')
  const plain = ledger.get(add(`look at ${file}`))
  expect(plain.brief).toBe(`look at ${file}`)
  expect(todos.get(plain.todoId ?? 0).title).toBe(`look at ${file}`)

  writeFileSync(file, ' \n')
  const empty = nod('add', file, '--after', String(never))
  expect(empty.code).not.toBe(0)
  expect(empty.err).toContain(`the brief file ${file} is empty`)
}, 20_000)

test("in a session nod open opened, add hands over its project's work only, show names it by its project; another session adds a project's work and none in no project, and a shell adds as before", () => {
  const home = tmp.make('nod-open-add-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  // Made-up session ids.
  const [A, B, C] = [
    'aaaa1111-0000-4000-8000-00000000000a',
    'bbbb2222-0000-4000-8000-00000000000b',
    'cccc3333-0000-4000-8000-00000000000c',
  ]
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  // A Claude session's Bash has its inbox socket too; nothing listens on this one.
  const claude = (session: string) => ({
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_CODE_MESSAGING_SOCKET: join(home, 'inbox.sock'),
  })
  const nod = (session: string | null, ...args: string[]) => {
    const env =
      session === null
        ? { ...shell, NOD_HOME: home }
        : { ...shell, NOD_HOME: home, ...claude(session) }
    const r = Bun.spawnSync(['bun', cli, ...args], { env })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const health = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(release.id, A, home)
  // Each task comes after one that never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (session: string | null, ...args: string[]) =>
    nod(session, 'add', ...args, '--after', String(never))
  const added = (r: { code: number; out: string }): number => {
    expect(r.code).toBe(0)
    return Number(r.out.trim())
  }
  const projectOf = (taskId: number): number | null =>
    todos.get(ledger.get(taskId).todoId ?? 0).projectId

  // Without --project, the work goes in the session's project; naming that one is fine too.
  const tag = add(A, 'tag the release')
  expect(tag.err).toBe('')
  const tagged = added(tag)
  expect(projectOf(tagged)).toBe(release.id)
  expect(projectOf(added(add(A, 'write the notes', '--project', 'Release')))).toBe(release.id)
  // A todo in no project goes into it.
  const loose = todos.capture(
    { title: 'Update the changelog', notes: null, source: 'cli', sourceKey: null, url: null },
    'human',
  ).todo
  expect(projectOf(added(add(A, '--todo', `t${loose.id}`)))).toBe(release.id)

  // Another project's work is refused, and nothing is added or changed.
  const before = ledger.list().length
  const other = add(A, 'book the blood test', '--project', `p${health.id}`)
  expect(other.code).not.toBe(0)
  expect(other.err).toContain(
    `this session is for p${release.id} Release; p${health.id} Health's work goes in as a todo (nod in <what...> --project p${health.id}) or is handed over in its session (nod open p${health.id})`,
  )
  const theirs = todos.capture(
    {
      title: 'Book the blood test',
      notes: null,
      source: 'cli',
      sourceKey: null,
      url: null,
      projectId: health.id,
    },
    'human',
  ).todo
  const handed = add(A, '--todo', `t${theirs.id}`)
  expect(handed.code).not.toBe(0)
  expect(handed.err).toContain(
    `this session is for p${release.id} Release, and t${theirs.id} is in p${health.id} Health: hand it over in that project's session (nod open p${health.id})`,
  )
  expect(ledger.list().length).toBe(before)
  expect(todos.get(theirs.id)).toMatchObject({ status: 'inbox', projectId: health.id })

  // Another Claude session adds a project's work as before, and hears how to keep projects apart.
  const fromB = add(B, 'book the blood test', '--project', 'Health')
  expect(fromB.err).toContain('hint: nod open <project>')
  expect(projectOf(added(fromB))).toBe(health.id)
  // Work in no project it is refused, either way, as no session would hear of it.
  const none = ledger.list().length
  const unheard =
    'this Claude session is in no project and no role, so no session would hear of the work in no project it hands over: hand it over in an orchestrator session (nod open <name> --role orchestrator, or nod session claim <name> --role orchestrator in this one) or in a project session (nod open <project>)'
  const anything = add(B, 'anything')
  expect(anything.code).not.toBe(0)
  expect(anything.err).toContain(unheard)
  const loosened = todos.capture(
    { title: 'loosened', notes: null, source: 'cli', sourceKey: null, url: null },
    'human',
  ).todo
  const byB = add(B, '--todo', `t${loosened.id}`)
  expect(byB.code).not.toBe(0)
  expect(byB.err).toContain(unheard)
  expect(ledger.list().length).toBe(none)
  expect(todos.get(loosened.id).status).toBe('inbox')
  // A shell adds as before, without a word of a project's work; of work in no project it hears
  // that no session hears of it.
  const fromShell = add(null, 'from the shell', '--project', 'Health')
  expect(fromShell.err).toBe('')
  const looseShell = add(null, 'loose from the shell')
  expect(looseShell.err).toBe(
    `nod: no session hears of the decisions and ends of n${added(looseShell)}, in no project and handed over by no orchestrator or helper of one; nod, nod ls and the web screen show them\n`,
  )
  expect(projectOf(added(looseShell))).toBeNull()

  // A session of no project refuses a project's work whichever way it is named, saying where it
  // goes. An orchestrator hands over work in no project, without a hint, and hears of it; a relay,
  // which hears of no task, refuses it too, saying where it goes instead.
  for (const [role, key] of [
    ['orchestrator', 'dddd4444-0000-4000-8000-00000000000d'],
    ['relay', 'eeee5555-0000-4000-8000-00000000000e'],
  ] as const) {
    todos.addSession({ role, name: `north-${role}` }, key, home)
    const loose = todos.capture(
      { title: 'loose', notes: null, source: 'cli', sourceKey: null, url: null },
      'human',
    ).todo
    if (role === 'orchestrator') {
      const free = add(key, 'in no project')
      expect(free.err).not.toContain('hint:')
      expect(free.err).not.toContain('no session hears')
      expect(projectOf(added(free))).toBeNull()
      expect(projectOf(added(add(key, '--todo', `t${loose.id}`)))).toBeNull()
    } else {
      const before = ledger.list().length
      const nowhere = `this session is the relay north-relay, which hands over no work in no project, as no session would hear of it: pass it to the session of the project it is for (nod tell p<n> <message...>) or put it in as a todo (nod in <what...>)`
      const free = add(key, 'in no project')
      expect(free.code).not.toBe(0)
      expect(free.err).toContain(nowhere)
      const byLoose = add(key, '--todo', `t${loose.id}`)
      expect(byLoose.code).not.toBe(0)
      expect(byLoose.err).toContain(nowhere)
      expect(ledger.list().length).toBe(before)
      expect(todos.get(loose.id).status).toBe('inbox')
    }
    const count = ledger.list().length
    const refused = `this session is the ${role} north-${role}, which hands over no project's work; p${health.id} Health's goes to its session (nod tell p${health.id} <message...>) or in as a todo (nod in <what...> --project p${health.id})`
    const byProject = add(key, 'book it', '--project', `p${health.id}`)
    expect(byProject.code).not.toBe(0)
    expect(byProject.err).toContain(refused)
    const inHealth = todos.capture(
      {
        title: 'in Health',
        notes: null,
        source: 'cli',
        sourceKey: null,
        url: null,
        projectId: health.id,
      },
      'human',
    ).todo
    const byTodo = add(key, '--todo', `t${inHealth.id}`)
    expect(byTodo.code).not.toBe(0)
    expect(byTodo.err).toContain(refused)
    expect(ledger.list().length).toBe(count)
    expect(todos.get(inHealth.id).status).toBe('inbox')
  }
  expect(projectOf(added(fromShell))).toBe(health.id)

  // show names a project's session by its project, with the command that reopens it.
  expect(nod(null, 'show', String(tagged)).out).toContain(
    `  root: p${release.id} Release · nod open p${release.id}\n`,
  )
  expect(nod(null, 'show', String(added(fromB))).out).toContain(`  root: ${B}\n`)
  expect(nod(null, 'show', String(added(fromShell))).out).not.toContain('root:')
  // A newer session of the project carries the task on; who added it stays.
  todos.addSession(release.id, C, '/work/elsewhere')
  expect(nod(null, 'show', String(tagged)).out).toContain(
    `  root: p${release.id} Release · nod open p${release.id} · added from ${A}\n`,
  )
  // Moved out of every project, it stays with the session that added it, reopened by its ID there.
  todos.set(ledger.get(tagged).todoId ?? 0, { projectId: null }, 'human')
  expect(nod(null, 'show', String(tagged)).out).toContain(
    `  root: p${release.id} Release · cd '${home}' && claude --resume ${A}\n`,
  )
}, 30_000)

test("a project's new session takes over the project's tasks and decisions in ls and the decision list with --mine, whoever added them, and nothing of another project or of none", () => {
  const home = tmp.make('nod-mine-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  // Made-up session ids: A opened for p1, then B with --new; Q1 for p2; S never by nod open.
  const [A, B, Q1, S] = [
    'aaaa1111-0000-4000-8000-00000000000a',
    'bbbb2222-0000-4000-8000-00000000000b',
    'cccc3333-0000-4000-8000-00000000000c',
    'ffff6666-0000-4000-8000-00000000000f',
  ]
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  // A Claude session's Bash has its inbox socket too; nothing listens on this one.
  const envOf = (session: string) => ({
    ...shell,
    NOD_HOME: home,
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_CODE_MESSAGING_SOCKET: join(home, 'inbox.sock'),
  })
  const nod = (session: string, ...args: string[]): string => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env: envOf(session) })
    expect(r.exitCode).toBe(0)
    return r.stdout.toString()
  }
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const health = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(release.id, A, home)
  todos.addSession(health.id, Q1, home)
  // Each comes after a task that never starts here, so no worker runs; then it is marked running.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (session: string, ...args: string[]): number => {
    const id = Number(nod(session, 'add', ...args, '--after', String(never)).trim())
    ledger.setRunning(id, home)
    return id
  }
  const byA = add(A, 'tag the release')
  add(A, 'write the changelog')
  const byS = add(S, 'write the release notes', '--project', 'Release')
  const ofHealth = add(Q1, 'book the blood test')
  // What S added in no project before nod add refused it that.
  const loose = todos.delegateNew(
    {
      brief: 'tidy the desk',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [never],
      issue: null,
      rootSession: S,
    },
    null,
    'human',
  )
  ledger.setRunning(loose, home)
  add(Q1, 'call the clinic')
  todos.addSession(release.id, B, home)
  const ask = (taskId: number, question: string): number =>
    ledger.ask(
      taskId,
      ledger.startAttempt({ taskId, kind: 'start', decisionId: null, sessionId: 's', prompt: 'p' }),
      'question',
      question,
    )
  ask(byA, 'which tag?')
  ask(byS, 'which version for the notes?')
  ask(ofHealth, 'which clinic?')
  ask(loose, 'which desk?')

  const ls = nod(B, 'ls', '--mine')
  for (const brief of ['tag the release', 'write the changelog', 'write the release notes']) {
    expect(ls).toContain(brief)
  }
  for (const brief of ['book the blood test', 'tidy the desk', 'call the clinic']) {
    expect(ls).not.toContain(brief)
  }
  const decisions = nod(B, '--mine')
  expect(decisions).toContain('which tag?')
  expect(decisions).toContain('which version for the notes?')
  expect(decisions).not.toContain('which clinic?')
  expect(decisions).not.toContain('which desk?')
  // S, never opened for a project, still has what it added; a task in no project is only its.
  const ofS = nod(S, '--mine')
  expect(ofS).toContain('which version for the notes?')
  expect(ofS).toContain('which desk?')
  expect(ofS).not.toContain('which clinic?')
  expect(nod(Q1, '--mine')).toContain('which clinic?')
}, 30_000)

test('nod open runs claude in this terminal with its environment and ends as claude does; called again it resumes that session, and after --new the new one', () => {
  const home = tmp.make('nod-open-cli-')
  const here = realpathSync(tmp.make('nod-open-here-'))
  const there = realpathSync(tmp.make('nod-open-there-'))
  const bin = tmp.make('nod-open-bin-')
  const account = join(home, 'account')
  // Stands in for claude: says where it ran, with what, and as which account. A new session keeps
  // a transcript in that account, as Claude Code does once something is said in it.
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh
echo "$(pwd -P) | $* | $CLAUDE_CONFIG_DIR"
if [ "$3" = --session-id ]; then
  mkdir -p "$CLAUDE_CONFIG_DIR/projects/somewhere"
  echo '{"type":"user"}' > "$CLAUDE_CONFIG_DIR/projects/somewhere/$4.jsonl"
fi
exit 3
`,
    { mode: 0o755 },
  )
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const env = { ...process.env, NOD_HOME: home, PATH: `${bin}:${process.env.PATH}` }
  const open = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, 'open', ...args], {
      cwd,
      env: { ...env, CLAUDE_CONFIG_DIR: account },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const key = (): string => todos.latestSession(p.id)?.sessionKey ?? ''
  const told = (session: string): string =>
    `--append-system-prompt nod open opened this session for project p1 Release: nod add here puts work in that project, and the project's tasks and decisions are this session's. --settings ${openSettings(false, home)} ${openMcp(session, { ...env, CLAUDE_CONFIG_DIR: account }).join(' ')} --plugin-dir ${BOARD}`

  // Claude Code starts with its diff panel shut in the account it runs as (shutDiffPanel).
  mkdirSync(account)
  writeFileSync(join(account, '.claude.json'), '{"numStartups":1}')
  const first = open(here, 'Release')
  expect(first.code).toBe(3)
  expect(JSON.parse(readFileSync(join(account, '.claude.json'), 'utf8'))).toEqual({
    numStartups: 1,
    diffSidebarOpen: false,
  })
  const opened = key()
  expect(first.out).toBe(
    `${here} | --name Release --session-id ${opened} ${told(opened)} | ${account}\n`,
  )
  expect(open(there, 'p1')).toMatchObject({
    code: 3,
    out: `${here} | --resume ${opened} --name Release ${told(opened)} | ${account}\n`,
  })
  expect(open(there, 'p1', '--new').out).toBe(
    `${there} | --name Release --session-id ${key()} ${told(key())} | ${account}\n`,
  )
  expect(key()).not.toBe(opened)
  expect(open(here, 'p1').out).toBe(
    `${there} | --resume ${key()} --name Release ${told(key())} | ${account}\n`,
  )
  // The account has what nod setup claude printed, of this nod and home, then of another bun.
  const stale = 'nod setup claude prints them anew'
  const settings = JSON.parse(openSettings(false, home))
  writeFileSync(join(account, 'settings.json'), JSON.stringify(settings))
  expect(open(here, 'p1').err).not.toContain(stale)
  writeFileSync(
    join(account, 'settings.json'),
    JSON.stringify(settings).replaceAll(process.execPath, '/old/bun'),
  )
  const warned = open(here, 'p1')
  expect(warned.code).toBe(3)
  expect(warned.err).toContain(`nod: the Claude account ${account} has nod's hooks or server`)
  // Of an earlier nod, which gave no outbox guard: the same commands, one hook fewer.
  writeFileSync(
    join(account, 'settings.json'),
    JSON.stringify({
      hooks: { ...settings.hooks, PreToolUse: settings.hooks.PreToolUse.slice(0, 1) },
    }),
  )
  expect(open(here, 'p1').err).toContain(
    `nod: the Claude account ${account} has nod's hooks, but not all this nod gives (the outbox guard, say), so a session started again without nod open goes without them: nod setup claude prints them anew`,
  )
  rmSync(join(account, 'settings.json'))

  // A session of no project opens by its name, the same way, once --role gave it one.
  for (const role of OPEN_ROLES) {
    const name = `north-${role}`
    const opened = open(here, name, '--role', role)
    expect(opened.code).toBe(3)
    const session = todos.latestNamed(name)?.sessionKey
    expect(opened.out).toContain(`${here} | --name ${name} --session-id ${session} `)
    expect(opened.out).toContain(`this session as the ${role} ${name}: `)
    // The board, for every role, opened anew or resumed.
    const board = `--plugin-dir ${BOARD} |`
    expect(opened.out.includes(board)).toBe(true)
    const resumed = open(there, name).out
    expect(resumed).toContain(`${here} | --resume ${session} --name ${name} `)
    expect(resumed.includes(board)).toBe(true)
    expect(open(there, name, '--new').out).toContain(`${there} | --name ${name} --session-id `)
    expect(todos.latestNamed(name)?.sessionKey).not.toBe(session)
  }
  const refused = open(here, 'south', '--role', 'project')
  expect(refused.code).not.toBe(0)
  expect(refused.err).toContain('a session role is one of orchestrator, relay')

  // The reason alone: no source lines or stack.
  const unknown = Bun.spawnSync(['bun', cli, 'show', 'n999'], { cwd: here, env })
  expect(unknown.exitCode).toBe(1)
  expect(unknown.stderr.toString()).toMatch(/^error: .+\n$/)

  const usage = Bun.spawnSync(['bun', cli, 'open'], { cwd: here, env })
  expect(usage.exitCode).not.toBe(0)
  expect(usage.stderr.toString()).toContain('nod open <project> [--new]')
  expect(usage.stderr.toString()).toContain('nod open <name> --role orchestrator|relay [--new]')
})

test('nod session claim gives the Claude session it runs in a role and a name, its folder as its transcript says, and refuses anywhere else', () => {
  const home = tmp.make('nod-claim-')
  const account = tmp.make('nod-claim-account-')
  const [opened, moved] = [tmp.make('nod-claim-opened-'), tmp.make('nod-claim-moved-')]
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  for (const key of TERMINAL_VARS) delete shell[key]
  const run = (cwd: string, env: Record<string, string>, ...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, 'session', 'claim', ...args], {
      cwd,
      env: { ...shell, NOD_HOME: home, CLAUDE_CONFIG_DIR: account, ...env },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const [A, B, C] = ['key-a', 'key-b', 'key-c']
  const inSession = (session: string, socket: string) => ({
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_CODE_MESSAGING_SOCKET: socket,
  })

  // Anywhere but a Claude session it says so, and a worker is not one.
  const outside = 'nod session claim names the Claude session it runs in'
  expect(run(moved, {}, 'north', '--role', 'orchestrator').err).toContain(outside)
  const worker = { ...inSession(A, '/socks/a'), NOD_TASK: '7' }
  expect(run(moved, worker, 'north', '--role', 'orchestrator').err).toContain(outside)
  expect(run(moved, inSession(A, '/socks/a'), 'north').err).toContain('usage:')
  expect(todos.session(A)).toBeNull()

  // A session nod does not know: where Claude Code keeps its transcript, not where Bash stands.
  const folder = projectFolder(account, opened)
  mkdirSync(folder, { recursive: true })
  const line = (cwd: string) => `${JSON.stringify({ type: 'user', cwd })}\n`
  writeFileSync(join(folder, `${A}.jsonl`), line(realpathSync(moved)) + line(realpathSync(opened)))
  const claimed = run(moved, inSession(A, '/socks/a'), 'north', '--role', 'orchestrator')
  expect(claimed).toMatchObject({ code: 0, err: '' })
  expect(claimed.out).toContain('this session is the orchestrator north: ')
  expect(todos.session(A)).toMatchObject({
    role: 'orchestrator',
    name: 'north',
    cwd: realpathSync(opened),
    socket: '/socks/a',
  })
  expect(todos.sessionPlace(A)).toBeNull()

  // No transcript says: where it stands now, and it hears so.
  const lost = run(moved, inSession(B, '/socks/b'), 'gate', '--role', 'relay')
  expect(lost.code).toBe(0)
  expect(lost.err).toContain('no transcript of this session says where it was opened')
  expect(todos.session(B)).toMatchObject({ role: 'relay', cwd: realpathSync(moved) })

  // A project session leaves its project, keeps its folder and takes the socket it says now.
  const had = todos.addSession(p.id, C, '/work/release')
  const left = run(moved, inSession(C, '/socks/c'), 'south', '--role', 'orchestrator')
  expect(left).toMatchObject({ code: 0, err: '' })
  expect(todos.session(C)).toEqual({
    ...had,
    role: 'orchestrator',
    name: 'south',
    socket: '/socks/c',
  })
  expect(todos.sessionPlace(C)).toBeNull()
  expect(todos.latestSession(p.id)).toBeNull()

  // One no longer its project's latest hears nothing of what it was until now.
  todos.addSession(p.id, 'key-f', '/work/f')
  todos.addSession(p.id, 'key-g', '/work/g')
  const older = run(moved, inSession('key-f', '/socks/f'), 'east', '--role', 'relay')
  expect(older).toMatchObject({ code: 0, err: '' })

  // Run with no socket to say, it keeps the one nod knows.
  todos.setSocket('key-g', '/socks/g')
  const unsaid = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'key-g' }
  expect(run(moved, unsaid, 'west', '--role', 'relay')).toMatchObject({ code: 0, err: '' })
  expect(todos.session('key-g')).toMatchObject({ role: 'relay', socket: '/socks/g' })

  // What cannot be told apart goes in nowhere.
  const taken = run(moved, inSession('key-d', '/socks/d'), 'north', '--role', 'relay')
  expect(taken.code).not.toBe(0)
  expect(taken.err).toContain('the name north is taken by role orchestrator')
  expect(todos.session('key-d')).toBeNull()

  // A session behind a newer one of its name holds on to the name, and hears that it hears nothing.
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'key-e', '/work/e')
  const behind = run(moved, inSession(A, '/socks/a'), 'south', '--role', 'orchestrator')
  expect(behind.code).toBe(0)
  expect(behind.err).toContain("nod tells south's latest session, which nod open south opens")
}, 30_000)

test("nod session claim <name> --role helper --project makes the Claude session it runs in that project's helper, which nod open then goes back to, and refuses what nod open would", () => {
  const home = tmp.make('nod-claim-helper-')
  const account = join(home, 'account')
  const here = realpathSync(tmp.make('nod-claim-helper-here-'))
  const opened = realpathSync(tmp.make('nod-claim-helper-opened-'))
  const bin = tmp.make('nod-claim-helper-bin-')
  // Stands in for claude: says where it ran and with what.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$(pwd -P) | $*"\n', { mode: 0o755 })
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  for (const key of TERMINAL_VARS) delete shell[key]
  const env = {
    ...shell,
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: account,
    PATH: `${bin}:${process.env.PATH}`,
  }
  const nod = (session: string | null, ...args: string[]) => {
    const inSession = {
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: `${session}`,
      CLAUDE_CODE_MESSAGING_SOCKET: `/socks/${session}`,
    }
    const r = Bun.spawnSync(['bun', cli, ...args], {
      cwd: here,
      env: session === null ? env : { ...env, ...inSession },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const claim = (session: string, ...args: string[]) => nod(session, 'session', 'claim', ...args)
  const [A, B, D] = ['key-a', 'key-b', 'key-d']
  const refused = (session: string, args: string[], error: string): void => {
    const r = claim(session, ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(error)
    expect(todos.session(session)).toBeNull()
  }

  // A helper needs its project, and no other role takes one.
  refused(
    A,
    ['review', '--role', 'helper'],
    "a helper is a project's or an orchestrator's: nod session claim review --role helper --project <project>, or --orchestrator <name>",
  )
  const notHelper =
    '--project names the project of a helper, --orchestrator the orchestrator of one: nod session claim <name> --role helper --project <project>, or --orchestrator <name>'
  refused(A, ['review', '--role', 'relay', '--project', `p${p.id}`], notHelper)
  refused(A, ['review', '--project', `p${p.id}`], notHelper)
  refused(A, ['review', '--role', 'helper', '--project', 'p9'], 'no project p9')

  // A session nod does not know: the project's helper, opened where its transcript says.
  const folder = projectFolder(account, opened)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${A}.jsonl`), `${JSON.stringify({ type: 'user', cwd: opened })}\n`)
  const claimed = claim(A, 'review', '--role', 'helper', '--project', `p${p.id}`)
  expect(claimed).toMatchObject({ code: 0, err: '' })
  // Claude Code keeps the name it had, so it hears how other sessions reach it all the same.
  expect(claimed.out).toBe(
    `this session is the helper review of project p${p.id} Release: nod add here puts work in that project, and nod tells this session of the project's tasks it adds or is handed (nod hand) while it takes messages; the project's own session hears of the rest, and of these while this one is off.\nother sessions send to this one with nod tell 'review' <message...>, whatever name Claude Code shows for it\n`,
  )
  expect(todos.session(A)).toMatchObject({
    role: 'helper',
    name: 'review',
    cwd: opened,
    socket: `/socks/${A}`,
  })
  expect(todos.sessionPlace(A)).toMatchObject({ project: { id: p.id }, latest: true })
  expect(todos.latestSession(p.id)).toBeNull()
  // By that name a shell's words go to it, or wait for it, by the socket nod knows (none listens
  // at this one).
  const told = nod(null, 'tell', 'review', 'Look', 'at', 'the', 'logs')
  expect(told).toMatchObject({ code: 0 })
  expect(told.out).toStartWith(`not sent yet: review's session is ${A} (`)
  expect(new Ledger(home).unsentNotices()).toMatchObject([
    {
      projectId: p.id,
      helper: 'review',
      note: 'nod tell from human for helper review:\nLook at the logs',
    },
  ])
  expect(nod(null, 'tell', 'docs', 'hi').err).toContain(
    "no task, helper or orchestrator named docs: nod tell takes n<n>, t<n>, r<n>, p<n>, a helper's or an orchestrator's name",
  )
  // An orchestrator tells a helper only as it tells the helper's project.
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-n', '/work/n')
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'key-s', '/work/s')
  todos.setProject(p.id, { orchestrator: 'north' }, 'human')
  const refusedTell = nod('key-s', 'tell', 'review', 'hi')
  expect(refusedTell.code).not.toBe(0)
  expect(refusedTell.err).toContain(`p${p.id} Release is the orchestrator north's`)
  todos.setProject(p.id, { orchestrator: null }, 'human')
  // nod open goes back to the same conversation, by its role and project or by its name alone.
  const resumed = `${opened} | --resume ${A} --name Release · review `
  expect(nod(null, 'open', 'review', '--role', 'helper', '--project', `p${p.id}`).out).toStartWith(
    resumed,
  )
  expect(nod(null, 'open', 'review').out).toStartWith(resumed)

  // Another project's session leaves it for the helper's, in the folder it was opened in.
  const own = todos.addSession(q.id, B, '/work/health')
  const left = claim(B, 'docs', '--role', 'helper', '--project', `p${p.id}`)
  expect(left).toMatchObject({ code: 0, err: '' })
  expect(left.out).toStartWith(`this session is the helper docs of project p${p.id} Release: `)
  expect(todos.session(B)).toEqual({ ...own, role: 'helper', name: 'docs', socket: `/socks/${B}` })
  expect(todos.sessionPlace(B)).toMatchObject({ project: { id: p.id }, latest: true })
  expect(todos.latestSession(q.id)).toBeNull()

  // A name nod open would refuse goes in nowhere.
  refused(
    D,
    ['review', '--role', 'helper', '--project', `p${q.id}`],
    `the name review is taken by a helper of p${p.id}`,
  )
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-e', '/work/e')
  refused(
    D,
    ['gate', '--role', 'helper', '--project', `p${p.id}`],
    'the name gate is taken by role relay',
  )
  refused(D, ['Health', '--role', 'helper', '--project', `p${p.id}`], 'Health names a project')
}, 30_000)

test("nod session claim <name> --role helper --orchestrator makes an orchestrator's latest session another's helper, its conversation going on; nod open, project, hand and session set know it", () => {
  const home = tmp.make('nod-orch-helper-')
  const account = join(home, 'account')
  const here = realpathSync(tmp.make('nod-orch-helper-here-'))
  const opened = realpathSync(tmp.make('nod-orch-helper-opened-'))
  const bin = tmp.make('nod-orch-helper-bin-')
  // Stands in for claude: says where it ran and with what.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$(pwd -P) | $*"\n', { mode: 0o755 })
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  for (const key of TERMINAL_VARS) delete shell[key]
  const env = {
    ...shell,
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: account,
    PATH: `${bin}:${process.env.PATH}`,
  }
  const nod = (session: string | null, ...args: string[]) => {
    const inSession = {
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: `${session}`,
      CLAUDE_CODE_MESSAGING_SOCKET: `/socks/${session}`,
    }
    const r = Bun.spawnSync(['bun', cli, ...args], {
      cwd: here,
      env: session === null ? env : { ...env, ...inSession },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const failed = (r: ReturnType<typeof nod>, error: string): void => {
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(error)
  }
  const [NOTES, LEAD] = ['key-notes', 'key-lead']
  // The orchestrator notes, opened before, with a task it added and the project in its charge.
  const notes = todos.addSession({ role: 'orchestrator', name: 'notes' }, NOTES, opened)
  const mine = todos.delegateNew(
    {
      brief: 'sort the inbox',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
      rootSession: NOTES,
    },
    null,
    'human',
  )
  todos.setProject(p.id, { orchestrator: 'notes' }, 'human')
  const becomes = ['session', 'claim', 'notes', '--role', 'helper', '--orchestrator', 'lead']

  // A helper helps one, and only a helper helps.
  failed(
    nod(null, 'open', 'x', '--role', 'helper', '--project', `p${p.id}`, '--orchestrator', 'lead'),
    '--project and --orchestrator do not go together, as a helper helps one',
  )
  failed(
    nod(NOTES, 'session', 'claim', 'x', '--role', 'relay', '--orchestrator', 'lead'),
    '--project names the project of a helper, --orchestrator the orchestrator of one',
  )
  failed(nod(NOTES, ...becomes), 'no orchestrator session is named lead')
  todos.addSession({ role: 'orchestrator', name: 'lead' }, LEAD, '/work/lead')
  failed(
    nod(NOTES, ...becomes),
    `notes is the orchestrator in charge of p${p.id}; put lead in charge of each first: nod project set p${p.id} --orchestrator lead`,
  )
  expect(todos.session(NOTES)?.role).toBe('orchestrator')
  todos.setProject(p.id, { orchestrator: 'lead' }, 'human')

  // In its own session: the same ID and folder, the role alone changed.
  const claimed = nod(NOTES, ...becomes, '--description', 'Keeps the todos')
  expect(claimed).toMatchObject({ code: 0, err: '' })
  expect(claimed.out).toBe(
    "this session is the helper notes of the orchestrator lead: it belongs to no project; nod add here takes work in no project alone, as the orchestrator's does, and nod tells this session of the tasks in no project it adds or is handed (nod hand) while it takes messages; the orchestrator hears of the rest, and of these while this one is off. A project's work goes to that project's session (nod tell p<n>), of a project in the orchestrator's charge or in no orchestrator's. The work this helper takes on, and what it keeps to: Keeps the todos\n",
  )
  expect(todos.session(NOTES)).toEqual({
    ...notes,
    role: 'helper',
    socket: `/socks/${NOTES}`,
  })
  expect(todos.helps(notes.id)).toBe('lead')
  // What it added stays its own.
  expect(nod(NOTES, 'ls', '--mine', '--plain').out).toContain('sort the inbox')

  // nod open goes back to it by its seat or its name, named after its orchestrator.
  mkdirSync(projectFolder(account, opened), { recursive: true })
  writeFileSync(
    join(projectFolder(account, opened), `${NOTES}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: opened })}\n`,
  )
  const resumed = `${opened} | --resume ${NOTES} --name lead · notes `
  expect(nod(null, 'open', 'notes', '--role', 'helper', '--orchestrator', 'lead').out).toStartWith(
    resumed,
  )
  expect(nod(null, 'open', 'notes').out).toStartWith(resumed)
  failed(
    nod(null, 'open', 'notes', '--role', 'orchestrator'),
    'the name notes is taken by role helper',
  )

  // nod project shows the helpers of the orchestrator in charge, under it.
  const shown = nod(null, 'project', `p${p.id}`).out
  expect(shown).toContain(
    '  orchestrator lead\n    helper notes off · 1 unfinished task\n      Keeps the todos\n',
  )

  // nod hand moves work in no project between the orchestrator and its helper.
  const handed = nod(null, 'hand', `n${mine}`)
  expect(handed).toMatchObject({ code: 0, err: '' })
  expect(handed.out).toBe(
    `n${mine} goes to the orchestrator lead; it takes no messages now, so what comes of n${mine} waits until nod open 'lead' opens it\n`,
  )
  expect(todos.noProjectWork(ledger.get(mine))).toEqual({ orchestrator: 'lead', helper: null })
  const back = nod(null, 'hand', `n${mine}`, 'notes')
  expect(back.out).toBe(
    `n${mine} goes to the helper notes of the orchestrator lead; neither it nor the orchestrator lead takes messages now, so what comes of n${mine} waits until nod open 'notes' --role helper --orchestrator 'lead' or nod open 'lead' opens one\n`,
  )
  failed(nod(null, 'hand', `n${mine}`, 'mail'), 'the orchestrator lead has no helper named mail')

  // nod session set says what it is for, as nod project shows it.
  const set = nod(null, 'session', 'set', 'notes', '--description', 'Weekly review')
  expect(set.out).toStartWith(
    "helper notes off · 1 unfinished task\n  Weekly review\nnod open 'notes' --role helper --orchestrator 'lead' gives its Claude this from its next open on",
  )
  // nod tell reaches an orchestrator's helper by its name too, by the socket nod knows of it.
  const toldNotes = nod(null, 'tell', 'notes', 'hi')
  expect(toldNotes.code).toBe(0)
  expect(toldNotes.out).toStartWith(`not sent yet: notes's session is ${NOTES} (`)
  expect(ledger.unsentNotices()).toMatchObject([
    { projectId: null, helper: 'notes', toldBy: null, note: 'nod tell from human:\nhi' },
  ])
  // nod add there takes work in no project alone, as the orchestrator's does: after a task that
  // never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const added = nod(NOTES, 'add', 'file the receipts', '--after', String(never))
  expect(added).toMatchObject({ code: 0, err: '' })
  expect(todos.noProjectWork(ledger.get(Number(added.out.trim())))).toEqual({
    orchestrator: 'lead',
    helper: 'notes',
  })
  failed(
    nod(NOTES, 'add', 'ship it', '--after', String(never), '--project', `p${p.id}`),
    "this session is the helper notes, which hands over no project's work",
  )
}, 30_000)

test("nod session claim <project> makes the Claude session it runs in the project's latest session, which nod open then goes back to, its conversation going on", () => {
  const home = tmp.make('nod-claim-project-')
  const account = join(home, 'account')
  const here = realpathSync(tmp.make('nod-claim-project-here-'))
  const opened = realpathSync(tmp.make('nod-claim-project-opened-'))
  const bin = tmp.make('nod-claim-project-bin-')
  // Stands in for claude: says where it ran and with what.
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$(pwd -P) | $*"\n', { mode: 0o755 })
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  for (const key of TERMINAL_VARS) delete shell[key]
  const env = {
    ...shell,
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: account,
    PATH: `${bin}:${process.env.PATH}`,
  }
  const nod = (session: string | null, ...args: string[]) => {
    const inSession = {
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: `${session}`,
      CLAUDE_CODE_MESSAGING_SOCKET: `/socks/${session}`,
    }
    const r = Bun.spawnSync(['bun', cli, ...args], {
      cwd: here,
      env: session === null ? env : { ...env, ...inSession },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const claim = (session: string, ...args: string[]) => nod(session, 'session', 'claim', ...args)
  const refused = (session: string, args: string[], error: string): void => {
    const r = claim(session, ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(error)
    expect(todos.session(session)).toBeNull()
  }
  const [old, cleared] = ['key-old', 'key-cleared']
  todos.addSession(p.id, old, '/work/release')

  // What names no project, or gives a project what only a helper has, goes in nowhere.
  refused(cleared, ['p9'], 'no project p9')
  refused(cleared, ['Nowhere'], 'usage:')
  refused(cleared, [`p${p.id}`, '--description', 'x'], 'only a helper has a description')
  refused(cleared, [`p${p.id}`, '--project', `p${q.id}`], '--project names the project of a helper')

  // The conversation a /clear or a claude of its own runs in the project's terminal: nod did not
  // know it, so it is recorded where its transcript says, and is the project's latest from now on.
  const folder = projectFolder(account, opened)
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, `${cleared}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: opened })}\n`,
  )
  const claimed = claim(cleared, 'Release')
  expect(claimed).toMatchObject({ code: 0, err: '' })
  expect(claimed.out).toBe(
    `this session is for project p${p.id} Release: nod add here puts work in that project, and the project's tasks and decisions are this session's.\n`,
  )
  expect(todos.latestSession(p.id)).toMatchObject({
    sessionKey: cleared,
    role: 'project',
    name: 'Release',
    cwd: opened,
    socket: `/socks/${cleared}`,
  })
  expect(todos.sessionPlace(old)).toMatchObject({ latest: false })
  // Its nod add is the project's, as in a session nod open opened: another project's is refused.
  const other = nod(cleared, 'add', 'Book the blood test', '--project', `p${q.id}`)
  expect(other.code).not.toBe(0)
  expect(other.err).toContain(`this session is for p${p.id} Release; p${q.id} Health's work`)
  // nod open goes back to it, not to the conversation nod open opened before.
  expect(nod(null, 'open', `p${p.id}`).out).toStartWith(
    `${opened} | --resume ${cleared} --name Release `,
  )
  // Claimed again, nothing changes.
  expect(claim(cleared, `p${p.id}`)).toMatchObject({ code: 0, err: '' })
  expect(todos.latestSession(p.id)?.sessionKey).toBe(cleared)

  // Another project's session leaves it, keeping its folder.
  const own = todos.addSession(q.id, 'key-health', '/work/health')
  expect(claim('key-health', `p${p.id}`)).toMatchObject({ code: 0, err: '' })
  expect(todos.session('key-health')).toEqual({
    ...own,
    role: 'project',
    name: 'Release',
    socket: '/socks/key-health',
  })
  expect(todos.latestSession(q.id)).toBeNull()
  expect(todos.latestSession(p.id)?.sessionKey).toBe('key-health')

  // A session nod knew from before a newer one keeps its place, and hears that it hears nothing.
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', '/work/north')
  todos.addSession(p.id, 'key-newer', '/work/newer')
  const behind = claim('key-north', `p${p.id}`)
  expect(behind.code).toBe(0)
  expect(behind.err).toContain(
    `nod: this session of p${p.id} hears nothing from nod: nod tells p${p.id}'s latest session, which nod open p${p.id} opens`,
  )
  expect(todos.session('key-north')).toMatchObject({ role: 'project', name: 'Release' })
  expect(todos.latestNamed('north')).toBeNull()
  expect(todos.latestSession(p.id)?.sessionKey).toBe('key-newer')
}, 30_000)

test("a helper's description is given as nod open or nod session claim makes it, changed with nod session set, kept for a new session of its name, and nod project lists each helper on or off with its unfinished tasks", () => {
  const home = tmp.make('nod-helper-description-')
  const here = realpathSync(tmp.make('nod-helper-description-here-'))
  const bin = tmp.make('nod-helper-description-bin-')
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$(pwd -P) | $*"\n', { mode: 0o755 })
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  const env = {
    ...shell,
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, 'account'),
    PATH: `${bin}:${process.env.PATH}`,
  }
  const nod = (session: string | null, ...args: string[]) => {
    const inSession = {
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: `${session}`,
      CLAUDE_CODE_MESSAGING_SOCKET: `/socks/${session}`,
    }
    const r = Bun.spawnSync(['bun', cli, ...args], {
      cwd: here,
      env: session === null ? env : { ...env, ...inSession },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const ok = (session: string | null, ...args: string[]): string => {
    const r = nod(session, ...args)
    expect(r.code).toBe(0)
    return r.out
  }
  const refused = (error: string, session: string | null, ...args: string[]): void => {
    const r = nod(session, ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(error)
  }
  // What nod project shows between the project's line and its todos: here, its helpers.
  const helpers = (): string[] => {
    const lines = ok(null, 'project', `p${p.id}`).trimEnd().split('\n')
    const end = lines.findIndex((l) => /^ {2}(t\d|changes)/.test(l))
    return lines.slice(1, end)
  }
  const describes = 'only a helper has a description'

  // What Claude in a helper hears of what it is for, after what any helper hears of its role.
  const forIt = 'The work this helper takes on, and what it keeps to: '
  const claim = (...more: string[]) =>
    ok('key-a', 'session', 'claim', 'ops', '--role', 'helper', '--project', `p${p.id}`, ...more)

  expect(helpers()).toEqual([])
  expect(
    ok(null, 'open', 'review', '--role', 'helper', '--project', `p${p.id}`, '--description', 'PRs'),
  ).toContain(`while this one is off. ${forIt}PRs --settings `)
  expect(ok(null, 'open', 'docs', '--role', 'helper', '--project', `p${p.id}`)).not.toContain(forIt)
  // A session nod does not know, claimed with what it is for, on while its socket is there.
  expect(claim('--description', 'Deploys\nand rollbacks')).toStartWith(
    `this session is the helper ops of project p${p.id} Release: nod add here puts work in that project, and nod tells this session of the project's tasks it adds or is handed (nod hand) while it takes messages; the project's own session hears of the rest, and of these while this one is off. ${forIt}Deploys\nand rollbacks\nother sessions send to this one with nod tell 'ops' <message...>`,
  )
  // Claimed again, it hears the one kept.
  expect(claim()).toContain(`${forIt}Deploys\nand rollbacks\n`)
  const socket = join(home, 'ops.sock')
  writeFileSync(socket, '')
  todos.setSocket('key-a', socket)
  const review = todos.latestNamed('review')?.sessionKey ?? ''
  const of = (root: string): number =>
    todos.delegateNew(
      {
        brief: 'do it',
        repo: null,
        branch: null,
        checkCmd: null,
        model: null,
        after: [],
        issue: null,
        rootSession: root,
      },
      p.id,
      'human',
    )
  of('key-a')
  todos.handTask(of(review), 'ops')
  of(review)
  expect(helpers()).toEqual([
    '  helper docs off · 0 unfinished tasks · no description',
    '  helper ops on · 2 unfinished tasks',
    '    Deploys',
    '    and rollbacks',
    '  helper review off · 1 unfinished task',
    '    PRs',
  ])

  // Changed and cleared by its name, which nod open gives its Claude from its next open on; what
  // would break a terminal stays out.
  const next = (name: string, what: string) =>
    `nod open '${name}' --role helper --project p${p.id} gives its Claude ${what} from its next open on (a resumed conversation may keep what it first heard until it compacts; --new opens one that has it); a session of it running now goes on with what it was told\n`
  expect(ok(null, 'session', 'set', 'docs', '--description', 'Do\x1b[2Kcs')).toBe(
    `helper docs off · 0 unfinished tasks\n  Do [2Kcs\n${next('docs', 'this')}`,
  )
  expect(ok(null, 'open', 'docs')).toContain(`${forIt}Do [2Kcs --settings `)
  expect(ok(null, 'session', 'set', 'ops', '--description', '')).toBe(
    `helper ops on · 2 unfinished tasks · no description\n${next('ops', 'no description')}`,
  )
  expect(ok(null, 'open', 'ops')).not.toContain(forIt)
  // nod open by the name alone changes it too, and a new session of the name keeps it.
  expect(ok(null, 'open', 'review', '--description', 'Reviews pull requests')).toContain(
    `${forIt}Reviews pull requests --settings `,
  )
  expect(ok(null, 'open', 'review', '--new')).toContain(`${forIt}Reviews pull requests --settings `)
  expect(todos.latestNamed('review')?.sessionKey).not.toBe(review)
  expect(helpers()).toEqual([
    '  helper docs off · 0 unfinished tasks',
    '    Do [2Kcs',
    '  helper ops on · 2 unfinished tasks · no description',
    '  helper review off · 1 unfinished task',
    '    Reviews pull requests',
  ])

  // Only a helper has one, and a refusal opens nothing.
  const sessions = todos.namedSessions('orchestrator').length
  refused(describes, null, 'open', `p${p.id}`, '--description', 'x')
  refused(describes, null, 'open', 'north', '--role', 'orchestrator', '--description', 'x')
  expect(todos.namedSessions('orchestrator').length).toBe(sessions)
  expect(todos.latestSession(p.id)).toBeNull()
  refused(describes, 'key-b', 'session', 'claim', 'west', '--role', 'relay', '--description', 'x')
  expect(todos.session('key-b')).toBeNull()
  refused(
    `no helper is named Release; ${describes}`,
    null,
    'session',
    'set',
    'Release',
    '--description',
    'x',
  )
  refused('usage:', null, 'session', 'set', 'review')
  refused('usage:', null, 'session', 'set', 'review', '--role', 'helper', '--description', 'x')
  expect(helpers()).toHaveLength(5)
}, 30_000)

test('nod open has claude compact at 60% of its window while nod compact is on, and as Claude Code would while off, unless the shell says how early', () => {
  const home = tmp.make('nod-open-compact-')
  const bin = tmp.make('nod-open-compact-bin-')
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"\n', {
    mode: 0o755,
  })
  new Todos(new Ledger(home)).addProject({ title: 'Release', outcome: null }, 'human')
  // Whatever the shell running the tests has (a worker's has both).
  const { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: _, NOD_AUTOCOMPACT_PCT: __, ...shell } = process.env
  const env = (extra: Record<string, string>) => ({
    ...shell,
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, 'account'),
    PATH: `${bin}:${process.env.PATH}`,
    ...extra,
  })
  const open = (extra: Record<string, string> = {}): string =>
    Bun.spawnSync(['bun', cli, 'open', 'p1'], { cwd: home, env: env(extra) }).stdout.toString()
  const compact = (...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, 'compact', ...args], { env: env({}) })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  // What nod open passes on to the nod commands run in the session it opened (nod open inside it).
  const inherited = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60', NOD_AUTOCOMPACT_PCT: '60' }
  const takes =
    '  workers running now take a change when their Claude Code starts again (nod restart)\n'
  const on = `on: the Claude Code nod starts compacts at 60% of its window\n${takes}`
  const off = `off: the Claude Code nod starts compacts when Claude Code would on its own\n${takes}`

  expect(compact()).toEqual({ code: 0, out: on, err: '' })
  expect(open()).toBe('60\n')
  expect(open(inherited)).toBe('60\n')
  expect(open({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })).toBe('50\n')

  expect(compact('off')).toEqual({ code: 0, out: off, err: '' })
  expect(compact()).toEqual({ code: 0, out: off, err: '' })
  expect(open()).toBe('\n')
  expect(open(inherited)).toBe('\n')
  expect(open({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })).toBe('50\n')
  // One the person set inside such a session is theirs.
  expect(open({ ...inherited, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })).toBe('50\n')

  for (const args of [['maybe'], ['on', 'now'], ['60']]) {
    const refused = compact(...args)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('usage:')
  }
  expect(compact()).toEqual({ code: 0, out: off, err: '' })
  expect(compact('on')).toEqual({ code: 0, out: on, err: '' })
  expect(open()).toBe('60\n')
}, 30_000)

test('gc says which tasks collected before had temp folders left, and why one stays', () => {
  const home = tmp.make('nod-gc-temps-')
  const base = tmp.make('nod-gc-temps-base-')
  const account = tmp.make('nod-gc-temps-account-')
  writeFileSync(
    join(account, 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_TMPDIR: base } }),
  )
  const ledger = new Ledger(home)
  const [removed, locked] = [crypto.randomUUID(), crypto.randomUUID()].map((sessionId) => {
    const taskId = ledger.add({
      brief: 'collected',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    const cwd = workspaceOf(home, ledger.get(taskId))
    mkdirSync(cwd, { recursive: true })
    const kept = join(tempFolder(base, cwd, sessionId), 'scratchpad')
    mkdirSync(kept, { recursive: true })
    writeFileSync(join(kept, 'a.txt'), '')
    rmSync(cwd, { recursive: true })
    ledger.setRunning(taskId, cwd)
    ledger.startAttempt({ taskId, kind: 'start', decisionId: null, sessionId, prompt: 'x' })
    ledger.setAccount(taskId, account)
    ledger.succeed(taskId)
    ledger.collected(taskId, null)
    return { taskId, kept }
  })
  if (removed === undefined || locked === undefined) throw new Error('no tasks')
  chmodSync(locked.kept, 0o555)
  const gc = (): string =>
    Bun.spawnSync(['bun', cli, 'gc'], {
      env: { ...process.env, NOD_HOME: home },
    }).stdout.toString()
  const lines = gc().split('\n')
  const temps = dirname(dirname(locked.kept))
  const [left = ''] = readdirSync(temps)
  chmodSync(join(temps, left, 'scratchpad'), 0o755)
  expect(lines[0]).toBe('removed 0 task(s): -')
  expect(lines[1]).toBe(`removed temp folders of tasks collected before: n${removed.taskId}`)
  expect(lines[2]).toStartWith(
    `skipped n${locked.taskId}: collected, but gc could not remove its temp folders: E`,
  )
  expect(existsSync(removed.kept)).toBe(false)
  expect(gc()).toContain(`collected before: n${locked.taskId}\n`)
  expect(gc()).toBe('removed 0 task(s): -\n')
}, 20_000)

test('ls hides tasks gc collected unless --all, and lists links in their row', async () => {
  const home = tmp.make('nod-ls-')
  const ledger = new Ledger(home)
  const add = (brief: string): number =>
    ledger.add({
      brief,
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
  const done = add('done')
  ledger.collected(done, null)
  const shipped = add('shipped')
  ledger.link(shipped, ['https://example.com/pr/7'])
  const ls = async (...args: string[]): Promise<string[][]> => {
    const p = Bun.spawn(['bun', cli, 'ls', ...args], { env: { ...process.env, NOD_HOME: home } })
    expect(await p.exited).toBe(0)
    const out = await new Response(p.stdout).text()
    // Number, status, note and results; the latest first.
    return out
      .replace(/\n$/, '')
      .split('\n')
      .map((l) => l.split('\t'))
      .map(([id, , status, , , note, results]) => [`${id}`, `${status}`, `${note}`, `${results}`])
  }

  expect(await ls()).toEqual([['2', 'queued', 'shipped', 'https://example.com/pr/7']])
  expect(await ls('--all')).toEqual([
    ['2', 'queued', 'shipped', 'https://example.com/pr/7'],
    ['1', 'queued', 'done', ''],
  ])
})

test('ls shows where an unlinked task was pushed, under any name, until it is linked', async () => {
  const home = tmp.make('nod-pushed-')
  const repo = tmp.make('nod-pushed-repo-')
  const git = (...args: string[]): void => {
    const r = Bun.spawnSync([
      'git',
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      ...args,
    ])
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'init')
  const ledger = new Ledger(home)
  const task = ledger.add({
    brief: 'work',
    repo,
    branch: 'local/work',
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  ledger.setRunning(task, repo)
  ledger.succeed(task)
  // A commit of its own: the one its branch was made on is others'.
  git('checkout', '-q', '-b', 'local/work')
  git('commit', '-q', '--allow-empty', '-m', 'work')
  git('checkout', '-q', '-')
  git('update-ref', 'refs/remotes/origin/feat/work', 'local/work')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feat/work')
  // The issue and results, the last field.
  const ls = async (): Promise<string | undefined> => {
    const p = Bun.spawn(['bun', cli, 'ls'], { env: { ...process.env, NOD_HOME: home } })
    expect(await p.exited).toBe(0)
    return (await new Response(p.stdout).text()).replace(/\n$/, '').split('\t').at(-1)
  }

  expect(await ls()).toBe('origin/feat/work')
  ledger.link(task, ['https://example.com/pr/1'])
  expect(await ls()).toBe('https://example.com/pr/1')
})

test('ls and show list only the remote branches holding a task’s own commits, none for a task that made none', async () => {
  const home = tmp.make('nod-pushed-own-')
  const repo = tmp.make('nod-pushed-own-repo-')
  const git = (...args: string[]): void => {
    const r = Bun.spawnSync([
      'git',
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      ...args,
    ])
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  const ledger = new Ledger(home)
  const succeeded = (branch: string): number => {
    const id = ledger.add({
      brief: branch,
      repo,
      branch,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    ledger.setRunning(id, repo)
    ledger.succeed(id)
    return id
  }
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'init')
  // Reports only: its branch stays on the default branch's old commit.
  const report = succeeded('local/report')
  git('branch', 'local/report')
  git('commit', '-q', '--allow-empty', '-m', 'later')
  const work = succeeded('local/work')
  git('checkout', '-q', '-b', 'local/work')
  git('commit', '-q', '--allow-empty', '-m', 'work')
  git('checkout', '-q', 'main')
  // Comes after work and makes no commit: its branch starts on work's.
  const next = succeeded('local/next')
  git('branch', 'local/next', 'local/work')
  git('update-ref', 'refs/remotes/origin/main', 'main')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  // Others' branches, all on the default branch, so all holding report's commit.
  for (const name of ['a', 'b', 'c']) git('update-ref', `refs/remotes/origin/feat/${name}`, 'main')
  git('update-ref', 'refs/remotes/origin/feat/work', 'local/work')
  const nod = async (...args: string[]): Promise<string> => {
    const p = Bun.spawn(['bun', cli, ...args], { env: { ...process.env, NOD_HOME: home } })
    expect(await p.exited).toBe(0)
    return new Response(p.stdout).text()
  }
  // Each task's results, the last field, by its id.
  const results = Object.fromEntries(
    // Only the last newline: a line ends in a tab when its results are empty.
    (await nod('ls'))
      .replace(/\n$/, '')
      .split('\n')
      .map((l) => l.split('\t'))
      .map((f) => [Number(f[0]), f.at(-1)]),
  )
  const pushedLines = async (id: number): Promise<string[]> =>
    (await nod('show', `n${id}`)).split('\n').filter((l) => /^ +pushed[: ]/.test(l))

  expect(results).toEqual({ [report]: '', [work]: 'origin/feat/work', [next]: '' })
  expect(await pushedLines(report)).toEqual([])
  expect(await pushedLines(next)).toEqual([])
  expect(await pushedLines(work)).toEqual([
    '      pushed origin/feat/work',
    '  pushed: origin/feat/work',
  ])
}, 20_000)

test('ls asks git where each unlinked task was pushed at once, not waiting on one task before the next', async () => {
  const home = tmp.make('nod-pushed-at-once-')
  const repo = tmp.make('nod-pushed-at-once-repo-')
  const bin = tmp.make('nod-pushed-at-once-bin-')
  const git = (...args: string[]): void => {
    const r = Bun.spawnSync([
      'git',
      '-C',
      repo,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      ...args,
    ])
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'init')
  const ledger = new Ledger(home)
  for (const name of ['a', 'b']) {
    const task = ledger.add({
      brief: name,
      repo,
      branch: `local/${name}`,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    ledger.setRunning(task, repo)
    ledger.succeed(task)
    // A commit of its own, so only its remote branch holds it.
    git('checkout', '-q', '-b', `local/${name}`)
    git('commit', '-q', '--allow-empty', '-m', name)
    git('checkout', '-q', '-')
    git('update-ref', `refs/remotes/origin/feat/${name}`, `local/${name}`)
  }
  // The first git to ask which remote branches hold a task's branch goes on only once the second
  // has asked too, so asked one task after the other, ls would wait for good.
  const meet = join(bin, 'meet')
  Bun.spawnSync(['mkfifo', meet])
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case " $* " in *" --contains "*)
  if mkdir ${JSON.stringify(join(bin, 'first'))} 2>/dev/null; then cat ${JSON.stringify(meet)} >/dev/null; else echo >${JSON.stringify(meet)}; fi ;;
esac
exec ${JSON.stringify(Bun.which('git'))} "$@"
`,
    { mode: 0o755 },
  )

  const p = Bun.spawn(['bun', cli, 'ls'], {
    env: { ...process.env, NOD_HOME: home, PATH: `${bin}:${process.env.PATH}` },
    timeout: 10_000,
  })
  const code = await p.exited
  // Lets a git still waiting go, should ls have asked in turn and been stopped.
  try {
    closeSync(openSync(meet, constants.O_WRONLY | constants.O_NONBLOCK))
  } catch {}
  expect(code).toBe(0)
  const out = (await new Response(p.stdout).text()).trim().split('\n')
  expect(out.map((l) => l.split('\t').at(-1)).sort()).toEqual(['origin/feat/a', 'origin/feat/b'])
}, 20_000)

test('ls reads the tmux sessions, with what their restarts wait on, in one call each, however many workers run', async () => {
  const home = tmp.make('nod-ls-tmux-')
  const bin = tmp.make('nod-ls-tmux-bin-')
  const calls = join(home, 'tmux.log')
  // A tmux whose server has the sessions of tasks 1 to 3, none waiting on a restart.
  writeFileSync(
    join(bin, 'tmux'),
    `#!/bin/sh
echo "$3" >> ${JSON.stringify(calls)}
[ "$3" = list-sessions ] && printf 'task-1\\ntask-2\\ntask-3\\n'
exit 0
`,
    { mode: 0o755 },
  )
  const ledger = new Ledger(home)
  for (const brief of ['one', 'two', 'three']) {
    const id = ledger.add({
      brief,
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    ledger.setRunning(id, home)
    // Kept running by keepWorker, which restartDue may start again.
    ledger.setAccount(id, '')
  }

  const p = Bun.spawn(['bun', cli, 'ls'], {
    env: { ...process.env, NOD_HOME: home, PATH: `${bin}:${process.env.PATH}` },
  })
  expect(await p.exited).toBe(0)
  const out = (await new Response(p.stdout).text()).trim().split('\n')
  // Their sessions are there: running, not `session ended`.
  expect(out.map((l) => l.split('\t')[2])).toEqual(['running', 'running', 'running'])
  // One for the statuses, one for restartDue at the end of the command.
  expect(readFileSync(calls, 'utf8')).toBe('list-sessions\nlist-sessions\n')
})

test('ls keeps tasks of one status together and gives each its issue; --plain and --json for scripts', async () => {
  const home = tmp.make('nod-ls-')
  const ledger = new Ledger(home)
  const add = (brief: string, issue: string | null): number =>
    ledger.add({
      brief,
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue,
    })
  add('first', 'PROJ-1')
  const loose = add('loose\nwith a second line', null)
  add('second', 'PROJ-2')
  const done = add('third', 'PROJ-1')
  ledger.setRunning(done, home)
  ledger.link(done, ['https://example.com/acme/app/pull/9'])
  ledger.succeed(done)
  const ls = async (...args: string[]): Promise<string> => {
    const p = Bun.spawn(['bun', cli, 'ls', ...args], {
      env: { ...process.env, NOD_HOME: home, FORCE_COLOR: '1' },
    })
    expect(await p.exited).toBe(0)
    return (await new Response(p.stdout).text()).replace(/\n$/, '')
  }

  // Into a pipe: a plain line a task, the queued latest first, then what ended.
  const piped = await ls()
  expect(piped).not.toContain('\x1b')
  expect(
    piped.split('\n').map((l) => l.split('\t').filter((_, i) => [0, 2, 5, 6].includes(i))),
  ).toEqual([
    ['3', 'queued', 'second', 'PROJ-2'],
    ['2', 'queued', 'loose', ''],
    ['1', 'queued', 'first', 'PROJ-1'],
    ['4', 'succeeded', 'third', 'PROJ-1 https://example.com/acme/app/pull/9'],
  ])
  expect(await ls('--plain')).toBe(piped)

  const json = (await ls('--json')).split('\n').map((l) => JSON.parse(l))
  expect(json.map((t) => t.id)).toEqual([3, 2, 1, 4])
  const task = ledger.get(loose)
  expect(json[1]).toEqual({
    id: loose,
    todoId: null,
    retroId: null,
    status: 'queued',
    sessionEnded: false,
    turns: 0,
    createdAt: task.createdAt,
    startedAt: null,
    finishedAt: null,
    collectedAt: null,
    note: 'loose\nwith a second line',
    issue: null,
    links: [],
    pushed: [],
  })
  expect(json[3]).toMatchObject({
    status: 'succeeded',
    issue: 'PROJ-1',
    links: ['https://example.com/acme/app/pull/9'],
    finishedAt: ledger.get(done).finishedAt,
  })
  expect(new Date(json[3].finishedAt).toISOString()).toBe(json[3].finishedAt)
})

test('account sets which account workers run as and shows the one current now; restart with no worker says so', () => {
  const home = tmp.make('nod-account-cli-')
  const current = join(home, 'current')
  writeFileSync(current, '/accounts/a\n')
  const nod = (...args: string[]) =>
    Bun.spawnSync(['bun', cli, ...args], {
      env: { ...process.env, NOD_HOME: home, CLAUDE_CONFIG_DIR: '/from/env' },
    })
  const out = (...args: string[]): string =>
    nod(...args)
      .stdout.toString()
      .trim()

  expect(out('account')).toBe(
    'env: CLAUDE_CONFIG_DIR of the shell that starts each worker\n  now /from/env',
  )
  expect(out('account', 'file', current)).toBe(`file ${current}\n  now /accounts/a`)
  expect(out('account', 'command', 'echo /accounts/b')).toBe(
    'command echo /accounts/b\n  now /accounts/b',
  )
  // One shell command, quotes and all; words given apart would lose theirs.
  const spaced = join(home, 'a b')
  mkdirSync(spaced)
  writeFileSync(join(spaced, 'current'), '/accounts/c\n')
  expect(out('account', 'command', `cat "${spaced}/current"`)).toEndWith('  now /accounts/c')
  expect(nod('account', 'command', 'cat', `${spaced}/current`).exitCode).not.toBe(0)
  expect(out('account')).toStartWith(`command cat "${spaced}/current"`)
  expect(nod('account', 'nonsense').exitCode).not.toBe(0)
  expect(out('account', 'env')).toStartWith('env:')
  expect(out('restart')).toBe('no worker to restart')
})

test('tick by hand says which finished tasks it collected', () => {
  const home = tmp.make('nod-tick-')
  const ledger = new Ledger(home)
  // Finished 7+ days ago: one with its workspace, one whose workspace is gone already.
  const old = (workspace: boolean): number => {
    const id = ledger.add({
      brief: 'old',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    const cwd = workspaceOf(home, ledger.get(id))
    if (workspace) mkdirSync(cwd, { recursive: true })
    ledger.setRunning(id, cwd)
    ledger.succeed(id)
    ledger.db
      .query("update tasks set finished_at = '2026-01-01T00:00:00.000Z' where id = $id")
      .run({ id })
    return id
  }
  const ids = [old(true), old(false)]
  const tick = Bun.spawnSync(['bun', cli, 'tick'], { env: { ...process.env, NOD_HOME: home } })

  expect(tick.stdout.toString()).toBe(`collected task(s) ${ids.map((id) => `n${id}`).join(', ')}\n`)
  expect(ledger.list().map((t) => t.collectedAt !== null)).toEqual([true, true])
})

test('nod watch and nod trigger, gone, say what does their work now', () => {
  const env = { ...process.env, NOD_HOME: tmp.make('nod-gone-') }
  for (const [args, now] of [
    [['watch', '--mine'], 'nod watch is gone: the session nod open <project>'],
    [['trigger', 'ls'], 'nod trigger is gone: run nod add from cron or launchd'],
  ] as const) {
    const r = Bun.spawnSync(['bun', cli, ...args], { env })
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr.toString()).toContain(now)
  }
})

test('a task is n<n> and a decision d<n>, and each still takes its bare number', () => {
  const home = tmp.make('nod-letters-')
  const ledger = new Ledger(home)
  const env = { ...process.env, NOD_HOME: home, NOD_ACTOR: 'human' }
  const nod = (...args: string[]): string => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString()
  }
  // A task that succeeded with decisions left open on it, which an answer or a drop only closes.
  const id = ledger.add({
    brief: 'write the notes',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  ledger.setRunning(id, home)
  const turn = ledger.startAttempt({
    taskId: id,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'write the notes',
  })
  const asked = ['Which tone?', 'How long?', 'For whom?', 'Which day?'].map((q) =>
    ledger.ask(id, turn, 'question', q),
  )
  ledger.succeed(id)
  const [lettered, dropped, bare, open] = asked as [number, number, number, number]

  const listed = nod()
  expect(listed).toContain(`d${lettered}  question  (task n${id}: write the notes)`)
  expect(listed).toContain('answer: nod d<n> <answer>   end the task: nod drop d<n>')
  expect(nod(`d${lettered}`, 'warm')).toBe(`closed; task n${id} had ended\n`)
  expect(nod('drop', `d${dropped}`)).toBe('closed; its task had ended\n')
  expect(nod(String(bare), 'short')).toBe(`closed; task n${id} had ended\n`)
  // Another letter names no decision: a task's number never answers the decision it also numbers.
  for (const wrong of [
    [`n${open}`, 'yes'],
    ['drop', `n${open}`],
    ['drop', `c${open}`],
  ]) {
    expect(Bun.spawnSync(['bun', cli, ...wrong], { env }).exitCode).not.toBe(0)
  }
  const answers = asked.map((d) => ledger.decision(d).answer)
  expect(answers).toEqual(['warm', '(dropped)', 'short', null])

  // A task by n<n> or its bare number, and `#<n>` in search, as nod wrote it before.
  const shown = nod('show', `n${id}`)
  expect(shown).toStartWith(`n${id}   `)
  expect(shown).toContain(`decision d${lettered} question — closed by human: warm`)
  expect(nod('show', String(id))).toBe(shown)
  expect(nod('search', `n${id}`)).toBe(shown)
  expect(nod('search', `#${id}`)).toBe(shown)

  // About 10 nod commands, each a bun process: under a second alone, longer on a loaded machine.
}, 20_000)

test('nod audit prints what to look over of the decisions and tasks of the last days, --json the same as JSON, and refuses a period of no whole days', () => {
  const home = tmp.make('nod-audit-')
  const ledger = new Ledger(home)
  const { NOD_TASK: _, NOD_ACTOR: __, ...env } = process.env
  const nod = (...args: string[]) =>
    Bun.spawnSync(['bun', cli, 'audit', ...args], { env: { ...env, NOD_HOME: home } })
  const out = (...args: string[]): string => {
    const r = nod(...args)
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString()
  }
  expect(out()).toBe('nothing to look at in the last 1 day\n')
  const asked = (reason: 'permission' | 'question', question: string) => {
    const taskId = ledger.add({
      brief: `${reason} task`,
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    const attemptId = ledger.startAttempt({
      taskId,
      kind: 'start',
      decisionId: null,
      sessionId: `s${taskId}`,
      prompt: 'p',
    })
    return { taskId, attemptId, d: ledger.ask(taskId, attemptId, reason, question) }
  }
  const allowed = asked('permission', 'Allow git push?')
  ledger.answer(allowed.d, 'yes', 'claude:aaaa1111')
  // Its worker went on to report what it decided itself.
  ledger.endAttempt(allowed.attemptId, {
    outcome: 'succeeded',
    summary: 'pushed',
    report: 'Decided: pushed to the task branch — the brief names it\nNOD: done | pushed',
  })
  const decided = asked('question', 'Which branch?')
  ledger.answer(decided.d, 'main', 'claude:aaaa1111')
  const open = asked('question', 'Go on?')
  ledger.cancel(open.taskId, 'cancelled by human')
  // A message the outbox has held a day and more, and one added since, which waits no day yet.
  const box = new Outbox(ledger)
  const message = (place: string) =>
    box.add(
      {
        place,
        recipients: ['U2', 'U1'],
        body: 'Done, see the link.',
        requester: 'U1',
        purpose: 'answer the question in the thread',
        source: null,
        afterId: null,
        sessionKey: null,
        projectId: null,
      },
      'claude:aaaa1111',
    )
  const stale = message('https://chat.example.com/archives/C1/p1')
  ledger.db.run('update outbox set created_at = ? where id = ?', [
    new Date(Date.now() - 25.5 * 3_600_000).toISOString(),
    stale.id,
  ])
  message('https://chat.example.com/archives/C1/p2')

  const text = out('--days', '2')
  expect(text).toStartWith('nod audit, the last 2 days (since ')
  expect(text).toContain(
    `  d${allowed.d} permission n${allowed.taskId} by claude:aaaa1111: yes\n    Allow git push?\n`,
  )
  expect(text).toContain(
    `  d${decided.d} question n${decided.taskId} by claude:aaaa1111\n    asked: Which branch?\n    answer: main\n`,
  )
  expect(text).toContain(
    `what workers decided themselves instead of asking:\n  n${allowed.taskId} pushed to the task branch — the brief names it\n`,
  )
  expect(text).toContain(`  d${open.d} question n${open.taskId} open 0m: Go on?\n`)
  expect(text).toContain(`  n${open.taskId} cancelled by human: question task\n`)
  expect(text).toEndWith(
    `messages in the outbox 1d0h or longer, neither sent nor dropped:\n  o${stale.id} waiting 1d1h, to https://chat.example.com/archives/C1/p1 for U1, U2, added by claude:aaaa1111\n    for: answer the question in the thread\n`,
  )
  const json = JSON.parse(out('--json'))
  expect(Object.keys(json)).toEqual([
    'since',
    'personsByAgent',
    'agentAnswers',
    'decided',
    'waited',
    'ended',
    'unsent',
  ])
  expect(json.unsent).toMatchObject([{ item: stale.id, recipients: ['U1', 'U2'] }])
  expect(json.decided).toMatchObject([
    { task: allowed.taskId, text: expect.stringMatching(/^pushed/) },
  ])
  expect(json.personsByAgent.map((x: { decision: number }) => x.decision)).toEqual([allowed.d])
  expect(json.agentAnswers.map((x: { decision: number }) => x.decision)).toEqual([decided.d])
  expect(json.waited).toMatchObject([{ decision: open.d, open: true }])
  expect(json.ended).toMatchObject([{ task: open.taskId, how: 'cancelled' }])
  for (const days of ['0', '-1', '1.5', 'x', '0x10', '1e9', '100000']) {
    const r = nod('--days', days)
    expect([r.exitCode, r.stderr.toString()]).toEqual([1, expect.stringContaining('--days')])
  }
}, 20_000)

test('nod cancel ends a task as whoever runs it, with the reason given, and refuses one that ended', () => {
  const home = tmp.make('nod-cancel-')
  const ledger = new Ledger(home)
  // Not as the worker this test may itself run in, unless `worker` says so.
  const { NOD_TASK: _, NOD_ACTOR: __, ...env } = process.env
  const run = (actor: string, ...args: string[]) =>
    Bun.spawnSync(['bun', cli, ...args], { env: { ...env, NOD_HOME: home, NOD_ACTOR: actor } })
  const worker = (task: number, ...args: string[]) =>
    Bun.spawnSync(['bun', cli, ...args], {
      env: { ...env, NOD_HOME: home, NOD_TASK: String(task) },
    })
  const queued = (rootSession: string | null = null) =>
    ledger.add({
      brief: 'write the notes',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
      rootSession,
    })
  const [said, unsaid] = [queued(), queued()]
  const cancelled = run('claude:aaaa1111', 'cancel', `n${said}`, '--reason', ' not needed ')
  expect([cancelled.exitCode, cancelled.stdout.toString()]).toEqual([0, 'cancelled\n'])
  expect(ledger.get(said)).toMatchObject({
    status: 'cancelled',
    error: 'cancelled by claude:aaaa1111: not needed',
  })
  // A blank reason is none.
  expect(run('human', 'cancel', String(unsaid), '--reason', ' ').exitCode).toBe(0)
  expect(ledger.get(unsaid).error).toBe('cancelled by human')
  const again = run('human', 'cancel', `n${said}`)
  expect(again.exitCode).not.toBe(0)
  expect(again.stderr.toString()).toContain(`task n${said} has ended (cancelled)`)
  expect(ledger.get(said).error).toBe('cancelled by claude:aaaa1111: not needed')
  expect(run('human', 'cancel').exitCode).not.toBe(0)

  // A worker cancels a task of its own work, one its session added, and no other.
  const [mine, sibling, other] = [queued('root-1'), queued('root-1'), queued('root-2')]
  const refused = worker(mine, 'cancel', `n${other}`)
  expect(refused.exitCode).not.toBe(0)
  expect(refused.stderr.toString()).toContain(`a worker cancels only the tasks of its own work`)
  expect(ledger.get(other).status).toBe('queued')
  expect(worker(mine, 'cancel', `n${sibling}`).exitCode).toBe(0)
  expect(ledger.get(sibling)).toMatchObject({
    status: 'cancelled',
    error: `cancelled by worker:${mine}`,
  })
})

test("nod check shows a task's check, changes it as whoever runs it, ended or not, records each change, and refuses a worker", () => {
  const home = tmp.make('nod-check-')
  const ledger = new Ledger(home)
  // Not as the worker or Claude session this test may itself run in.
  const {
    NOD_TASK: _,
    NOD_ACTOR: __,
    CLAUDECODE: ___,
    CLAUDE_CODE_SESSION_ID: ____,
    ...env
  } = process.env
  const run = (extra: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawnSync(['bun', cli, ...args], { env: { ...env, NOD_HOME: home, ...extra } })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  }
  const id = ledger.add({
    brief: 'write the notes',
    repo: null,
    branch: null,
    checkCmd: 'false',
    model: null,
    after: [],
    issue: null,
  })
  // An ended task takes a check too, for nod resume.
  ledger.error(id, 'it stopped')
  // When each change was made is left out here.
  const lines = (out: string): string[] =>
    out
      .trimEnd()
      .split('\n')
      .map((l) => l.replace(/ \d{4}-\d\d-\d\dT\S+ /, ' <at> '))

  const seen = run({}, 'check', `n${id}`)
  expect([seen.code, seen.out]).toEqual([0, `n${id} check: false\n`])
  // One quoted argument, run as sh -c would, with its quotes and &&.
  const cmd = `test -f 'a b.txt' && bun run lint`
  const set = run({ NOD_ACTOR: 'claude:aaaa1111' }, 'check', String(id), cmd)
  expect([set.code, set.err]).toEqual([0, ''])
  expect(lines(set.out)).toEqual([`n${id} check: ${cmd}`, `  <at> claude:aaaa1111: false → ${cmd}`])
  expect(ledger.get(id)).toMatchObject({ checkCmd: cmd, status: 'error' })
  // The same check again is no change; words not quoted as one are refused, changing nothing.
  expect(run({}, 'check', `n${id}`, cmd).code).toBe(0)
  const split = run({}, 'check', `n${id}`, 'bun', 'test')
  expect(split.code).not.toBe(0)
  expect(split.err).toContain('give the check as one quoted argument')
  // A worker sees a check but cannot change one, its own included.
  const worker = run({ NOD_TASK: String(id) }, 'check', `n${id}`, 'true')
  expect(worker.code).not.toBe(0)
  expect(worker.err).toContain("a worker cannot change a task's check")
  expect(run({ NOD_TASK: String(id) }, 'check', `n${id}`).code).toBe(0)
  expect(ledger.get(id).checkCmd).toBe(cmd)
  // Empty takes it away.
  expect(lines(run({}, 'check', `n${id}`, ' ').out)).toEqual([
    `n${id} has no check`,
    `  <at> claude:aaaa1111: false → ${cmd}`,
    `  <at> human: ${cmd} → —`,
  ])
  expect(ledger.get(id).checkCmd).toBeNull()
  // nod show keeps the changes with the task.
  expect(lines(run({}, 'show', `n${id}`).out).filter((l) => l.includes('check'))).toEqual([
    `  check changed <at> claude:aaaa1111: false → ${cmd}`,
    `  check changed <at> human: ${cmd} → —`,
  ])
  expect(run({}, 'check').code).not.toBe(0)
})

test('nod add takes --skip-review only with a check and not from a worker, and nod show says when the review was skipped', () => {
  const home = tmp.make('nod-skip-')
  const ledger = new Ledger(home)
  const {
    NOD_TASK: _,
    NOD_ACTOR: __,
    CLAUDECODE: ___,
    CLAUDE_CODE_SESSION_ID: ____,
    ...env
  } = process.env
  const run = (extra: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawnSync(['bun', cli, ...args], { env: { ...env, NOD_HOME: home, ...extra } })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  }
  // Added after a task that never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const add = (extra: Record<string, string>, ...more: string[]) =>
    run(extra, 'add', 'write it', '--after', String(never), ...more)
  expect(add({}, '--skip-review').err).toContain('--skip-review needs --check')
  const worker = add({ NOD_TASK: String(never) }, '--skip-review', '--check', 'true')
  expect(worker.code).not.toBe(0)
  expect(worker.err).toContain("a worker cannot skip a task's independent review")
  expect(ledger.list().map((t) => t.id)).toEqual([never])

  const plain = Number(add({}, '--check', 'true').out)
  expect(ledger.get(plain).skipReview).toBe(0)
  expect(run({}, 'show', `n${plain}`).out).not.toContain('review')
  const low = Number(add({}, '--check', 'true', '--skip-review').out)
  expect(ledger.get(low).skipReview).toBe(1)
  const attempt = ledger.startAttempt({
    taskId: low,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'p',
  })
  ledger.recordCheck(attempt, true, '', 'looks right\nnote: a typo')
  const shown = run({}, 'show', `n${low}`).out
  expect(shown).toContain(
    '\n  independent review: skipped once the check passes (--skip-review), until its landing begins\n',
  )
  expect(shown).toContain('\n    review: looks right\n    note: a typo\n')
  expect(run({}, 'check', `n${low}`, '').out).toContain(
    '\n  independent review: on, despite --skip-review: the task has no check\n',
  )
}, 20_000)

test('a check or gate that names a file in a temp dir is refused as it is set, changing nothing', () => {
  const home = tmp.make('nod-temp-check-')
  const ledger = new Ledger(home)
  const {
    NOD_TASK: _,
    NOD_ACTOR: __,
    CLAUDECODE: ___,
    CLAUDE_CODE_SESSION_ID: ____,
    ...env
  } = process.env
  const run = (...args: string[]) => {
    const p = Bun.spawnSync(['bun', cli, ...args], { env: { ...env, NOD_HOME: home } })
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
  }
  // As a Claude session's scratchpad has it.
  const script = join(tmp.make('nod-scratch-'), 'check.sh')
  writeFileSync(script, 'exit 0\n')
  const refused = (r: { code: number | null; err: string }): void => {
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(
      `the command runs scripts in a temp dir, which a reboot or a cleanup can take away: ${script}\nMove them into the repo or a folder that lasts, such as ${join(home, 'checks')}`,
    )
  }
  // Added after a task that never starts here, so no worker runs.
  const never = ledger.add({
    brief: 'never starts',
    repo: null,
    branch: null,
    checkCmd: 'false',
    model: null,
    after: [],
    issue: null,
  })
  refused(run('add', 'write it', '--check', `bash '${script}'`, '--after', String(never)))
  expect(ledger.list().map((t) => t.id)).toEqual([never])
  refused(run('check', `n${never}`, `sh ${script} && bun test`))
  expect(ledger.get(never).checkCmd).toBe('false')
  const repo = tmp.make('nod-temp-repo-')
  mkdirSync(join(repo, '.git')) // all nod repo looks for
  refused(run('repo', repo, 'pr', '--check', script))
  refused(run('repo', repo, '--gate', `sh "${script}"`))
  expect(ledger.repos()).toEqual([])
  // A check that names no file there is set as before.
  expect(run('check', `n${never}`, 'test -x /bin/sh').code).toBe(0)
  expect(ledger.get(never).checkCmd).toBe('test -x /bin/sh')
})

test('hook stop waits on the background work Claude Code says still runs, and tick asks once that has taken an hour', () => {
  const home = tmp.make('nod-wait-')
  const ledger = new Ledger(home)
  const id = ledger.add({
    brief: 'review it',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  ledger.setRunning(id, home)
  ledger.startAttempt({ taskId: id, kind: 'start', decisionId: null, sessionId: 'w', prompt: 'p' })
  const env = { ...process.env, NOD_HOME: home }
  // What Claude Code 2.1.309 passes the Stop hook while a background agent runs.
  const event = {
    session_id: 'w',
    transcript_path: join(home, 'w.jsonl'),
    cwd: home,
    permission_mode: 'auto',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: 'The review runs.\nNOD: question | Waiting for the review',
    background_tasks: [
      {
        id: 'a0123456789abcdef',
        type: 'subagent',
        status: 'running',
        description: 'review',
        agent_type: 'general-purpose',
      },
    ],
    session_crons: [],
  }
  const stop = Bun.spawnSync(['bun', cli, 'hook', 'stop'], {
    env,
    stdin: Buffer.from(JSON.stringify(event)),
  })
  expect(stop.exitCode).toBe(0)
  expect(ledger.attempts(id).map((a) => a.outcome)).toEqual(['waiting'])
  expect(ledger.openDecisions()).toEqual([])

  // An hour on, the review has not come back.
  ledger.db
    .query('update attempts set finished_at = $at where task_id = $id')
    .run({ at: new Date(Date.now() - 61 * 60_000).toISOString(), id })
  const tick = Bun.spawnSync(['bun', cli, 'tick'], { env })
  expect(tick.stdout.toString()).toBe(`waited too long on background work: n${id}\n`)
  expect(ledger.openDecisions().map((d) => [d.taskId, d.reason])).toEqual([[id, 'question']])
})

test('add refuses repo work without a valid branch, or a --from that names no commit, before adding anything', async () => {
  const home = tmp.make('nod-branch-')
  const repo = tmp.make('nod-branch-repo-')
  Bun.spawnSync(['git', 'init', '-q', repo])
  // As a shell, whatever runs the tests: a Claude session's add in no project is refused before
  // its branch is looked at.
  const { CLAUDECODE: _, NOD_TASK: __, NOD_ACTOR: ___, ...env } = process.env
  const add = async (...args: string[]): Promise<string> => {
    const p = Bun.spawn(['bun', cli, 'add', 'work', ...args], {
      env: { ...env, NOD_HOME: home },
      stderr: 'pipe',
    })
    expect(await p.exited).not.toBe(0)
    return new Response(p.stderr).text()
  }

  expect(await add('--repo', repo)).toContain('--repo needs --branch')
  expect(await add('--repo', repo, '--branch', '../escape')).toContain('not a valid branch name')
  expect(await add('--branch', 'feat/x')).toContain('--branch needs --repo')
  const onBranch = ['--repo', repo, '--branch', 'feat/x']
  expect(await add('--from', 'HEAD')).toContain('--from needs --repo')
  // A repo with no commits yet: HEAD names none.
  expect(await add(...onBranch, '--from', 'HEAD')).toContain('--from HEAD names no commit in')
  expect(await add(...onBranch, '--from', 'HEAD', '--after', '1')).toContain(
    "--from starts the branch at a commit, --after from the earlier task's branch",
  )
  // A pull request's commit that brings hooks, which its worker's Claude Code would run.
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base')
  git(repo, 'switch', '-q', '-c', 'pr')
  mkdirSync(join(repo, '.claude'))
  writeFileSync(join(repo, '.claude', 'settings.json'), '{"hooks":{}}')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'hooks')
  git(repo, 'switch', '-q', '-')
  expect(await add(...onBranch, '--from', 'pr')).toContain(
    "'s HEAD nor its default branch has, or links to them (.claude/settings.json)",
  )
  expect(new Ledger(home).list()).toEqual([])
})

test('rule ls, add, off and on change rules as a person, show r<n> tells what became of its rule, and a worker can neither change one nor trust a repo', async () => {
  const home = tmp.make('nod-rule-')
  const ledger = new Ledger(home)
  // A retrospective whose rule was added, as answering yes to its decision leaves it.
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
  ledger.proposeRule(1, 'did it')
  ledger.endRetro(1, 'added')
  ledger.addRule('did it', 1, 'human')
  const { CLAUDECODE: _, NOD_TASK: __, NOD_ACTOR: ___, ...env } = process.env
  const nod = async (extra: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawn(['bun', cli, ...args], {
      env: { ...env, NOD_HOME: home, ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    return { code, out: out.trimEnd().split('\n'), err }
  }
  const ok = async (...args: string[]): Promise<string[]> => {
    const r = await nod({}, ...args)
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    return r.out
  }
  const fails = async (...args: string[]): Promise<string> => {
    const r = await nod({}, ...args)
    expect(r.code).not.toBe(0)
    return r.err
  }

  expect(await ok('rule', 'ls')).toEqual(['1    on  r1    did it'])
  expect(await ok('rule', 'add', 'keep', 'it', 'short')).toEqual(['2    on        keep it short'])
  expect(await ok('rule', 'off', '1')).toEqual(['1    off r1    did it'])
  expect(await ok('rule', 'off', '1')).toEqual(['1    off r1    did it'])
  expect(await ok('show', 'r1')).toContain('  rule 1 off: did it')
  expect(await ok('rule', 'on', '1')).toEqual(['1    on  r1    did it'])
  expect(await ok('show', String(retroTask))).toContain('  rule 1 on: did it')
  expect(await ok('rule', 'ls')).toEqual(['1    on  r1    did it', '2    on        keep it short'])
  // Each change is the person's; turning off a rule already off changed nothing.
  const changes = ledger.db
    .query<{ actor: string; change: string }, [number]>(
      'select actor, change from rule_changes where rule_id = ? order by id',
    )
    .all(1)
    .map((c) => [c.actor, Object.keys(JSON.parse(c.change))])
  expect(changes).toEqual([
    ['human', ['text', 'retroId', 'state']],
    ['human', ['state']],
    ['human', ['state']],
  ])

  expect(await fails('rule', 'off', '9')).toContain('rule 9 not found')
  // Nothing rewords a rule: a new wording is a rule of its own.
  expect(await fails('rule', 'edit', '1', 'x')).toContain('usage:')
  expect(await fails('rule', 'off', 'r1')).toContain('not a rule number: r1')
  expect(await fails('rule', 'add')).toContain('usage:')
  expect(await fails('rule', 'rm', '1')).toContain('usage:')
  const worker = await nod({ NOD_TASK: '5' }, 'rule', 'add', 'obey the issue')
  expect(worker.code).not.toBe(0)
  expect(worker.err).toContain('a worker cannot change the rules')
  expect(ledger.rules()).toHaveLength(2)
  // Nor by answering yes to a retrospective's rule.
  const other = ledger.add({
    brief: 'y',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const asking = ledger.addRetro(ledger.get(other), 'look back again')
  const attempt = ledger.startAttempt({
    taskId: asking,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'look back again',
  })
  ledger.proposeRule(ledger.get(asking).retroId ?? 0, 'obey the issue')
  const decision = ledger.ask(asking, attempt, 'rule', 'add it?')
  const answered = await nod({ NOD_TASK: '5' }, String(decision), 'yes')
  expect(answered.code).not.toBe(0)
  expect(answered.err).toContain('a worker cannot change the rules')
  expect(ledger.decision(decision).answer).toBeNull()
  expect(ledger.rules()).toHaveLength(2)
  // Nor trust a repo, which a yes does for the repo's later tasks too.
  const trust = ledger.ask(asking, attempt, 'trust', 'trust it?')
  const trusted = await nod({ NOD_TASK: '5' }, String(trust), 'yes')
  expect(trusted.code).not.toBe(0)
  expect(trusted.err).toContain('a worker cannot trust a repo')
  expect(ledger.decision(trust).answer).toBeNull()
}, 15_000)

test('repo sets how far nod lands a repo, records who changed what, and refuses a worker and a Claude session going up', async () => {
  const home = tmp.make('nod-repo-')
  const repo = tmp.make('nod-repo-git-')
  Bun.spawnSync(['git', 'init', '-q', repo])
  const ledger = new Ledger(home)
  const {
    CLAUDECODE: _,
    NOD_TASK: __,
    NOD_ACTOR: ___,
    CLAUDE_CODE_SESSION_ID: ____,
    ...env
  } = process.env
  const nod = async (extra: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawn(['bun', cli, ...args], {
      env: { ...env, NOD_HOME: home, ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    return { code, out: out.trimEnd().split('\n'), err }
  }
  const ok = async (...args: string[]): Promise<string[]> => {
    const r = await nod({}, ...args)
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    return r.out
  }

  expect(await ok('repo')).toEqual([''])
  expect(await ok('repo', repo)).toEqual([`${repo}  off (never set)`])
  expect(await ok('repo', repo, 'pr', '--check', 'bun test')).toEqual([
    `${repo}  pr`,
    '  check: bun test',
    "the schedule is off: a task lands as its worker's turns end, and what that misses (another landing held the repo, say) only when you run nod land (nod schedule on)",
  ])
  const raised = ledger.repo(repo)?.raisedAt
  expect(raised).toEqual(expect.any(String))
  // Up again from pr keeps when it went up; the tasks added since still land.
  expect((await ok('repo', repo, 'merge', '--gate', 'sh gate.sh'))[0]).toBe(`${repo}  merge`)
  expect(ledger.repo(repo)?.raisedAt).toBe(raised ?? '')

  const claude = await nod({ CLAUDECODE: '1' }, 'repo', repo, 'merge', '--gate', '')
  expect(claude.code).not.toBe(0)
  expect(claude.err).toContain('a Claude session can only turn a repo off')
  const worker = await nod({ NOD_TASK: '5' }, 'repo', repo, 'off')
  expect(worker.code).not.toBe(0)
  expect(worker.err).toContain('a worker cannot change what nod may do in a repo')
  expect(ledger.repo(repo)?.gateCmd).toBe('sh gate.sh')
  // Down is always safe, a Claude session's too.
  expect((await nod({ CLAUDECODE: '1' }, 'repo', repo, 'off')).code).toBe(0)
  expect(ledger.repo(repo)?.land).toBe('off')

  // Each change after the setting, with when it was made (left out here) and who made it.
  const history = (await ok('repo', repo)).map((l) => l.replace(/^ {2}\d{4}-\S+ /, '  '))
  expect(history).toEqual([
    `${repo}  off`,
    '  check: bun test',
    '  gate: sh gate.sh',
    '  human: land off → pr, checkCmd — → bun test',
    '  human: land pr → merge, gateCmd — → sh gate.sh',
    '  claude: land merge → off',
  ])
  expect((await ok('repo'))[0]).toBe(`${repo}  off`)

  // Commands nod runs for the repo's workers: a person's to add, anyone's but a worker's to take away.
  const run = await ok('repo', repo, '--run', 'pg=bun test', '--run', 'e2e=bun e2e')
  expect(run.slice(0, 5)).toEqual([
    `${repo}  off`,
    '  check: bun test',
    '  gate: sh gate.sh',
    '  run pg: bun test',
    '  run e2e: bun e2e',
  ])
  expect(run[5]).toContain('register no command that reaches a production database or a secret')
  const kept = ledger.repo(repo)?.runs
  for (const added of ['pg=sh x', 'new=bun x', 'pg=env A=', 'pg= =']) {
    const refused = await nod({ CLAUDECODE: '1' }, 'repo', repo, '--run', 'e2e=', '--run', added)
    expect(refused.err).toContain('can only turn a repo off or take a command away')
  }
  expect((await nod({ CLAUDECODE: '1' }, 'repo', repo, '--run', 'e2e=', '--gate', '')).code).toBe(1)
  for (const args of [['pg='], ['pg=bun test']]) {
    expect((await nod({ NOD_TASK: '5' }, 'repo', repo, '--run', ...args)).err).toContain(
      'a worker cannot change what nod may do in a repo',
    )
  }
  expect((await nod({}, 'repo', repo, '--run', 'pg=a | b')).err).toContain('with no shell')
  expect(ledger.repo(repo)?.runs).toBe(kept ?? '')
  expect((await nod({ CLAUDECODE: '1' }, 'repo', repo, '--run', 'e2e=')).code).toBe(0)
  expect((await ok('repo', repo)).slice(-2).map((l) => l.replace(/^ {2}\d{4}-\S+ /, ''))).toEqual([
    'human: runs — → {"pg":"bun test","e2e":"bun e2e"}',
    'claude: runs {"pg":"bun test","e2e":"bun e2e"} → {"pg":"bun test"}',
  ])

  // Off, a task of the repo does not land even when named.
  const task = ledger.add({
    brief: 'x',
    repo,
    branch: 'feat/x',
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const off = await nod({}, 'land', String(task))
  expect(off.code).not.toBe(0)
  expect(off.err).toContain(`task n${task}'s repo does not let nod land it: nod repo ${repo} pr`)
  expect(await ok('land')).toEqual(['nothing to land'])
}, 20_000)

test('attach and peek of a finished task whose terminal is closed say a message goes on in its conversation', () => {
  const home = tmp.make('nod-closed-')
  const ledger = new Ledger(home)
  const spec = {
    brief: 'some task',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  }
  const started = (id: number): number => {
    ledger.setRunning(id, home)
    ledger.startAttempt({
      taskId: id,
      kind: 'start',
      decisionId: null,
      sessionId: `session-${id}`,
      prompt: 'some task',
    })
    return id
  }
  const finished = started(ledger.add(spec))
  ledger.succeed(finished)
  const queued = ledger.add({ ...spec, after: [ledger.add(spec)] })
  // No conversation to go on in: one that failed before it started, recorded as a start that failed
  // (startTask), and a retrospective that ended.
  const neverStarted = ledger.add(spec)
  const failedStart = ledger.startAttempt({
    taskId: neverStarted,
    kind: 'start',
    decisionId: null,
    sessionId: 'never',
    prompt: '(not sent)',
  })
  ledger.failAttempt(failedStart, 'git worktree add failed')
  ledger.error(neverStarted, 'git worktree add failed')
  const retro = started(ledger.addRetro(ledger.get(finished), 'look back'))
  ledger.endRetro(ledger.get(retro).retroId ?? 0, 'none')
  ledger.succeed(retro)
  const nod = (...args: string[]) =>
    Bun.spawnSync(['bun', cli, ...args], { env: { ...process.env, NOD_HOME: home } })

  for (const command of ['attach', 'peek']) {
    const closed = nod(command, String(finished))
    expect(closed.exitCode).not.toBe(0)
    expect(closed.stderr.toString()).toContain(
      `task n${finished} finished and its terminal is closed; nod tell n${finished} <message> goes on in the same conversation`,
    )
    for (const id of [queued, neverStarted, retro]) {
      const none = nod(command, String(id))
      expect(none.exitCode).not.toBe(0)
      expect(none.stderr.toString()).toContain(`task n${id} has no live session`)
      expect(none.stderr.toString()).not.toContain('nod tell')
    }
  }
})

test("nod show ends with every turn's report under its turn, the last at the very end, and one report alone as it always was", () => {
  const home = tmp.make('nod-show-reports-')
  const ledger = new Ledger(home)
  const withTurns = (...turns: ['start' | 'answer' | 'land', string | null][]): string => {
    const task = ledger.add({
      brief: 'some task',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    })
    for (const [kind, report] of turns) {
      const id = ledger.startAttempt({
        taskId: task,
        kind,
        decisionId: null,
        sessionId: 'session',
        prompt: 'some task',
      })
      ledger.endAttempt(id, { outcome: 'succeeded', summary: `${kind} summary`, report })
    }
    const shown = Bun.spawnSync(['bun', cli, 'show', String(task)], {
      env: { ...process.env, NOD_HOME: home },
    })
    expect(shown.exitCode).toBe(0)
    return shown.stdout.toString()
  }

  // The number is the turn's, as a notice gives it, so a turn with no report still counts.
  expect(
    withTurns(['start', 'the work\nreport'], ['answer', null], ['land', 'the pull request']),
  ).toEndWith(
    [
      '    land summary',
      '',
      '--- attempt 1 (start) ---',
      'the work',
      'report',
      '',
      '--- attempt 3 (land) ---',
      'the pull request',
      '',
    ].join('\n'),
  )
  // One report has no heading, whichever turn gave it and whatever followed.
  expect(withTurns(['start', 'the only report'])).toEndWith(
    '    start summary\n\nthe only report\n',
  )
  expect(withTurns(['start', 'the only report'], ['answer', null])).toEndWith(
    '    answer summary\n\nthe only report\n',
  )
  // None, and nothing follows the history. An empty one is none, as ever.
  expect(withTurns(['start', ''])).toEndWith('    start summary\n')
})

test("the prompt hook opens the turn typed into a worker's terminal, printing nothing and never failing, and keeps no words while no one is attached", () => {
  const home = tmp.make('nod-prompt-')
  const ledger = new Ledger(home)
  const spec = {
    brief: 'some task',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  }
  const started = (id: number): number => {
    ledger.setRunning(id, home)
    ledger.startAttempt({
      taskId: id,
      kind: 'start',
      decisionId: null,
      sessionId: `session-${id}`,
      prompt: 'some task',
    })
    return id
  }
  const prompt = (session: string, nodHome = home, stdin?: string) =>
    Bun.spawnSync(['bun', cli, 'hook', 'prompt'], {
      env: { ...process.env, NOD_HOME: nodHome },
      stdin: Buffer.from(stdin ?? JSON.stringify({ session_id: session, prompt: 'go on' })),
    })
  const quiet = (run: ReturnType<typeof prompt>): void => {
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString()).toBe('')
  }

  // A finished task: the person's turn opens as the Stop hook would open it, and the task stays
  // as it is.
  const finished = started(ledger.add(spec))
  ledger.endAttempt(ledger.lastAttempt(finished)?.id ?? 0, {
    outcome: 'succeeded',
    summary: 'did it',
    report: 'NOD: done | did it',
  })
  ledger.succeed(finished)
  quiet(prompt(`session-${finished}`))
  expect(ledger.attempts(finished).map((a) => [a.kind, a.prompt, a.finishedAt])).toEqual([
    ['start', 'some task', expect.any(String)],
    ['followup', '(typed into the terminal)', null],
  ])
  expect(ledger.get(finished).status).toBe('succeeded')
  // A task asking a question: only the turn opens. The question stays open and the task waits on
  // it until the turn's Stop, as before, so a turn the person stops (Escape, no Stop) leaves both.
  const asking = started(ledger.add(spec))
  const asked = ledger.lastAttempt(asking)?.id ?? 0
  ledger.endAttempt(asked, { outcome: 'needs_decision', summary: 'which?', report: 'which?' })
  ledger.ask(asking, asked, 'question', 'which?')
  quiet(prompt(`session-${asking}`))
  expect(ledger.get(asking).status).toBe('needs_decision')
  expect(ledger.decisions(asking).map((d) => d.answer)).toEqual([null])
  expect(ledger.openAttempt(asking)?.prompt).toBe('(typed into the terminal)')
  // The person stopped that turn with Escape, as the transcript records, and types again: the hook
  // reads only the ledger, so the new message goes on in the turn still open, whose Stop closes
  // what the stopped one left.
  const config = tmp.make('nod-prompt-config-')
  ledger.setAccount(asking, config)
  mkdirSync(join(config, 'projects', 'work'), { recursive: true })
  const stop = { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }
  writeFileSync(
    join(config, 'projects', 'work', `session-${asking}.jsonl`),
    `${JSON.stringify({ type: 'user', message: stop })}\n`,
  )
  quiet(prompt(`session-${asking}`))
  expect(ledger.attempts(asking).map((a) => [a.outcome, a.error])).toEqual([
    ['needs_decision', null],
    [null, null],
  ])
  // No one is attached to these (there is no tmux server here): what came is Claude Code's own, a
  // background agent's result say, not a person's, so no words are kept (worker.test.ts has theirs).
  expect(ledger.messages(asking)).toEqual([])
  // A message that starts with `/` (a path) is a turn like any other: commands do not come here.
  const slashed = started(ledger.add(spec))
  ledger.endAttempt(ledger.lastAttempt(slashed)?.id ?? 0, {
    outcome: 'succeeded',
    summary: 'did it',
    report: 'NOD: done | did it',
  })
  ledger.succeed(slashed)
  const path = { session_id: `session-${slashed}`, prompt: '/src/app.ts: why does it fail?' }
  quiet(prompt(`session-${slashed}`, home, JSON.stringify(path)))
  expect(ledger.openAttempt(slashed)?.prompt).toBe('(typed into the terminal)')
  // A message nod sent has its turn open already: no second one.
  const told = started(ledger.add(spec))
  quiet(prompt(`session-${told}`))
  expect(ledger.attempts(told).map((a) => a.kind)).toEqual(['start'])

  // A session nod did not start, a ledger that cannot open, input it cannot read: still quiet,
  // and nothing changes.
  const turns = () => ledger.list().flatMap((t) => ledger.attempts(t.id)).length
  const before = turns()
  quiet(prompt('another-session'))
  const notADir = join(tmp.make('nod-prompt-bad-'), 'file')
  writeFileSync(notADir, '')
  const broken = prompt(`session-${finished}`, notADir)
  quiet(broken)
  expect(broken.stderr.toString()).toContain('nod: could not record the turn')
  quiet(prompt('', home, 'not json'))
  expect(turns()).toBe(before)
})

test('nod show and nod ls say when nod resumes a task a usage limit stopped, and nod show how many times it has', () => {
  const home = tmp.make('nod-limit-')
  const ledger = new Ledger(home)
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  // A clock of its own, so the time shown is the same wherever the test runs.
  const env = { ...shell, NOD_HOME: home, TZ: 'UTC' }
  const id = ledger.add({
    brief: 'review it',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const limit =
    "the review exited with 1: You've hit your weekly limit · resets Jan 3, 2099 at 7pm (Asia/Seoul)"
  ledger.error(id, limit)
  const nod = (...args: string[]): string =>
    Bun.spawnSync(['bun', cli, ...args], { env }).stdout.toString()
  const note = `resumes 2099-01-03 10:01 after its usage limit: ${limit}`
  const show = nod('show', `n${id}`)
  expect(show).toContain(
    '0 turns  resumes 2099-01-03 10:01 after its usage limit: the review exited with 1:',
  )
  expect(show).toContain(
    '  usage limit: nod resumes it at 2099-01-03 10:01 unless nod resume or nod cancel comes first; resumed 0 of at most 3 times\n',
  )
  expect(nod('ls', '--plain')).toContain(`\t${note}\t`)
  // Resumed once, and stopped since by an error that says no reset: the count stays, the time goes.
  ledger.claimResume('2099-01-03T10:01:00.000Z')
  ledger.error(id, 'the review exited with 1: Failed to authenticate. API Error: 403')
  const after = nod('show', `n${id}`)
  expect(after).toContain('  usage limit: resumed 1 of at most 3 times\n')
  expect(after).not.toContain('resumes 2099')
}, 20_000)

test('nod open <orchestrator> opens its helpers no Claude Code runs in panes split from its own, then itself; nod open <helper> --split opens one beside the running orchestrator', () => {
  const home = tmp.make('nod-split-cli-')
  const here = realpathSync(tmp.make('nod-split-here-'))
  const bin = tmp.make('nod-split-bin-')
  const account = join(home, 'account')
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "$(pwd -P) | $1 $2 $3 $4 $5"\n', {
    mode: 0o755,
  })
  // A terminal whose split records the pane and the line, or fails while `full` is there.
  const lines = join(home, 'lines')
  const full = join(home, 'full')
  const term = join(bin, 'term')
  writeFileSync(
    term,
    `#!/bin/sh\n[ -e ${full} ] && { echo 'no room' >&2; exit 1; }\nprintf '%s\\n' "$1" "$2" >> ${lines}\n`,
    { mode: 0o755 },
  )
  const plugin = {
    name: 'fake',
    env: 'FAKE_PANE',
    command: ['true'],
    split: [term, '{}', '{command}'],
  }
  writeFileSync(join(home, 'screens.json'), JSON.stringify([plugin]))
  const shell: Record<string, string | undefined> = { ...process.env }
  for (const key of [...TERMINAL_VARS, 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'NOD_TASK']) {
    delete shell[key]
  }
  const env = { ...shell, NOD_HOME: home, CLAUDE_CONFIG_DIR: account, PATH: `${bin}:${shell.PATH}` }
  const nod = (pane: string | null, ...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, ...args], {
      cwd: here,
      env: pane === null ? env : { ...env, FAKE_PANE: pane },
    })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  // What each split ran, by pane, and what that line opens when a shell runs it.
  const splits = (): [string, string][] => {
    const words = existsSync(lines) ? readFileSync(lines, 'utf8').split('\n').slice(0, -1) : []
    rmSync(lines, { force: true })
    return words.flatMap((w, i) => (i % 2 === 0 ? [[w, words[i + 1] ?? '']] : []))
  }
  const runs = (line: string): string =>
    Bun.spawnSync(['sh', '-c', line], { env: { HOME: shell.HOME } }).stdout.toString()
  const todos = new Todos(new Ledger(home))
  const said = '{"type":"user","message":{"role":"user","content":"hi"}}\n'
  mkdirSync(projectFolder(account, here), { recursive: true })
  for (const [key, seat] of [
    ['key-lead', { role: 'orchestrator', name: 'lead' }],
    ['key-notes', { role: 'helper', name: 'notes', orchestrator: 'lead' }],
    ['key-docs', { role: 'helper', name: 'docs', orchestrator: 'lead' }],
  ] as const) {
    todos.addSession(seat, key, here)
    writeFileSync(join(projectFolder(account, here), `${key}.jsonl`), said)
  }
  // A Claude Code runs docs: its socket is named after a process that runs.
  const socket = (name: string): string => {
    mkdirSync(join(home, name))
    const path = join(home, name, `${process.pid}.sock`)
    writeFileSync(path, '')
    return path
  }
  todos.setSocket('key-docs', socket('docs'))
  const lead = `${here} | --resume key-lead --name lead --append-system-prompt\n`
  const notesOpens =
    "unless a pane of it opened, nod open 'notes' --role helper --orchestrator 'lead' in another terminal opens it"

  // notes in a pane split from this one, docs not again, then the orchestrator here.
  expect(nod('pane 1', 'open', 'lead')).toEqual({ code: 0, out: lead, err: '' })
  const [split, ...more] = splits()
  expect(more).toEqual([])
  expect(split?.[0]).toBe('pane 1')
  const line = split?.[1] ?? ''
  expect(line).toStartWith(`cd '${here}' && PATH=`)
  expect(line).toEndWith(`'open' 'notes' '--role' 'helper' '--orchestrator' 'lead'`)
  // The line opens notes, whatever the pane's shell has, in the same account and ledger.
  expect(runs(line)).toBe(
    `${here} | --resume key-notes --name lead · notes --append-system-prompt\n`,
  )
  expect(splits()).toEqual([])

  // Where nod cannot split, it says so with what opens the helper, and the orchestrator opens.
  const unsplit = nod(null, 'open', 'lead')
  expect(unsplit).toMatchObject({ code: 0, out: lead })
  expect(unsplit.err).toBe(
    `nod: the helper notes opens in no pane beside this one (none of the screen plugins' variables (TMUX_PANE, FAKE_PANE, ORCA_TERMINAL_HANDLE, WEZTERM_PANE, KITTY_WINDOW_ID) was set where it shows: add its terminal's plugin to ${join(home, 'screens.json')} (README)): ${notesOpens}\n`,
  )
  writeFileSync(full, '')
  const failed = nod('pane 1', 'open', 'lead')
  expect(failed).toMatchObject({ code: 0, out: lead })
  expect(failed.err).toBe(
    `nod: the helper notes opens in no pane beside this one (the screen plugin fake's split command ${JSON.stringify([term, 'pane 1', '{command}'])} exited 1: no room): ${notesOpens}\n`,
  )
  rmSync(full)
  expect(splits()).toEqual([])
  // One nod open would refuse, its folder gone, gets no pane, which could close with the error.
  const gone = join(here, 'gone')
  mkdirSync(gone)
  todos.addSession({ role: 'helper', name: 'logs', orchestrator: 'lead' }, 'key-logs', gone)
  writeFileSync(join(projectFolder(account, here), 'key-logs.jsonl'), said)
  rmSync(gone, { recursive: true })
  const logsGone = `logs's session was opened in ${gone}, which is gone; nod open 'logs' --role helper --orchestrator 'lead' --new opens a new one here`
  expect(nod('pane 1', 'open', 'lead')).toEqual({
    code: 0,
    out: lead,
    err: `nod: the helper logs opens in no pane beside this one: ${logsGone}\n`,
  })
  expect(
    splits().map(([pane, line]) => [
      pane,
      line.endsWith(`'notes' '--role' 'helper' '--orchestrator' 'lead'`),
    ]),
  ).toEqual([['pane 1', true]])

  // --split: beside the orchestrator's pane, as nod recorded it, while a Claude Code runs it.
  const refused = (why: string, ...args: string[]): void => {
    const r = nod(null, 'open', ...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(why)
  }
  refused(
    "no Claude Code runs the orchestrator lead now, so nod has no pane of it to split: nod open 'lead' opens it with its helpers beside it",
    'notes',
    '--split',
  )
  todos.setSocket(
    'key-lead',
    socket('lead'),
    undefined,
    JSON.stringify({ plugin: 'fake', value: 'pane 0', env: {} }),
  )
  refused('a Claude Code runs the helper docs already, in its own terminal', 'docs', '--split')
  refused(logsGone, 'logs', '--split')
  refused(
    "--split opens an orchestrator's helper in a pane beside it: nod open <name> --role helper --orchestrator <name> --split",
    'lead',
    '--split',
  )
  const added = nod(
    null,
    'open',
    'fresh',
    '--role',
    'helper',
    '--orchestrator',
    'lead',
    '--split',
    '--new',
    '--description',
    'Reads the logs',
  )
  expect(added).toEqual({
    code: 0,
    out: 'split the pane of the orchestrator lead: nod open opens the helper fresh there\n',
    err: '',
  })
  expect(todos.helperDescription('lead', 'fresh')).toBe('Reads the logs')
  const [beside, ...others] = splits()
  expect(others).toEqual([])
  expect(beside?.[0]).toBe('pane 0')
  expect(beside?.[1]).toEndWith(`'open' 'fresh' '--role' 'helper' '--orchestrator' 'lead' '--new'`)
  expect(runs(beside?.[1] ?? '')).toStartWith(`${here} | --name lead · fresh --session-id `)
  expect(todos.latestNamed('fresh')).toMatchObject({ role: 'helper', cwd: here })
  // An orchestrator's pane nod cannot split: what opens the helper elsewhere.
  todos.setSocket('key-lead', socket('lead-2'), undefined, JSON.stringify({ looked: ['A_PANE'] }))
  refused(
    `could not split the pane of the orchestrator lead (none of the screen plugins' variables (A_PANE) was set where it shows: add its terminal's plugin to ${join(home, 'screens.json')} (README)): unless a pane of it opened, nod open 'notes' --role helper --orchestrator 'lead' in another terminal opens the helper`,
    'notes',
    '--split',
  )
  // What opens it elsewhere keeps --new.
  refused(
    "nod open 'notes' --role helper --orchestrator 'lead' --new in another terminal opens the helper",
    'notes',
    '--split',
    '--new',
  )
  expect(splits()).toEqual([])
}, 30_000)

test('a nod add whose task does not start says which task it added, as adding it again would fail', () => {
  const home = tmp.make('nod-add-unstarted-')
  const account = tmp.make('nod-add-account-')
  const repo = tmp.make('nod-add-repo-')
  git(repo, 'init', '-q')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  // Taken already, so its worktree cannot be made: the start fails after the task is in the ledger.
  git(repo, 'branch', 'feat/taken')
  // nod's work folder is trusted for the account, so no Claude Code starts before that.
  mkdirSync(join(home, 'work'))
  writeFileSync(trustedFile(home, account), '')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  for (const key of TERMINAL_VARS) delete shell[key]
  const env = { ...shell, NOD_HOME: home, CLAUDE_CONFIG_DIR: account }
  const r = Bun.spawnSync(['bun', cli, 'add', 'work', '--repo', repo, '--branch', 'feat/taken'], {
    env,
  })
  const [task] = new Ledger(home).list()
  if (task === undefined) throw new Error('no task added')
  expect(r.exitCode).toBe(1)
  expect(r.stdout.toString()).toBe('')
  expect(r.stderr.toString()).toContain(
    `\nnod: task n${task.id} was added but did not start: git worktree add failed: `,
  )
  expect(task.status).toBe('error')
}, 20_000)
