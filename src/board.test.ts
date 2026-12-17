import { Database } from 'bun:sqlite'
import { afterAll, expect, setSystemTime, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '../test/tmp'
import { Ledger, type NewTask } from './ledger'
import { BOARD } from './settings'
import { type TodoEdit, Todos } from './todos'

// The nod-board mod (mods/nod-board) reads the ledger with one SQL statement of its own, which its
// own tests (claude plugin test) only fake. This runs it on a ledger nod built, as the mod does:
// read-only.
const tmp = tempDirs()
afterAll(tmp.removeAll)

const source = readFileSync(join(BOARD, 'hooks', 'register.tsx'), 'utf8')
const SQL = /const SQL = `([^`]*)`/.exec(source)?.[1] ?? ''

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
