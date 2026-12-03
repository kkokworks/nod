import { Database } from 'bun:sqlite'
import { afterAll, expect, setSystemTime, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '../test/tmp'
import { Ledger, type NewTask } from './ledger'
import { BOARD } from './settings'
import { Todos } from './todos'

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
  projects: {
    id: number
    tasks: { id: number; status: string; startedAt: string | null; question: string | null }[]
  }[]
  recent: { id: number; kind: string; taskId: number; title: string; at: string }[]
}

test("the board's SQL reads each task's current attempt and open question, and the 5 latest ends, decisions and errors", () => {
  const home = tmp.make('nod-board-')
  const ledger = new Ledger(home)
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Site', outcome: null }, 'human')
  const add = (text: string) => todos.delegateNew(brief(text), p.id, 'human')
  const attempt = (taskId: number) =>
    ledger.startAttempt({ taskId, kind: 'start', decisionId: null, sessionId: 's', prompt: 'p' })

  // Ran twice: the clock counts from the second attempt.
  const running = add('Find the slow page')
  attempt(running)
  ledger.setRunning(running, '/w')
  const retry = attempt(running)
  const queued = add('Not started')

  // The oldest of six that count: past the five shown.
  const dropped = add('Dropped off the list')
  ledger.succeed(dropped)
  // Ended on another day: shown as its month and day.
  const old = add('Done long ago')
  const longAgo = new Date('2026-01-02T12:00:00.000Z')
  setSystemTime(longAgo)
  ledger.succeed(old)
  setSystemTime()
  const pad = (n: number) => String(n).padStart(2, '0')
  // Asked twice: the answered question is not the card's.
  const asking = add('Ship it')
  ledger.ask(asking, attempt(asking), 'question', 'Old question?')
  const [first] = ledger.openDecisions()
  if (first === undefined) throw new Error('no decision')
  ledger.answer(first.id, 'yes')
  ledger.ask(asking, attempt(asking), 'question', 'Ship to production?\nAll checks passed.')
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

  const tasks = board.projects.find((x) => x.id === p.id)?.tasks ?? []
  const started = ledger.attempts(running).find((a) => a.id === retry)?.startedAt
  expect(tasks.find((t) => t.id === running)).toMatchObject({ startedAt: started, question: null })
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
