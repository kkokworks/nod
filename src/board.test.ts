import { Database } from 'bun:sqlite'
import { afterAll, expect, setSystemTime, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { leadOf, type SeatRead, showsBoard } from '../mods/nod-board/hooks/shape'
import { tempDirs } from '../test/tmp'
import { Ledger, type NewTask } from './ledger'
import { BOARD } from './settings'
import { type TodoEdit, Todos } from './todos'

// The nod-board mod (mods/nod-board) reads the ledger with SQL statements of its own, which its own
// tests (claude plugin test) only fake. This runs them on a ledger nod built, as the mod does:
// read-only. The mod puts the ID of the session it runs in where SEAT_SQL has :me, and the name of
// the orchestrator it shows (leadOf) where SQL has :lead (bind), which bun binds here; unbound,
// either is null.
const tmp = tempDirs()
afterAll(tmp.removeAll)

const source = readFileSync(join(BOARD, 'hooks', 'register.tsx'), 'utf8')
const SQL = /const SQL = `([^`]*)`/.exec(source)?.[1] ?? ''
const SEAT_SQL = /const SEAT_SQL = `([^`]*)`/.exec(source)?.[1] ?? ''

// What the board in the session `me` does, as the mod does it: reads where the board is and this
// session's seat (SEAT_SQL), so whether it shows its pane (showsBoard), then the ledger of the
// orchestrator leadOf finds.
function boardIn(home: string, me: string | null): { shows: boolean; board: Board } {
  const db = new Database(join(home, 'nod.db'), { readonly: true })
  const seat: { seat: string | null; me: SeatRead | null } = JSON.parse(
    String(db.query(SEAT_SQL).values({ ':me': me })[0]?.[0]),
  )
  const lead = leadOf(seat.me)
  const board: Board = JSON.parse(String(db.query(SQL).values({ ':lead': lead })[0]?.[0]))
  db.close()
  return { shows: showsBoard(seat.seat, seat.me), board }
}

const brief = (text: string): NewTask => ({
  brief: text,
  repo: null,
  branch: null,
  checkCmd: null,
  model: null,
  after: [],
  issue: null,
})

type Board = {
  focus: { id: number; title: string; projectId: number | null }[]
  running: number
  decisions: number
  projects: {
    id: number
    tasks: { id: number; status: string; startedAt: string | null; question: string | null }[]
  }[]
  recent: { id: number; kind: string; taskId: number; title: string; at: string }[]
  orchestrator: {
    name: string
    socket: string | null
    helpers: { name: string; socket: string | null; tasks: string[] }[]
  } | null
  relays: { name: string; socket: string | null }[]
}

test("the board's SQL counts running and waiting tasks, reads each card's current attempt and open question, and the 5 latest ends, decisions and errors", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  const add = (text: string) => todos.delegateNew(brief(text), p.id, 'human')
  const attempt = (taskId: number) =>
    ledger.startAttempt({ taskId, kind: 'start', decisionId: null, sessionId: 's', prompt: 'p' })

  // Ran twice, five minutes apart: the clock counts from the second attempt.
  const running = add('Find the slow page')
  setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
  attempt(running)
  ledger.setRunning(running, '/w')
  setSystemTime(new Date('2026-01-01T00:05:00.000Z'))
  attempt(running)
  setSystemTime()
  const queued = add('Not started')
  // Collected by gc, so nod ls no longer shows it: not counted, though it still waits.
  const gone = ledger.add(brief('Collected'))
  ledger.ask(gone, attempt(gone), 'question', 'Still there?')
  ledger.collected(gone, null)

  // With the collected task's question, the oldest of seven that count: past the five shown.
  const dropped = add('Dropped off the list')
  ledger.succeed(dropped)
  // Ended on another day: shown as its month and day.
  const old = add('Done long ago')
  const longAgo = new Date('2026-01-02T12:00:00.000Z')
  setSystemTime(longAgo)
  ledger.succeed(old)
  setSystemTime()
  const pad = (n: number) => String(n).padStart(2, '0')
  // Asked twice, and the later question closed: the card's is the one still open.
  const asking = add('Ship it')
  ledger.ask(asking, attempt(asking), 'question', 'Ship to production?\nAll checks passed.')
  ledger.ask(asking, attempt(asking), 'question', 'Closed question?')
  const later = ledger.openDecisions().at(-1)
  if (later === undefined) throw new Error('no decision')
  ledger.dismiss(later.id, 'went on without it', 'nod')
  // No todo: its title is its brief's first line.
  const failed = ledger.add(brief('Fix the build\nwith more words'))
  ledger.error(failed, 'boom')
  // Neither counts: a cancel, and words for the project's session.
  ledger.cancel(add('Cancelled'), 'human')
  ledger.addNotice({ projectId: p.id, event: 'tell', note: 'hello' })
  const done = add('Tidy the logs')
  ledger.succeed(done)

  const db = new Database(join(home, 'nod.db'), { readonly: true })
  const row = db.query(SQL).values()[0]
  db.close()
  const board: Board = JSON.parse(String(row?.[0]))

  // Over every task nod ls shows, in a project or not: one running, one waiting on a decision.
  expect([board.running, board.decisions]).toEqual([1, 1])
  const tasks = board.projects.find((x) => x.id === p.id)?.tasks ?? []
  expect(tasks.find((t) => t.id === running)).toMatchObject({
    startedAt: '2026-01-01T00:05:00.000Z',
    question: null,
  })
  expect(tasks.find((t) => t.id === queued)).toMatchObject({ startedAt: null, question: null })
  expect(tasks.find((t) => t.id === asking)?.question).toBe(
    'Ship to production?\nAll checks passed.',
  )

  const recent = board.recent.sort((a, b) => b.id - a.id)
  expect(recent.map((r) => [r.kind, r.taskId, r.title])).toEqual([
    ['succeeded', done, 'Tidy the logs'],
    ['error', failed, 'Fix the build'],
    ['decision', asking, 'Ship it'],
    ['decision', asking, 'Ship it'],
    ['succeeded', old, 'Done long ago'],
  ])
  expect(recent.slice(0, 4).every((r) => /^\d\d:\d\d$/.test(r.at))).toBe(true)
  // The day in this machine's time zone, as sqlite3 reads it.
  expect(recent[4]?.at).toBe(`${pad(longAgo.getMonth() + 1)}-${pad(longAgo.getDate())}`)
})

test("the board's SQL leaves out of a project's tasks an error gc collected while its todo is still open, as nod ls does, and keeps one it did not", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  const kept = todos.delegateNew(brief('Still broken'), p.id, 'human')
  const gone = todos.delegateNew(brief('Collected'), p.id, 'human')
  ledger.error(kept, 'boom')
  ledger.error(gone, 'boom')
  ledger.collected(gone, null)

  const db = new Database(join(home, 'nod.db'), { readonly: true })
  const board: Board = JSON.parse(String(db.query(SQL).values()[0]?.[0]))
  db.close()

  const tasks = board.projects.find((x) => x.id === p.id)?.tasks ?? []
  expect(tasks.map((t) => [t.id, t.status])).toEqual([[kept, 'error']])
  // Both todos still wait on their task: only gc tells the two apart.
  expect([kept, gone].map((id) => todos.get(ledger.get(id).todoId ?? 0).status)).toEqual([
    'waiting',
    'waiting',
  ])
})

test("the board's SQL lists today's focus: open todos picked for today, with their project, as many as the count it replaced", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  const add = (title: string, ...edits: TodoEdit[]) => {
    const { todo } = todos.capture(
      { title, notes: null, source: 'cli', sourceKey: null, url: null },
      'human',
    )
    for (const edit of edits) todos.set(todo.id, edit, 'human')
    return todo.id
  }
  // Today as the SQL reads it, in this machine's time zone: bun test runs JS in UTC, another day for
  // part of each day.
  const today = String(
    new Database(':memory:').query("select date('now', 'localtime')").values()[0]?.[0],
  )
  const inbox = add('Read the notes', { focus: today })
  const next = add('Write the draft', { status: 'next', projectId: p.id, focus: today })
  const waiting = add('Hear back', { status: 'waiting', waitingOn: 'a reviewer', focus: today })
  // Not today's focus: picked for another day, done, put off, or never picked.
  add('Picked before', { status: 'next', focus: '2020-01-01' })
  add('Done already', { status: 'next', focus: today }, { status: 'done' })
  add('Some other time', { status: 'someday', focus: today })
  add('Not picked', { status: 'next' })

  const db = new Database(join(home, 'nod.db'), { readonly: true })
  const board: Board = JSON.parse(String(db.query(SQL).values()[0]?.[0]))
  // The count the head line showed before it was this list's length.
  const counted = db
    .query(
      `select count(*) from todos
       where focus = date('now', 'localtime') and status in ('inbox', 'next', 'waiting')`,
    )
    .values()[0]?.[0]
  db.close()

  const focus = board.focus.sort((a, b) => a.id - b.id)
  expect(focus).toEqual([
    { id: inbox, title: 'Read the notes', projectId: null },
    { id: next, title: 'Write the draft', projectId: p.id },
    { id: waiting, title: 'Hear back', projectId: null },
  ])
  expect(focus).toHaveLength(Number(counted))
  // None is due or scheduled, so nod today, which shows a todo in its first group only, shows the
  // same todos as the day's focus, in this machine's time zone.
  expect(todos.day(today).focus.map((t) => t.id)).toEqual(focus.map((t) => t.id))
})

test("the board's SQL reads the orchestrator it runs in, that one's helpers with the work in no project nod gives each, and each relay's latest session", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const helper = (name: string, orchestrator: string) =>
    ({ role: 'helper', name, orchestrator }) as const
  const [LEAD, NOTES, MAIL] = ['key-lead', 'key-notes', 'key-mail']
  todos.addSession({ role: 'orchestrator', name: 'lead' }, LEAD, '/w')
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', '/w')
  todos.addSession(helper('notes', 'lead'), NOTES, '/w')
  todos.addSession(helper('mail', 'lead'), MAIL, '/w')
  // Another orchestrator's helper, and one that went to a project since: not lead's.
  todos.addSession(helper('far', 'north'), 'key-far', '/w')
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  todos.addSession(helper('gone', 'lead'), 'key-gone', '/w')
  todos.claimSession({ role: 'helper', name: 'gone', project: p.id }, 'key-gone', '/w')
  todos.setSocket(LEAD, '/socks/101.sock')
  todos.setSocket(NOTES, '/socks/102.sock')

  const by = (rootSession: string, projectId: number | null = null) =>
    todos.delegateNew({ ...brief('do it'), rootSession }, projectId, 'human')
  // notes': what it added, and lead's that lead handed it. Lead's own: what it added, and what notes
  // handed back. Mail's: what it added, running.
  const added = by(NOTES)
  const handed = by(LEAD)
  todos.handTask(handed, 'notes')
  todos.handTask(by(NOTES), null)
  by(LEAD)
  const mails = by(MAIL)
  ledger.setRunning(mails, '/w')
  // Not lead's helpers' work: in a project though notes added it, another orchestrator's helper's,
  // and finished.
  by(NOTES, p.id)
  by('key-far')
  ledger.succeed(by(NOTES))
  const ask = by(NOTES)
  ledger.ask(
    ask,
    ledger.startAttempt({
      taskId: ask,
      kind: 'start',
      decisionId: null,
      sessionId: 's',
      prompt: 'p',
    }),
    'question',
    'Go on?',
  )

  // A relay opened twice, its latest at a new socket; another never said where it takes messages.
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-gate', '/w')
  todos.setSocket('key-gate', '/socks/201.sock')
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-gate-2', '/w')
  todos.setSocket('key-gate-2', '/socks/202.sock')
  todos.addSession({ role: 'relay', name: 'bridge' }, 'key-bridge', '/w')

  const read = (me: string | null): Board => boardIn(home, me).board
  const board = read(LEAD)
  // In a helper of an orchestrator, the orchestrator it helps: what lead's own shows.
  const [notes, far] = [read(NOTES), read('key-far')].map((b) => b.orchestrator)
  // In a relay, a helper of a project no orchestrator is in charge of, and a session nod does not
  // know, there is no orchestrator to show.
  const others = [read('key-gate-2'), read('key-gone'), read('key-unknown'), read(null)].map(
    (b) => b.orchestrator,
  )

  expect(board.orchestrator).toEqual({
    name: 'lead',
    socket: '/socks/101.sock',
    helpers: [
      { name: 'mail', socket: null, tasks: ['running'] },
      { name: 'notes', socket: '/socks/102.sock', tasks: expect.any(Array) },
    ],
  })
  expect(notes).toEqual(board.orchestrator)
  expect(far).toEqual({
    name: 'north',
    socket: null,
    helpers: [{ name: 'far', socket: null, tasks: ['queued'] }],
  })
  const notesWork = board.orchestrator?.helpers[1]?.tasks ?? []
  expect([...notesWork].sort()).toEqual(['needs_decision', 'queued', 'queued'])
  // The helpers and their unfinished work, as nod project shows them.
  expect(
    todos.helpers('lead').map((h) => [h.session.name, h.session.socket, h.unfinished]),
  ).toEqual((board.orchestrator?.helpers ?? []).map((h) => [h.name, h.socket, h.tasks.length]))
  expect([todos.noProjectWork(ledger.get(added)), todos.noProjectWork(ledger.get(handed))]).toEqual(
    [
      { orchestrator: 'lead', helper: 'notes' },
      { orchestrator: 'lead', helper: 'notes' },
    ],
  )
  expect(others).toEqual([null, null, null, null])

  // Each relay once, by its latest session, by name; as nod lists the relays.
  expect(board.relays).toEqual([
    { name: 'bridge', socket: null },
    { name: 'gate', socket: '/socks/202.sock' },
  ])
  expect(
    todos
      .namedSessions('relay')
      .map((s) => s.name)
      .sort(),
  ).toEqual(['bridge', 'gate'])
})

test("the board's SQL reads each session of a name as its latest: an orchestrator's older session its helpers, and both sessions of a name whose latest became a helper the orchestrator it helps", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  todos.addSession({ role: 'orchestrator', name: 'lead' }, 'key-lead', '/w')
  todos.addSession({ role: 'orchestrator', name: 'lead' }, 'key-lead-2', '/w')
  todos.addSession({ role: 'orchestrator', name: 'boss' }, 'key-boss', '/w')
  todos.addSession({ role: 'orchestrator', name: 'boss' }, 'key-boss-2', '/w')
  // What an older session of boss added goes with the name: its helper's work once boss moves under
  // lead (workOf).
  todos.delegateNew({ ...brief('do it'), rootSession: 'key-boss' }, null, 'human')
  todos.claimSession({ role: 'helper', name: 'boss', orchestrator: 'lead' }, 'key-boss-2', '/w')

  const read = (me: string) => boardIn(home, me)
  const lead = {
    name: 'lead',
    socket: null,
    helpers: [{ name: 'boss', socket: null, tasks: ['queued'] }],
  }
  const seen = ['key-lead', 'key-lead-2', 'key-boss', 'key-boss-2'].map(read)

  // The name's latest session stands for it: boss's, older too, is lead's helper now, shows lead and,
  // with no session picked, no pane.
  expect(seen.map((s) => s.board.orchestrator)).toEqual([lead, lead, lead, lead])
  expect(seen.map((s) => s.shows)).toEqual([true, true, false, false])
  expect(todos.helpers('lead').map((h) => [h.session.name, h.unfinished])).toEqual([['boss', 1]])
  expect(todos.namedSessions('orchestrator').map((s) => s.name)).toEqual(['lead'])
})

test("the board's pane shows in the session nod board picked, by its seat, in each orchestrator's while none is, and the same orchestrator from any session", () => {
  const home = tmp.make('nod-board-')
  const todos = new Todos(new Ledger(home))
  todos.addSession({ role: 'orchestrator', name: 'orch' }, 'key-orch', '/w')
  todos.addSession({ role: 'orchestrator', name: 'north' }, 'key-north', '/w')
  todos.addSession({ role: 'helper', name: 'orch-helper', orchestrator: 'orch' }, 'key-oh', '/w')
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  const q = todos.addProject({ title: 'Docs', outcome: null }, 'human')
  todos.setProject(p.id, { orchestrator: 'orch' }, 'human')
  todos.addSession(p.id, 'key-p', '/w')
  todos.addSession(p.id, 'key-p-2', '/w')
  todos.addSession({ role: 'helper', name: 'site-helper', project: p.id }, 'key-ph', '/w')
  todos.addSession(q.id, 'key-q', '/w')
  todos.addSession({ role: 'relay', name: 'gate' }, 'key-gate', '/w')
  const keys = [
    'key-orch',
    'key-north',
    'key-oh',
    'key-p',
    'key-p-2',
    'key-ph',
    'key-q',
    'key-gate',
  ]
  const shown = () => keys.filter((key) => boardIn(home, key).shows)

  // None picked: each orchestrator's, as before nod board.
  expect(shown()).toEqual(['key-orch', 'key-north'])
  todos.setBoardSeat('orch-helper')
  expect(shown()).toEqual(['key-oh'])
  // A project's sessions, older ones too; not its helper's.
  todos.setBoardSeat(`p${p.id}`)
  expect(shown()).toEqual(['key-p', 'key-p-2'])
  todos.setBoardSeat('gate')
  expect(shown()).toEqual(['key-gate'])
  todos.setBoardSeat(null)
  expect(shown()).toEqual(['key-orch', 'key-north'])

  // Of orch from its helper and from the project in its charge and that one's helper; of none from a
  // project no orchestrator is in charge of, a relay, or a session nod does not know.
  const orch = boardIn(home, 'key-orch').board.orchestrator
  expect(orch).toEqual({
    name: 'orch',
    socket: null,
    helpers: [{ name: 'orch-helper', socket: null, tasks: [] }],
  })
  expect(['key-oh', 'key-p', 'key-ph'].map((k) => boardIn(home, k).board.orchestrator)).toEqual([
    orch,
    orch,
    orch,
  ])
  expect(
    ['key-q', 'key-gate', 'key-unknown'].map((k) => boardIn(home, k).board.orchestrator),
  ).toEqual([null, null, null])
  expect(boardIn(home, 'key-north').board.orchestrator?.name).toBe('north')
})

test("the board's SQL counts a project's task handed to a helper of the project, whose todo left the project once that helper went to the orchestrator that added it, as nod does", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  todos.addSession({ role: 'orchestrator', name: 'lead' }, 'key-lead', '/w')
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  todos.addSession({ role: 'helper', name: 'x', project: p.id }, 'key-x', '/w')
  // Handed as a project's task: nod hand writes no orchestrator for it.
  const id = todos.delegateNew({ ...brief('do it'), rootSession: 'key-lead' }, p.id, 'human')
  todos.handTask(id, 'x')
  todos.claimSession({ role: 'helper', name: 'x', orchestrator: 'lead' }, 'key-x', '/w')
  todos.set(ledger.get(id).todoId ?? 0, { projectId: null }, 'human')

  const { board } = boardIn(home, 'key-lead')

  expect(todos.noProjectWork(ledger.get(id))).toEqual({ orchestrator: 'lead', helper: 'x' })
  expect(todos.helpers('lead').map((h) => [h.session.name, h.unfinished])).toEqual([['x', 1]])
  expect(board.orchestrator?.helpers).toEqual([{ name: 'x', socket: null, tasks: ['queued'] }])
})
