import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { projectFolder } from '../test/projects'
import { tempDirs } from '../test/tmp'
import { Ledger } from './ledger'
import { BOARD, openBoard, openMcp, openSettings } from './settings'
import {
  actorFromEnv,
  boardLine,
  checkTell,
  checkTellNamed,
  helperTells,
  openSession,
  roleLine,
  sessionFromEnv,
  tellerSeat,
  toldHelper,
} from './todo-cli'
import { type NamedRole, OPEN_ROLES, type OpenRole, Todos } from './todos'
import { reopenCommand } from './view'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

const tmp = tempDirs()
afterAll(tmp.removeAll)

const cli = resolve(import.meta.dir, 'cli.ts')

// Runs nod as a person at a terminal would, so changes record `human`. Times become `<time>`.
// It gets the test's time zone: bun test runs in UTC without setting TZ, so nod would otherwise
// see another day than the test does between local midnight and the UTC one.
function nod(home: string) {
  const { CLAUDECODE: _, NOD_TASK: __, NOD_ACTOR: ___, ...env } = process.env
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone
  return async (...args: string[]): Promise<{ code: number; out: string[]; err: string }> => {
    const p = Bun.spawn(['bun', cli, ...args], {
      env: { ...env, NOD_HOME: home, TZ },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    const lines = out
      .trimEnd()
      .split('\n')
      .map((l) => l.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, '<time>'))
    return { code, out: lines, err }
  }
}

// What nod todo set says of a todo it leaves with no due date, which its own test checks; the
// other tests let it by.
const noDueSaid = (id: number) => `t${id} has no due date; every todo gets one: --due <day>\n`
const unsaid = (err: string) => err.replace(/^t\d+ has no due date; .*\n/gm, '')

const runner = () => {
  const home = tmp.make('nod-todo-cli-')
  const run = nod(home)
  const ok = async (...args: string[]) => {
    const r = await run(...args)
    expect(unsaid(r.err)).toBe('')
    expect(r.code).toBe(0)
    return r.out
  }
  const fails = async (...args: string[]) => {
    const r = await run(...args)
    expect(r.code).not.toBe(0)
    return r.err
  }
  return { ok, fails, run, home }
}

test('a description is set, changed and cleared apart from the outcome, and a list shows it on the next line', async () => {
  const { ok } = runner()
  expect(
    await ok('project', 'add', 'Health', '--outcome', 'Teeth fixed', '--description', 'Dentist'),
  ).toEqual(['p1    active   Health — Teeth fixed', '      Dentist'])
  expect(await ok('project', 'ls')).toEqual([
    'p1    active   Health — Teeth fixed  0 next  0 waiting  · no next action',
    '      Dentist',
  ])
  expect(await ok('project', 'set', 'p1', '--description', 'Dentist\nand checkups')).toEqual([
    'p1    active   Health — Teeth fixed',
    '      Dentist and checkups',
  ])
  // Each option leaves the other alone, and the whole description keeps its lines.
  await ok('project', 'set', 'p1', '--outcome', '')
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Health',
    '  description',
    '    Dentist',
    '    and checkups',
    '  changes',
    '    <time>  human  title — → Health, outcome — → Teeth fixed, description — → Dentist, status — → active',
    '    <time>  human  description Dentist → Dentist and checkups',
    '    <time>  human  outcome Teeth fixed → —',
  ])

  expect(await ok('project', 'set', 'p1', '--description', '')).toEqual(['p1    active   Health'])
  expect(await ok('project')).toEqual([
    'p1    active   Health  0 next  0 waiting  · no next action',
  ])
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Health',
    '  changes',
    '    <time>  human  title — → Health, outcome — → Teeth fixed, description — → Dentist, status — → active',
    '    <time>  human  description Dentist → Dentist and checkups',
    '    <time>  human  outcome Teeth fixed → —',
    '    <time>  human  description Dentist and checkups → —',
  ])
  expect(await ok('project', 'add', 'Empty', '--description', '')).toEqual(['p2    active   Empty'])
  await ok('project', 'set', 'p2', '--description', 'Nothing left')
  expect(await ok('project', 'done', 'p2')).toEqual(['p2    done     Empty', '      Nothing left'])
})

test('an orchestrator is put in charge, changed and cleared like an outcome, and may have many projects', async () => {
  const { ok, home } = runner()
  const todos = new Todos(new Ledger(home))
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', '/work/north')
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'key-south', '/work/south')
  await ok('project', 'add', 'Health', '--outcome', 'Teeth fixed', '--description', 'Dentist')
  await ok('project', 'add', 'Release')

  expect(await ok('project', 'set', 'p1', '--orchestrator', 'north')).toEqual([
    'p1    active   Health — Teeth fixed  · orchestrator north',
    '      Dentist',
  ])
  await ok('project', 'set', 'Release', '--orchestrator', 'north')
  expect(await ok('project', 'ls')).toEqual([
    'p1    active   Health — Teeth fixed  0 next  0 waiting  · no next action  · orchestrator north',
    '      Dentist',
    'p2    active   Release  0 next  0 waiting  · no next action  · orchestrator north',
  ])
  expect(todos.orchestratorOf(1)).toBe('north')
  expect(todos.orchestratorOf(2)).toBe('north')

  // Changing one leaves its other fields and the other project alone, and the same name changes
  // nothing.
  await ok('project', 'set', 'p1', '--orchestrator', 'south')
  await ok('project', 'set', 'p1', '--orchestrator', 'south')
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Health — Teeth fixed',
    '  orchestrator south',
    '  description',
    '    Dentist',
    '  changes',
    '    <time>  human  title — → Health, outcome — → Teeth fixed, description — → Dentist, status — → active',
    '    <time>  human  orchestrator — → north',
    '    <time>  human  orchestrator north → south',
  ])
  expect(todos.orchestratorOf(2)).toBe('north')

  expect(await ok('project', 'set', 'p1', '--orchestrator', '')).toEqual([
    'p1    active   Health — Teeth fixed',
    '      Dentist',
  ])
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Health — Teeth fixed',
    '  description',
    '    Dentist',
    '  changes',
    '    <time>  human  title — → Health, outcome — → Teeth fixed, description — → Dentist, status — → active',
    '    <time>  human  orchestrator — → north',
    '    <time>  human  orchestrator north → south',
    '    <time>  human  orchestrator south → —',
  ])
  // Clearing what is clear is no change, and a project of none shows as before.
  await ok('project', 'set', 'p1', '--orchestrator', '')
  expect(todos.projectChanges(1).length).toBe(4)
  expect(todos.orchestratorOf(1)).toBeNull()

  // A project ending keeps its orchestrator on the line that says so.
  expect(await ok('project', 'done', 'p2')).toEqual([
    'p2    done     Release  · orchestrator north',
  ])
})

test('only the name of an orchestrator session can be put in charge, and a refusal changes nothing', async () => {
  const { ok, fails, home } = runner()
  const todos = new Todos(new Ledger(home))
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', '/work/north')
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-gate', '/work/gate')
  await ok('project', 'add', 'Health')
  todos.addSession(1, 'key-health', '/work/health')
  await ok('project', 'set', 'p1', '--orchestrator', 'north')

  for (const name of ['south', 'gate', 'Health', ' ']) {
    expect(
      await fails('project', 'set', 'p1', '--title', 'Teeth', '--orchestrator', name),
    ).toContain(`no orchestrator session is named ${name}`)
  }
  expect(todos.project(1).title).toBe('Health')
  expect(todos.orchestratorOf(1)).toBe('north')
  expect(todos.projectChanges(1).length).toBe(2)
})

test('what would break a terminal stays out of an orchestrator’s name, wherever it shows', async () => {
  const { ok, home } = runner()
  const todos = new Todos(new Ledger(home))
  const name = 'ev\x1b[31mil\nnext'
  const shown = 'ev [31mil next'
  todos.addSession({ role: 'orchestrator', name }, 'key-bad', '/work/bad')
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'key-south', '/work/south')
  await ok('project', 'add', 'Esc')

  expect(await ok('project', 'set', 'p1', '--orchestrator', name)).toEqual([
    `p1    active   Esc  · orchestrator ${shown}`,
  ])
  expect(await ok('project', 'ls')).toEqual([
    `p1    active   Esc  0 next  0 waiting  · no next action  · orchestrator ${shown}`,
  ])
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Esc',
    `  orchestrator ${shown}`,
    '  changes',
    '    <time>  human  title — → Esc, status — → active',
    `    <time>  human  orchestrator — → ${shown}`,
  ])
  expect(() => checkTell(todos, 'key-south', 1)).toThrow(
    `is the orchestrator ${shown}'s: what is for its session goes through ${shown},`,
  )
  // The orchestrator's own message, from the other side of the same name.
  todos.setProject(1, { orchestrator: 'south' }, 'human')
  expect(() => checkTell(todos, 'key-bad', 1)).toThrow(`the orchestrator ${shown}, and p1`)
  // The refusal keeps the project's title clean too.
  const titled = todos.addProject({ title: 'Ti\x1b[31mtle', outcome: null }, 'human')
  todos.setProject(titled.id, { orchestrator: 'south' }, 'human')
  expect(() => checkTell(todos, 'key-bad', titled.id)).toThrow(
    `p${titled.id} Ti [31mtle is the orchestrator south's`,
  )
})

test('a session of no project hears how to pick a project, an orchestrator how far its charge goes, and a relay that it hands over no task, with no skill read', () => {
  for (const role of OPEN_ROLES) {
    expect(roleLine(role, 'north')).toContain('by the descriptions in nod project ls')
  }
  expect(roleLine('orchestrator', 'north')).toContain(
    "only to the sessions of projects in its charge or in no orchestrator's",
  )
  expect(roleLine('relay', 'north')).not.toContain('charge')
  expect(roleLine('relay', 'north')).toContain(
    'or puts it in as a todo (nod in), hands over no task itself',
  )
  expect(roleLine('orchestrator', 'north')).not.toContain('hands over no task')
})

test('an orchestrator, and its helper, tell only a project it has or none has, and no other session is held to it', () => {
  const todos = new Todos(new Ledger(tmp.make('nod-tell-')))
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const free = todos.addProject({ title: 'Free', outcome: null }, 'human')
  const north = { role: 'orchestrator', name: 'north' } as const
  todos.addSession(north, 'north-1', '/work/north')
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'south', '/work/south')
  todos.addSession({ role: 'relay', name: 'gate' }, 'gate', '/work/gate')
  todos.addSession(free.id, 'free', '/work/free')
  todos.setProject(release.id, { orchestrator: 'north' }, 'human')

  expect(() => checkTell(todos, 'south', release.id)).toThrow(
    `this session is the orchestrator south, and p${release.id} Release is the orchestrator north's: what is for its session goes through north, or in as a todo (nod in <what...> --project p${release.id})`,
  )
  // In charge by the name, so a new session of it is too, and an old one stays.
  todos.addSession(north, 'north-2', '/work/north')
  const others = ['gate', 'free', 'a session nod does not know', null]
  for (const session of ['north-1', 'north-2', ...others]) checkTell(todos, session, release.id)
  for (const session of ['north-1', 'south', ...others]) checkTell(todos, session, free.id)

  // An orchestrator's helper tells as its orchestrator does; a project's helper is held to nothing.
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'south' }, 'notes', '/w')
  todos.addSession({ role: 'helper', name: 'review', project: free.id }, 'review', '/w')
  expect(() => checkTell(todos, 'notes', release.id)).toThrow(
    `this session is the helper notes of the orchestrator south, and p${release.id} Release is the orchestrator north's`,
  )
  checkTell(todos, 'notes', free.id)
  checkTell(todos, 'review', release.id)

  todos.setProject(release.id, { orchestrator: null }, 'human')
  checkTell(todos, 'south', release.id)
  checkTell(todos, 'notes', release.id)
})

test("a project's session, and its helper, tell only the orchestrator in charge of the project, or its helper, or any while none is; no other session is held to it", () => {
  const todos = new Todos(new Ledger(tmp.make('nod-tell-named-')))
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const free = todos.addProject({ title: 'Free', outcome: null }, 'human')
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'north', '/work/north')
  todos.addSession({ role: 'orchestrator', name: 'south' }, 'south', '/work/south')
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'north' }, 'notes', '/w')
  todos.addSession({ role: 'helper', name: 'mail', orchestrator: 'south' }, 'mail', '/w')
  todos.addSession({ role: 'relay', name: 'gate' }, 'gate', '/work/gate')
  todos.addSession(release.id, 'release', '/work/release')
  todos.addSession({ role: 'helper', name: 'review', project: release.id }, 'review', '/w')
  todos.addSession(free.id, 'free', '/work/free')
  todos.setProject(release.id, { orchestrator: 'north' }, 'human')

  expect(() => checkTellNamed(todos, 'release', 'south')).toThrow(
    "this session is p1 Release's session, which is the orchestrator north's: what is for the orchestrator south goes through north, or to the person",
  )
  expect(() => checkTellNamed(todos, 'review', 'mail')).toThrow(
    "this session is the helper review of p1 Release, which is the orchestrator north's: what is for the helper mail of the orchestrator south goes through north",
  )
  for (const session of ['release', 'review']) {
    checkTellNamed(todos, session, 'north')
    checkTellNamed(todos, session, 'notes')
  }
  // A project none is in charge of tells any; an orchestrator, a relay, a shell are held to none.
  for (const name of ['north', 'south', 'mail']) checkTellNamed(todos, 'free', name)
  for (const session of ['north', 'south', 'notes', 'gate', 'unknown', null]) {
    checkTellNamed(todos, session, 'south')
  }
  todos.setProject(release.id, { orchestrator: null }, 'human')
  checkTellNamed(todos, 'release', 'south')
})

test('a session tells from its seat, which nod tell reaches it by: a project, its helper, an orchestrator or its helper; any other from none', () => {
  const todos = new Todos(new Ledger(tmp.make('nod-tell-seat-')))
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession(release.id, 'release', '/work/release')
  todos.addSession({ role: 'helper', name: 'review', project: release.id }, 'review', '/w')
  todos.addSession({ role: 'helper', name: 't5', project: release.id }, 't5', '/w')
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'north', '/work/north')
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'north' }, 'notes', '/w')
  todos.addSession({ role: 'relay', name: 'gate' }, 'gate', '/work/gate')

  expect(tellerSeat(todos, 'release')).toEqual({ key: 'p1', tells: 'p1' })
  expect(tellerSeat(todos, 'review')).toEqual({ key: 'review', tells: "'review'" })
  expect(tellerSeat(todos, 't5')).toEqual({ key: 't5', tells: "'t5' --role helper --project p1" })
  expect(tellerSeat(todos, 'north')).toEqual({ key: 'north', tells: "'north'" })
  expect(tellerSeat(todos, 'notes')).toEqual({ key: 'notes', tells: "'notes'" })
  for (const session of ['gate', 'unknown', null]) expect(tellerSeat(todos, session)).toBeNull()
  // Each seat's nod tell reaches it back.
  for (const [session, args] of [
    ['review', ['review']],
    ['t5', ['t5', '--role', 'helper', '--project', 'p1']],
    ['north', ['north']],
    ['notes', ['notes']],
  ] as const) {
    expect(toldHelper(todos, [...args, 'hi'])?.name).toBe(session)
  }
})

test('nod tell takes a helper by its name, or as nod open takes it when the name reads as a task, which stays a task', () => {
  const todos = new Todos(new Ledger(tmp.make('nod-tell-helper-')))
  const release = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const health = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession({ role: 'helper', name: 'web-perf', project: health.id }, 'h1', '/work/h1')
  todos.addSession({ role: 'helper', name: 't5', project: release.id }, 'h2', '/work/h2')
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'o1', '/work/o1')

  expect(toldHelper(todos, ['web-perf', 'hi'])).toEqual({ name: 'web-perf', projectId: 2, at: 1 })
  expect(helperTells('web-perf', health.id)).toBe("'web-perf'")
  // A task's ref stays the task's, a helper of that name or not.
  for (const ref of ['t5', '5', 'n5', 'r5', ' 5', ''])
    expect(toldHelper(todos, [ref, 'hi'])).toBeNull()
  const long = ['t5', '--role', 'helper', '--project', 'p1', 'hi']
  expect(toldHelper(todos, long)).toEqual({ name: 't5', projectId: 1, at: 5 })
  expect(toldHelper(todos, ['t5', '--role', 'helper', '--project', 'Release'])).toMatchObject({
    projectId: 1,
  })
  expect(helperTells('t5', release.id)).toBe("'t5' --role helper --project p1")
  // The two in either order, as nod open takes them.
  const reversed = ['t5', '--project', 'p1', '--role', 'helper', 'hi']
  expect(toldHelper(todos, reversed)).toEqual({ name: 't5', projectId: 1, at: 5 })
  const named = ['web-perf', '--project', 'Health', '--role', 'helper', 'hi']
  expect(toldHelper(todos, named)).toEqual({ name: 'web-perf', projectId: 2, at: 5 })
  // Words for a task that start like that form stay the task's, unless they name the project of
  // the helper of that name.
  for (const words of [
    ['t5', '--role', 'relay', 'hi'],
    ['t5', '--role', 'helper', 'hi'],
    ['t5', '--role', 'helper', '--project', 'p9', 'hi'],
    ['t5', '--role', 'helper', '--project', 'p2', 'hi'],
    ['t5', '--project', 'p2', '--role', 'helper', 'hi'],
    ['n5', '--role', 'helper', '--project', 'p1', 'hi'],
  ]) {
    expect(toldHelper(todos, words)).toBeNull()
  }
  // A helper's name that reads as no task takes the form as nod open does, and any other words.
  expect(() => toldHelper(todos, ['web-perf', '--role', 'helper', '--project', 'p9'])).toThrow(
    'no project p9',
  )
  expect(toldHelper(todos, ['web-perf', '--role', 'relay', 'hi'])).toEqual({
    name: 'web-perf',
    projectId: 2,
    at: 1,
  })
  // An orchestrator nod tell takes by its name alone, with no project; nod peek does not.
  expect(toldHelper(todos, ['north', 'hi'])).toEqual({ name: 'north', projectId: null, at: 1 })
  expect(() => toldHelper(todos, ['north'], 'nod peek')).toThrow('no task or helper named north')
  // Any other name is no helper or orchestrator.
  for (const name of ['nobody', 'review']) {
    expect(() => toldHelper(todos, [name, 'hi'])).toThrow(
      `no task, helper or orchestrator named ${name}: nod tell takes n<n>, t<n>, r<n>, p<n>, a helper's or an orchestrator's name`,
    )
  }
})

test('a list cuts a description past 100 characters and marks the cut, and one project shows it whole', async () => {
  const { ok } = runner()
  const fits = '가'.repeat(100)
  const over = `${fits}나`
  await ok('project', 'add', 'Fits', '--description', fits)
  await ok('project', 'add', 'Over', '--description', over)
  expect(await ok('project')).toEqual([
    'p1    active   Fits  0 next  0 waiting  · no next action',
    `      ${fits}`,
    'p2    active   Over  0 next  0 waiting  · no next action',
    `      ${fits}…`,
  ])
  expect((await ok('project', 'p2')).slice(0, 3)).toEqual([
    'p2    active   Over',
    '  description',
    `    ${over}`,
  ])
})

test('what would break a terminal stays out of a description, wherever it shows', async () => {
  const { ok } = runner()
  await ok('project', 'add', 'Esc', '--description', 'plain\x1b[2Khidden\nnext\tline')
  expect(await ok('project')).toEqual([
    'p1    active   Esc  0 next  0 waiting  · no next action',
    '      plain [2Khidden next line',
  ])
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Esc',
    '  description',
    '    plain [2Khidden',
    '    next line',
    '  changes',
    '    <time>  human  title — → Esc, description — → plain [2Khidden next line, status — → active',
  ])
})

test('capture, clarify into a project, finish, and read back who changed what', async () => {
  const { ok } = runner()
  expect(await ok('in', 'Call', 'the', 'dentist')).toEqual([
    't1    inbox     Call the dentist  · since <time>',
  ])
  expect(await ok('project', 'add', 'Health', '--outcome', 'Teeth fixed')).toEqual([
    'p1    active   Health — Teeth fixed',
  ])
  expect(await ok('project')).toEqual([
    'p1    active   Health — Teeth fixed  0 next  0 waiting  · no next action',
  ])
  expect(await ok('todo', 'set', 't1', '--status', 'next', '--project', 'Health')).toEqual([
    't1    next      Call the dentist  · p1 Health',
  ])
  expect(await ok('in', 'Ask about the invoice')).toEqual([
    't2    inbox     Ask about the invoice  · since <time>',
  ])
  await ok('todo', 'set', 't2', '--status', 'waiting', '--waiting-on', 'Kim', '--project', 'p1')
  expect(await ok('todo')).toEqual([
    't1    next      Call the dentist  · p1 Health',
    't2    waiting   Ask about the invoice  · p1 Health · waiting on Kim · since <time>',
  ])
  expect(await ok('todo', 'next')).toEqual(['t1    next      Call the dentist  · p1 Health'])
  expect(await ok('project')).toEqual(['p1    active   Health — Teeth fixed  1 next  1 waiting'])
  expect(await ok('project', 'p1')).toEqual([
    'p1    active   Health — Teeth fixed',
    '  t1    next      Call the dentist  · p1 Health',
    '  t2    waiting   Ask about the invoice  · p1 Health · waiting on Kim · since <time>',
    '  changes',
    '    <time>  human  title — → Health, outcome — → Teeth fixed, status — → active',
  ])

  expect(await ok('todo', 'done', 't1', 't2')).toEqual([
    't1    done      Call the dentist  · p1 Health · on <time>',
    't2    done      Ask about the invoice  · p1 Health · on <time>',
  ])
  expect(await ok('todo')).toEqual([''])
  expect(await ok('project', 'done', 'p1')).toEqual(['p1    done     Health — Teeth fixed'])

  expect(await ok('todo', 't2')).toEqual([
    't2 done: Ask about the invoice',
    '  p1 Health · on <time>',
    '  from cli',
    '  changes',
    '    <time>  human  title — → Ask about the invoice, status — → inbox, source — → cli',
    '    <time>  human  status inbox → waiting, waiting on — → Kim, project — → p1',
    '    <time>  human  status waiting → done, waiting on Kim → —',
  ])
})

test('a channel key is captured once, and bad input is refused without changing anything', async () => {
  const { ok, fails, home } = runner()
  expect(await ok('in', 'Review the PR', '--source', 'chat', '--key', 'm1')).toEqual([
    't1    inbox     Review the PR  · since <time>',
  ])
  expect(await ok('in', 'Review the PR again', '--source', 'chat', '--key', 'm1')).toEqual([
    't1    inbox     Review the PR  · since <time>  (already captured)',
  ])

  expect(await fails('in', 'x', '--key', 'm2')).toContain('--key needs --source')
  expect(await fails('in', 'x', '--link', '')).toContain('empty link')
  expect(await fails('todo', 'set', 't1', '--status', 'later')).toContain(
    'a todo status is one of inbox, next, waiting',
  )
  // A bare number could be a decision (`nod 1 …`) or a task (`nod drop 1`).
  expect(await fails('todo', '1')).toContain('not a todo: 1 (write t<n>)')
  expect(await fails('todo', 'done')).toContain('finished todos list with --all')
  expect(await fails('todo', 'next', '--all')).toContain('--all lists every status')
  expect(await fails('project', '1')).toContain('not a project: 1 (write p<n>)')
  // A watch runs once when given; one that would never wait, or never run, is refused.
  const watch = (cmd: string) => fails('todo', 'set', 't1', '--status', 'waiting', '--watch', cmd)
  expect(await watch('true')).toContain('the watch passes already')
  expect(await watch('no-such-command-here')).toContain('the watch cannot run')
  expect(await watch('test -f "x')).toContain('the watch does not parse')
  // An edit that would be refused is refused before its watch runs.
  const ran = join(home, 'ran')
  expect(await fails('todo', 'set', 't1', '--watch', `touch ${JSON.stringify(ran)}`)).toContain(
    'a watch is for a waiting todo',
  )
  expect(existsSync(ran)).toBe(false)
  expect(await ok('todo', '--all')).toEqual(['t1    inbox     Review the PR  · since <time>'])
})

test('--from changes a todo only while it is in the status read, and a done one reopens only with it', async () => {
  const { ok, fails, home } = runner()
  await ok('in', 'Ship the fix')
  await ok('todo', 'set', 't1', '--status', 'waiting', '--waiting-on', 'Kim')
  await ok('todo', 'done', 't1', '--from', 'waiting')
  // Planned from a read made while it waited, the change is refused and says what happened since.
  expect(await fails('todo', 'set', 't1', '--status', 'next', '--from', 'waiting')).toMatch(
    /t1 is done, not waiting \(moved by human \d{4}-\d{2}-\d{2} \d{2}:\d{2}\); nothing changed: read it again before changing it/,
  )
  expect(await fails('todo', 'set', 't1', '--status', 'next')).toContain(
    'reopening it takes --from done',
  )
  expect(await fails('todo', 'set', 't1', '--from', 'later')).toContain(
    'a todo status is one of inbox, next, waiting',
  )
  // Refused before its watch runs.
  const ran = join(home, 'ran')
  const watch = `touch ${JSON.stringify(ran)}; exit 1`
  expect(
    await fails('todo', 'set', 't1', '--status', 'waiting', '--watch', watch, '--from', 'next'),
  ).toContain('t1 is done, not next')
  expect(existsSync(ran)).toBe(false)
  expect(await ok('todo', 'set', 't1', '--status', 'next', '--from', 'done')).toEqual([
    't1    next      Ship the fix',
  ])

  // done and drop take it for every todo they name, or change none.
  await ok('in', 'Reply to Kim')
  expect(await fails('todo', 'drop', 't1', 't2', '--from', 'next')).toContain(
    't2 is inbox, not next',
  )
  expect(await ok('todo')).toEqual([
    't2    inbox     Reply to Kim  · since <time>',
    't1    next      Ship the fix',
  ])
  expect(await ok('todo', 'drop', 't1', '--from', 'next')).toEqual([
    't1    dropped   Ship the fix  · on <time>',
  ])
  expect((await ok('todo', 't1')).slice(-4)).toEqual([
    '    <time>  human  status inbox → waiting, waiting on — → Kim',
    '    <time>  human  status waiting → done, waiting on Kim → —',
    '    <time>  human  status done → next',
    '    <time>  human  status next → dropped',
  ])
}, 15_000) // 13 runs of nod, about 1 s when idle

test('a watch shows when it last ran and how, and says when nothing will run it', async () => {
  const { ok } = runner()
  await ok('in', 'Hear back on the quote')
  expect(
    await ok('todo', 'set', 't1', '--status', 'waiting', '--watch', 'echo not yet; exit 1'),
  ).toEqual([
    't1    waiting   Hear back on the quote  · watched, checked <time> · since <time>',
    '  checked <time>, exit 1: not yet',
    '  the schedule is off, so nothing runs it yet: turn it on with `nod schedule on`',
  ])
  expect(await ok('todo', 't1')).toEqual([
    't1 waiting: Hear back on the quote',
    '  watched, checked <time> · since <time>',
    '  from cli',
    '  watch echo not yet; exit 1',
    '    checked <time>, exit 1: not yet',
    '  changes',
    '    <time>  human  title — → Hear back on the quote, status — → inbox, source — → cli',
    '    <time>  human  status inbox → waiting, watch — → echo not yet; exit 1',
  ])
})

test('the todos of a someday project leave the lists until it is named', async () => {
  const { ok } = runner()
  await ok('project', 'add', 'Trip')
  await ok('in', 'Pick dates')
  await ok('todo', 'set', 't1', '--status', 'next', '--project', 'Trip')
  await ok('project', 'set', 'p1', '--status', 'someday')
  expect(await ok('todo')).toEqual([''])
  expect(await ok('todo', '--project', 'p1')).toEqual(['t1    next      Pick dates  · p1 Trip'])
  expect(await ok('todo', '--all')).toEqual(['t1    next      Pick dates  · p1 Trip'])
})

test('captures run at the same time each land once, on a ledger none had opened', async () => {
  const { ok } = runner()
  const n = 20
  await Promise.all(Array.from({ length: n }, (_, i) => ok('in', `item ${i}`)))
  expect(await ok('todo')).toHaveLength(n)
})

test('nod in --project captures the todo into that project, and a project that is not there captures nothing', async () => {
  const { ok, fails } = runner()
  await ok('project', 'add', 'Release')
  expect(await ok('in', 'Tag', 'it', '--project', 'Release')).toEqual([
    't1    inbox     Tag it  · p1 Release · since <time>',
  ])
  expect(await ok('in', 'Write the notes', '--project', 'p1')).toEqual([
    't2    inbox     Write the notes  · p1 Release · since <time>',
  ])
  expect(await fails('in', 'Draw it', '--project', 'p9')).toContain('no project p9')
  expect(await ok('todo', 'inbox')).toHaveLength(2)
})

test('moving a todo out of its project says so when no session hears its going task any more; one an orchestrator added, or whose task ended, says nothing', async () => {
  const { home } = runner()
  const run = nod(home)
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(p.id, 'key-health', home)
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', home)
  const task = (brief: string, rootSession: string): { id: number; todo: string } => {
    const id = todos.delegateNew(
      {
        brief,
        repo: null,
        branch: null,
        checkCmd: null,
        model: null,
        after: [],
        issue: null,
        rootSession,
      },
      p.id,
      'human',
    )
    return { id, todo: `t${ledger.get(id).todoId}` }
  }
  const going = task('book the blood test', 'key-health')
  const north = task('call the clinic', 'key-north')
  const ended = task('find the card', 'key-health')
  ledger.setRunning(going.id, home)
  ledger.cancel(ended.id, 'found')
  const move = async (todo: string, project: string): Promise<string> => {
    const r = await run('todo', 'set', todo, '--project', project)
    expect(r.code).toBe(0)
    return unsaid(r.err)
  }
  expect(await move(going.todo, '')).toBe(
    `nod: no session hears of the decisions and ends of n${going.id}, in no project and handed over by no orchestrator or helper of one; nod, nod ls and the web screen show them\n`,
  )
  expect(todos.projectOf(ledger.get(going.id))).toBeNull()
  expect(await move(north.todo, '')).toBe('')
  expect(await move(ended.todo, '')).toBe('')
  // Back in the project, its session hears it again, and a shell is told nothing of a project's.
  expect(await move(going.todo, 'p1')).toBe('')
})

test('nod open resumes the latest session where it was opened, or starts one: with --new, with none yet, and again under its ID while Claude Code keeps no transcript of it, named after the project every way', () => {
  const todos = new Todos(new Ledger(tmp.make('nod-open-')))
  const config = tmp.make('nod-open-config-')
  const [here, there] = [tmp.make('nod-open-here-'), tmp.make('nod-open-there-')]
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const open = (fresh: boolean, cwd: string, ref = `p${p.id}`) =>
    openSession(todos, ref, fresh, cwd, config)
  const key = (): string => todos.latestSession(p.id)?.sessionKey ?? ''
  // Claude in the session hears its project, opened anew or resumed.
  const told = (session: string) => [
    '--append-system-prompt',
    `nod open opened this session for project p${p.id} Release: nod add here puts work in that project, and the project's tasks and decisions are this session's.`,
    // Its hooks tell nod where it takes the project's notices, and nod's MCP server is for it, and
    // it has the board, which shows where nod board says.
    '--settings',
    openSettings(),
    ...openMcp(session),
    '--plugin-dir',
    BOARD,
  ]

  const first = open(false, here)
  const opened = key()
  expect(opened).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(first).toEqual({
    argv: ['claude', '--name', 'Release', '--session-id', opened, ...told(opened)],
    cwd: here,
  })
  // Closed before a word was said, it has no transcript, so it starts again where it was opened.
  expect(open(false, there)).toEqual(first)
  expect(key()).toBe(opened)
  // Claude Code keeps a session's transcript where it ran, with a line for each thing said.
  const keep = (session: string, cwd: string, line: string): void => {
    const folder = projectFolder(config, cwd)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, `${session}.jsonl`), `${line}\n`)
  }
  const said = '{"type":"user","message":{"role":"user","content":"hi"}}'
  // Once something is said in it, it is resumed there, wherever nod open runs.
  keep(opened, here, said)
  // Resumed, it is named again, so a /rename goes back to the project's title.
  const resumed = {
    argv: ['claude', '--resume', opened, '--name', 'Release', ...told(opened)],
    cwd: here,
  }
  expect(open(false, there)).toEqual(resumed)
  expect(open(false, there, 'Release')).toEqual(resumed)
  // --new opens another here, which is the project's from now on: nod open opens it after.
  const second = open(true, there)
  const newer = key()
  expect(newer).not.toBe(opened)
  expect(second).toEqual({
    argv: ['claude', '--name', 'Release', '--session-id', newer, ...told(newer)],
    cwd: there,
  })
  expect(todos.sessionPlace(opened)?.latest).toBe(false)
  expect(open(false, here)).toEqual(second)
  keep(newer, there, said)
  expect(open(false, here)).toEqual({
    argv: ['claude', '--resume', newer, '--name', 'Release', ...told(newer)],
    cwd: there,
  })
  expect(key()).toBe(newer)
  // The folder it was opened in is gone: no session to resume there.
  rmSync(there, { recursive: true })
  expect(() => open(false, here)).toThrow(
    `p${p.id}'s session was opened in ${there}, which is gone; nod open p${p.id} --new opens a new one here`,
  )
  // A transcript with nothing said in it, a title alone, opens neither way: a new session instead.
  open(true, here)
  const titled = key()
  keep(titled, here, `{"type":"custom-title","customTitle":"Release","sessionId":"${titled}"}`)
  const fourth = open(false, here)
  expect(key()).not.toBe(titled)
  expect(fourth).toEqual({
    argv: ['claude', '--name', 'Release', '--session-id', key(), ...told(key())],
    cwd: here,
  })
  // So does an empty one, and one whose folder is gone: the new session opens here, not there.
  const emptied = key()
  writeFileSync(join(projectFolder(config, here), `${emptied}.jsonl`), '')
  open(false, here)
  expect(key()).not.toBe(emptied)
  const gone = tmp.make('nod-open-gone-')
  open(true, gone)
  keep(key(), gone, `{"type":"custom-title","customTitle":"Release","sessionId":"${key()}"}`)
  rmSync(gone, { recursive: true })
  const before = key()
  expect(open(false, here)).toEqual({
    argv: ['claude', '--name', 'Release', '--session-id', key(), ...told(key())],
    cwd: here,
  })
  expect(key()).not.toBe(before)
  // A long title is cut, with the project's number in front.
  const long = todos.addProject(
    { title: 'Migrate every billing service to the new ledger format', outcome: null },
    'human',
  )
  expect(open(false, here, `p${long.id}`).argv[2]).toBe(
    `p${long.id} Migrate every billing service to the`,
  )
  expect(() => open(false, here, 'p9')).toThrow('no project p9')
})

// A folder of its own for each test, and a way to keep a session's transcript where Claude Code does.
function opener() {
  const todos = new Todos(new Ledger(tmp.make('nod-open-')))
  const config = tmp.make('nod-open-config-')
  const [here, there] = [tmp.make('nod-open-here-'), tmp.make('nod-open-there-')]
  const keep = (session: string, cwd: string, line: string): void => {
    const folder = projectFolder(config, cwd)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, `${session}.jsonl`), `${line}\n`)
  }
  const said = '{"type":"user","message":{"role":"user","content":"hi"}}'
  return { todos, config, here, there, keep, said }
}

for (const role of OPEN_ROLES) {
  test(`nod open <name> --role ${role} opens the first session of the name, and nod open <name> the latest, by the same way as a project's`, () => {
    const { todos, config, here, there, keep, said } = opener()
    const open = (fresh: boolean, cwd: string, r?: OpenRole) =>
      openSession(todos, 'north', fresh, cwd, config, r)
    const key = (): string => todos.latestNamed('north')?.sessionKey ?? ''
    // A relay hears of no decision and asks the person nothing, so it gets no MCP server of nod's
    // and no hook on its question dialogs. Every role gets the board, which shows where nod board says.
    const told = (session: string) => [
      '--append-system-prompt',
      expect.stringContaining(`nod open opened this session as the ${role} north: `),
      '--settings',
      openSettings(role === 'relay'),
      ...(role === 'relay' ? [] : openMcp(session)),
      '--plugin-dir',
      BOARD,
    ]
    // An orchestrator says its name, whose helpers nod open opens beside it.
    const leads = role === 'orchestrator' ? { orchestrator: 'north' } : {}

    expect(() => open(false, here)).toThrow(
      'no project or session named north; nod open north --role <orchestrator|relay> opens its first session',
    )
    const first = open(false, here, role)
    const opened = key()
    expect(first).toEqual({
      argv: ['claude', '--name', 'north', '--session-id', opened, ...told(opened)],
      cwd: here,
      ...leads,
    })
    const settings = first.argv[first.argv.indexOf('--settings') + 1] ?? ''
    expect(settings.includes('"matcher":"AskUserQuestion"')).toBe(role !== 'relay')
    expect(todos.session(opened)).toMatchObject({ role, name: 'north', cwd: here, socket: null })
    expect(todos.sessionPlace(opened)).toBeNull()
    // Closed before a word was said, it starts again under its ID where it was opened.
    expect(open(false, there)).toEqual(first)
    expect(key()).toBe(opened)
    // Once something is said in it, it is resumed there, with its role named or not.
    keep(opened, here, said)
    const resumed = {
      argv: ['claude', '--resume', opened, '--name', 'north', ...told(opened)],
      cwd: here,
      ...leads,
    }
    expect(open(false, there)).toEqual(resumed)
    expect(open(false, there, role)).toEqual(resumed)
    // --new opens another here, under the same name, which stands for it from now on.
    const second = open(true, there)
    const newer = key()
    expect(newer).not.toBe(opened)
    expect(second).toEqual({
      argv: ['claude', '--name', 'north', '--session-id', newer, ...told(newer)],
      cwd: there,
      ...leads,
    })
    keep(newer, there, said)
    expect(open(false, here).argv.slice(0, 3)).toEqual(['claude', '--resume', newer])
    // The folder it was opened in is gone.
    rmSync(there, { recursive: true })
    expect(() => open(false, here)).toThrow(
      `north's session was opened in ${there}, which is gone; nod open north --new opens a new one here`,
    )
    // A transcript with nothing said in it opens neither way: a new session instead.
    open(true, here)
    const titled = key()
    keep(titled, here, `{"type":"custom-title","customTitle":"north","sessionId":"${titled}"}`)
    open(false, here)
    expect(key()).not.toBe(titled)
  })
}

test("nod open <name> --role helper --project opens a project's helper beside its session, which stays the project's latest; the name opens it again, and a name another role or project has is refused", () => {
  const { todos, config, here, there, keep, said } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  const open = (ref: string, fresh: boolean, cwd: string, role?: NamedRole, project?: string) =>
    openSession(todos, ref, fresh, cwd, config, role, project)
  const key = (name: string): string => todos.latestNamed(name)?.sessionKey ?? ''
  open(`p${p.id}`, false, here)
  const main = todos.latestSession(p.id)
  if (main === null) throw new Error('nod open opened no session for the project')
  const told = (session: string) => [
    '--append-system-prompt',
    `nod open opened this session as the helper review of project p${p.id} Release: nod add here puts work in that project, and nod tells this session of the project's tasks it adds or is handed (nod hand) while it takes messages; the project's own session hears of the rest, and of these while this one is off.`,
    '--settings',
    openSettings(),
    ...openMcp(session),
    '--plugin-dir',
    BOARD,
  ]

  expect(() => open('review', false, here, 'helper')).toThrow(
    "a helper is a project's or an orchestrator's: nod open review --role helper --project <project>, or --orchestrator <name>",
  )
  expect(() => open('review', false, here, 'relay', `p${p.id}`)).toThrow(
    '--project names the project of a helper',
  )
  expect(() => open('review', false, here, 'helper', 'p9')).toThrow('no project p9')
  const first = open('review', false, there, 'helper', `p${p.id}`)
  const opened = key('review')
  expect(first).toEqual({
    argv: ['claude', '--name', 'Release · review', '--session-id', opened, ...told(opened)],
    cwd: there,
  })
  expect(todos.session(opened)).toMatchObject({ role: 'helper', name: 'review', cwd: there })
  expect(todos.sessionPlace(opened)).toMatchObject({ project: { id: p.id }, latest: true })
  // The project's own session still stands for it, beside two helpers.
  open('docs', false, here, 'helper', `p${p.id}`)
  expect(todos.latestSession(p.id)).toEqual(main)
  expect(todos.sessionPlace(main.sessionKey)?.latest).toBe(true)
  expect(open(`p${p.id}`, false, here).argv).toContain(main.sessionKey)

  // Its name alone opens the same conversation, as its role and project do; the name stays what
  // nod open knows it by, the project's title going before it in Claude Code.
  keep(opened, there, said)
  const resumed = (title: string) => ({
    argv: ['claude', '--resume', opened, '--name', title, ...told(opened)],
    cwd: there,
  })
  expect(open('review', false, here)).toEqual(resumed('Release · review'))
  expect(open('review', false, here, 'helper', `p${p.id}`)).toEqual(resumed('Release · review'))
  todos.setProject(p.id, { title: 'Ship' }, 'human')
  expect(open('review', false, here).argv[4]).toBe('Ship · review')
  expect(todos.session(opened)?.name).toBe('review')
  // --new: another of the name, which stands for it from now on; still not the project's latest.
  open('review', true, here)
  expect(key('review')).not.toBe(opened)
  expect(todos.latestSession(p.id)).toEqual(main)

  // A name another project's helper, another role or a project has.
  expect(() => open('review', false, here, 'helper', `p${q.id}`)).toThrow(
    `the name review is taken by a helper of p${p.id}`,
  )
  expect(() => open('review', false, here, 'relay')).toThrow(
    'the name review is taken by role helper',
  )
  open('north', false, here, 'orchestrator')
  expect(() => open('north', false, here, 'helper', `p${p.id}`)).toThrow(
    'the name north is taken by role orchestrator',
  )
  expect(() => open('Health', false, here, 'helper', `p${p.id}`)).toThrow('Health names a project')
  // A long title is cut so that the helper's name stays whole.
  const long = todos.addProject(
    { title: 'Migrate every billing service to the new ledger format', outcome: null },
    'human',
  )
  expect(open('billing-review', false, here, 'helper', `p${long.id}`).argv[2]).toBe(
    `p${long.id} Migrate every billin · billing-review`,
  )

  // A project titled as the helper since goes first by the name alone, so the command nod shows for
  // it names its role and project, with what would break a terminal kept out.
  const helper = todos.sessionPlace(key('review'))
  todos.addProject({ title: 'review', outcome: null }, 'human')
  expect(helper && reopenCommand(helper)).toBe(`nod open 'review' --role helper --project p${p.id}`)
  expect(open('review', false, here, 'helper', `p${p.id}`).argv).toContain(key('review'))
  const evil = 'ev\x1b[31mil'
  open(evil, false, here, 'helper', `p${p.id}`)
  const shown = todos.sessionPlace(key(evil))
  expect(shown && reopenCommand(shown)).toBe(
    `nod open 'ev [31mil' --role helper --project p${p.id}`,
  )
  // Its folder gone, the way to a new one names its role and project the same way.
  const gone = tmp.make('nod-open-gone-')
  open('review', true, gone, 'helper', `p${p.id}`)
  keep(key('review'), gone, said)
  rmSync(gone, { recursive: true })
  expect(() => open('review', false, here, 'helper', `p${p.id}`)).toThrow(
    `review's session was opened in ${gone}, which is gone; nod open 'review' --role helper --project p${p.id} --new opens a new one here`,
  )
})

test("nod open tells a helper's Claude what it is for, opened anew or resumed: the description given now, else the one kept, none once cleared; other roles hear what they did", () => {
  const { todos, config, here, keep, said } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const helps = (fresh: boolean, description?: string | null, role?: NamedRole) =>
    openSession(todos, 'review', fresh, here, config, role, role && `p${p.id}`, description)
  const told = (r: { argv: string[] }): string =>
    r.argv[r.argv.indexOf('--append-system-prompt') + 1] ?? ''
  const duties = `nod open opened this session as the helper review of project p${p.id} Release: nod add here puts work in that project, and nod tells this session of the project's tasks it adds or is handed (nod hand) while it takes messages; the project's own session hears of the rest, and of these while this one is off.`
  const line = (description: string) =>
    `${duties} The work this helper takes on, and what it keeps to: ${description}`
  const key = (): string => todos.latestNamed('review')?.sessionKey ?? ''

  const first = helps(false, 'Reviews pull requests\nand never merges one', 'helper')
  expect(first.argv.slice(3, 5)).toEqual(['--session-id', key()])
  expect(told(first)).toBe(line('Reviews pull requests\nand never merges one'))
  // Resumed: the one kept, by its name alone or its role and project, then one given now.
  keep(key(), here, said)
  const resumed = helps(false)
  expect(resumed.argv.slice(1, 3)).toEqual(['--resume', key()])
  expect(told(resumed)).toBe(line('Reviews pull requests\nand never merges one'))
  expect(told(helps(false, undefined, 'helper'))).toBe(
    line('Reviews pull requests\nand never merges one'),
  )
  const given = helps(false, '  Reviews and merges pull requests ')
  expect(given.argv.slice(1, 3)).toEqual(['--resume', key()])
  expect(told(given)).toBe(line('Reviews and merges pull requests'))
  // Cleared, or only blanks: the line is as it was without one.
  expect(told(helps(false, null))).toBe(duties)
  expect(told(helps(false))).toBe(duties)
  expect(told(helps(false, '   '))).toBe(duties)
  // A new session of the name hears the one given, or kept.
  expect(told(helps(true, 'Fixes flaky tests'))).toBe(line('Fixes flaky tests'))
  const newer = helps(true)
  expect(newer.argv.slice(3, 5)).toEqual(['--session-id', key()])
  expect(told(newer)).toBe(line('Fixes flaky tests'))

  // The project's session and a role of no project hear what they did, the helper described.
  expect(told(openSession(todos, `p${p.id}`, false, here, config))).toBe(
    `nod open opened this session for project p${p.id} Release: nod add here puts work in that project, and the project's tasks and decisions are this session's.`,
  )
  for (const role of OPEN_ROLES) {
    expect(told(openSession(todos, `north-${role}`, false, here, config, role))).toBe(
      `nod open opened this session as ${roleLine(role, `north-${role}`)}`,
    )
  }
  // Another helper of the project hears its own, not this one's.
  const docs = openSession(todos, 'docs', false, here, config, 'helper', `p${p.id}`)
  expect(told(docs)).not.toContain('The work this helper takes on')
})

test('nod open gives the board, the mod in the folder nod runs from, to every session it opens, and none while that folder is not there', () => {
  const { todos, config, here, keep, said } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const boards = (argv: string[]): string[] =>
    argv.flatMap((arg, i) => (argv[i - 1] === '--plugin-dir' ? [arg] : []))
  const open = (ref: string, role?: NamedRole, project?: string, orchestrator?: string) =>
    boards(
      openSession(todos, ref, false, here, config, role, project, undefined, orchestrator).argv,
    )

  expect(BOARD).toBe(resolve(import.meta.dir, '..', 'mods', 'nod-board'))
  expect(existsSync(join(BOARD, '.claude-plugin', 'plugin.json'))).toBe(true)
  expect(open('orch', 'orchestrator')).toEqual([BOARD])
  // Resumed, by its name alone too.
  keep(todos.latestNamed('orch')?.sessionKey ?? '', here, said)
  expect(openSession(todos, 'orch', false, here, config).argv[1]).toBe('--resume')
  expect(open('orch')).toEqual([BOARD])
  expect(open('orch-helper', 'helper', undefined, 'orch')).toEqual([BOARD])
  expect(open(`p${p.id}`)).toEqual([BOARD])
  expect(open('review', 'helper', `p${p.id}`)).toEqual([BOARD])
  expect(open('east', 'relay')).toEqual([BOARD])
  expect(openBoard(join(here, 'gone'))).toEqual([])
})

test("nod board picks the session that shows the board, a project's by p<n> or a named one by its name, and '' none, each orchestrator's", () => {
  const { todos } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession({ role: 'orchestrator', name: 'orch' }, 'key-orch', '/w')
  todos.addSession({ role: 'helper', name: 'orch-helper', orchestrator: 'orch' }, 'key-h', '/w')
  const none =
    "no session is picked: each orchestrator's session shows the board (nod board <session> picks one)"

  expect(boardLine(todos)).toBe(none)
  expect(todos.boardSeat()).toBeNull()
  expect(boardLine(todos, 'orch-helper')).toStartWith(
    'the helper orch-helper shows the board from now on: ',
  )
  expect(todos.boardSeat()).toBe('orch-helper')
  expect(boardLine(todos)).toBe("the helper orch-helper shows the board (nod board '' picks none)")
  // A project by any name nod open takes for it, kept as p<n>; one seat at a time.
  expect(boardLine(todos, 'Release')).toStartWith(
    `the sessions of p${p.id} Release show the board from now on: `,
  )
  expect(todos.boardSeat()).toBe(`p${p.id}`)
  expect(() => boardLine(todos, 'nobody')).toThrow('no project or session named nobody')
  expect(todos.boardSeat()).toBe(`p${p.id}`)
  expect(boardLine(todos, '')).toBe(none)
  expect(todos.boardSeat()).toBeNull()
})

test('orchestrators of two names each go back to their own session, side by side, and a new one of a name leaves the other as it is', () => {
  const { todos, config, here, there, keep, said } = opener()
  const open = (name: string, fresh: boolean, cwd: string) =>
    openSession(todos, name, fresh, cwd, config, 'orchestrator')
  open('north', false, here)
  open('south', false, there)
  const key = (name: string): string => todos.latestNamed(name)?.sessionKey ?? ''
  const [north, south] = [key('north'), key('south')]
  keep(north, here, said)
  keep(south, there, said)
  const back = (name: string, cwd: string) => {
    const opened = open(name, false, cwd)
    return [opened.cwd, ...opened.argv.slice(0, 5)]
  }
  expect(back('north', there)).toEqual([here, 'claude', '--resume', north, '--name', 'north'])
  expect(back('south', here)).toEqual([there, 'claude', '--resume', south, '--name', 'south'])
  open('north', true, here)
  expect(key('north')).not.toBe(north)
  expect(key('south')).toBe(south)
})

test('nod open looks for a project before a session; a name another role or a project has takes no session', () => {
  const { todos, config, here } = opener()
  const open = (ref: string, role?: OpenRole) => openSession(todos, ref, false, here, config, role)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  expect(() => open('Release', 'relay')).toThrow('Release names a project')
  expect(() => open(`p${p.id}`, 'relay')).toThrow(`p${p.id} names a project`)
  expect(() => open('p9', 'relay')).toThrow('p9 names a project')
  // A ref of a project stays one, with or without a project there.
  expect(() => open('p9')).toThrow('no project p9')

  open('north', 'orchestrator')
  expect(() => open('north', 'relay')).toThrow('the name north is taken by role orchestrator')
  const session = todos.latestNamed('north')?.sessionKey
  // A project titled so since is what the name opens; its role still opens the session.
  const q = todos.addProject({ title: 'north', outcome: null }, 'human')
  expect(open('north').argv).toContain(
    `nod open opened this session for project p${q.id} north: nod add here puts work in that project, and the project's tasks and decisions are this session's.`,
  )
  expect(todos.latestSession(q.id)?.name).toBe('north')
  expect(open('north', 'orchestrator').argv).toContain(session ?? '')
  expect(todos.latestNamed('north')?.sessionKey).toBe(session)
})

test("nod open writes the project session's name each time, so a retitled project's shows at the next open", () => {
  const { todos, config, here, keep, said } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const open = () => openSession(todos, `p${p.id}`, false, here, config)
  const name = (): string | undefined => todos.latestSession(p.id)?.name
  open()
  expect(name()).toBe('Release')
  // Started again under its ID, having said nothing.
  todos.setProject(p.id, { title: 'Ship' }, 'human')
  expect(name()).toBe('Release')
  expect(open().argv.slice(1, 3)).toEqual(['--name', 'Ship'])
  expect(name()).toBe('Ship')
  // Resumed.
  keep(todos.latestSession(p.id)?.sessionKey ?? '', here, said)
  todos.setProject(p.id, { title: 'Migrate every billing service to the new ledger' }, 'human')
  const resumed = open()
  expect(resumed.argv[1]).toBe('--resume')
  expect(name()).toBe(`p${p.id} Migrate every billing service to the`)
  expect(resumed.argv[4]).toBe(name())
})

test('a name an older session of a retitled project still has is free for a role, as nod open finds no project session by it', () => {
  const { todos, config, here } = opener()
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const open = (ref: string, fresh: boolean, role?: OpenRole) =>
    openSession(todos, ref, fresh, here, config, role)
  open(`p${p.id}`, false)
  open(`p${p.id}`, true)
  todos.setProject(p.id, { title: 'Ship' }, 'human')
  open(`p${p.id}`, false)
  // The older of the two keeps the old title.
  expect(todos.latestNamed('Release')).toBeNull()
  expect(todos.latestSession(p.id)?.name).toBe('Ship')
  open('Release', false, 'relay')
  expect(todos.latestNamed('Release')).toMatchObject({ role: 'relay', name: 'Release' })
})

test('the actor is NOD_ACTOR if set, else a worker, a Claude session, or a person', () => {
  expect(actorFromEnv({ NOD_ACTOR: 'human:ui', NOD_TASK: '7' })).toBe('human:ui')
  expect(actorFromEnv({ NOD_TASK: '7', CLAUDECODE: '1' })).toBe('worker:7')
  expect(actorFromEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abcdef12-3456' })).toBe(
    'claude:abcdef12',
  )
  expect(actorFromEnv({ CLAUDECODE: '1' })).toBe('claude')
  expect(actorFromEnv({})).toBe('human')
})

test('the session is the whole id of the Claude session acting, and none where the actor is not one', () => {
  const id = 'abcdef12-3456'
  expect(sessionFromEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id })).toBe(id)
  expect(sessionFromEnv({ CLAUDECODE: '1' })).toBeNull()
  expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: id })).toBeNull()
  expect(sessionFromEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id, NOD_TASK: '7' })).toBeNull()
  expect(
    sessionFromEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id, NOD_ACTOR: 'human:ui' }),
  ).toBeNull()
})

test('a todo delegated with nod add waits on its task, whose decision is listed first', async () => {
  const { ok, home } = runner()
  await ok('in', 'Write the release notes', '--notes', 'For v2')
  await ok('project', 'add', 'Release')
  await ok('todo', 'set', 't1', '--project', 'p1')
  // The delegated task comes after one that never starts here, so no worker runs.
  const ledger = new Ledger(home)
  const first = ledger.add({
    brief: 'first',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  expect(await ok('add', '--todo', 't1', '--after', String(first))).toEqual(['2'])
  expect(await ok('todo', 'waiting')).toEqual([
    't1    waiting   Write the release notes  · p1 Release · waiting on task n2 (queued) · since <time>',
  ])
  const shown = await ok('show', '2')
  expect(shown).toContain('  brief: Write the release notes')
  expect(shown).toContain('  todo: t1')

  const attempt = ledger.startAttempt({
    taskId: 2,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'p',
  })
  ledger.ask(2, attempt, 'question', 'Which version?')
  expect(await ok('todo')).toEqual([
    'd1    decide    Write the release notes  · question · task n2 · p1 Release · since <time>',
    't1    waiting   Write the release notes  · p1 Release · waiting on task n2 (needs_decision) · since <time>',
  ])
  expect(await ok('todo', 'next')).toHaveLength(1)
  expect(await ok('todo', 'inbox')).toEqual([''])
  expect(await ok('project')).toEqual(['p1    active   Release  1 next  1 waiting'])
  expect((await ok('todo', 't1')).filter((l) => l.startsWith('  task'))).toEqual([
    '  task n2 needs_decision',
  ])
})

test('nod search shows the one match as its own command does, and lists several with theirs', async () => {
  const { ok, fails, home } = runner()
  await ok('in', 'Write the report')
  await ok('project', 'add', 'Health')
  // Task n1 does t1; it is only queued, so no worker runs.
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const taskId = todos.delegate(
    1,
    {
      brief: 'Draft the report\nwith the numbers',
      repo: null,
      branch: null,
      checkCmd: null,
      model: null,
      after: [],
      issue: null,
    },
    'human',
  )
  const ask = (question: string) =>
    ledger.ask(
      taskId,
      ledger.startAttempt({ taskId, kind: 'start', decisionId: null, sessionId: 's', prompt: 'p' }),
      'question',
      question,
    )
  ask('Which chart?')

  expect(await ok('search', '1')).toEqual([
    't1    todo     waiting        Write the report  · nod todo t1',
    'n1    task     needs_decision Draft the report  · nod show n1',
    'p1    project  active         Health  · nod project p1',
    'd1    decision open           Which chart?  · nod show n1',
  ])
  expect(await ok('search', 't1')).toEqual(await ok('todo', 't1'))
  expect(await ok('search', 'n1')).toEqual(await ok('show', 'n1'))
  // `#<n>`, as nod wrote a task before `n`, and the bare number, as before.
  expect(await ok('search', '#1')).toEqual(await ok('show', '1'))
  expect(await ok('show', 'n1')).toEqual(await ok('show', '1'))
  expect(await ok('search', 'p1')).toEqual(await ok('project', 'p1'))
  expect(await ok('search', 'd1')).toEqual(await ok())

  // Decision 2 alone has the number 2: shown as `nod` lists it, or with its answer once it has one.
  ledger.answer(1, 'a bar', 'human')
  ask('And the colour?')
  expect(await ok('search', '2')).toEqual(await ok())
  ledger.answer(2, 'blue', 'human')
  expect(await ok('search', '2')).toEqual([
    'd2  question  (task n1 t1: Draft the report with the numbers)',
    '  And the colour?',
    '',
    'answered: blue',
  ])

  ledger.addRetro(ledger.get(taskId), 'look back')
  expect(await ok('search', 'r1')).toEqual(await ok('show', 'r1'))
  expect(await ok('search', '1')).toContain(
    'r1    retro    queued         of n1: Draft the report  · nod show r1',
  )

  for (const none of ['9', 't2', 'x1']) {
    expect(await fails('search', none)).toBe(`no match for ${none}\n`)
  }
}, 30_000) // over 20 runs of nod, about 2 s when idle

test('nod today shows the day without a calendar here, and later todos stay out of the lists', async () => {
  const { ok, fails } = runner()
  await ok('in', 'Pay the invoice')
  await ok('todo', 'set', 't1', '--status', 'next', '--due', '2020-01-01')
  await ok('in', 'Call the bank')
  await ok('todo', 'set', 't2', '--status', 'next', '--on', 'today 15:00')
  await ok('in', 'Write the notes')
  await ok('todo', 'set', 't3', '--focus', 'today')
  await ok('in', 'File the return')
  await ok('todo', 'set', 't4', '--status', 'next', '--start', '2099-01-01', '--repeat', 'monthly')
  const today = new Date().toLocaleDateString('sv-SE')
  const [date, events, ...rest] = await ok('today')
  expect(date).toStartWith(today)
  expect(events).toStartWith('events: no calendar; on macOS, build one with sh ')
  expect(rest).toEqual([
    'overdue',
    '  t1    next      Pay the invoice  · due 2020-01-01',
    'scheduled',
    '  t2    next      Call the bank  · scheduled <time>',
    'focus',
    `  t3    inbox     Write the notes  · focus ${today} · since <time>`,
  ])
  expect(await ok('todo', 'next')).toEqual([
    't1    next      Pay the invoice  · due 2020-01-01',
    't2    next      Call the bank  · scheduled <time>',
  ])
  expect((await ok('todo', '--all')).at(-1)).toBe(
    't4    next      File the return  · starts 2099-01-01 · repeats monthly',
  )
  expect(await fails('todo', 'set', 't1', '--start', 'today 10:00')).toContain('a day only')
  expect(await fails('todo', 'set', 't1', '--repeat', 'yearly')).toContain(
    '--repeat is one of daily, weekly, monthly',
  )
  expect(await fails('today', 'someday')).toContain('not a day: someday')
})

test('nod today lists the waiting todos due by the day apart from the next actions', async () => {
  const { ok } = runner()
  await ok('in', 'Pay the invoice')
  await ok('todo', 'set', 't1', '--status', 'next', '--due', '2020-01-01')
  await ok('in', 'Get the sign-off')
  await ok('todo', 'set', 't2', '--status', 'waiting', '--waiting-on', 'Kim', '--due', '2020-01-02')
  await ok('in', 'Hear back on the quote')
  await ok('todo', 'set', 't3', '--status', 'waiting', '--waiting-on', 'Lee', '--due', 'today')
  await ok('in', 'Send the report')
  await ok('todo', 'set', 't4', '--status', 'next', '--due', 'today')
  const [, , ...rest] = await ok('today')
  expect(rest).toEqual([
    'overdue',
    '  t1    next      Pay the invoice  · due 2020-01-01',
    'due',
    `  t4    next      Send the report  · due ${new Date().toLocaleDateString('sv-SE')}`,
    'due, waiting',
    '  t2    waiting   Get the sign-off  · waiting on Kim · due 2020-01-02 · since <time>',
    `  t3    waiting   Hear back on the quote  · waiting on Lee · due ${new Date().toLocaleDateString('sv-SE')} · since <time>`,
  ])
})

test('nod todo --json, check and its once-a-day nudge, and today over several days', async () => {
  const { ok, home } = runner()
  await ok('in', 'Pay the invoice', '--link', 'https://example.com/i/1')
  await ok('todo', 'set', 't1', '--status', 'next', '--due', '2020-01-01')
  await ok('in', 'Call the bank')
  await ok('todo', 'set', 't2', '--status', 'next', '--on', 'tomorrow 15:00')
  const [first, ...rest] = (await ok('todo', '--json')).map((l) => JSON.parse(l))
  expect(rest).toHaveLength(1)
  expect(first).toMatchObject({ id: 1, due: '2020-01-01', links: ['https://example.com/i/1'] })

  await ok('todo', 'set', 't2', '--add-note', 'From the bank letter')
  await ok('todo', 'set', 't2', '--add-note', 'Ask about the fee')
  expect((await ok('todo', 't2')).slice(-7, -5)).toEqual([
    '    From the bank letter',
    '    Ask about the fee',
  ])
  const check = await ok('todo', 'check')
  expect(check.slice(0, 2)).toEqual(['inbox    0', 'overdue  1: t1 Pay the invoice'])
  expect(check.at(-1)).toBe('review   weekly: none done yet')
  const nudge = JSON.parse((await ok('todo', 'check', '--nudge')).join(''))
  expect(nudge.systemMessage).toBe('nod · overdue 1 → /gtd:today')
  expect(await ok('todo', 'check', '--nudge')).toEqual([''])
  // Not in a nod worker, which no person reads.
  await Bun.write(`${home}/.nudged`, '')
  const worker = Bun.spawn(
    ['bun', resolve(import.meta.dir, 'cli.ts'), 'todo', 'check', '--nudge'],
    {
      env: { ...process.env, NOD_HOME: home, NOD_TASK: '1' },
      stdout: 'pipe',
    },
  )
  expect(await new Response(worker.stdout).text()).toBe('')

  const tomorrow = await ok('today', '--days', '3')
  expect(tomorrow[1]).toStartWith('events: no calendar')
  expect(tomorrow.filter((l) => !l.startsWith('events'))).toEqual([
    expect.stringMatching(/^\d{4}-\d{2}-\d{2} \w{3}$/),
    'overdue',
    '  t1    next      Pay the invoice  · due 2020-01-01',
    expect.stringMatching(/^\d{4}-\d{2}-\d{2} \w{3}$/),
    'scheduled',
    '  t2    next      Call the bank  · scheduled <time>',
  ])
}, 15_000)

test('nod todo check, its JSON and its nudge show what nod could not tell a project for over a day', async () => {
  const { ok, home } = runner()
  const ledger = new Ledger(home)
  new Todos(ledger).addProject({ title: 'Release', outcome: null }, 'human')
  ledger.addNotice({ projectId: 1, event: 'tell', note: 'hello' })
  ledger.addNotice({ projectId: 1, event: 'tell', note: 'again' })
  expect((await ok('todo', 'check')).join('\n')).not.toContain('untold')
  const since = new Date('2026-10-20T12:00').toISOString()
  ledger.db.run('update notices set created_at = ? where id = 1', [since])
  expect((await ok('todo', 'check')).slice(-2)).toEqual([
    'untold   p1 Release: 2 since 2026-10-20, 2 of them words (nod tell)',
    'review   weekly: none done yet',
  ])
  expect(JSON.parse((await ok('todo', 'check', '--json')).join('')).untold).toMatchObject([
    { project: { id: 1, title: 'Release' }, count: 2, words: 2, since: '2026-10-20' },
  ])
  expect(JSON.parse((await ok('todo', 'check', '--nudge')).join('')).systemMessage).toBe(
    'nod · no next action 1 · not told p1 2 → /gtd:today',
  )
})

test('nod todo set says when it leaves a next action or waiting todo with no due date, and changes it all the same', async () => {
  const { run } = runner()
  // Capturing is not clarifying: nothing is said.
  expect((await run('in', 'Call the dentist')).err).toBe('')
  const set = async (...args: string[]) => {
    const r = await run('todo', 'set', 't1', ...args)
    expect(r.code).toBe(0)
    return { line: r.out[0], err: r.err }
  }
  expect(await set('--status', 'next')).toEqual({
    line: 't1    next      Call the dentist',
    err: noDueSaid(1),
  })
  expect(await set('--due', '2099-01-01')).toEqual({
    line: 't1    next      Call the dentist  · due 2099-01-01',
    err: '',
  })
  expect(await set('--due', '')).toEqual({
    line: 't1    next      Call the dentist',
    err: noDueSaid(1),
  })
  // A day scheduled is its day.
  expect((await set('--on', '2099-01-01')).err).toBe('')
  expect(await set('--on', '', '--status', 'waiting', '--waiting-on', 'Kim')).toEqual({
    line: 't1    waiting   Call the dentist  · waiting on Kim · since <time>',
    err: noDueSaid(1),
  })
  // Someday is not decided on yet, and a done todo is done with.
  expect((await set('--status', 'someday')).err).toBe('')
  expect((await set('--status', 'done')).err).toBe('')
}, 15_000) // 8 runs of nod

test('nod todo check names the oldest few next actions and waiting todos with no due date, and counts the rest', async () => {
  const { ok, home } = runner()
  const todos = new Todos(new Ledger(home))
  const titles = ['Sort later', 'Book the flight', 'Pay the rent', 'Call the bank', 'Mend the door']
  for (const title of [...titles, 'Hear from Kim']) {
    todos.capture({ title, notes: null, source: 'cli', sourceKey: null, url: null }, 'human')
  }
  for (const id of [2, 3, 4, 5]) todos.set(id, { status: 'next' }, 'human')
  todos.set(3, { due: '2099-01-01' }, 'human')
  todos.set(6, { status: 'waiting', waitingOn: 'Kim' }, 'human')
  const line = async () => (await ok('todo', 'check')).find((l) => l.startsWith('no due'))
  expect(await line()).toBe(
    'no due   4 next or waiting with no due date: t2 Book the flight, t4 Call the bank, t5 Mend the door and 1 more',
  )
  const json = JSON.parse((await ok('todo', 'check', '--json')).join(''))
  expect(json.noDue.map((t: { id: number }) => t.id)).toEqual([2, 4, 5, 6])
  expect(JSON.parse((await ok('todo', 'check', '--nudge')).join('')).systemMessage).toBe(
    'nod · no due 4 → /gtd:today',
  )
  todos.set(6, { due: '2099-01-01' }, 'human')
  expect(await line()).toBe(
    'no due   3 next or waiting with no due date: t2 Book the flight, t4 Call the bank, t5 Mend the door',
  )
  for (const id of [2, 4, 5]) todos.set(id, { due: '2099-01-01' }, 'human')
  expect(await line()).toBe('no due   0 next or waiting with no due date')
}, 15_000) // 5 runs of nod
