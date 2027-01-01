import { Database } from 'bun:sqlite'
import { afterAll, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { FakeTerminals } from '../test/fake-terminals'
import { inboxServer, inboxTest } from '../test/inbox-server'
import { socketsParent, tempDirs } from '../test/tmp'
import { localTime } from './days'
import { decide, noticeAnswered, WENT_ON } from './decisions'
import {
  type Copied,
  forkedFrom,
  InboxEvent,
  notSentLine,
  onCommand,
  onInbox,
  rowSessions,
  sendNotices,
  TELL_LIMIT,
  tellProject,
  tellsRefusal,
  unheardWork,
} from './inbox'
import { Ledger, type NewTask } from './ledger'
import { notify } from './notify'
import { Tmux } from './tmux'
import { OPEN_ROLES, PROJECT_STATUSES, Todos } from './todos'
import { CUT, currentTurn, cutOff, openTurn, TYPED } from './turns'
import { answer, drop } from './worker'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

const tmp = tempDirs()
afterAll(tmp.removeAll)

const cli = resolve(import.meta.dir, 'cli.ts')
const A = 'aaaa1111-0000-4000-8000-00000000000a'
const B = 'bbbb2222-0000-4000-8000-00000000000b'
const C = 'cccc3333-0000-4000-8000-00000000000c'
const D = 'dddd4444-0000-4000-8000-00000000000d'

const brief = (text: string): NewTask => ({
  brief: text,
  repo: null,
  branch: null,
  checkCmd: null,
  model: null,
  after: [],
  issue: null,
})

type Said = { type: string; session_id: string; message: { role: string; content: string } }

// A ledger with projects p1 Release and p2 Health, and a send that keeps what it is handed.
function setup() {
  const home = tmp.make('nod-inbox-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  const task = (text: string, project: number | null = p.id): number =>
    todos.delegateNew(brief(text), project, 'human')
  // A turn of the task's worker, ended as `outcome` with `summary`.
  const turn = (
    taskId: number,
    outcome: 'succeeded' | 'needs_decision',
    summary: string,
  ): number => {
    const id = ledger.startAttempt({
      taskId,
      kind: 'start',
      decisionId: null,
      sessionId: 's',
      prompt: 'p',
    })
    ledger.endAttempt(id, { outcome, summary, report: summary })
    return id
  }
  const sent: ({ socket: string } & Said)[] = []
  const send = async (socket: string, line: string): Promise<void> => {
    expect(line.endsWith('\n')).toBe(true)
    sent.push({ socket, ...(JSON.parse(line) as Said) })
  }
  return { home, ledger, todos, p, q, task, turn, sent, send }
}

test("each end of a project's task and each decision opened on one go once, in one message, to the project's latest session by its id", async () => {
  const { ledger, todos, p, task, turn, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession(p.id, B, '/work/two')
  todos.setSocket(B, '/socks/b')

  const shipped = task('Add the export button')
  turn(shipped, 'succeeded', 'Added the export button\nwith a test')
  ledger.succeed(shipped)
  const broke = task('Fix the build')
  turn(broke, 'needs_decision', 'tried')
  ledger.error(broke, 'the worktree is gone\nmore')
  const dropped = task('Drop me')
  ledger.drop(
    ledger.ask(dropped, turn(dropped, 'needs_decision', 'stuck'), 'question', 'Go on?'),
    'human',
  )
  const asking = task('Pick a branch')
  turn(asking, 'succeeded', 'first try')
  ledger.ask(
    asking,
    turn(asking, 'needs_decision', 'which'),
    'question',
    'Which branch?\nmain or next',
  )
  // One the person answers yes or no names nod's tool, which shows it them as a dialog.
  const allowing = task('Run the migration')
  ledger.ask(
    allowing,
    turn(allowing, 'needs_decision', 'asks'),
    'permission',
    'Allow bun x?\nbun x',
  )

  await sendNotices(ledger, send)
  expect(sent).toEqual([
    {
      socket: '/socks/b',
      type: 'user',
      session_id: B,
      message: {
        role: 'user',
        content: [
          'nod, project p1 Release: 5 notices, oldest first',
          'task n1 t1 succeeded, attempt 1: Added the export button\nnext: nod show n1, then send its result out',
          'task n2 t2 error, attempt 1: the worktree is gone\nnext: nod show n2 says why; settle with the person what to do',
          // Its decision was answered (dropped) before anything went, so only its end goes.
          'task n3 t3 cancelled, attempt 1: Drop me\nnext: tell the person (nod show n3)',
          // A question the session answers itself while that only goes on with the task.
          'decision d2 question (task n4 t4: Pick a branch)\n  Which branch?\n  main or next\nnext: answer it yourself if that only goes on with the task, then tell the person in a line; if it reaches what the nod skill leaves to the person, tell the person; nod d2 <answer> answers it, nod drop d2 drops it',
          'decision d3 permission (task n5 t5: Run the migration)\n  Allow bun x?\n  bun x\nnext: mcp__nod__decide d3 lets the person pick yes or no in a dialog; without that tool, tell the person; nod d3 <their answer> answers it, nod drop d3 drops it',
        ].join('\n\n'),
      },
    },
  ])
  // What went does not go again; the next end goes on its own.
  await sendNotices(ledger, send)
  expect(sent).toHaveLength(1)
  turn(broke, 'succeeded', 'Fixed the build')
  ledger.succeed(broke)
  await sendNotices(ledger, send)
  expect(sent.map((s) => s.message.content)).toEqual([
    expect.any(String),
    'nod, project p1 Release: a notice\n\ntask n2 t2 succeeded, attempt 2: Fixed the build\nnext: nod show n2, then send its result out',
  ])
  expect(ledger.unsentNotices()).toEqual([])
})

test("a project's session hears only its own project's work; work in no project goes to none", async () => {
  const { ledger, todos, p, q, task, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession(q.id, C, '/work/one')
  todos.setSocket(C, '/socks/c')

  ledger.succeed(task('Release work'))
  ledger.succeed(task('Health work', q.id))
  ledger.succeed(task('Loose work', null))
  await sendNotices(ledger, send)
  expect(sent.map((s) => [s.socket, s.session_id, s.message.content])).toEqual([
    ['/socks/a', A, expect.stringContaining('task n1 t1 succeeded: Release work')],
    ['/socks/c', C, expect.stringContaining('task n2 t2 succeeded: Health work')],
  ])
  expect(sent.map((s) => s.message.content).join()).not.toContain('Loose work')
  expect(ledger.unsentNotices()).toEqual([])
})

test('work in no project no orchestrator added goes to no session, though orchestrators and a relay take messages', async () => {
  const { ledger, todos, p, task, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  todos.setSocket(B, '/socks/b')
  todos.addSession({ role: 'relay', name: 'gate' }, C, '/work/three')
  todos.setSocket(C, '/socks/c')
  const session = todos.addSession(p.id, D, '/work/four')
  todos.setSocket(D, '/socks/d')

  ledger.succeed(task('From a shell', null))
  ledger.succeed(todos.delegateNew({ ...brief('From the relay'), rootSession: C }, null, 'human'))
  ledger.succeed(
    todos.delegateNew({ ...brief('From another'), rootSession: 'key-x' }, null, 'human'),
  )
  ledger.succeed(task('In the project'))
  await sendNotices(ledger, send)
  expect(sent.map((s) => [s.socket, s.session_id, s.message.content])).toEqual([
    [
      '/socks/d',
      D,
      'nod, project p1 Release: a notice\n\ntask n4 t4 succeeded: In the project\nnext: nod show n4, then send its result out',
    ],
  ])
  // Those of no session are closed as sent to none, and go to none later either.
  const notices = ledger.db.query('select session_id from notices order by id').all()
  expect(notices).toEqual([
    { session_id: null },
    { session_id: null },
    { session_id: null },
    { session_id: session.id },
  ])
  expect(ledger.unsentNotices()).toEqual([])
})

test('an orchestrator’s own work in no project waits for it while it is closed, though another runs, and what no orchestrator added goes to none, whichever run', async () => {
  const { ledger, todos, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  const ended = (rootSession: string | null, text: string): void => {
    ledger.succeed(todos.delegateNew({ ...brief(text), rootSession }, null, 'human'))
  }
  const heard = () => sent.splice(0).map((s) => [s.socket, s.message.content.split('\n')[0]])
  const notice = 'nod, tasks in no project: a notice'

  // None runs: south's waits; a shell's and another session's go to none.
  ended(null, 'From a shell')
  ended('dddd-another-session', 'From another session')
  ended(B, 'Of south')
  await sendNotices(ledger, send)
  expect(heard()).toEqual([])
  expect(ledger.unsentNotices().map((n) => n.taskId)).toEqual([3])

  // north runs: south's still waits for south.
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, '/socks/a', send)
  expect(heard()).toEqual([])
  expect(ledger.unsentNotices()).toHaveLength(1)

  // south runs and hears what waited for it; a shell's goes to neither.
  await onInbox(ledger, { session_id: B, hook_event_name: 'SessionStart' }, '/socks/b', send)
  expect(heard()).toEqual([['/socks/b', notice]])
  ended(null, 'From a shell again')
  await sendNotices(ledger, send)
  expect(heard()).toEqual([])
  expect(ledger.unsentNotices()).toEqual([])
})

test('orchestrators of two names each hear of the work in no project they added, the latest of the name going on for it; the rest goes to none', async () => {
  const { ledger, todos, sent, send } = setup()
  const north = { role: 'orchestrator', name: 'north' } as const
  todos.addSession(north, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  todos.setSocket(B, '/socks/b')
  const added = (rootSession: string | null, text: string): number =>
    todos.delegateNew({ ...brief(text), rootSession }, null, 'human')
  const ended = (rootSession: string | null, text: string): void => {
    ledger.succeed(added(rootSession, text))
  }
  const heard = () => sent.splice(0).map((s) => [s.socket, s.message.content.split('\n')[0]])

  ended(A, 'Of north')
  ended(B, 'Of south')
  ended(null, 'From a shell')
  ended('dddd-another-session', 'From another session')
  await sendNotices(ledger, send)
  expect(heard()).toEqual([
    ['/socks/a', 'nod, tasks in no project: a notice'],
    ['/socks/b', 'nod, tasks in no project: a notice'],
  ])
  expect(ledger.unsentNotices()).toEqual([])

  // --new: what the older session of the name added goes to the newer one.
  todos.addSession(north, C, '/work/three')
  ended(A, 'Of the older north')
  await sendNotices(ledger, send)
  expect(ledger.unsentNotices()).toHaveLength(1)
  expect(heard()).toEqual([])
  todos.setSocket(C, '/socks/c')
  await sendNotices(ledger, send)
  expect(heard()).toEqual([['/socks/c', 'nod, tasks in no project: a notice']])

  // One closed keeps its own while the other hears of its.
  todos.setSocket(C, null)
  ended(A, 'Waits')
  ended(B, 'Goes')
  await sendNotices(ledger, send)
  expect(heard()).toEqual([['/socks/b', 'nod, tasks in no project: a notice']])
  expect(ledger.unsentNotices()).toHaveLength(1)
})

test('a session opened while an earlier send took its time hears what was on its way to the one before', async () => {
  const { ledger, todos, sent, send } = setup()
  const north = { role: 'orchestrator', name: 'north' } as const
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  todos.setSocket(B, '/socks/b')
  todos.addSession(north, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  const ended = (rootSession: string, text: string): void => {
    ledger.succeed(todos.delegateNew({ ...brief(text), rootSession }, null, 'human'))
  }
  ended(B, 'Of south')
  ended(A, 'Of north')
  // north's --new comes as south's line goes.
  await sendNotices(ledger, async (socket, line) => {
    if (socket === '/socks/b') {
      todos.addSession(north, C, '/work/three')
      todos.setSocket(C, '/socks/c')
    }
    await send(socket, line)
  })
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([
    ['/socks/b', B],
    ['/socks/c', C],
  ])
})

test('each notice is read for who hears it as its turn comes, so one another session takes by then leaves those of its group that stay', async () => {
  const { ledger, todos, sent, send } = setup()
  const north = { role: 'orchestrator', name: 'north' } as const
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  todos.setSocket(B, '/socks/b')
  todos.addSession(north, C, '/work/three')
  todos.setSocket(C, '/socks/c')
  todos.addSession(north, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  const ended = (rootSession: string, text: string): void => {
    ledger.succeed(todos.delegateNew({ ...brief(text), rootSession }, null, 'human'))
  }
  ended(B, 'Of south')
  // Both go to north's latest as this starts: the older north's and the latest's own.
  ended(C, 'Of the older north')
  ended(A, 'Of north')
  // The older north takes another name as south's line goes, and so its own work.
  await sendNotices(ledger, async (socket, line) => {
    if (socket === '/socks/b')
      todos.claimSession({ role: 'orchestrator', name: 'west' }, C, '/work/three')
    await send(socket, line)
  })
  const heard = sent.map((s) => [s.socket, /task n\d+ t\d+/.exec(s.message.content)?.[0]])
  expect(heard).toEqual([
    ['/socks/b', 'task n1 t1'],
    ['/socks/c', 'task n2 t2'],
    ['/socks/a', 'task n3 t3'],
  ])
})

test('work in no project waits while the orchestrator session is closed, and goes once it takes messages; a decision answered by then does not', async () => {
  const { ledger, todos, turn, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  const ofNorth = (text: string): number =>
    todos.delegateNew({ ...brief(text), rootSession: A }, null, 'human')
  const ended = ofNorth('Ended')
  ledger.succeed(ended)
  const asking = ofNorth('Asking')
  const d = ledger.ask(asking, turn(asking, 'needs_decision', 'which'), 'question', 'Which?')
  await sendNotices(ledger, send)
  expect(sent).toEqual([])
  expect(ledger.unsentNotices()).toHaveLength(2)

  ledger.dismiss(d, '(gone)', 'nod')
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, '/socks/a', send)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ socket: '/socks/a', session_id: A })
  expect(sent[0]?.message.content).toContain('nod, tasks in no project: a notice')
  expect(sent[0]?.message.content).toContain(`task n${ended} t${ended} succeeded`)
  expect(ledger.unsentNotices()).toEqual([])
})

test('work in no project a shell or a relay added goes to none, and an orchestrator opened after does not hear it', async () => {
  const { ledger, todos, task, sent, send } = setup()
  todos.addSession({ role: 'relay', name: 'gate' }, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  ledger.succeed(task('No project', null))
  ledger.succeed(todos.delegateNew({ ...brief('From the relay'), rootSession: A }, null, 'human'))
  await sendNotices(ledger, send)
  expect(sent).toEqual([])
  expect(ledger.unsentNotices()).toEqual([])
  // Gone for good: an orchestrator opened after does not hear it.
  todos.addSession({ role: 'orchestrator', name: 'north' }, B, '/work/two')
  todos.setSocket(B, '/socks/b')
  await sendNotices(ledger, send)
  expect(sent).toEqual([])
})

test('a decision on work in no project goes to its orchestrator as a line when answered elsewhere, and not when it answered', async () => {
  const { ledger, todos, turn, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  const ask = (text: string): number => {
    const id = todos.delegateNew({ ...brief(text), rootSession: A }, null, 'human')
    return ledger.ask(id, turn(id, 'needs_decision', 'which'), 'question', `${text}?`)
  }
  const [mine, theirs] = [ask('Mine'), ask('Theirs')]
  await sendNotices(ledger, send)
  expect(sent).toHaveLength(1)

  const of = (id: number) => [ledger.decision(id)]
  noticeAnswered(ledger, of(mine), A)
  noticeAnswered(ledger, of(theirs), B)
  expect(ledger.unsentNotices().map((n) => n.decisionId)).toEqual([theirs])
})

for (const role of OPEN_ROLES) {
  test(`a nod command in a ${role} session its hooks never told nod of says where it takes messages, as a project session does`, async () => {
    const { ledger, todos, sent, send } = setup()
    const north = { role, name: 'north' }
    const old = todos.addSession(north, A, '/work/one')
    todos.addSession(north, B, '/work/two')
    // What the older added waits for the latest of its name.
    if (role === 'orchestrator') {
      ledger.succeed(todos.delegateNew({ ...brief('Waited'), rootSession: A }, null, 'human'))
    }

    // The latest says where it takes messages, and what waited goes.
    expect(await onCommand(ledger, B, '/socks/b', send)).toBeNull()
    expect(todos.latestNamed('north')?.socket).toBe('/socks/b')
    expect(sent.map((s) => s.socket)).toEqual(role === 'orchestrator' ? ['/socks/b'] : [])
    // Said again, nothing changes.
    expect(await onCommand(ledger, B, '/socks/b', send)).toBeNull()

    // An older one takes the socket it says, and hears that only the latest of its name hears.
    expect(await onCommand(ledger, A, '/socks/a', send)).toBe(
      "nod: this session of north hears nothing from nod: nod tells north's latest session, which nod open north opens",
    )
    expect(todos.session(A)).toEqual({ ...old, socket: '/socks/a' })

    // With no socket from Claude Code the latest says why it hears nothing.
    todos.setSocket(B, null)
    expect(await onCommand(ledger, B, undefined, send)).toBe(
      'nod: this session of north hears nothing from nod: Claude Code gave it no inbox socket (CLAUDE_CODE_MESSAGING_SOCKET); nod open north opens it again',
    )

    // A session nod does not know takes the latest's socket, and says who lost it.
    todos.setSocket(B, '/socks/b')
    expect(await onCommand(ledger, C, '/socks/b', send)).toBe(
      "nod: north's session took messages at this session's inbox socket, which runs another session now (/clear or /resume in its terminal), so it hears nothing from nod; nod open north opens it again",
    )
    expect(todos.latestNamed('north')?.socket).toBeNull()
  })
}

test('notices wait while the project has no session taking messages, and go in one message once its hook says where it takes them', async () => {
  const { ledger, todos, p, task, turn, sent, send } = setup()
  const start = (session: string, socket: string) =>
    onInbox(ledger, { session_id: session, hook_event_name: 'SessionStart' }, socket, send)

  ledger.succeed(task('First'))
  const asking = task('Second')
  ledger.ask(asking, turn(asking, 'needs_decision', 'q'), 'permission', 'Allow it?')
  await sendNotices(ledger, send)
  // A session nod open opened, whose hooks have not said yet; and one nod open did not open.
  todos.addSession(p.id, A, '/work/one')
  await sendNotices(ledger, send)
  await start(C, '/socks/c')
  expect(sent).toEqual([])
  expect(ledger.unsentNotices()).toHaveLength(2)

  await start(A, '/socks/a')
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([['/socks/a', A]])
  expect(sent[0]?.message.content).toStartWith('nod, project p1 Release: 2 notices, oldest first')
  expect(sent[0]?.message.content).toContain('task n1 t1 succeeded: First')
  expect(sent[0]?.message.content).toContain('decision d1 permission (task n2 t2: Second)')

  // The same session opened in another terminal since: the end of the first leaves the second's.
  await start(A, '/socks/b')
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionEnd' }, '/socks/a', send)
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/b')
  // Once it ends it takes none, until it starts again, maybe elsewhere.
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionEnd' }, '/socks/b', send)
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  ledger.error(task('Third'), 'boom')
  await sendNotices(ledger, send)
  expect(sent).toHaveLength(1)
  await start(A, '/socks/a2')
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([
    ['/socks/a', A],
    ['/socks/a2', A],
  ])
  expect(sent[1]?.message.content).toContain('task n3 t3 error: boom')
})

test("a nod command in a project session its hooks never told nod of says where it takes messages, and what waited goes; another session's changes nothing", async () => {
  const { ledger, todos, p, task, sent, send } = setup()
  // Opened before nod open gave it hooks, or reopened with claude --resume: no socket.
  todos.addSession(p.id, A, '/work/one')
  ledger.succeed(task('First'))
  await tellProject(ledger, p.id, 'Look at the logs', 'human', send)
  expect(ledger.unsentNotices()).toHaveLength(2)

  // Not a project's session: no socket, no send, no word.
  expect(await onCommand(ledger, C, '/socks/c', send)).toBeNull()
  expect(await onCommand(ledger, null, '/socks/c', send)).toBeNull()
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(sent).toEqual([])

  expect(await onCommand(ledger, A, '/socks/a', send)).toBeNull()
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a')
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([['/socks/a', A]])
  expect(sent[0]?.message.content).toStartWith('nod, project p1 Release: 2 notices, oldest first')
  expect(ledger.unsentNotices()).toEqual([])
  // The next command sends nothing again; the same session in a new process says its new socket.
  await onCommand(ledger, A, '/socks/a', send)
  expect(sent).toHaveLength(1)
  expect(await onCommand(ledger, A, '/socks/a2', send)).toBeNull()
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a2')
  ledger.error(task('Second'), 'boom')
  await sendNotices(ledger, send)
  expect(sent.map((s) => s.socket)).toEqual(['/socks/a', '/socks/a2'])

  // A session that cannot hear says so: one with no socket, and one that is no longer the project's
  // latest, whose socket nod keeps but tells nothing at.
  todos.addSession(p.id, B, '/work/two')
  expect(await onCommand(ledger, B, undefined, send)).toBe(
    'nod: this session of p1 hears nothing from nod: Claude Code gave it no inbox socket (CLAUDE_CODE_MESSAGING_SOCKET); nod open p1 opens it again',
  )
  expect(await onCommand(ledger, A, '/socks/a3', send)).toBe(
    "nod: this session of p1 hears nothing from nod: nod tells p1's latest session, which nod open p1 opens",
  )
  ledger.succeed(task('Third'))
  await sendNotices(ledger, send)
  expect(sent).toHaveLength(2)
  // One whose hook told nod its socket hears, with or without the variable.
  expect(await onCommand(ledger, B, '/socks/b', send)).toBeNull()
  expect(await onCommand(ledger, B, undefined, send)).toBeNull()
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([
    ['/socks/a', A],
    ['/socks/a2', A],
    ['/socks/b', B],
  ])
})

test("a conversation nod knows that takes a project session's socket (resumed in its terminal) is not told to claim the project, as it would leave its own place", async () => {
  const { ledger, todos, p, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  await onCommand(ledger, A, '/socks/a', send)
  todos.addSession({ role: 'orchestrator', name: 'north' }, B, '/work/two')
  expect(await onCommand(ledger, B, '/socks/a', send)).toBe(
    "nod: p1's session took messages at this session's inbox socket, which runs another session now (/clear or /resume in its terminal), so it hears nothing from nod; nod open p1 opens it again",
  )
  expect(todos.session(B)).toMatchObject({ role: 'orchestrator', socket: '/socks/a' })
})

test("a socket is one session's: the ID /clear or /resume goes on under takes it from the old one at its first nod command and says so, so what comes then waits; a session starting at it takes it too", async () => {
  const { ledger, todos, p, q, task, sent, send } = setup()
  const D = 'dddd4444-0000-4000-8000-00000000000d'
  todos.addSession(p.id, A, '/work/one')
  // Reopened with claude --resume, so no hook says when it ends or clears.
  await onCommand(ledger, A, '/socks/a', send)
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a')
  // A command elsewhere leaves it.
  expect(await onCommand(ledger, C, '/socks/c', send)).toBeNull()
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a')
  // /clear: the same process and socket, under an ID nod open did not open, which the old ID's
  // lines no longer reach.
  expect(await onCommand(ledger, C, '/socks/a', send)).toBe(
    "nod: p1's session took messages at this session's inbox socket, which runs another session now (/clear or /resume in its terminal), so it hears nothing from nod; nod open p1 opens it again, or nod session claim p1 here makes this conversation p1's session",
  )
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  ledger.succeed(task('First'))
  await sendNotices(ledger, send)
  expect(sent).toEqual([])
  expect(ledger.unsentNotices()).toHaveLength(1)

  // A newer session of p1, then /resume of the older one in its process: the older takes the
  // socket, and says it is not the one nod tells.
  todos.addSession(p.id, B, '/work/two')
  expect(await onCommand(ledger, B, '/socks/b', send)).toBeNull()
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([['/socks/b', B]])
  expect(await onCommand(ledger, A, '/socks/b', send)).toBe(
    "nod: this session of p1 hears nothing from nod: nod tells p1's latest session, which nod open p1 opens",
  )
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  ledger.succeed(task('Second'))
  await sendNotices(ledger, send)
  expect(sent).toHaveLength(1)

  // nod open opens p1's session again; it ends without its hook, and another project's session
  // starts where its socket was.
  await onInbox(ledger, { session_id: B, hook_event_name: 'SessionStart' }, '/socks/b2', send)
  expect(sent.map((s) => [s.socket, s.session_id])).toEqual([
    ['/socks/b', B],
    ['/socks/b2', B],
  ])
  todos.addSession(q.id, D, '/work/three')
  await onInbox(ledger, { session_id: D, hook_event_name: 'SessionStart' }, '/socks/b2', send)
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(todos.latestSession(q.id)?.socket).toBe('/socks/b2')
})

test('a send that fails keeps the notices for the next and leaves the change it tells of as it is; a socket gone is forgotten unless the session said another since', async () => {
  const { ledger, todos, p, task, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  const id = task('Ship it')
  ledger.succeed(id)

  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await sendNotices(ledger, async () => {
      throw new Error('the line went nowhere')
    })
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([
      "nod: could not tell p1's session: the line went nowhere",
    ])
  } finally {
    errors.mockRestore()
  }
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.unsentNotices()).toHaveLength(1)
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a')

  // The session started again while the send to its old socket failed: its new one stays.
  await sendNotices(ledger, async () => {
    todos.setSocket(A, '/socks/a2')
    throw Object.assign(new Error('connect ENOENT /socks/a'), { code: 'ENOENT' })
  })
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/a2')
  // It ended without its SessionEnd hook: nothing takes messages there.
  await sendNotices(ledger, async () => {
    throw Object.assign(new Error('connect ECONNREFUSED /socks/a2'), { code: 'ECONNREFUSED' })
  })
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(ledger.unsentNotices()).toHaveLength(1)

  todos.setSocket(A, '/socks/a3')
  await sendNotices(ledger, send)
  expect(sent.map((s) => s.message.content)).toEqual([
    expect.stringContaining('task n1 t1 succeeded: Ship it'),
  ])
})

test('a hangup in the middle of a send, as nod closing the terminal of the hook that sends, ends the process once the notices it marked sent have gone', async () => {
  const { home, todos, p, task, ledger } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  ledger.succeed(task('Ship it'))
  const dir = tmp.make('nod-inbox-hangup-')
  const [go, out] = [join(dir, 'go'), join(dir, 'out')]
  // The send waits for the test, which hangs the process up first.
  const script = `import { existsSync, writeFileSync } from 'node:fs'
import { sendNotices } from ${JSON.stringify(join(import.meta.dir, 'inbox.ts'))}
import { Ledger } from ${JSON.stringify(join(import.meta.dir, 'ledger.ts'))}
await sendNotices(new Ledger(${JSON.stringify(home)}), async (_socket, line) => {
  console.log('sending')
  while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(20)
  writeFileSync(${JSON.stringify(out)}, line)
})`
  const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' })
  const reader = proc.stdout.getReader()
  let said = ''
  while (!said.includes('sending\n')) {
    const r = await reader.read()
    if (r.done) break
    said += Buffer.from(r.value).toString()
  }
  proc.kill('SIGHUP')
  writeFileSync(go, '')
  await proc.exited
  expect(existsSync(out)).toBe(true)
  expect(readFileSync(out, 'utf8')).toContain('task n1 t1 succeeded: Ship it')
  // It still ends on the signal.
  expect(proc.signalCode).toBe('SIGHUP')
  expect(ledger.unsentNotices()).toEqual([])
}, 10_000)

test("in Claude Code's sandbox a refused connect keeps a socket whose file is there, as Bun reports it as it does one gone; a file that is gone, or a refusal outside the sandbox, forgets it", async () => {
  const { ledger, todos, p, task } = setup()
  const dir = tmp.make('nod-inbox-refused-')
  // A live session's socket file: one the sandbox lets nod see but not connect to.
  const live = join(dir, 'live.sock')
  writeFileSync(live, '')
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, live)
  ledger.succeed(task('Ship it'))
  // What Bun 1.3.14 throws for a connect the sandbox refuses, and for a socket gone (measured).
  const refused = async (): Promise<void> => {
    throw Object.assign(new Error('Failed to connect'), { code: 'ENOENT', errno: -2 })
  }
  const sandbox = { SANDBOX_RUNTIME: '1' }

  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await sendNotices(ledger, refused, sandbox)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    errors.mockRestore()
  }
  expect(todos.latestSession(p.id)?.socket).toBe(live)
  expect(ledger.unsentNotices()).toHaveLength(1)

  // The session ended: Claude Code removed its socket file.
  todos.setSocket(A, join(dir, 'ended.sock'))
  await sendNotices(ledger, refused, sandbox)
  expect(todos.latestSession(p.id)?.socket).toBeNull()

  // Outside a sandbox nothing refuses a connect: a file nobody listens on is a session that ended.
  todos.setSocket(A, live)
  await sendNotices(ledger, refused, {})
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(ledger.unsentNotices()).toHaveLength(1)
})

test('notify sends what waits for the project sessions; with no socket file there, the notice waits, the end stands and nothing is said', async () => {
  const { home, ledger, todos, p, task } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, join(tmp.make('nod-inbox-gone-'), 'ended.sock'))
  const id = task('Ship it')
  ledger.succeed(id)
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await notify(home, {
      event: 'succeeded',
      task: { id, brief: 'Ship it', issue: null },
      summary: '',
    })
    expect(errors).not.toHaveBeenCalled()
  } finally {
    errors.mockRestore()
  }
  // It tried the socket, found the session gone, and forgot it.
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.unsentNotices()).toHaveLength(1)
})

test('of two sends at once, each notice goes in one', async () => {
  const { home, ledger, todos, p, task, sent, send } = setup()
  const { id: session } = todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  ledger.succeed(task('Once'))
  // Another process sends while this one's line is on its way.
  await sendNotices(ledger, async (socket, line) => {
    await sendNotices(ledger, send)
    await send(socket, line)
  })
  expect(sent).toHaveLength(1)
  expect(sent[0]?.message.content).toContain('task n1 t1 succeeded: Once')

  // Two processes that both read a notice as unsent before either marks it: one marks it.
  ledger.succeed(task('Twice'))
  const other = new Ledger(home)
  const [mine, theirs] = [ledger.unsentNotices(), other.unsentNotices()]
  expect(mine.map((n) => n.id)).toEqual(theirs.map((n) => n.id))
  const ids = mine.map((n) => n.id)
  expect(ledger.claimNotices(ids, session).ids).toEqual(ids)
  expect(other.claimNotices(ids, session).ids).toEqual([])
  other.db.close()
})

test("nod tell p<n> sends a person's words into the project's session, or keeps them until it takes messages", async () => {
  const { ledger, todos, p, sent, send } = setup()
  expect(await tellProject(ledger, p.id, 'Look at the logs', 'human', send)).toBe(false)
  todos.addSession(p.id, A, '/work/one')
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, '/socks/a', send)
  expect(await tellProject(ledger, p.id, 'And the metrics', 'claude:1234abcd', send)).toBe(true)
  expect(sent.map((s) => [s.session_id, s.message.content])).toEqual([
    [A, 'nod, project p1 Release: a notice\n\nnod tell from human:\nLook at the logs'],
    [A, 'nod, project p1 Release: a notice\n\nnod tell from claude:1234abcd:\nAnd the metrics'],
  ])
  await expect(tellProject(ledger, 9, 'nobody', 'human', send)).rejects.toThrow('no project p9')
})

test("words that waited 24 hours or more say when they were told, a helper's too; fresher ones and what nod tells of a task do not", async () => {
  const { ledger, todos, p, task, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
  // Puts the latest notice `hours` back, and returns when that is.
  const ago = (hours: number): string => {
    const at = new Date(Date.now() - hours * 3_600_000)
    const last = 'update notices set created_at = ? where id = (select max(id) from notices)'
    ledger.db.run(last, [at.toISOString()])
    return localTime(at)
  }
  await tellProject(ledger, p.id, 'Two weeks old', 'human', send)
  const oldest = ago(14 * 24)
  ledger.succeed(task('Shipped'))
  ago(48)
  await tellProject(ledger, p.id, 'A day old', 'human', send)
  const day = ago(24.1)
  await tellProject(ledger, p.id, 'Nearly a day old', 'human', send)
  ago(23.9)
  await tellProject(ledger, p.id, 'For the helper', 'human', send, 'review')
  const helpers = ago(30)
  expect(sent).toEqual([])

  const waited = (at: string) =>
    `\nnext: told ${at} and waited since; check it still holds (nod todo, nod ls) before acting on it`
  todos.setSocket(A, '/socks/a')
  todos.setSocket(C, '/socks/c')
  await sendNotices(ledger, send)
  expect(sent.map((s) => [s.session_id, s.message.content])).toEqual([
    [
      A,
      [
        'nod, project p1 Release: 4 notices, oldest first',
        `nod tell from human:\nTwo weeks old${waited(oldest)}`,
        'task n1 t1 succeeded: Shipped\nnext: nod show n1, then send its result out',
        `nod tell from human:\nA day old${waited(day)}`,
        'nod tell from human:\nNearly a day old',
      ].join('\n\n'),
    ],
    [
      C,
      `nod, project p1 Release: a notice\n\nnod tell from human for helper review:\nFor the helper${waited(helpers)}`,
    ],
  ])
})

test('nod tell refuses a finished project whose session, or the helper told, takes no messages, and keeps nothing; one that takes them hears, and an open project keeps them', async () => {
  for (const status of PROJECT_STATUSES) {
    const { home, ledger, todos, p, sent, send } = setup()
    const closed = status === 'done' || status === 'dropped'
    const tell = (helper: string | null): Promise<string> =>
      tellProject(ledger, p.id, 'Hello', 'human', send, helper).then(
        (now) => (now ? 'sent' : 'kept'),
        (error) => String(error),
      )
    const off = (whose: string): string =>
      closed
        ? `Error: p1 is ${status} and ${whose} takes no messages now, so this may never be heard; nothing was sent or kept: tell the project it is for now, or put it in as a todo (nod in <what...>)`
        : 'kept'
    const socket = (name: string): string => {
      const path = join(home, name)
      writeFileSync(path, '')
      return path
    }
    todos.setProject(p.id, { status }, 'human')
    // No session yet, then one that is off, and on.
    expect(await tell(null)).toBe(off('its session'))
    todos.addSession(p.id, A, '/work/one')
    expect(await tell(null)).toBe(off('its session'))
    todos.setSocket(A, socket('a.sock'))
    expect(await tell(null)).toBe('sent')
    // A helper's words are for it alone: whether it takes messages counts, not the project's session.
    todos.addSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
    expect(await tell('review')).toBe(off('its helper review'))
    todos.setSocket(A, null)
    todos.setSocket(C, socket('c.sock'))
    expect(await tell('review')).toBe('sent')
    expect(await tell(null)).toBe(off('its session'))
    expect(sent.at(-1)?.session_id).toBe(C)
    expect(ledger.unsentNotices()).toHaveLength(closed ? 0 : 1)
    // One that ends once its words went heard them: they are not refused.
    todos.setSocket(A, socket('a.sock'))
    const ends = async (path: string, line: string): Promise<void> => {
      await send(path, line)
      todos.setSocket(A, null)
    }
    expect(await tellProject(ledger, p.id, 'Hello', 'human', ends)).toBe(true)
    expect(sent.at(-1)?.session_id).toBe(A)
    expect(ledger.unsentNotices()).toEqual([])
    // One whose socket the send finds gone is off too, and keeps nothing either.
    const gone = socket('gone.sock')
    todos.setSocket(A, gone)
    const fails = async (): Promise<void> => {
      rmSync(gone)
      throw Object.assign(new Error('Failed to connect'), { code: 'ENOENT' })
    }
    const last = tellProject(ledger, p.id, 'Hello', 'human', fails)
    if (closed) await expect(last).rejects.toThrow(off('its session').replace('Error: ', ''))
    else expect(await last).toBe(false)
    expect(todos.latestSession(p.id)?.socket).toBeNull()
    expect(ledger.unsentNotices()).toHaveLength(closed ? 0 : 1)
  }
})

test('what nod tell p<n> keeps names the session it waits for by its ID, why that takes nothing, the two ways to one that does, and the name a conversation of the project may show by', async () => {
  const { ledger, todos, p } = setup()
  const ways = 'it goes once p1 has a session taking messages: nod open p1 opens'
  // Run where p1's conversation is, not by whoever told: a session claiming it takes it over.
  const claim =
    "or nod session claim p1, run in the terminal meant for p1, makes the conversation there p1's session"
  const hint = (name: string) =>
    `; a session ListAgents shows on as "${name}" may be that conversation: the name is only a hint, and SendMessage reaches it, but nod's notices still do not`
  const recorded = (key: string) => localTime(new Date(todos.session(key)?.createdAt ?? ''))
  expect(notSentLine(todos, p.id)).toBe(
    `not sent yet: p1 has no session: nod open never opened one; ${ways} one, ${claim}${hint('Release')}`,
  )
  // The session nod open opened, not the conversation that runs in its terminal since a /clear.
  todos.addSession(p.id, A, '/work/one')
  todos.addSession(p.id, B, '/work/two')
  const waits = `not sent yet: p1's session is ${B} (recorded ${recorded(B)})`
  expect(notSentLine(todos, p.id)).toBe(
    `${waits}, which takes no messages now; ${ways} that one again, ${claim}${hint('Release')}`,
  )
  // By the title now, as another project may have taken the old one since.
  todos.setProject(p.id, { title: 'Re\u001blease 2' }, 'human')
  expect(notSentLine(todos, p.id)).toEndWith(hint('Re lease 2'))
  // A socket still there that took nothing (a sandbox, a timeout) is kept: the session likely runs,
  // and hears at the next send, so neither way is offered.
  todos.setSocket(B, '/socks/b')
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const fails = async (): Promise<void> => {
    throw new Error('took no line')
  }
  try {
    expect(await tellProject(ledger, p.id, 'Hello', 'human', fails)).toBe(false)
  } finally {
    error.mockRestore()
  }
  expect(notSentLine(todos, p.id)).toBe(
    `${waits}, whose inbox socket took nothing now; it goes with the next send, at the next tick or event`,
  )
})

test("nod tell <helper> sends a person's words into the helper's latest session by its socket, keeps them while it is off, not for the project's session, and gives them to that once the name is no helper of the project", async () => {
  const { ledger, todos, p, q, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  // Claimed, so Claude Code shows it by another name: nod goes by the socket it knows.
  todos.claimSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
  todos.setSocket(C, '/socks/c')
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])
  // It says whom it was for, so the project's session that may hear it instead knows.
  const told = (text: string) =>
    `nod, project p1 Release: a notice\n\nnod tell from human for helper review:\n${text}`

  expect(await tellProject(ledger, p.id, 'Look at the logs', 'human', send, 'review')).toBe(true)
  expect(where()).toEqual([['/socks/c', C, told('Look at the logs')]])

  // Off, it waits for the helper, though the project's session takes messages.
  todos.setSocket(C, null)
  expect(await tellProject(ledger, p.id, 'And the metrics', 'human', send, 'review')).toBe(false)
  expect(where()).toEqual([])
  const recorded = localTime(new Date(todos.session(C)?.createdAt ?? ''))
  const opens = "'review' --role helper --project p1"
  expect(notSentLine(todos, p.id, 'review')).toBe(
    `not sent yet: review's session is ${C} (recorded ${recorded}), which takes no messages now; it goes once review has a session taking messages: nod open ${opens} opens that one again, or nod session claim ${opens}, run in the terminal meant for review, makes the conversation there review's session`,
  )
  await onInbox(ledger, { session_id: C, hook_event_name: 'SessionStart' }, '/socks/c', send)
  expect(where()).toEqual([['/socks/c', C, told('And the metrics')]])

  // A name that went to another project's helper since leaves what waits to the project's session.
  todos.setSocket(C, null)
  expect(await tellProject(ledger, p.id, 'Still there?', 'human', send, 'review')).toBe(false)
  todos.claimSession({ role: 'helper', name: 'review', project: q.id }, C, '/work/two')
  todos.setSocket(C, '/socks/c')
  await sendNotices(ledger, send)
  expect(where()).toEqual([['/socks/a', A, told('Still there?')]])
  expect(notSentLine(todos, p.id, 'review')).toStartWith(`not sent yet: p1's session is ${A} (`)

  // A helper the project lacks keeps nothing.
  await expect(tellProject(ledger, p.id, 'x', 'human', send, 'review')).rejects.toThrow(
    'p1 has no helper named review; nod open review --role helper --project p1 opens one',
  )
  await expect(tellProject(ledger, p.id, 'x', 'human', send, 'nobody')).rejects.toThrow(
    'p1 has no helper named nobody',
  )
  expect(ledger.unsentNotices()).toEqual([])
})

test("nod tell <orchestrator> sends into the latest session of the name, an orchestrator's or its helper's, keeps what comes while it is off for its next session, and says how to answer each seat that told", async () => {
  const { ledger, todos, p, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/north')
  todos.setSocket(A, '/socks/a')
  todos.addSession(p.id, B, '/work/release')
  todos.setSocket(B, '/socks/b')
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])
  const fromP1 = { key: 'p1', tells: 'p1' }
  const fromNorth = { key: 'north', tells: "'north'" }

  // The project's session to the orchestrator: words for no project, and how to answer them.
  expect(await tellProject(ledger, null, 'Done', 'claude:bbbb2222', send, 'north', fromP1)).toBe(
    true,
  )
  expect(where()).toEqual([
    ['/socks/a', A, 'nod: a notice\n\nnod tell from p1 (reply: nod tell p1 <message...>):\nDone'],
  ])
  // And back, into the project's session, as nod tell p<n> goes.
  expect(await tellProject(ledger, p.id, 'Ship it', 'claude:aaaa1111', send, null, fromNorth)).toBe(
    true,
  )
  expect(where()).toEqual([
    [
      '/socks/b',
      B,
      "nod, project p1 Release: a notice\n\nnod tell from north (reply: nod tell 'north' <message...>):\nShip it",
    ],
  ])
  expect(ledger.tellsSince('').map((n) => [n.toldBy, n.projectId, n.helper])).toEqual([
    ['p1', null, 'north'],
    ['north', p.id, null],
  ])

  // Off, it waits for the name, and its next session hears it as it starts (nod open, a claim).
  todos.setSocket(A, null)
  expect(await tellProject(ledger, null, 'Later', 'human', send, 'north')).toBe(false)
  expect(where()).toEqual([])
  const recorded = localTime(new Date(todos.session(A)?.createdAt ?? ''))
  expect(notSentLine(todos, null, 'north')).toBe(
    `not sent yet: north's session is ${A} (recorded ${recorded}), which takes no messages now; it goes once north has a session taking messages: nod open 'north' --role orchestrator opens that one again, or nod session claim 'north' --role orchestrator, run in the terminal meant for north, makes the conversation there north's session`,
  )
  todos.addSession({ role: 'orchestrator', name: 'north' }, C, '/work/north')
  await onInbox(ledger, { session_id: C, hook_event_name: 'SessionStart' }, '/socks/c', send)
  expect(where()).toEqual([['/socks/c', C, 'nod: a notice\n\nnod tell from human:\nLater']])

  // An orchestrator's helper, by its name, the same way.
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'north' }, D, '/work/notes')
  todos.setSocket(D, '/socks/d')
  expect(await tellProject(ledger, null, 'Sort them', 'human', send, 'notes')).toBe(true)
  expect(where()).toEqual([['/socks/d', D, 'nod: a notice\n\nnod tell from human:\nSort them']])
  expect(ledger.unsentNotices()).toEqual([])
})

test('two seats that told each other TELL_LIMIT times within its time are refused the next, either way, and nothing is kept', async () => {
  const { ledger, todos, p, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/north')
  todos.setSocket(A, '/socks/a')
  todos.addSession(p.id, B, '/work/release')
  todos.setSocket(B, '/socks/b')
  const fromP1 = { key: 'p1', tells: 'p1' }
  const fromNorth = { key: 'north', tells: "'north'" }
  for (let i = 0; i < TELL_LIMIT.count; i++) {
    if (i % 2 === 0) await tellProject(ledger, null, `${i}`, 'claude', send, 'north', fromP1)
    else await tellProject(ledger, p.id, `${i}`, 'claude', send, null, fromNorth)
  }
  expect(sent).toHaveLength(TELL_LIMIT.count)
  await expect(tellProject(ledger, null, 'again', 'claude', send, 'north', fromP1)).rejects.toThrow(
    `p1 and north told each other ${TELL_LIMIT.count} times in the last 10 minutes`,
  )
  await expect(tellProject(ledger, p.id, 'again', 'claude', send, null, fromNorth)).rejects.toThrow(
    `north and p1 told each other ${TELL_LIMIT.count} times in the last 10 minutes`,
  )
  expect(sent).toHaveLength(TELL_LIMIT.count)
  expect(ledger.tellsSince('')).toHaveLength(TELL_LIMIT.count)
  // Another pair, and a shell, are not held to it.
  expect(await tellProject(ledger, p.id, 'mine', 'human', send)).toBe(true)
  const fromP2 = { key: 'p2', tells: 'p2' }
  expect(await tellProject(ledger, null, 'p2 here', 'claude', send, 'north', fromP2)).toBe(true)
})

inboxTest(
  "a project's session and an orchestrator tell each other by nod tell, each answering by the line it heard; what the closed orchestrator missed comes as it starts again; and nod refuses the tell past the limit",
  async () => {
    const { home, ledger, todos, p } = setup()
    const dir = tmp.make('nod-inbox-sock-', socketsParent())
    const [northSocket, releaseSocket] = [join(dir, 'n'), join(dir, 'r')]
    todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/north')
    todos.addSession(p.id, B, '/work/release')
    todos.setProject(p.id, { orchestrator: 'north' }, 'human')
    const {
      CLAUDECODE: _,
      CLAUDE_CODE_SESSION_ID: __,
      NOD_TASK: ___,
      NOD_ACTOR: ____,
      CLAUDE_CODE_MESSAGING_SOCKET: _____,
      ...shell
    } = process.env
    // Not spawnSync: the socket servers answer in this process meanwhile.
    const run = async (args: string[], env: Record<string, string>, input?: string) => {
      const proc = Bun.spawn(['bun', cli, ...args], {
        env: { ...shell, NOD_HOME: home, ...env },
        stdin: input === undefined ? 'ignore' : new Blob([input]),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, out, err }
    }
    const inSession = (session: string, socket: string) => ({
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: session,
      CLAUDE_CODE_MESSAGING_SOCKET: socket,
    })
    // The orchestrator's session running now: A, then C, nod open's next of the name.
    let northKey = A
    const north = (...args: string[]) => run(args, inSession(northKey, northSocket))
    const release = (...args: string[]) => run(args, inSession(B, releaseSocket))
    const content = (line: unknown) => (line as Said).message.content
    // What the SessionStart and SessionEnd hooks nod open gives a session run.
    const hook = (session: string, event: string, socket: string) =>
      run(
        ['hook', 'inbox'],
        { CLAUDE_CODE_MESSAGING_SOCKET: socket },
        JSON.stringify({ session_id: session, hook_event_name: event }),
      )
    const [n, r] = await Promise.all([inboxServer(northSocket), inboxServer(releaseSocket)])
    try {
      // The orchestrator says its socket as it starts; the project's session, at its nod command.
      expect(await hook(A, 'SessionStart', northSocket)).toMatchObject({ code: 0, out: '' })
      expect(await release('tell', 'north', 'Release is out')).toMatchObject({
        code: 0,
        out: 'sent\n',
        err: '',
      })
      await n.received(1)
      expect(n.lines).toMatchObject([{ type: 'user', session_id: A }])
      expect(content(n.lines[0])).toBe(
        'nod: a notice\n\nnod tell from p1 (reply: nod tell p1 <message...>):\nRelease is out',
      )
      // The orchestrator answers by the nod tell that line names.
      expect(await north('tell', 'p1', 'Tag', 'it')).toMatchObject({ code: 0, out: 'sent\n' })
      await r.received(1)
      expect(r.lines).toMatchObject([{ type: 'user', session_id: B }])
      expect(content(r.lines[0])).toBe(
        "nod, project p1 Release: a notice\n\nnod tell from north (reply: nod tell 'north' <message...>):\nTag it",
      )

      // Closed (its SessionEnd hook), the orchestrator misses nothing: its next session hears it.
      expect(await hook(A, 'SessionEnd', northSocket)).toMatchObject({ code: 0, out: '' })
      const kept = await release('tell', 'north', 'Tagged')
      expect(kept).toMatchObject({ code: 0, err: '' })
      expect(kept.out).toStartWith(`not sent yet: north's session is ${A} (`)
      expect(kept.out).toContain("nod open 'north' --role orchestrator opens that one again")
      todos.addSession({ role: 'orchestrator', name: 'north' }, C, '/work/north')
      northKey = C
      expect(await hook(C, 'SessionStart', northSocket)).toMatchObject({ code: 0, out: '' })
      await n.received(2)
      expect(n.lines[1]).toMatchObject({ session_id: C })
      expect(content(n.lines[1])).toBe(
        'nod: a notice\n\nnod tell from p1 (reply: nod tell p1 <message...>):\nTagged',
      )
      expect(ledger.unsentNotices()).toEqual([])

      // Three went between the two; the tenth goes, the eleventh is refused and kept nowhere.
      for (let i = 3; i < TELL_LIMIT.count; i++) {
        const told = i % 2 === 0 ? north('tell', 'p1', `${i}`) : release('tell', 'north', `${i}`)
        expect(await told).toMatchObject({ code: 0, out: 'sent\n' })
      }
      const refused = await north('tell', 'p1', 'once more')
      expect(refused.code).not.toBe(0)
      expect(refused.err).toContain(
        `north and p1 told each other ${TELL_LIMIT.count} times in the last 10 minutes, as many as nod lets two sessions, so nothing was sent or kept`,
      )
      expect(ledger.tellsSince('')).toHaveLength(TELL_LIMIT.count)
      // A shell is held to none.
      const person = await run(['tell', 'p1', 'From me'], { NOD_ACTOR: 'human' })
      expect(person).toMatchObject({ code: 0, out: 'sent\n' })
      // nod answers none itself: each read only what was told it, the person's words too.
      await Promise.all([n.received(6), r.received(5)])
      expect([n.lines.length, r.lines.length]).toEqual([6, 5])
      expect(content(r.lines[4])).toBe(
        'nod, project p1 Release: a notice\n\nnod tell from human:\nFrom me',
      )
    } finally {
      await Promise.all([n.close(), r.close()])
    }
  },
  30_000,
)

test('tellsRefusal counts the tells between two seats, either way, within TELL_LIMIT.ms, and says when the next may go', () => {
  const now = Date.parse('2026-12-18T12:00:00Z')
  const at = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString()
  const tells = (n: number, from: string, to: string, minutesAgo: number) =>
    Array.from({ length: n }, () => ({ from, to, at: at(minutesAgo) }))
  expect(TELL_LIMIT).toEqual({ count: 10, ms: 600_000 })
  expect(tellsRefusal([], 'p1', 'north', now)).toBeNull()
  expect(tellsRefusal(tells(9, 'p1', 'north', 1), 'p1', 'north', now)).toBeNull()
  // Either way counts.
  const both = [...tells(5, 'p1', 'north', 9), ...tells(5, 'north', 'p1', 1)]
  expect(tellsRefusal(both, 'p1', 'north', now)).toBe(
    'p1 and north told each other 10 times in the last 10 minutes, as many as nod lets two sessions, so nothing was sent or kept: tell only what there is to say, ask or report, never just that it was received or read; what cannot wait goes to the person. nod tell between the two goes again in 1 minute',
  )
  expect(tellsRefusal(both, 'north', 'p1', now)).toStartWith('north and p1 told each other 10')
  // The next goes once the oldest of those that fill the count is out of the time.
  const spread = [...tells(1, 'p1', 'north', 9), ...tells(10, 'north', 'p1', 3)]
  const refused = tellsRefusal(spread, 'p1', 'north', now)
  expect(refused).toContain('told each other 11 times in the last 10 minutes')
  expect(refused).toEndWith('goes again in 7 minutes')
  // Another pair, a third seat, and what is out of the time do not count.
  const others = [
    ...tells(9, 'p1', 'north', 1),
    ...tells(5, 'p2', 'north', 1),
    ...tells(5, 'p1', 'south', 1),
    ...tells(5, 'north', 'p1', 10),
    ...tells(5, 'north', 'p1', 11),
  ]
  expect(tellsRefusal(others, 'p1', 'north', now)).toBeNull()
  // A name that would break a terminal shows clean.
  expect(tellsRefusal(tells(10, 'ev\x1bil', 'p1', 0), 'ev\x1bil', 'p1', now)).toStartWith(
    'ev il and p1',
  )
})

inboxTest(
  "a conversation the project's terminal runs since nod open's (a /clear, a claude of its own) hears what waited once it claims the project, and what is told after",
  async () => {
    const { home, ledger, todos, p } = setup()
    const socket = join(tmp.make('nod-inbox-sock-', socketsParent()), 's')
    // nod open opened A, which ended; the terminal runs B now, which nod does not know.
    todos.addSession(p.id, A, '/work/one')
    const {
      CLAUDECODE: _,
      CLAUDE_CODE_SESSION_ID: __,
      NOD_TASK: ___,
      NOD_ACTOR: ____,
      CLAUDE_CODE_MESSAGING_SOCKET: _____,
      ...shell
    } = process.env
    const env = { ...shell, NOD_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'account') }
    // Not spawnSync: the socket server answers in this process meanwhile.
    const nod = async (session: string | null, ...args: string[]) => {
      const inSession = {
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: `${session}`,
        CLAUDE_CODE_MESSAGING_SOCKET: socket,
      }
      const proc = Bun.spawn(['bun', cli, ...args], {
        env: { ...env, ...(session === null ? { NOD_ACTOR: 'human' } : inSession) },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, out, err }
    }
    const kept = await nod(null, 'tell', 'p1', 'Look at the logs')
    expect(kept).toMatchObject({ code: 0, err: '' })
    expect(kept.out).toContain(`not sent yet: p1's session is ${A} (`)
    expect(kept.out).toContain('nod session claim p1')
    // B's nod commands before it claims change nothing: it is no session of nod's.
    expect(await nod(B, 'project')).toMatchObject({ code: 0, err: '' })
    expect(todos.session(B)).toBeNull()
    expect(ledger.unsentNotices()).toHaveLength(1)

    const server = await inboxServer(socket)
    try {
      const claimed = await nod(B, 'session', 'claim', 'p1')
      expect(claimed).toMatchObject({ code: 0, err: expect.stringContaining('no transcript') })
      await server.received(1)
      expect(server.lines).toMatchObject([
        {
          type: 'user',
          session_id: B,
          message: {
            content: 'nod, project p1 Release: a notice\n\nnod tell from human:\nLook at the logs',
          },
        },
      ])
      expect(ledger.unsentNotices()).toEqual([])
      expect(await nod(null, 'tell', 'p1', 'And the metrics')).toMatchObject({
        code: 0,
        out: 'sent\n',
      })
      await server.received(2)
      expect(server.lines[1]).toMatchObject({ session_id: B })
    } finally {
      await server.close()
    }
  },
  15_000,
)

test('nod tell p<n> from an orchestrator is refused for a project another has, and leaves nothing to send', async () => {
  const { home, ledger, todos, p } = setup()
  const { NOD_TASK: _, NOD_ACTOR: __, CLAUDE_CODE_MESSAGING_SOCKET: ___, ...env } = process.env
  const tell = (session: string) => {
    const proc = Bun.spawnSync(['bun', cli, 'tell', `p${p.id}`, 'Hello'], {
      env: { ...env, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session },
    })
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
  }
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  todos.setProject(p.id, { orchestrator: 'north' }, 'human')

  const refused = tell(B)
  expect(refused.code).not.toBe(0)
  expect(refused.err).toContain("p1 Release is the orchestrator north's")
  expect(ledger.unsentNotices()).toEqual([])

  expect(tell(A)).toMatchObject({ code: 0, out: expect.stringContaining('not sent yet') })
  // From a seat nod tell reaches, the words say how to answer it.
  expect(ledger.unsentNotices().map((n) => n.note)).toEqual([
    "nod tell from north (reply: nod tell 'north' <message...>):\nHello",
  ])
}, 15_000)

test('nod open sessions report their inbox through nod hook inbox, and nod tell p<n> keeps what no session takes', async () => {
  const { home, ledger, todos, p } = setup()
  todos.addSession(p.id, A, '/work/one')
  // The test's time zone, which bun test sets to UTC, as nod's line shows a local time.
  const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone
  const env = { ...process.env, NOD_HOME: home, NOD_ACTOR: 'human', TZ }
  const run = async (input: string, nodHome = home): Promise<string> => {
    const proc = Bun.spawn(['bun', cli, 'hook', 'inbox'], {
      env: { ...env, NOD_HOME: nodHome, CLAUDE_CODE_MESSAGING_SOCKET: '/socks/none' },
      stdin: new Blob([input]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // Whatever goes wrong, the session starts and ends: 0, and only stderr says why.
    expect(await proc.exited).toBe(0)
    return new Response(proc.stdout).text()
  }
  const hook = (event: string): Promise<string> =>
    run(JSON.stringify({ session_id: A, hook_event_name: event, source: 'startup' }))
  // Nothing on stdout, which Claude Code would add to the session.
  expect(await hook('SessionStart')).toBe('')
  expect(todos.latestSession(p.id)?.socket).toBe('/socks/none')
  expect(await hook('SessionEnd')).toBe('')
  expect(todos.latestSession(p.id)?.socket).toBeNull()
  expect(await run('not json')).toBe('')
  // A ledger that cannot open: its home is a file.
  const file = join(tmp.make('nod-inbox-file-'), 'home')
  await Bun.write(file, '')
  const start = JSON.stringify({ session_id: A, hook_event_name: 'SessionStart' })
  expect(await run(start, file)).toBe('')

  const tell = Bun.spawn(['bun', cli, 'tell', 'p1', 'Hello', 'there'], { env, stdout: 'pipe' })
  expect(await tell.exited).toBe(0)
  expect(await new Response(tell.stdout).text()).toBe(`${notSentLine(todos, p.id)}\n`)
  expect(notSentLine(todos, p.id)).toContain(`p1's session is ${A} (`)
  expect(ledger.unsentNotices().map((n) => n.note)).toEqual(['nod tell from human:\nHello there'])
}, 15_000)

inboxTest(
  'a session that claims a role hears at once what waited for it, on the socket nod already knew',
  async () => {
    const { home, ledger, todos, p } = setup()
    const socket = join(tmp.make('nod-inbox-sock-', socketsParent()), 's')
    todos.addSession({ role: 'orchestrator', name: 'south' }, A, '/work/one')
    todos.addSession(p.id, B, '/work/two')
    todos.setSocket(B, socket)
    // What south added in no project waits, closed, for the latest of its name.
    ledger.succeed(todos.delegateNew({ ...brief('Waited'), rootSession: A }, null, 'human'))
    const server = await inboxServer(socket)
    try {
      const { NOD_TASK: _, NOD_ACTOR: __, ...env } = process.env
      const claim = Bun.spawn(['bun', cli, 'session', 'claim', 'south', '--role', 'orchestrator'], {
        env: {
          ...env,
          NOD_HOME: home,
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: B,
          CLAUDE_CODE_MESSAGING_SOCKET: socket,
        },
        stdout: 'ignore',
        stderr: 'ignore',
      })
      expect(await claim.exited).toBe(0)
      await server.received(1)
      expect(server.lines).toMatchObject([{ type: 'user', session_id: B }])
      expect(ledger.unsentNotices()).toEqual([])
    } finally {
      await server.close()
    }
  },
)

inboxTest(
  "notify writes one line into the session's socket, a user message to its id, as Claude Code reads it; with no socket there it waits, and the end it tells of stands",
  async () => {
    const { home, ledger, todos, p, task, turn } = setup()
    const socket = join(tmp.make('nod-inbox-sock-', socketsParent()), 's')
    todos.addSession(p.id, A, '/work/one')
    todos.setSocket(A, socket)
    const id = task('Ship it')
    turn(id, 'succeeded', 'Shipped')
    ledger.succeed(id)
    const ref = { id, brief: 'Ship it', issue: null }

    // The session ended without saying so: its socket file is gone.
    await notify(home, { event: 'succeeded', task: ref, summary: 'Shipped' })
    expect(ledger.get(id).status).toBe('succeeded')
    expect(ledger.unsentNotices()).toHaveLength(1)
    expect(todos.latestSession(p.id)?.socket).toBeNull()

    const server = await inboxServer(socket)
    try {
      await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, socket)
      await server.received(1)
      expect(server.lines).toEqual([
        {
          type: 'user',
          session_id: A,
          message: {
            role: 'user',
            content:
              'nod, project p1 Release: a notice\n\ntask n1 t1 succeeded, attempt 1: Shipped\nnext: nod show n1, then send its result out',
          },
        },
      ])
      expect(ledger.unsentNotices()).toEqual([])
      // The next end goes as notify runs, and nothing sent goes again.
      const broke = task('Break it')
      ledger.error(broke, 'it broke')
      await notify(home, { event: 'error', task: { ...ref, id: broke }, error: 'it broke' })
      await server.received(2)
      expect(server.lines).toHaveLength(2)
      expect(server.lines[1]).toMatchObject({
        session_id: A,
        message: { content: expect.stringContaining('task n2 t2 error: it broke') },
      })
    } finally {
      await server.close()
    }
  },
)

inboxTest(
  "a nod command in a project session its hooks never told nod of writes the socket Claude Code exported to it, and what waited goes there; another session's command changes nothing",
  async () => {
    const { home, ledger, todos, p, task, turn } = setup()
    const socket = join(tmp.make('nod-inbox-cmd-', socketsParent()), 's')
    todos.addSession(p.id, A, '/work/one')
    const id = task('Ship it')
    turn(id, 'succeeded', 'Shipped')
    ledger.succeed(id)
    const {
      CLAUDECODE: _,
      CLAUDE_CODE_SESSION_ID: __,
      CLAUDE_CODE_MESSAGING_SOCKET: ___,
      NOD_TASK: ____,
      NOD_ACTOR: _____,
      ...shell
    } = process.env
    // `nod project`, as a Claude session runs it from its Bash.
    const nod = async (session: string, inbox?: string) => {
      const proc = Bun.spawn(['bun', cli, 'project'], {
        env: {
          ...shell,
          NOD_HOME: home,
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: session,
          ...(inbox === undefined ? {} : { CLAUDE_CODE_MESSAGING_SOCKET: inbox }),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, out, err }
    }

    const server = await inboxServer(socket)
    try {
      expect(await nod(C, socket)).toEqual({ code: 0, out: expect.any(String), err: '' })
      expect(todos.latestSession(p.id)?.socket).toBeNull()
      expect(ledger.unsentNotices()).toHaveLength(1)

      expect(await nod(A, socket)).toEqual({
        code: 0,
        out: expect.stringContaining('Release'),
        err: '',
      })
      expect(todos.latestSession(p.id)?.socket).toBe(socket)
      await server.received(1)
      expect(server.lines).toEqual([
        {
          type: 'user',
          session_id: A,
          message: {
            role: 'user',
            content:
              'nod, project p1 Release: a notice\n\ntask n1 t1 succeeded, attempt 1: Shipped\nnext: nod show n1, then send its result out',
          },
        },
      ])
      expect(ledger.unsentNotices()).toEqual([])
    } finally {
      await server.close()
    }

    // A newer session of the project with no socket says on stderr that it hears nothing.
    todos.addSession(p.id, B, '/work/two')
    const deaf = await nod(B)
    expect(deaf.code).toBe(0)
    expect(deaf.err).toBe(
      'nod: this session of p1 hears nothing from nod: Claude Code gave it no inbox socket (CLAUDE_CODE_MESSAGING_SOCKET); nod open p1 opens it again\n',
    )
  },
  15_000,
)

test("a Claude session that sets a project's work going hears, once per project and command, that the project's latest session cannot hear it either; a shell, that latest session and one that hears hear nothing of it; anyone hears that no session hears of work in no project no orchestrator added", async () => {
  const { home, ledger, todos, p, q, task, send } = setup()
  // What C, a session nod open did not open, added; task() adds as another session did.
  const ofC = (text: string, project: number | null): number =>
    todos.delegateNew({ ...brief(text), rootSession: C }, project, 'human')
  const mine = ofC('Mine', p.id)
  const theirs = task('Theirs')
  const loose = ofC('In no project', null)
  const health = ofC('Health work', q.id)
  // `known`: to a session nod knows, which would leave its own place by a claim.
  const deaf = (project: string, why: string, mine = ' --mine', it = 'it again', known = false) =>
    `nod: ${project}'s session hears nothing from nod (${why}), so the decisions and ends of this work wait unheard until nod open ${project} opens ${it}${known ? '' : `, or, only if the person says this conversation is ${project}'s, nod session claim ${project} here makes it ${project}'s session`}; meanwhile nod${mine} and nod ls${mine} here show them`

  // No session of p1 yet: one line for its two tasks; --mine would leave out another's task.
  const never = 'nod open never opened one'
  expect(unheardWork(ledger, C, [mine, mine])).toEqual([deaf('p1', never, undefined, 'one')])
  expect(unheardWork(ledger, C, [mine, theirs])).toEqual([deaf('p1', never, '', 'one')])
  expect(unheardWork(ledger, null, [mine, health])).toEqual([])

  // Work in no project no orchestrator added: one line for all of it, to a shell too. An
  // orchestrator's own is heard by it, so nothing is said of it, wherever it is set going.
  const unheard = (ids: string) =>
    `nod: no session hears of the decisions and ends of ${ids}, in no project and handed over by no orchestrator or helper of one; nod, nod ls and the web screen show them`
  const shells = task('From a shell', null)
  expect(unheardWork(ledger, C, [loose])).toEqual([unheard(`n${loose}`)])
  expect(unheardWork(ledger, null, [loose, mine, shells, loose])).toEqual([
    unheard(`n${loose}, n${shells}`),
  ])
  todos.addSession({ role: 'orchestrator', name: 'north' }, D, '/work/four')
  const ofNorth = todos.delegateNew({ ...brief('Of north'), rootSession: D }, null, 'human')
  for (const by of [D, C, null]) expect(unheardWork(ledger, by, [ofNorth])).toEqual([])

  // A session nod knows hears of no claim: an orchestrator, a relay, another project's session.
  const known = deaf('p1', never, '', 'one', true)
  expect(unheardWork(ledger, D, [theirs])).toEqual([known])
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-relay', '/work/five')
  expect(unheardWork(ledger, 'key-relay', [theirs])).toEqual([known])
  todos.addSession(todos.addProject({ title: 'Other', outcome: null }, 'human').id, 'key-o', '/w')
  expect(unheardWork(ledger, 'key-o', [theirs])).toEqual([known])
  expect(unheardWork(ledger, null, [theirs])).toEqual([])

  // p1's session ended (no socket), ended without its hook (socket file gone), and runs.
  todos.addSession(p.id, A, '/work/one')
  expect(unheardWork(ledger, C, [mine, loose, health])).toEqual([
    unheard(`n${loose}`),
    deaf('p1', 'it takes no messages now'),
    deaf('p2', never, undefined, 'one'),
  ])
  const socket = join(home, 'a.sock')
  todos.setSocket(A, socket)
  expect(unheardWork(ledger, C, [mine])).toEqual([deaf('p1', 'its inbox socket is gone')])
  writeFileSync(socket, '')
  expect(unheardWork(ledger, C, [mine, theirs])).toEqual([])
  // Once per command: a project told of already is not told of again.
  const once = new Set<number>()
  expect(unheardWork(ledger, C, [health], once)).toHaveLength(1)
  expect(unheardWork(ledger, C, [health, mine], once)).toEqual([])

  // /clear in p1's session, one with no hooks: its new ID C brings A's socket, and onCommand,
  // which runs first, takes it from A and tells of p1, so the command tells of p1 no more.
  const cleared = new Set<number>()
  expect(await onCommand(ledger, C, socket, send, cleared)).toStartWith(
    "nod: p1's session took messages at this session's inbox socket",
  )
  expect(unheardWork(ledger, C, [mine], cleared)).toEqual([])
  // C added that work, so it keeps the socket as the session that added it, and hears it itself.
  expect(todos.rootSocket(C)).toBe(socket)
  expect(unheardWork(ledger, C, [mine])).toEqual([
    `nod: p1's session hears nothing from nod (it takes no messages now), so this session, which added this work, hears its decisions and ends until nod open p1 opens it again, or, only if the person says this conversation is p1's, nod session claim p1 here makes it p1's session`,
  ])

  // The latest session itself hears nothing here, as onCommand speaks for it; an older one of the
  // project does, and has all the project's tasks as its own.
  todos.addSession(p.id, B, '/work/two')
  expect(unheardWork(ledger, B, [mine])).toEqual([])
  expect(unheardWork(ledger, A, [theirs])).toEqual([
    deaf('p1', 'it takes no messages now', undefined, undefined, true),
  ])
  // In a command, onCommand tells that older session of p1 first, and that is all it hears of p1.
  const older = new Set<number>()
  expect(await onCommand(ledger, A, undefined, send, older)).toStartWith(
    'nod: this session of p1 hears nothing from nod',
  )
  expect(unheardWork(ledger, A, [theirs], older)).toEqual([])
})

test("a Claude session that sets going the work it added, for a project whose session takes no messages, hears that it hears that work's decisions and ends itself while it said a socket, and that they wait unheard once it has none; another session hears nothing of it", () => {
  const { home, ledger, todos, p, task } = setup()
  todos.addSession(p.id, A, '/work/one')
  const mine = todos.delegateNew({ ...brief('Mine'), rootSession: C }, p.id, 'human')
  const claim =
    ", or, only if the person says this conversation is p1's, nod session claim p1 here makes it p1's session"
  const waits = (also = ' --mine') =>
    `nod: p1's session hears nothing from nod (it takes no messages now), so the decisions and ends of this work wait unheard until nod open p1 opens it again${claim}; meanwhile nod${also} and nod ls${also} here show them`
  const hears = `nod: p1's session hears nothing from nod (it takes no messages now), so this session, which added this work, hears its decisions and ends until nod open p1 opens it again${claim}`

  // C never said where it takes messages.
  expect(unheardWork(ledger, C, [mine])).toEqual([waits()])
  const socket = join(home, 'c.sock')
  writeFileSync(socket, '')
  todos.addRootSocket(C, socket)
  expect(unheardWork(ledger, C, [mine])).toEqual([hears])
  // Another session, or a shell, that sets C's work going hears nothing: C hears it.
  expect(unheardWork(ledger, D, [mine])).toEqual([])
  expect(unheardWork(ledger, null, [mine])).toEqual([])
  // Beside work nobody hears, the line says what waits.
  expect(unheardWork(ledger, C, [mine, task('Theirs')])).toEqual([waits('')])
  // Its socket file is gone: it hears nothing either.
  rmSync(socket)
  expect(unheardWork(ledger, C, [mine])).toEqual([waits()])
  // A session nod knows has its socket in its row, not here.
  todos.addRootSocket(A, socket)
  expect(todos.rootSocket(A)).toBeUndefined()
})

inboxTest(
  "nod add from a Claude session nod open did not open, for a project whose session takes no messages, says that session hears the work, and the work's decision and end go to its inbox socket; with neither, nod and nod --mine there show the decision",
  async () => {
    const { home, ledger, todos, p, turn } = setup()
    todos.addSession(p.id, A, '/work/one')
    const socket = join(tmp.make('nod-inbox-add-', socketsParent()), 's')
    const {
      CLAUDECODE: _,
      CLAUDE_CODE_SESSION_ID: __,
      CLAUDE_CODE_MESSAGING_SOCKET: ___,
      NOD_TASK: ____,
      NOD_ACTOR: _____,
      ...shell
    } = process.env
    const nod = (...args: string[]) => {
      const env = { ...shell, NOD_HOME: home, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: C }
      const r = Bun.spawnSync(['bun', cli, ...args], {
        env: { ...env, CLAUDE_CODE_MESSAGING_SOCKET: socket },
      })
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    // It waits on a task that never starts here, so no worker runs.
    const never = ledger.add(brief('never starts'))
    const server = await inboxServer(socket)
    try {
      const added = nod('add', 'Ship it', '--project', 'p1', '--after', `n${never}`)
      expect(added.code).toBe(0)
      expect(added.err).toContain(
        "\nnod: p1's session hears nothing from nod (it takes no messages now), so this session, which added this work, hears its decisions and ends until nod open p1 opens it again, or, only if the person says this conversation is p1's, nod session claim p1 here makes it p1's session\n",
      )
      expect(added.err).not.toContain('unheard')
      const id = Number(added.out.trim())
      expect(todos.rootSocket(C)).toBe(socket)
      const d = ledger.ask(id, turn(id, 'needs_decision', 'which'), 'question', 'Which way?')
      await sendNotices(ledger)
      await server.received(1)
      turn(id, 'succeeded', 'Shipped')
      ledger.succeed(id)
      await sendNotices(ledger)
      await server.received(2)
      expect(server.lines).toEqual([
        {
          type: 'user',
          session_id: C,
          message: { role: 'user', content: expect.stringContaining(`decision d${d} question`) },
        },
        {
          type: 'user',
          session_id: C,
          message: { role: 'user', content: expect.stringContaining(`task n${id} t1 succeeded`) },
        },
      ])
      expect(ledger.unsentNotices()).toEqual([])
    } finally {
      await server.close()
    }

    // C ended (its socket is gone): a decision on its work waits, and nod and nod --mine show it.
    const later = Number(nod('add', 'Later', '--project', 'p1', '--after', `n${never}`).out.trim())
    const d = ledger.ask(later, turn(later, 'needs_decision', 'which'), 'question', 'Still?')
    await sendNotices(ledger)
    expect(ledger.unsentNotices().map((n) => n.decisionId)).toEqual([d])
    for (const args of [[], ['--mine']]) {
      const shown = nod(...args)
      expect(shown.code).toBe(0)
      expect(shown.out).toContain(`d${d}`)
    }
  },
  30_000,
)

test('nod add, tell and an answer run in a Claude session say on stderr that no session of the project hears the work; in a shell, or once the project session runs, they say nothing', () => {
  const { home, ledger, todos, p, task } = setup()
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    CLAUDE_CODE_MESSAGING_SOCKET: ___,
    NOD_TASK: ____,
    NOD_ACTOR: _____,
    ...shell
  } = process.env
  const nod = (session: string | null, ...args: string[]): string => {
    const claude = session === null ? {} : { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }
    const r = Bun.spawnSync(['bun', cli, ...args], { env: { ...shell, NOD_HOME: home, ...claude } })
    return r.stderr.toString()
  }
  // Each waits on a task that never starts here, so no worker runs, and tell and the answer stop
  // once the warning is out: the task has not started.
  const never = ledger.add(brief('never starts'))
  const added = nod(C, 'add', 'Ship it', '--project', 'p1', '--after', `n${never}`)
  const id = ledger.list().find((t) => t.brief === 'Ship it')?.id ?? 0
  const ask = (taskId: number, question: string, reason: 'question' | 'land' = 'question') => {
    const attemptId = ledger.startAttempt({
      taskId,
      kind: 'start',
      decisionId: null,
      sessionId: 's',
      prompt: 'p',
    })
    return ledger.ask(taskId, attemptId, reason, question)
  }
  const d = ask(id, 'Which way?')
  // An answer that only closes a decision left open on a task that succeeded sets nothing going.
  const done = task('Done already')
  const stale = ask(done, 'Still?')
  ledger.succeed(done)
  // No to landing again only stops landing it.
  const landing = ask(task('Land it'), 'Try landing again?', 'land')
  const line =
    "nod: p1's session hears nothing from nod (nod open never opened one), so the decisions and ends of this work wait unheard until nod open p1 opens one, or, only if the person says this conversation is p1's, nod session claim p1 here makes it p1's session; meanwhile nod --mine and nod ls --mine here show them\n"
  expect(added).toContain(line)
  expect(nod(C, 'tell', `n${id}`, 'and the docs')).toContain(line)
  expect(nod(B, 'tell', `n${id}`, 'and the docs')).toContain(line.replaceAll(' --mine', ''))
  expect(nod(C, `d${d}`, 'left')).toContain(line)
  expect(nod(C, `d${stale}`, 'never mind')).not.toContain('hears nothing')
  expect(nod(C, `d${landing}`, 'no')).not.toContain('hears nothing')
  expect(ledger.decision(landing).answer).toBe('no')
  // A restart that finds no terminal to start again sets nothing going either.
  expect(nod(C, 'restart', `n${id}`)).not.toContain('hears nothing')
  expect(nod(null, 'tell', `n${id}`, 'and the docs')).not.toContain('hears nothing')

  todos.addSession(p.id, A, '/work/one')
  const socket = join(home, 'a.sock')
  todos.setSocket(A, socket)
  writeFileSync(socket, '')
  expect(nod(C, 'tell', `n${id}`, 'and the docs')).not.toContain('hears nothing')
}, 30_000)

test('with two orchestrators running, work in no project a shell adds goes to neither, and nod add says so; what one of them adds goes to it alone', async () => {
  const { home, ledger, todos, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/one')
  todos.addSession({ role: 'orchestrator', name: 'south' }, B, '/work/two')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    CLAUDE_CODE_MESSAGING_SOCKET: ___,
    NOD_TASK: ____,
    NOD_ACTOR: _____,
    ...shell
  } = process.env
  // Each comes after a task that never starts here, so no worker runs.
  const never = ledger.add(brief('never starts'))
  const add = (session: string | null, text: string) => {
    const claude = session === null ? {} : { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }
    const r = Bun.spawnSync(['bun', cli, 'add', text, '--after', `n${never}`], {
      env: { ...shell, NOD_HOME: home, ...claude },
    })
    expect(r.exitCode).toBe(0)
    return { id: Number(r.stdout.toString().trim()), err: r.stderr.toString() }
  }
  const fromShell = add(null, 'From a shell')
  expect(fromShell.err).toBe(
    `nod: no session hears of the decisions and ends of n${fromShell.id}, in no project and handed over by no orchestrator or helper of one; nod, nod ls and the web screen show them\n`,
  )
  const fromNorth = add(A, 'From north')
  expect(fromNorth.err).not.toContain('no session hears')

  // Both run as the work ends.
  todos.setSocket(A, '/socks/a')
  todos.setSocket(B, '/socks/b')
  ledger.succeed(fromShell.id)
  ledger.succeed(fromNorth.id)
  await sendNotices(ledger, send)
  expect(sent.map((s) => [s.socket, /task n\d+/.exec(s.message.content)?.[0]])).toEqual([
    ['/socks/a', `task n${fromNorth.id}`],
  ])
  expect(ledger.unsentNotices()).toEqual([])
}, 15_000)

// The decisions a person answered that wait to go to a project's session, as `answered` notices.
const answeredNotices = (ledger: Ledger): (number | null)[] =>
  ledger
    .unsentNotices()
    .filter((n) => n.event === 'answered')
    .map((n) => n.decisionId)

test("a decision a person answers or drops goes to the project's latest session as a line, wherever they did it but in that session itself", async () => {
  const { home, ledger, todos, p, task, turn, sent, send } = setup()
  todos.addSession(p.id, B, '/work/two')
  todos.addSession(p.id, A, '/work/one')
  // Never typed into: each decision only closes (a task that ended, landing), so no worker runs.
  const terminals = Tmux.of(home)
  // A decision left open on a task that succeeded.
  const open = (text: string): number => {
    const id = task(text)
    const d = ledger.ask(id, turn(id, 'needs_decision', 'asked'), 'question', `${text}?`)
    ledger.succeed(id)
    return d
  }
  const web = open('From the web')
  const older = open('From an older session')
  const shell = open('Dropped in a shell')
  const latest = open('From the latest session')
  const droppedThere = open('Dropped in the latest session')
  const long = open('Long')
  const landing = task('Land it')
  const land = ledger.ask(landing, turn(landing, 'succeeded', 'done'), 'land', 'Land again?')

  // The web UI answers as nod.server.ts does, naming no session; nod d<n> and nod drop name the
  // Claude session they run in (sessionFromEnv), or none in a shell.
  await answer(ledger, home, terminals, web, 'yes\r\nand tag it', 'human:ui')
  await answer(ledger, home, terminals, older, 'use main', 'claude:bbbb2222', B)
  await drop(ledger, home, terminals, shell, 'human', null)
  await answer(ledger, home, terminals, latest, 'no', 'claude:aaaa1111', A)
  await drop(ledger, home, terminals, droppedThere, 'claude:aaaa1111', A)
  // Cut at 200 characters, the last an emoji, which JavaScript keeps as two code units.
  await answer(
    ledger,
    home,
    terminals,
    long,
    `${'word '.repeat(39)}four😀 and more\nafter`,
    'human',
  )
  await answer(ledger, home, terminals, land, 'not now', 'human:ui')
  expect(answeredNotices(ledger)).toEqual([web, older, shell, long, land])
  // Each keeps who answered or dropped it (nod audit), on a task that ended and on landing too.
  expect(
    [web, older, shell, latest, droppedThere, long, land].map((d) => ledger.decision(d).answeredBy),
  ).toEqual([
    'human:ui',
    'claude:bbbb2222',
    'human',
    'claude:aaaa1111',
    'claude:aaaa1111',
    'human',
    'human:ui',
  ])

  // They wait for the session as any notice does, and go once it takes messages.
  todos.setSocket(A, '/socks/a')
  await sendNotices(ledger, send)
  const lines = (sent[0]?.message.content ?? '').split('\n\n').filter((l) => l.includes('answered'))
  const next = 'next: tell the person in a line; it is closed, so answer it no more'
  expect(lines).toEqual([
    `decision d${web} question answered by the person (task n1 t1): yes and tag it\n${next}`,
    `decision d${older} question answered by the person (task n2 t2): use main\n${next}`,
    `decision d${shell} question answered by the person (task n3 t3): (dropped)\n${next}`,
    `decision d${long} question answered by the person (task n6 t6): ${'word '.repeat(39)}four😀…\n${next}`,
    `decision d${land} land answered by the person (task n7 t7): not now\n${next}`,
  ])
  expect(sent.map((s) => s.session_id)).toEqual([A])
  expect(ledger.unsentNotices()).toEqual([])
})

test('nod d<n> and nod drop d<n> run in the project’s latest session, or by a nod worker, leave no notice for it; run in another Claude session or a shell they do', () => {
  const { home, ledger, todos, p, task, turn } = setup()
  todos.addSession(p.id, B, '/work/two')
  todos.addSession(p.id, A, '/work/one')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    CLAUDE_CODE_MESSAGING_SOCKET: ___,
    NOD_TASK: ____,
    NOD_ACTOR: _____,
    ...shell
  } = process.env
  const nod = (session: string | null, ...args: string[]): void => {
    const claude = session === null ? {} : { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }
    const r = Bun.spawnSync(['bun', cli, ...args], { env: { ...shell, NOD_HOME: home, ...claude } })
    expect(r.exitCode).toBe(0)
  }
  // A nod worker's Claude Code, as its env has it: an answer of its is no person's.
  const worker = (...args: string[]): void => {
    const env = {
      ...shell,
      NOD_HOME: home,
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: C,
      NOD_TASK: '1',
    }
    expect(Bun.spawnSync(['bun', cli, ...args], { env }).exitCode).toBe(0)
  }
  // Decisions left open on tasks that succeeded: an answer only closes them, and no worker runs.
  const open = (): number => {
    const id = task('Done already')
    const d = ledger.ask(id, turn(id, 'needs_decision', 'asked'), 'question', 'Still?')
    ledger.succeed(id)
    return d
  }
  const [inLatest, droppedInLatest, inOther, droppedInOlder, inShell, byWorker, droppedByWorker] = [
    open(),
    open(),
    open(),
    open(),
    open(),
    open(),
    open(),
  ]
  nod(A, `d${inLatest}`, 'yes')
  nod(A, 'drop', `d${droppedInLatest}`)
  nod(C, `d${inOther}`, 'yes')
  nod(B, 'drop', `d${droppedInOlder}`)
  nod(null, `d${inShell}`, 'never mind')
  worker(`d${byWorker}`, 'yes')
  worker('drop', `d${droppedByWorker}`)
  expect(ledger.decision(byWorker).answer).toBe('yes')
  expect(ledger.decision(droppedByWorker).answer).toBe('(dropped)')
  expect(answeredNotices(ledger)).toEqual([inOther, droppedInOlder, inShell])
  // Each keeps who did it, as actorFromEnv names them (nod audit).
  expect(
    [inLatest, droppedInLatest, inOther, droppedInOlder, inShell, byWorker, droppedByWorker].map(
      (d) => ledger.decision(d).answeredBy,
    ),
  ).toEqual([
    'claude:aaaa1111',
    'claude:aaaa1111',
    'claude:cccc3333',
    'claude:bbbb2222',
    'human',
    'worker:1',
    'worker:1',
  ])
}, 30_000)

test("a question the person answers by typing into the worker's terminal goes to the project's session; what nod closes itself does not", async () => {
  const { home, ledger, task, turn } = setup()
  const asking = (text: string) => {
    const id = task(text)
    return {
      id,
      d: ledger.ask(id, turn(id, 'needs_decision', 'which'), 'question', 'Which branch?'),
    }
  }
  // The person types into the worker's terminal: the turn their words open answers the question.
  const typed = asking('Typed into')
  openTurn(ledger, typed.id, 's', `${TYPED}\nuse main`)
  expect(currentTurn(ledger, typed.id, 's').closed.map((d) => d.id)).toEqual([typed.d])
  expect(ledger.decision(typed.d).answer).toBe('use main')

  // Claude Code goes on by itself, with no words of theirs: it went on without an answer.
  const itself = asking('Went on')
  openTurn(ledger, itself.id, 's')
  expect(currentTurn(ledger, itself.id, 's').closed.map((d) => d.answer)).toEqual([null])
  expect(ledger.decision(itself.d).answer).toBe(WENT_ON)
  // A newer question replaces the one before.
  const again = asking('Asked again')
  await decide(
    ledger,
    home,
    again.id,
    turn(again.id, 'needs_decision', 'which'),
    'question',
    'Really?',
  )
  expect(ledger.decision(again.d).answer).toBe(WENT_ON)
  // The turn showing a dialog is cut off with its terminal.
  const cut = task('Cut off')
  const attemptId = ledger.startAttempt({
    taskId: cut,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'p',
  })
  const dialog = ledger.ask(cut, attemptId, 'permission', 'Allow git push?')
  expect(await cutOff(ledger, home, cut, ledger.attempt(attemptId), 'Claude Code ended')).toBe(true)
  expect(ledger.decision(dialog).answer).toBe(CUT)

  expect(answeredNotices(ledger)).toEqual([typed.d])
})

test("a drop that ends a task or stops its landing, and a no to trust, which drops, go to the project's session unless its latest session gave them", async () => {
  const { home, ledger, todos, p, task, turn } = setup()
  todos.addSession(p.id, B, '/work/two')
  todos.addSession(p.id, A, '/work/one')
  // No worker runs: no terminal is open, so closing one does nothing.
  const terminals = FakeTerminals.of(home)
  // An open decision on a task waiting on it, and a dialog's beside it, which closes with it as
  // nod's: not failed, so no retrospective follows the drop.
  const waiting = (reason: 'question' | 'land' | 'trust') => {
    const id = task(`Waits on ${reason}`)
    const attemptId = turn(id, 'succeeded', 'asked')
    const d = ledger.ask(id, attemptId, reason, `${reason}?`)
    ledger.ask(id, attemptId, 'permission', 'Allow git push?')
    return d
  }
  const ended = waiting('question')
  const landing = waiting('land')
  const trustedNot = waiting('trust')
  const trustedNotThere = waiting('trust')
  expect(await drop(ledger, home, terminals, ended, 'human')).toBe('dropped')
  expect(await drop(ledger, home, terminals, landing, 'claude:bbbb2222', B)).toBe('landing stopped')
  // Anything but yes to trust drops the task, as the person who said it.
  expect(await answer(ledger, home, terminals, trustedNot, 'no', 'human')).toBe(true)
  expect(await answer(ledger, home, terminals, trustedNotThere, 'no', 'claude:aaaa1111', A)).toBe(
    true,
  )
  expect(ledger.decision(trustedNotThere).answer).toBe('(dropped)')
  // The dialogs closed with them, by nod, as nobody waits on them any more.
  expect(ledger.openDecisions()).toEqual([])
  const by = (d: number) => [ledger.decision(d).answeredBy, ledger.decision(d + 1).answeredBy]
  expect([ended, landing, trustedNot, trustedNotThere].map(by)).toEqual([
    ['human', 'nod'],
    ['claude:bbbb2222', 'nod'],
    ['human', 'nod'],
    ['claude:aaaa1111', 'nod'],
  ])
  expect(answeredNotices(ledger)).toEqual([ended, landing, trustedNot])
})

test('an answer the ledger cannot record for the project session still stands, and what follows it runs', async () => {
  const { home, ledger, task, turn } = setup()
  const id = task('Done already')
  const d = ledger.ask(id, turn(id, 'needs_decision', 'asked'), 'question', 'Still?')
  ledger.succeed(id)
  const add = ledger.addNotice.bind(ledger)
  const busy = spyOn(ledger, 'addNotice').mockImplementation((n) => {
    if (n.event === 'answered') throw new Error('database is locked')
    return add(n)
  })
  const said = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await answer(ledger, home, FakeTerminals.of(home), d, 'yes', 'human')).toBe(false)
    expect(said.mock.calls.map(([line]) => String(line))).toContain(
      `nod: could not record d${d}'s answer for the project's session: database is locked`,
    )
  } finally {
    busy.mockRestore()
    said.mockRestore()
  }
  expect(ledger.decision(d).answer).toBe('yes')
  expect(answeredNotices(ledger)).toEqual([])
})

test("a project's helper hears of the tasks it added while it takes messages, and the project's session of them while it does not, so none is lost; the project's other notices stay with its session", async () => {
  const { home, ledger, todos, p, q, task, turn, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.setSocket(A, '/socks/a')
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
  // A helper's socket counts while its file is there (takesMessages), as nod has no other sign.
  const socket = join(home, 'c.sock')
  todos.setSocket(C, socket)
  writeFileSync(socket, '')
  const ofHelper = (text: string, project = p.id): number =>
    todos.delegateNew({ ...brief(text), rootSession: C }, project, 'human')
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])

  ledger.succeed(ofHelper('Helper work'))
  ledger.succeed(task('Main work'))
  ledger.addNotice({ projectId: p.id, event: 'tell', note: 'Look at the logs' })
  await sendNotices(ledger, send)
  expect(where()).toEqual([
    [
      socket,
      C,
      expect.stringMatching(/^nod, project p1 Release: a notice\n\ntask n1 t1 succeeded/),
    ],
    [
      '/socks/a',
      A,
      expect.stringMatching(
        /2 notices, oldest first\n\ntask n2 t2 succeeded: Main work[\s\S]*Look at/,
      ),
    ],
  ])
  // A decision on its work goes to it too.
  const asking = ofHelper('Ask first')
  ledger.ask(asking, turn(asking, 'needs_decision', 'q'), 'question', 'Which way?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[socket, C, expect.stringContaining('decision d1 question (task n3')]])

  // Off: its file is gone, or it said it ended. The project's session hears of its work meanwhile.
  rmSync(socket)
  ledger.succeed(ofHelper('While gone'))
  await sendNotices(ledger, send)
  expect(where()).toEqual([['/socks/a', A, expect.stringContaining('While gone')]])
  writeFileSync(socket, '')
  todos.setSocket(C, null)
  ledger.error(asking, 'boom')
  await sendNotices(ledger, send)
  expect(where()).toEqual([['/socks/a', A, expect.stringContaining('task n3 t3 error, attempt 1')]])

  // With both off it waits, and goes to whichever hears first: the helper, here.
  todos.setSocket(A, null)
  ledger.succeed(ofHelper('Waited'))
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  await onInbox(ledger, { session_id: C, hook_event_name: 'SessionStart' }, socket, send)
  expect(where()).toEqual([[socket, C, expect.stringContaining('Waited')]])

  // A helper of another project hears nothing of it: its todo moved since, so p2's session does,
  // while it takes messages; while it does not, the helper that added it hears of it (Todos.hearer).
  const moved = ofHelper('Moved')
  todos.set(ledger.get(moved).todoId ?? 0, { projectId: q.id }, 'human')
  todos.addSession(q.id, B, '/work/three')
  const other = join(home, 'b.sock')
  todos.setSocket(B, other)
  writeFileSync(other, '')
  ledger.succeed(moved)
  await sendNotices(ledger, send)
  expect(where()).toEqual([[other, B, expect.stringContaining('Moved')]])
  rmSync(other)
  ledger.error(moved, 'boom')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[socket, C, expect.stringContaining('task n6 t6 error')]])
})

test("while a project's session takes no messages, the decisions and ends of its work go once to the Claude session that added it, while that one does; while the project's session takes them, only it hears; with neither, they wait", async () => {
  const { home, ledger, todos, p, q, turn, sent, send: keep } = setup()
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])
  // A socket whose file is gone finds nobody, as a session that ended leaves it.
  const send = async (socket: string, line: string): Promise<void> => {
    if (!existsSync(socket)) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    await keep(socket, line)
  }
  // p1's session, which nod open opened, takes no messages; C, which it did not open, adds p1's
  // and p2's work and said its socket as it did (nod add).
  todos.addSession(p.id, A, '/work/one')
  const mine = join(home, 'c.sock')
  writeFileSync(mine, '')
  todos.addRootSocket(C, mine)
  const ofC = (text: string, project = p.id): number =>
    todos.delegateNew({ ...brief(text), rootSession: C }, project, 'human')
  const asking = ofC('Pick a branch')
  const d = ledger.ask(asking, turn(asking, 'needs_decision', 'which'), 'question', 'Which branch?')
  const shipped = ofC('Ship it')
  turn(shipped, 'succeeded', 'Shipped')
  ledger.succeed(shipped)
  const health = ofC('Check the health', q.id)
  ledger.succeed(health)
  // A person's words for p1 are no task's: they wait for p1's session.
  ledger.addNotice({ projectId: p.id, event: 'tell', note: 'Look at the logs' })
  await sendNotices(ledger, send)
  expect(where()).toEqual([
    [
      mine,
      C,
      `nod, project p1 Release: 2 notices, oldest first\n\ndecision d${d} question (task n${asking} t1: Pick a branch)\n  Which branch?\nnext: answer it yourself if that only goes on with the task, then tell the person in a line; if it reaches what the nod skill leaves to the person, tell the person; nod d${d} <answer> answers it, nod drop d${d} drops it\n\ntask n${shipped} t2 succeeded, attempt 1: Shipped\nnext: nod show n${shipped}, then send its result out`,
    ],
    [
      mine,
      C,
      `nod, project p2 Health: a notice\n\ntask n${health} t3 succeeded: Check the health\nnext: nod show n${health}, then send its result out`,
    ],
  ])
  // C answers it itself: it heard it, so it hears no answer back.
  noticeAnswered(ledger, [ledger.decision(d)], C)
  expect(ledger.unsentNotices().map((n) => n.event)).toEqual(['tell'])

  // p1's session opens again: it hears the words, and nothing C heard.
  const theirs = join(home, 'a.sock')
  writeFileSync(theirs, '')
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, theirs, send)
  expect(where()).toEqual([[theirs, A, 'nod, project p1 Release: a notice\n\nLook at the logs']])
  // While it takes messages, it alone hears of C's work; what it heard goes to C no more once its
  // process ended without its hook (its socket file gone), and what comes after goes to C.
  const second = ofC('Second try')
  ledger.succeed(second)
  await sendNotices(ledger, send)
  expect(where()).toEqual([[theirs, A, expect.stringContaining(`task n${second} t4 succeeded`)]])
  rmSync(theirs)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  const third = ofC('Third try')
  ledger.succeed(third)
  await sendNotices(ledger, send)
  expect(where()).toEqual([[mine, C, expect.stringContaining(`task n${third} t5 succeeded`)]])

  // Neither takes messages: it waits, and goes to C once its next nod command says a new socket.
  rmSync(mine)
  const waited = ofC('Waited')
  ledger.succeed(waited)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  expect(ledger.unsentNotices().map((n) => n.taskId)).toEqual([waited])
  const again = join(home, 'c2.sock')
  writeFileSync(again, '')
  expect(await onCommand(ledger, C, again, send)).toBeNull()
  expect(where()).toEqual([[again, C, expect.stringContaining(`task n${waited} t6 succeeded`)]])

  // Another conversation at C's socket (/clear): C hears nothing there any more, so its work waits.
  expect(await onCommand(ledger, D, again, send)).toBeNull()
  expect(todos.rootSocket(C)).toBeNull()
  const cleared = ofC('After the clear')
  ledger.succeed(cleared)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  expect(ledger.unsentNotices().map((n) => n.taskId)).toEqual([cleared])
})

test("what a person answered goes where its decision went: to the project's session that heard it, which it waits for, though the session that added the task takes messages; to that session when it heard it", async () => {
  const { home, ledger, todos, p, turn, sent, send } = setup()
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])
  todos.addSession(p.id, A, '/work/one')
  const theirs = join(home, 'a.sock')
  writeFileSync(theirs, '')
  todos.setSocket(A, theirs)
  const mine = join(home, 'c.sock')
  writeFileSync(mine, '')
  todos.addRootSocket(C, mine)
  const asking = todos.delegateNew({ ...brief('Pick a branch'), rootSession: C }, p.id, 'human')
  const ask = (q: string): number =>
    ledger.ask(asking, turn(asking, 'needs_decision', 'which'), 'question', q)

  // p1's session heard it, then ended; C, which added the task, answers it.
  const heard = ask('Which branch?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[theirs, A, expect.stringContaining(`decision d${heard} question`)]])
  todos.setSocket(A, null)
  ledger.answer(heard, 'main', 'human')
  noticeAnswered(ledger, [ledger.decision(heard)], C)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, theirs, send)
  expect(where()).toEqual([
    [theirs, A, expect.stringContaining(`decision d${heard} question answered by the person`)],
  ])

  // C heard the next ones, as p1's session was off; p1's session opens again, and the person answers
  // them elsewhere, or in p1's session: C hears so, not p1's session, which never heard them.
  todos.setSocket(A, null)
  const told = ask('And the tag?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[mine, C, expect.stringContaining(`decision d${told} question`)]])
  const also = ask('And the notes?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[mine, C, expect.stringContaining(`decision d${also} question`)]])
  await onInbox(ledger, { session_id: A, hook_event_name: 'SessionStart' }, theirs, send)
  expect(where()).toEqual([])
  ledger.answer(told, 'v2', 'human')
  noticeAnswered(ledger, [ledger.decision(told)], null)
  ledger.answer(also, 'none', 'human')
  noticeAnswered(ledger, [ledger.decision(also)], A)
  await sendNotices(ledger, send)
  expect(where()).toEqual([
    [
      mine,
      C,
      expect.stringMatching(
        new RegExp(
          `decision d${told} question answered by the person[\\s\\S]*decision d${also} question answered by the person`,
        ),
      ),
    ],
  ])
  // C ended: what is answered of one it heard goes to p1's session, which runs, rather than wait.
  const last = ask('Ship it?')
  todos.setSocket(A, null)
  await sendNotices(ledger, send)
  expect(where()).toEqual([[mine, C, expect.stringContaining(`decision d${last} question`)]])
  rmSync(mine)
  writeFileSync(theirs, '')
  todos.setSocket(A, theirs)
  ledger.answer(last, 'yes', 'human')
  noticeAnswered(ledger, [ledger.decision(last)], null)
  await sendNotices(ledger, send)
  expect(where()).toEqual([
    [theirs, A, expect.stringContaining(`decision d${last} question answered by the person`)],
  ])
})

test('work in no project that no orchestrator added goes to none, though the session that added it takes messages; a relay hears of no task it added; a session that added work before nod kept its socket hears it from its next nod command', async () => {
  const { home, ledger, todos, p, q, sent, send } = setup()
  const where = (): string[][] =>
    sent.splice(0).map((s) => [s.socket, s.session_id, s.message.content])
  // p1's session runs; a task it added left the project since (its todo moved out).
  todos.addSession(p.id, A, '/work/one')
  const theirs = join(home, 'a.sock')
  writeFileSync(theirs, '')
  todos.setSocket(A, theirs)
  const loose = todos.delegateNew({ ...brief('Moved out'), rootSession: A }, null, 'human')
  ledger.succeed(loose)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  expect(ledger.unsentNotices()).toEqual([])
  expect(unheardWork(ledger, A, [loose])).toEqual([
    `nod: no session hears of the decisions and ends of n${loose}, in no project and handed over by no orchestrator or helper of one; nod, nod ls and the web screen show them`,
  ])

  // A relay that added p2's work before relays could: p2's session is none, and the relay hears none.
  todos.addSession({ role: 'relay', name: 'gate' }, B, '/work/two')
  const gate = join(home, 'b.sock')
  writeFileSync(gate, '')
  todos.setSocket(B, gate)
  const relayed = todos.delegateNew({ ...brief('From the gate'), rootSession: B }, q.id, 'human')
  ledger.succeed(relayed)
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  expect(ledger.unsentNotices().map((n) => n.taskId)).toEqual([relayed])

  // C added p2's work before nod kept its socket: its next nod command says it, and it hears.
  const older = todos.delegateNew({ ...brief('Older work'), rootSession: C }, q.id, 'human')
  ledger.succeed(older)
  const mine = join(home, 'c.sock')
  writeFileSync(mine, '')
  expect(await onCommand(ledger, C, mine, send)).toBeNull()
  expect(todos.rootSocket(C)).toBe(mine)
  expect(where()).toEqual([[mine, C, expect.stringContaining(`task n${older} t3 succeeded`)]])
})

test('a nod command in a Claude session nod does not know, that added no work and holds no socket of another, writes nothing, so it waits on no writer', async () => {
  const { home, ledger, todos, send } = setup()
  // Another process holds the write lock, as a tick or a worker's hook may.
  const lock = new Database(join(home, 'nod.db'))
  lock.exec('begin immediate')
  try {
    expect(await onCommand(ledger, D, join(home, 'd.sock'), send)).toBeNull()
  } finally {
    lock.exec('rollback')
    lock.close()
  }
  expect(todos.rootSocket(D)).toBeUndefined()
})

test("nod hand moves a task to a helper, its notices not sent yet with it, and back to the project's session; its retrospective goes with it", async () => {
  const { home, ledger, todos, p, q, task, turn, sent, send } = setup()
  todos.addSession(p.id, A, '/work/one')
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
  todos.addSession({ role: 'helper', name: 'docs', project: q.id }, D, '/work/three')
  const socket = join(home, 'c.sock')
  todos.setSocket(C, socket)
  writeFileSync(socket, '')
  const where = (): string[][] => sent.splice(0).map((s) => [s.socket, s.message.content])

  // The project's session is off, so what its task brings waits for it.
  const going = task('Going')
  ledger.ask(going, turn(going, 'needs_decision', 'q'), 'question', 'Which way?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([])
  todos.handTask(going, 'review')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[socket, expect.stringContaining('decision d1 question (task n1')]])
  ledger.succeed(going)
  await sendNotices(ledger, send)
  expect(where()).toEqual([[socket, expect.stringContaining('task n1 t1 succeeded')]])
  // Its retrospective is the helper's too, unless handed itself.
  const retro = ledger.addRetro(ledger.get(going), 'look back')
  expect(todos.helperOf(ledger.get(retro), p.id)?.sessionKey).toBe(C)

  // Back to the project's session, though the helper takes messages.
  todos.handTask(going, null)
  todos.setSocket(A, '/socks/a')
  ledger.error(going, 'boom')
  await sendNotices(ledger, send)
  expect(where()).toEqual([['/socks/a', expect.stringContaining('task n1 t1 error, attempt 1')]])
  expect(todos.helperOf(ledger.get(retro), p.id)).toBeNull()

  // A helper the task's project lacks, and a task in no project, are refused, the hand as it was.
  expect(() => todos.handTask(going, 'docs')).toThrow(
    'p1 has no helper named docs; nod open docs --role helper --project p1 opens one',
  )
  expect(() => todos.handTask(going, 'nobody')).toThrow('p1 has no helper named nobody')
  const loose = task('Loose', null)
  expect(() => todos.handTask(loose, 'review')).toThrow(
    `n${loose} is in no project, and no orchestrator or helper of one added it, so no session or helper takes it`,
  )
  expect(todos.helperOf(ledger.get(going), p.id)).toBeNull()
})

test("an orchestrator's helper hears of the work in no project it added or was handed while it takes messages, its orchestrator while it does not, and nothing waits unheard", async () => {
  const { home, ledger, todos, turn, sent, send } = setup()
  todos.addSession({ role: 'orchestrator', name: 'lead' }, A, '/work/one')
  todos.addSession({ role: 'helper', name: 'notes', orchestrator: 'lead' }, C, '/work/two')
  const [lead, notes] = [join(home, 'a.sock'), join(home, 'c.sock')]
  todos.setSocket(A, lead)
  writeFileSync(lead, '')
  const where = (): string[][] => sent.splice(0).map((s) => [s.socket, s.message.content])
  const by = (text: string, root: string): number =>
    todos.delegateNew({ ...brief(text), rootSession: root }, null, 'human')

  // Off, its orchestrator hears of what it added, and no warning says nobody does.
  const mine = by('Mine', C)
  expect(unheardWork(ledger, C, [mine])).toEqual([])
  ledger.ask(mine, turn(mine, 'needs_decision', 'q'), 'question', 'Which way?')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[lead, expect.stringContaining(`decision d1 question (task n${mine}`)]])
  // On, it hears; the orchestrator's own work stays the orchestrator's until handed.
  todos.setSocket(C, notes)
  writeFileSync(notes, '')
  const theirs = by('Theirs', A)
  ledger.succeed(mine)
  ledger.succeed(theirs)
  await sendNotices(ledger, send)
  expect(where()).toEqual([
    [notes, expect.stringContaining(`task n${mine} t${mine} succeeded`)],
    [lead, expect.stringContaining(`task n${theirs} t${theirs} succeeded`)],
  ])
  todos.handTask(theirs, 'notes')
  ledger.error(theirs, 'boom')
  await sendNotices(ledger, send)
  expect(where()).toEqual([[notes, expect.stringContaining(`task n${theirs} t${theirs} error`)]])
})

test('a helper hears nothing-from-nod warnings only when it cannot hear, and none of its own work it set going while it hears', async () => {
  const { home, ledger, todos, p, send } = setup()
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, C, '/work/two')
  const socket = join(home, 'c.sock')
  writeFileSync(socket, '')
  // Its first nod command says where it takes messages: no warning, though p1 has no session.
  expect(await onCommand(ledger, C, socket, send)).toBeNull()
  const mine = todos.delegateNew({ ...brief('Mine'), rootSession: C }, p.id, 'human')
  expect(unheardWork(ledger, C, [mine])).toEqual([])
  expect(todos.isMine(C, ledger.get(mine))).toBe(true)
  // The project's own work is not its own, and the project's session, which hears it, has none.
  const theirs = todos.delegateNew(brief('Theirs'), p.id, 'human')
  expect(todos.isMine(C, ledger.get(theirs))).toBe(false)
  expect(unheardWork(ledger, C, [theirs])).toEqual([
    "nod: p1's session hears nothing from nod (nod open never opened one), so the decisions and ends of this work wait unheard until nod open p1 opens one; meanwhile nod and nod ls here show them",
  ])
  // Handed, it is.
  todos.handTask(theirs, 'review')
  expect(todos.isMine(C, ledger.get(theirs))).toBe(true)
  expect(unheardWork(ledger, C, [theirs])).toEqual([])
  // The project's session has the helper's work as its own too.
  todos.addSession(p.id, A, '/work/one')
  expect(todos.isMine(A, ledger.get(mine))).toBe(true)

  // An older session of the name, and one with no socket, hear nothing, and say how to open it.
  todos.addSession({ role: 'helper', name: 'review', project: p.id }, B, '/work/three')
  expect(await onCommand(ledger, B, undefined, send)).toBe(
    "nod: this session of review hears nothing from nod: Claude Code gave it no inbox socket (CLAUDE_CODE_MESSAGING_SOCKET); nod open 'review' --role helper --project p1 opens it again",
  )
  expect(await onCommand(ledger, C, socket, send)).toBe(
    "nod: this session of review hears nothing from nod: nod tells review's latest session, which nod open 'review' --role helper --project p1 opens",
  )
  // A helper's own warning does not stand for its project's session, which does not hear either.
  const told = new Set<number>()
  todos.setSocket(A, null)
  const given = todos.delegateNew(brief('Given back'), p.id, 'human')
  await onCommand(ledger, B, undefined, send, told)
  expect(told.size).toBe(0)
  expect(unheardWork(ledger, B, [given], told)).toEqual([
    "nod: p1's session hears nothing from nod (it takes no messages now), so the decisions and ends of this work wait unheard until nod open p1 opens it again; meanwhile nod and nod ls here show them",
  ])
  // The newer of the name stands for it; each session of the name has the work as its own.
  expect(todos.isMine(B, ledger.get(mine))).toBe(true)
  expect(todos.isMine(C, ledger.get(mine))).toBe(true)
  expect(todos.rootPlace(ledger.get(mine))).toMatchObject({ session: { sessionKey: B } })
})

// Project p1's session key-a, as nod open opened it, in a NOD_HOME of its own whose screens.json
// lists a terminal of the test's (FAKE_PANE), with nod's SessionStart hook and nod commands run as
// Claude Code runs them in that session, in a shell where no terminal a default plugin knows runs.
function screenSession(prefix: string) {
  const home = tmp.make(prefix)
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession(p.id, 'key-a', home)
  writeFileSync(
    join(home, 'screens.json'),
    JSON.stringify([{ name: 'fake', env: 'FAKE_PANE', command: ['echo', '{}'] }]),
  )
  const outside = new Set([
    ...['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'NOD_TASK'],
    ...[
      'NOD_ACTOR',
      'TMUX',
      'TMUX_PANE',
      'ORCA_TERMINAL_HANDLE',
      'WEZTERM_PANE',
      'KITTY_WINDOW_ID',
    ],
    ...['KITTY_LISTEN_ON', 'WEZTERM_UNIX_SOCKET'],
  ])
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !outside.has(k))),
    NOD_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, 'account'),
  }
  // Named after this process, which runs, so the session runs while its file is there.
  const socket = (folder: string): string => {
    mkdirSync(join(home, folder), { recursive: true })
    const at = join(home, folder, `${process.pid}.sock`)
    writeFileSync(at, '')
    return at
  }
  const command = (at: string, vars: Record<string, string> = {}, ...args: string[]): void => {
    const r = Bun.spawnSync(['bun', cli, ...(args.length === 0 ? ['project', 'p1'] : args)], {
      env: {
        ...env,
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'key-a',
        CLAUDE_CODE_MESSAGING_SOCKET: at,
        ...vars,
      },
    })
    expect({ code: r.exitCode, err: r.stderr.toString() }).toEqual({ code: 0, err: '' })
  }
  // With no socket when Claude Code ran it before it bound one.
  const hook = async (
    at: string | null,
    vars: Record<string, string> = {},
    event = 'SessionStart',
  ): Promise<void> => {
    const proc = Bun.spawn(['bun', cli, 'hook', 'inbox'], {
      env: { ...env, ...vars, ...(at === null ? {} : { CLAUDE_CODE_MESSAGING_SOCKET: at }) },
      stdin: new Blob([JSON.stringify({ session_id: 'key-a', hook_event_name: event })]),
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toBe('')
  }
  const row = () => {
    const s = todos.session('key-a')
    return { socket: s?.socket ?? null, screen: s?.screen ?? null }
  }
  return { todos, p, socket, command, hook, row }
}
const fakeAt = (pane: string): string => JSON.stringify({ plugin: 'fake', value: pane, env: {} })

test('where the hook found the session shows stays as its first nod command says the socket the hook ran without, whether or not that command finds it too', async () => {
  const { socket, command, hook, row } = screenSession('nod-screen-kept-')
  const at = socket('one')
  await hook(null, { FAKE_PANE: 'pane 1' })
  expect(row()).toEqual({ socket: null, screen: fakeAt('pane 1') })
  command(at, { FAKE_PANE: 'pane 1' })
  expect(row()).toEqual({ socket: at, screen: fakeAt('pane 1') })

  // Opened again, its hook again before the socket; this time the command finds none of the
  // variables (a Bash its terminal's variables did not reach).
  const again = socket('two')
  await hook(null, { FAKE_PANE: 'pane 2' })
  expect(row()).toEqual({ socket: null, screen: fakeAt('pane 2') })
  command(again)
  expect(row()).toEqual({ socket: again, screen: fakeAt('pane 2') })

  // Opened again, it ends before any nod command ran in it: what its hook found goes with it, so
  // the session resumed elsewhere, where none of the variables is set, shows nowhere, not there.
  const ended = socket('three')
  await hook(null, { FAKE_PANE: 'pane 3' })
  await hook(ended, {}, 'SessionEnd')
  expect(row()).toEqual({ socket: null, screen: null })
  const resumed = socket('four')
  command(resumed)
  expect(row()).toEqual({ socket: resumed, screen: null })
}, 60_000)

test('a session nod open opened before nod recorded screens, or claude --resume opened with no hook, records where it shows at its next nod command; one that finds none keeps what was found, and a worker’s records nothing', async () => {
  const { todos, p, socket, command, hook, row } = screenSession('nod-screen-command-')
  // A worker in nod's tmux, even one with the session's own ID and socket.
  const worker = { NOD_TASK: '7', TMUX_PANE: '%9', FAKE_PANE: 'worker' }

  // Its hook, before nod recorded screens, said the socket alone.
  const at = socket('one')
  todos.setSocket('key-a', at)
  command(at, worker)
  command(at)
  expect(row()).toEqual({ socket: at, screen: null })
  command(at, { FAKE_PANE: 'pane 1' })
  expect(row()).toEqual({ socket: at, screen: fakeAt('pane 1') })

  // What its hook found stays, whatever a command that finds none or a worker's says.
  await hook(at, { FAKE_PANE: 'pane 2' })
  command(at)
  command(at, worker)
  expect(row()).toEqual({ socket: at, screen: fakeAt('pane 2') })

  // A hook that found none leaves it to the next command that finds one.
  await hook(at)
  expect(JSON.parse(row().screen ?? '')).toMatchObject({
    looked: expect.arrayContaining(['FAKE_PANE']),
  })
  command(at, { FAKE_PANE: 'pane 3' })
  expect(row()).toEqual({ socket: at, screen: fakeAt('pane 3') })

  // Another process (claude --resume in another terminal, no hook): where it shows, not where the
  // one before did, which may show something else by now; nowhere when it finds none.
  const resumed = socket('two')
  command(resumed, { FAKE_PANE: 'pane 4' })
  expect(row()).toEqual({ socket: resumed, screen: fakeAt('pane 4') })
  const bare = socket('three')
  command(bare)
  expect(row()).toEqual({ socket: bare, screen: null })
  // nod session claim says it the same way once the session has its role.
  const claimed = socket('four')
  command(claimed, { FAKE_PANE: 'pane 5' }, 'session', 'claim', 'p1')
  expect(row()).toEqual({ socket: claimed, screen: fakeAt('pane 5') })
  // And nod session set, as every other nod command.
  todos.addSession({ role: 'helper', name: 'docs', project: p.id }, 'key-h', '/work/docs')
  command(claimed, { FAKE_PANE: 'pane 6' }, 'session', 'set', 'docs', '--description', 'Docs')
  expect(row()).toEqual({ socket: claimed, screen: fakeAt('pane 6') })
}, 60_000)

// The transcript Claude Code keeps of a session that goes on under the new ID `self` as a copy: the
// rows it copied, each with the ID it had, the row that says so, then its own, which quotes a row.
const copyOf = (copied: string[], self: string): string =>
  [
    ...copied.map((id) => ({
      type: 'user',
      sessionId: id,
      message: { role: 'user', content: 'hi' },
    })),
    ...(copied.length === 0
      ? []
      : [{ type: 'derived-from', sessions: [{ id: copied.at(-1), via: 'branch' }] }]),
    { type: 'user', sessionId: self, message: { role: 'user', content: `"sessionId":"${C}"` } },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n')

// The same as a copy whose rows all say `self`, each copied one with the ID it had in forkedFrom, and
// its own quotes a row.
const forkOf = (copied: string[], self: string): string =>
  [
    ...copied.map((id, i) => ({
      type: 'user',
      sessionId: self,
      forkedFrom: { sessionId: id, messageUuid: `m${i}` },
      message: { role: 'user', content: 'hi' },
    })),
    {
      type: 'user',
      sessionId: self,
      message: { role: 'user', content: `"forkedFrom":{"sessionId":"${C}"}` },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n')

const COPIES = [
  ['rows keeping their IDs', copyOf],
  ['rows saying forkedFrom', forkOf],
] as const

test('rowSessions reads the ID each row of a transcript says and the one its forkedFrom says, not one a message quotes, nor a row cut off', () => {
  expect([...rowSessions(`${copyOf([A, A, B], D)}\n{"type":"user","sessionId":"${C}"`)]).toEqual([
    A,
    B,
    D,
  ])
  expect([...rowSessions(forkOf([A, A, B], D))]).toEqual([A, D, B])
  const rows = [
    { type: 'user', sessionId: D, forkedFrom: null },
    { type: 'user', sessionId: D, forkedFrom: C },
    { type: 'user', sessionId: D, data: { forkedFrom: { sessionId: C } } },
  ]
  expect([...rowSessions(rows.map((row) => JSON.stringify(row)).join('\n'))]).toEqual([D])
  expect([...rowSessions('')]).toEqual([])
})

test('a SessionStart hook whose transcript_path nod cannot read still says where the session takes messages', () => {
  const event = { session_id: A, hook_event_name: 'SessionStart' }
  expect(InboxEvent.parse({ ...event, transcript_path: null })).toEqual(event)
  expect(InboxEvent.parse({ ...event, transcript_path: '/t.jsonl' }).transcript_path).toBe(
    '/t.jsonl',
  )
})

test('forkedFrom takes the latest session of the one place a copy holds sessions of, unless it runs on in another Claude Code', () => {
  const from = (...known: [string, Copied][]) => forkedFrom(new Map(known))
  const p1: Copied = { place: 'p1', latest: true, runs: false }
  const older = { ...p1, latest: false }
  expect(from()).toBeNull()
  expect(from([A, p1])).toBe(A)
  // A copy of a copy that took the place: the session it took it from, then that copy.
  expect(from([A, older], [B, p1])).toBe(B)
  // A newer session holds the place.
  expect(from([A, older])).toBeNull()
  // A person forked it to run both.
  expect(from([A, { ...p1, runs: true }])).toBeNull()
  // Sessions of two places.
  expect(from([A, p1], [B, { ...p1, place: 'north' }])).toBeNull()
  expect(from([A, older], [B, { ...p1, place: 'north' }])).toBeNull()
})

test.each(COPIES)(
  'a session nod open opened that Claude Code goes on in under a new ID as a copy takes its place as it starts, in the folder it was opened in, a copy of the copy too, and hears what waited (%s)',
  async (_, copy) => {
    const { home, ledger, todos, p, task, sent, send } = setup()
    const start = async (session: string, socket: string, transcript?: string) => {
      const transcript_path = transcript === undefined ? undefined : join(home, `${session}.jsonl`)
      if (transcript_path !== undefined) writeFileSync(transcript_path, transcript ?? '')
      await onInbox(
        ledger,
        { session_id: session, hook_event_name: 'SessionStart', transcript_path },
        socket,
        send,
      )
    }
    // Claude Code names its socket after its pid: this process runs, as the one A ran in does.
    const socket = join(tmp.make('nod-inbox-copy-'), `${process.pid}.sock`)
    writeFileSync(socket, '')
    todos.addSession(p.id, A, '/work/one')
    await start(A, socket)
    // An account switch: the same Claude Code goes on under B at the socket A had.
    await start(B, socket, copy([A], B))
    expect(todos.latestSession(p.id)).toMatchObject({
      sessionKey: B,
      role: 'project',
      cwd: '/work/one',
      socket,
    })
    expect(todos.session(A)?.socket).toBeNull()
    ledger.succeed(task('Ship it'))
    await sendNotices(ledger, send)
    expect(sent.map((s) => [s.socket, s.session_id])).toEqual([[socket, B]])

    // It ends; what comes waits, and the copy of the copy, started anew, takes the place from B.
    await onInbox(ledger, { session_id: B, hook_event_name: 'SessionEnd' }, socket, send)
    ledger.succeed(task('Ship it again'))
    await sendNotices(ledger, send)
    expect(sent).toHaveLength(1)
    await start(D, '/socks/d', copy([A, B], D))
    expect(todos.latestSession(p.id)).toMatchObject({ sessionKey: D, cwd: '/work/one' })
    expect(sent.map((s) => [s.socket, s.session_id])).toEqual([
      [socket, B],
      ['/socks/d', D],
    ])
  },
)

test.each(COPIES)(
  'words told to a closed orchestrator go to the copy that goes on in its place under a new ID, as an account switch makes it (%s)',
  async (_, copy) => {
    const { home, ledger, todos, sent, send } = setup()
    todos.addSession({ role: 'orchestrator', name: 'north' }, A, '/work/north')
    expect(await tellProject(ledger, null, 'Done', 'human', send, 'north')).toBe(false)
    const transcript_path = join(home, `${B}.jsonl`)
    writeFileSync(transcript_path, copy([A], B))
    const event = { session_id: B, hook_event_name: 'SessionStart', transcript_path }
    await onInbox(ledger, event, '/socks/b', send)
    expect(todos.latestNamed('north')).toMatchObject({ sessionKey: B, role: 'orchestrator' })
    expect(sent.map((s) => [s.socket, s.session_id, s.message.content])).toEqual([
      ['/socks/b', B, 'nod: a notice\n\nnod tell from human:\nDone'],
    ])
  },
)

test.each(COPIES)(
  "a copy of a helper, a project's or an orchestrator's, or of a role of no project takes that place, its name and project or orchestrator with it (%s)",
  async (_, copy) => {
    const { home, ledger, todos, p, send } = setup()
    const start = async (session: string, transcript: string) => {
      const transcript_path = join(home, `${session}.jsonl`)
      writeFileSync(transcript_path, transcript)
      await onInbox(
        ledger,
        { session_id: session, hook_event_name: 'SessionStart', transcript_path },
        undefined,
        send,
      )
    }
    todos.claimSession({ role: 'helper', name: 'review', project: p.id }, A, '/work/one')
    await start(B, copy([A], B))
    expect(todos.session(B)).toMatchObject({ role: 'helper', name: 'review', cwd: '/work/one' })
    expect(todos.sessionPlace(B)).toMatchObject({ project: { id: p.id }, latest: true })
    todos.addSession({ role: 'orchestrator', name: 'north' }, C, '/work/two')
    await start(D, copy([C], D))
    expect(todos.session(D)).toMatchObject({
      role: 'orchestrator',
      name: 'north',
      cwd: '/work/two',
    })
    expect(todos.latestNamed('north')?.sessionKey).toBe(D)
    todos.addSession(
      { role: 'helper', name: 'notes', orchestrator: 'north' },
      'key-n',
      '/work/three',
    )
    await start('key-n2', copy(['key-n'], 'key-n2'))
    const adopted = todos.session('key-n2')
    expect(adopted).toMatchObject({ role: 'helper', name: 'notes', cwd: '/work/three' })
    expect(todos.helps(adopted?.id ?? 0)).toBe('north')
    expect(todos.helperNamed('notes', 'north')?.sessionKey).toBe('key-n2')
    // An orchestrator gone on as a copy, then made north's helper, goes on so again: its older
    // session, an orchestrator still, is of the helper's place.
    todos.addSession({ role: 'orchestrator', name: 'mail' }, 'key-m', '/work/four')
    await start('key-m2', copy(['key-m'], 'key-m2'))
    todos.claimSession({ role: 'helper', name: 'mail', orchestrator: 'north' }, 'key-m2', '/w')
    await start('key-m3', copy(['key-m', 'key-m2'], 'key-m3'))
    const again = todos.session('key-m3')
    expect(again).toMatchObject({ role: 'helper', name: 'mail', cwd: '/work/four' })
    expect(todos.helps(again?.id ?? 0)).toBe('north')
  },
)

test.each(COPIES)(
  'a starting session takes no place while the session it copied runs on in another Claude Code, when its transcript holds sessions of two places or of a place a newer one holds, nor before it is written (%s)',
  async (_, copy) => {
    const { home, ledger, todos, p, q, send } = setup()
    const E = 'eeee5555-0000-4000-8000-00000000000e'
    const start = async (session: string, socket: string, transcript: string | null) => {
      const transcript_path = join(home, `${session}.jsonl`)
      if (transcript !== null) writeFileSync(transcript_path, transcript)
      await onInbox(
        ledger,
        { session_id: session, hook_event_name: 'SessionStart', transcript_path },
        socket,
        send,
      )
      return todos.session(session)
    }
    // A person forked p1's session to run both (claude --resume --fork-session in another terminal):
    // its socket is there.
    const running = join(tmp.make('nod-inbox-forked-'), 'a.sock')
    writeFileSync(running, '')
    todos.addSession(p.id, A, '/work/one')
    todos.setSocket(A, running)
    expect(await start(B, '/socks/b', copy([A], B))).toBeNull()
    expect(todos.latestSession(p.id)).toMatchObject({ sessionKey: A, socket: running })
    // Once that one ended, the copy takes the place as it starts again.
    rmSync(running)
    expect(await start(B, '/socks/b', copy([A], B))).toMatchObject({ role: 'project' })
    expect(todos.latestSession(p.id)).toMatchObject({ sessionKey: B, socket: '/socks/b' })

    // Rows of p2's session and of an orchestrator; those of the orchestrator alone give its place.
    todos.addSession(q.id, C, '/work/two')
    todos.addSession({ role: 'orchestrator', name: 'north' }, D, '/work/three')
    expect(await start(E, '/socks/e', copy([C, D], E))).toBeNull()
    expect(await start('key-w', '/socks/w', copy([D], 'key-w'))).toMatchObject({ name: 'north' })

    // A newer session of p2 holds its place.
    todos.addSession(q.id, 'key-q2', '/work/two')
    expect(await start('key-x', '/socks/x', copy([C], 'key-x'))).toBeNull()
    // A /clear, whose transcript holds its own rows alone, and one Claude Code has not written yet.
    expect(await start('key-y', '/socks/y', copy([], 'key-y'))).toBeNull()
    expect(await start('key-z', '/socks/z', null)).toBeNull()
    expect(todos.latestSession(q.id)?.sessionKey).toBe('key-q2')
  },
)
