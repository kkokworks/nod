import { afterAll, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../test/remote'
import { tempDirs } from '../test/tmp'
import { localDay } from './days'
import { agentAnswered, agentAnsweredText, noticeAnswered } from './decisions'
import { sendNotices } from './inbox'
import { type Decision, Ledger, type NewTask } from './ledger'
import {
  AGAIN_PER_DAY,
  age,
  type DueRow,
  dayStart,
  dealtWith,
  dueTarget,
  dueText,
  dueUntold,
  nudge,
  OUTBOX_FIRST_MS,
  outboxText,
  type SentState,
  STALLED_FIRST_MS,
  slotOf,
  stalledCall,
  stalledCharge,
  stalledEvent,
  stalledName,
  stalledTarget,
  stalledText,
  stalledTold,
  tellAgain,
  tellsStalled,
  touched,
  UNSENT_FIRST_MS,
  type Unsent,
  unsentKind,
  unsentTasks,
  unsentText,
} from './nudge'
import { Outbox, type OutboxItem } from './outbox'
import { waitingWork } from './todo-cli'
import { type Todo, Todos } from './todos'

const tmp = tempDirs()
afterAll(tmp.removeAll)

// Local times, so the tests hold in any time zone.
const local = (day: number, h: number, m = 0): Date => new Date(2026, 11, day, h, m)
const iso = (day: number, h: number, m = 0): string => local(day, h, m).toISOString()

const todo = (over: Partial<Todo> = {}): Todo => ({
  id: 1,
  title: 'Write the notes',
  notes: null,
  status: 'next',
  projectId: null,
  waitingOn: null,
  due: '2026-12-18',
  scheduled: null,
  start: null,
  repeat: null,
  focus: null,
  watch: null,
  source: 'cli',
  sourceKey: null,
  createdAt: iso(17, 10),
  statusAt: iso(17, 10),
  followed: null,
  ...over,
})

test('the day starts at 09:00 and its evening at 17:00, local time', () => {
  expect(slotOf(local(18, 0, 0))).toBeNull()
  expect(slotOf(local(18, 8, 59))).toBeNull()
  expect(slotOf(local(18, 9, 0))).toBe('morning')
  expect(slotOf(local(18, 16, 59))).toBe('morning')
  expect(slotOf(local(18, 17, 0))).toBe('evening')
  expect(slotOf(local(18, 23, 59))).toBe('evening')
  expect(dayStart(local(18, 23, 59))).toBe(iso(18, 0))
})

test('a todo is taken on by a task going on it or a change today to its status, notes or due date', () => {
  expect(touched([], [])).toBe(false)
  for (const going of ['queued', 'running', 'needs_decision'] as const) {
    expect(touched(['succeeded', going], [])).toBe(true)
  }
  expect(touched(['succeeded', 'error', 'cancelled'], [])).toBe(false)
  expect(touched([], [['title'], ['focus', 'scheduled']])).toBe(false)
  for (const field of ['status', 'notes', 'due']) {
    expect(touched([], [['title'], [field, 'waitingOn']])).toBe(true)
  }
})

test('nod tells of a next action or waiting todo due by today that nobody took on, once a slot', () => {
  const today = '2026-12-18'
  expect(dueUntold(todo(), today, false, false)).toBe(true)
  expect(dueUntold(todo({ status: 'waiting' }), today, false, false)).toBe(true)
  expect(dueUntold(todo({ due: '2026-12-18 18:30' }), today, false, false)).toBe(true)
  expect(dueUntold(todo({ due: '2026-11-02' }), today, false, false)).toBe(true)
  expect(dueUntold(todo({ due: '2026-12-19' }), today, false, false)).toBe(false)
  expect(dueUntold(todo({ due: null, scheduled: today }), today, false, false)).toBe(false)
  for (const status of ['inbox', 'someday', 'done', 'dropped'] as const) {
    expect(dueUntold(todo({ status }), today, false, false)).toBe(false)
  }
  expect(dueUntold(todo(), today, true, false)).toBe(false)
  expect(dueUntold(todo(), today, false, true)).toBe(false)
})

test("in the morning a project's next action goes to its session, the rest and all in the evening to the orchestrator", () => {
  const next = { status: 'next' as const, projectId: 3 }
  expect(dueTarget(next, 'morning', true, 'north')).toEqual({ project: 3 })
  expect(dueTarget(next, 'morning', false, 'north')).toEqual({ orchestrator: 'north' })
  expect(dueTarget(next, 'evening', true, 'north')).toEqual({ orchestrator: 'north' })
  const waiting = { status: 'waiting' as const, projectId: 3 }
  expect(dueTarget(waiting, 'morning', true, 'north')).toEqual({ orchestrator: 'north' })
  const loose = { status: 'next' as const, projectId: null }
  expect(dueTarget(loose, 'morning', true, 'south')).toEqual({ orchestrator: 'south' })
  expect(dueTarget(loose, 'morning', false, null)).toBeNull()
  expect(dueTarget(next, 'morning', true, null)).toEqual({ project: 3 })
})

test('a succeeded task is told of 10 minutes on, a message in the outbox 30, then each every 30, three times a day at most', () => {
  const since = iso(18, 9)
  expect(tellAgain(since, [], local(18, 9, 9), UNSENT_FIRST_MS)).toBe(false)
  expect(tellAgain(since, [], local(18, 9, 10), UNSENT_FIRST_MS)).toBe(true)
  expect(tellAgain(since, [], local(18, 9, 29), OUTBOX_FIRST_MS)).toBe(false)
  expect(tellAgain(since, [], local(18, 9, 30), OUTBOX_FIRST_MS)).toBe(true)
  expect(tellAgain(since, [iso(18, 9, 10)], local(18, 9, 39), UNSENT_FIRST_MS)).toBe(false)
  expect(tellAgain(since, [iso(18, 9, 10)], local(18, 9, 40), UNSENT_FIRST_MS)).toBe(true)
  const told = [iso(18, 9, 10), iso(18, 9, 40), iso(18, 10, 10)]
  expect(told).toHaveLength(AGAIN_PER_DAY)
  expect(tellAgain(since, told, local(18, 23), UNSENT_FIRST_MS)).toBe(false)
  expect(age(since, local(18, 9, 45))).toBe('45 minutes')
  expect(age(since, local(18, 14, 10))).toBe('5 hours')
})

test('a todo shows its task was taken on once someone but nod or a worker changed it since the task ended', () => {
  const since = iso(18, 9)
  expect(dealtWith([], since)).toBe(false)
  expect(dealtWith([{ actor: 'nod', at: iso(18, 9) }], since)).toBe(false)
  expect(dealtWith([{ actor: 'worker:4', at: iso(18, 10) }], since)).toBe(false)
  expect(dealtWith([{ actor: 'claude:aaaa', at: iso(18, 8, 59) }], since)).toBe(false)
  expect(dealtWith([{ actor: 'human', at: since }], since)).toBe(false)
  for (const actor of ['claude:aaaa', 'human', 'human:ui']) {
    expect(
      dealtWith(
        [
          { actor: 'nod', at: since },
          { actor, at: iso(18, 9, 5) },
        ],
        since,
      ),
    ).toBe(true)
  }
})

const sent: SentState = {
  status: 'succeeded',
  collected: false,
  retro: false,
  linked: false,
  landing: false,
  followed: false,
  dealt: false,
  commits: 'unpushed',
}

// The tasks that succeeded within a day in a real ledger, as their states stood: a todo moved only
// by nod (`dealt` false), or changed by its session since (`dealt` true), and how many of each.
const REAL: [string, number, Partial<SentState>, Unsent | null][] = [
  ['(a) commits on no remote, todo moved only by nod', 2, {}, 'unpushed'],
  ['commits on no remote, todo closed or noted by its session', 4, { dealt: true }, null],
  ['(b) branch on a remote, no link, todo moved only by nod', 2, { commits: 'pushed' }, 'unlinked'],
  [
    '(b) branch on a remote, no link, todo noted by its session',
    2,
    { commits: 'pushed', dealt: true },
    'unlinked',
  ],
  ['(c) a report of no repo, todo moved only by nod', 3, { commits: 'no repo' }, 'untold'],
  [
    'a report of no repo, todo closed or noted by its session',
    4,
    { commits: 'no repo', dealt: true },
    null,
  ],
  [
    '(c) a repo task with no commits of its own, todo moved only by nod',
    1,
    { commits: 'none' },
    'untold',
  ],
  [
    'a repo task with no commits of its own, todo changed by its session',
    1,
    { commits: 'none', dealt: true },
    null,
  ],
  [
    'a repo task with no commits whose landing was stopped',
    1,
    { commits: 'none', landing: true },
    null,
  ],
  ['nod lands it', 1, { landing: true }, null],
  ['linked', 4, { linked: true }, null],
  ['collected', 22, { collected: true, commits: 'gone' }, null],
  ['a retrospective, collected', 2, { retro: true, collected: true, commits: 'no repo' }, null],
]

test("a real day's succeeded tasks: which went nowhere, and how", () => {
  const counts: Record<string, number> = {}
  for (const [what, n, over, kind] of REAL) {
    expect([what, unsentKind({ ...sent, ...over })]).toEqual([what, kind])
    const k = kind ?? 'sent or taken on'
    counts[k] = (counts[k] ?? 0) + n
  }
  expect(counts).toEqual({ unpushed: 2, unlinked: 4, untold: 4, 'sent or taken on': 39 })
})

test('a succeeded task went nowhere only while nothing shows where it went or that someone took it on', () => {
  expect(unsentKind(sent)).toBe('unpushed')
  for (const status of ['queued', 'running', 'needs_decision', 'error', 'cancelled'] as const) {
    expect(unsentKind({ ...sent, status })).toBeNull()
  }
  for (const k of ['collected', 'retro', 'linked', 'landing', 'followed'] as const) {
    for (const commits of ['unpushed', 'pushed', 'none', 'no repo'] as const) {
      expect(unsentKind({ ...sent, commits, [k]: true })).toBeNull()
    }
  }
  expect(unsentKind({ ...sent, commits: 'gone' })).toBeNull()
})

test("each due todo's line says its number, title, status, due date, project and whom it waits on", () => {
  const rows: DueRow[] = [
    { todo: todo({ id: 4, projectId: 2 }), project: 'p2 Release', waitingOn: null },
    {
      todo: todo({ id: 7, status: 'waiting', due: '2026-12-16', title: 'Get the sign-off' }),
      project: null,
      waitingOn: 'Kim',
    },
  ]
  const morning = dueText(rows, 'morning', { project: 2 }, local(18, 9)).split('\n')
  expect(morning.slice(1, 3)).toEqual([
    't4 Write the notes · next · due 2026-12-18 · p2 Release',
    't7 Get the sign-off · waiting · due 2026-12-16 (overdue) · waiting on Kim',
  ])
  expect(morning[0]).toContain('2026-12-18 09:00')
  expect(morning[3]).toContain('nod add --todo t<n>')
  expect(morning[3]).toContain('--add-note')
  const orchestrator = dueText(rows, 'morning', { orchestrator: 'north' }, local(18, 9))
  expect(orchestrator).toContain("its project's session")
  const evening = dueText(rows, 'evening', { orchestrator: 'north' }, local(18, 17))
  expect(evening.split('\n').at(-1)).toContain('raise these with the person')
})

test('what a session hears of a task whose result went nowhere says how, and what to do about it', () => {
  const task = { id: 9, brief: 'Add the export\nwith tests', finishedAt: iso(18, 9) }
  const [unpushed, next] = unsentText(task, 'unpushed', [], 3).split('\n')
  expect(unpushed).toBe(
    'n9 Add the export with tests: succeeded 2026-12-18 09:00; its commits are on no remote and it has no link',
  )
  expect(next).toContain('nod link n9 <url>')
  expect(next).toContain('nod todo set t3 --add-note')
  const unlinked = unsentText(task, 'unlinked', ['origin/feat/export'], 3)
  expect(unlinked).toContain('its branch is on origin/feat/export, but nod has no link')
  expect(unlinked).toContain('next: nod link n9 <its pull request url, or wherever it went>')
  const untold = unsentText(task, 'untold', [], 3)
  expect(untold).toContain('a report nobody has marked as told to the person')
  expect(untold).toContain("then mark it told with nod todo set t3 --add-note '")
  expect(unsentText(task, 'untold', [], null)).toContain(
    'mark it told with nod link n9 <where it went>',
  )
})

test('the outbox says what waits and since when', () => {
  const item = {
    id: 3,
    place: '#release',
    recipients: ['U1'],
    purpose: 'tell of the release',
    createdAt: iso(18, 9),
  } as OutboxItem
  const box = outboxText([item], local(18, 9, 40)).split('\n')
  expect(box[1]).toStartWith('o3 #release · ')
  expect(box[1]).toEndWith(' · tell of the release · 40 minutes')
  // The orchestrator sends without asking the person first (skills/nod/outbox.md).
  expect(box[2]).toStartWith(
    'next: nod outbox shows them whole; send each without asking the person',
  )
})

test('only a decision only a person answers, answered or dropped by a session or worker, counts', () => {
  const d = (over: Partial<Decision>): Decision =>
    ({
      id: 5,
      taskId: 2,
      attemptId: 1,
      reason: 'permission',
      question: 'Allow?',
      answer: 'yes',
      createdAt: iso(18, 9),
      answeredAt: iso(18, 9, 5),
      answeredBy: 'claude:aaaa',
      ...over,
    }) as Decision
  for (const reason of ['permission', 'trust', 'stuck', 'rule', 'land'] as const) {
    expect(agentAnswered(d({ reason }))).toBe(true)
  }
  for (const reason of ['question', 'check_failed', 'interrupted'] as const) {
    expect(agentAnswered(d({ reason }))).toBe(false)
  }
  expect(agentAnswered(d({ answeredBy: 'worker:4', answer: '(dropped)' }))).toBe(true)
  for (const answeredBy of ['human', 'human:ui', 'nod', null]) {
    expect(agentAnswered(d({ answeredBy }))).toBe(false)
  }
  expect(agentAnswered(d({ answer: null }))).toBe(false)
  expect(agentAnsweredText(d({}), { id: 2, brief: 'Run the migration' })).toStartWith(
    'decision d5 permission on n2 (Run the migration) was answered by claude:aaaa, not the person: yes',
  )
})

const A = 'aaaa1111-0000-4000-8000-00000000000a'
const B = 'bbbb2222-0000-4000-8000-00000000000b'
const C = 'cccc3333-0000-4000-8000-00000000000c'
const D = 'dddd4444-0000-4000-8000-00000000000d'

const brief = (text: string, repo: string | null = null): NewTask => ({
  brief: text,
  repo,
  branch: repo === null ? null : 'nod/b',
  checkCmd: null,
  model: null,
  after: [],
  issue: null,
})

// A ledger with project p1 Release, its session, and orchestrators north (in charge of p1) and
// south (opened last), each taking messages; a send that keeps what each socket was handed; and
// times on the day after today, so what the setup changed now is a day old.
function setup() {
  const ledger = new Ledger(tmp.make('nod-nudge-'))
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  todos.addSession(p.id, A, '/work/p1')
  todos.setSocket(A, '/socks/p1')
  todos.addSession({ role: 'orchestrator', name: 'north' }, B, '/work/north')
  todos.setSocket(B, '/socks/north')
  todos.addSession({ role: 'orchestrator', name: 'south' }, C, '/work/south')
  todos.setSocket(C, '/socks/south')
  todos.setProject(p.id, { orchestrator: 'north' }, 'human')
  const sent: { socket: string; content: string }[] = []
  const send = async (socket: string, line: string): Promise<void> => {
    const said = JSON.parse(line) as { message: { content: string } }
    sent.push({ socket, content: said.message.content })
  }
  const base = new Date()
  const at = (h: number, m = 0, days = 1): Date =>
    new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, h, m)
  const tick = async (when: Date): Promise<typeof sent> => {
    const before = sent.length
    await nudge(ledger, when)
    await sendNotices(ledger, send)
    return sent.slice(before)
  }
  const add = (title: string, edit: Parameters<Todos['set']>[1]): number => {
    const { todo: t } = todos.capture(
      { title, notes: null, source: 'cli', sourceKey: null, url: null, projectId: p.id },
      'human',
    )
    todos.set(t.id, edit, 'human')
    return t.id
  }
  return { ledger, todos, p, sent, send, at, tick, add }
}

test('a due todo nobody took on goes where it can be taken on at 09:00, to the orchestrator at 17:00, twice a day at most', async () => {
  const { ledger, todos, at, tick, add } = setup()
  const today = localDay(at(9))
  const yesterday = localDay(at(9, 0, 0))
  const t1 = add('Write the notes', { status: 'next', due: today })
  const t2 = add('Get the sign-off', { status: 'waiting', waitingOn: 'Kim', due: today })
  const t3 = add('Renew the domain', { status: 'next', due: yesterday, projectId: null })
  const later = add('Plan the next one', { status: 'next', due: localDay(at(9, 0, 2)) })
  const going = add('Fix the build', { status: 'next', due: today })
  todos.delegate(going, brief('Fix the build'), 'human')

  expect(await tick(at(8, 59))).toEqual([])
  const morning = await tick(at(9))
  expect(morning.map((s) => s.socket).sort()).toEqual(['/socks/north', '/socks/p1', '/socks/south'])
  const to = (socket: string, of: typeof morning) =>
    of.find((s) => s.socket === socket)?.content.split('\n') ?? []
  expect(to('/socks/p1', morning).filter((l) => /^t\d/.test(l))).toEqual([
    `t${t1} Write the notes · next · due ${today} · p1 Release`,
  ])
  expect(to('/socks/north', morning).filter((l) => /^t\d/.test(l))).toEqual([
    `t${t2} Get the sign-off · waiting · due ${today} · p1 Release · waiting on Kim`,
  ])
  expect(to('/socks/south', morning).filter((l) => /^t\d/.test(l))).toEqual([
    `t${t3} Renew the domain · next · due ${yesterday} (overdue)`,
  ])
  for (const quiet of [at(9, 1), at(12), at(16, 59)]) expect(await tick(quiet)).toEqual([])

  const evening = await tick(at(17))
  expect(evening.map((s) => s.socket).sort()).toEqual(['/socks/north', '/socks/south'])
  expect(to('/socks/north', evening).filter((l) => /^t\d/.test(l))).toEqual([
    `t${t1} Write the notes · next · due ${today} · p1 Release`,
    `t${t2} Get the sign-off · waiting · due ${today} · p1 Release · waiting on Kim`,
  ])
  expect(to('/socks/north', evening).at(-1)).toContain('raise these with the person')
  for (const quiet of [at(17, 1), at(20), at(23, 59)]) expect(await tick(quiet)).toEqual([])

  const day = ledger.nudgedSince(dayStart(at(9))).filter((n) => n.kind !== 'unsent')
  const times = (id: number) => day.filter((n) => n.ref === id).length
  expect([t1, t2, t3, later, going].map(times)).toEqual([2, 2, 2, 0, 0])
  // The next day it starts again.
  expect((await tick(at(9, 0, 2))).map((s) => s.socket).sort()).toEqual([
    '/socks/north',
    '/socks/p1',
    '/socks/south',
  ])
})

test('a todo of a project with no session goes to its orchestrator, and none goes where there is no orchestrator', async () => {
  const { todos, at, tick } = setup()
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  const { todo: t } = todos.capture(
    { title: 'Book the check', notes: null, source: 'cli', sourceKey: null, url: null },
    'human',
  )
  todos.set(t.id, { status: 'next', due: localDay(at(9)), projectId: q.id }, 'human')
  const sent = await tick(at(9))
  expect(sent.map((s) => s.socket)).toEqual(['/socks/south'])
  expect(sent[0]?.content).toContain(`t${t.id} Book the check`)

  const lone = new Ledger(tmp.make('nod-nudge-'))
  const mine = new Todos(lone)
  const { todo: u } = mine.capture(
    { title: 'Alone', notes: null, source: 'cli', sourceKey: null, url: null },
    'human',
  )
  mine.set(u.id, { status: 'next', due: localDay(at(9)) }, 'human')
  await nudge(lone, at(9))
  expect(lone.unsentNotices()).toEqual([])
  expect(lone.nudgedSince(dayStart(at(9)))).toEqual([])
})

test("a report nobody marked as told goes to the task's session from 09:00, every 30 minutes, three times a day", async () => {
  const { ledger, todos, p, at, tick } = setup()
  const report = todos.delegateNew(brief('Look into the slow page'), p.id, 'human')
  ledger.succeed(report)
  const linked = todos.delegateNew(brief('Post the summary'), p.id, 'human')
  ledger.succeed(linked)
  ledger.link(linked, ['https://example.com/m/1'])
  const told = todos.delegateNew(brief('Read the logs'), p.id, 'human')
  ledger.succeed(told)
  // Its session noted what it told the person a second after the task ended; a change within the
  // same millisecond would read as the delegation's (dealtWith).
  const { todoId, finishedAt } = ledger.get(told)
  ledger.db.run('insert into todo_changes (todo_id, actor, change, at) values (?, ?, ?, ?)', [
    todoId,
    `claude:${D}`,
    JSON.stringify({ notes: [null, 'told the person: nothing found'] }),
    new Date(Date.parse(finishedAt ?? '') + 1000).toISOString(),
  ])

  const said = async (when: Date) =>
    (await tick(when)).filter((s) => s.content.includes('nobody has marked'))
  expect(await said(at(8, 59))).toEqual([])
  const first = await said(at(9))
  expect(first.map((s) => s.socket)).toEqual(['/socks/p1'])
  expect(first[0]?.content).toContain(`n${report} Look into the slow page: succeeded `)
  expect(first[0]?.content).not.toContain(`n${linked} `)
  expect(first[0]?.content).not.toContain(`n${told} `)
  expect(await said(at(9, 29))).toEqual([])
  expect(await said(at(9, 30))).toHaveLength(1)
  expect(await said(at(10))).toHaveLength(1)
  expect(await said(at(10, 30))).toEqual([])
  expect(await said(at(16))).toEqual([])
  expect(await said(at(9, 0, 2))).toHaveLength(1)
})

// A repo whose main is on a bare origin, with a branch of one commit of its own, not pushed.
function repoWithBranch(branch: string): string {
  const origin = tmp.make('nod-nudge-origin-')
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  const repo = tmp.make('nod-nudge-repo-')
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README'), 'readme\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'init')
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  git(repo, 'checkout', '-q', '-b', branch)
  writeFileSync(join(repo, 'export.ts'), 'export {}\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'export')
  git(repo, 'checkout', '-q', 'main')
  return repo
}

test('a repo task goes as not pushed while its commits are on no remote, then as wanting its link, until linked', async () => {
  const { ledger, todos, p, at, tick } = setup()
  const repo = repoWithBranch('nod/export')
  const task = { ...brief('Add the export', repo), branch: 'nod/export' }
  const id = todos.delegateNew(task, p.id, 'human')
  ledger.succeed(id)
  const said = async (when: Date) =>
    (await tick(when))
      .map((s) => s.content)
      .join('\n')
      .split('\n')
      .filter((l) => l.startsWith(`n${id} `))
  expect(await said(at(9))).toEqual([
    expect.stringMatching(/: succeeded .*; its commits are on no remote and it has no link$/),
  ])
  git(repo, 'push', '-q', 'origin', 'nod/export')
  expect(await said(at(9, 30))).toEqual([
    expect.stringMatching(
      /: succeeded .*; its branch is on origin\/nod\/export, but nod has no link to its pull request$/,
    ),
  ])
  ledger.link(id, ['https://example.com/pr/2'])
  expect(await said(at(10))).toEqual([])
})

test('a task another comes after is not told of while that one goes on, and is once it is cancelled', async () => {
  const { ledger, todos, p } = setup()
  const first = todos.delegateNew(brief('Draft the report'), p.id, 'human')
  ledger.succeed(first)
  const next = todos.delegateNew({ ...brief('Finish the report'), after: [first] }, p.id, 'human')
  ledger.setRunning(next, tmp.make('nod-nudge-ws-'))
  const kinds = async () =>
    (await unsentTasks(ledger, () => true)).map((u) => [u.task.id, u.kind] as const)
  expect(await kinds()).toEqual([])
  ledger.cancel(next, 'human: not needed')
  expect(await kinds()).toEqual([[first, 'untold']])
})

test('while the session to tell is off, nod keeps one notice of a thing waiting, not one a telling', async () => {
  const { ledger, todos, at, tick, sent } = setup()
  const q = todos.addProject({ title: 'Health', outcome: null }, 'human')
  todos.addSession(q.id, D, '/work/q')
  const report = todos.delegateNew(brief('Look into the slow page'), q.id, 'human')
  ledger.succeed(report)
  const waiting = () =>
    ledger.unsentNotices().filter((n) => n.event === 'nudge' && n.taskId === report)
  for (const when of [at(9), at(9, 30), at(10), at(9, 0, 2), at(9, 30, 2)]) await tick(when)
  expect(waiting()).toHaveLength(1)
  expect(sent.some((s) => s.content.includes(`n${report} `))).toBe(false)
  todos.setSocket(D, '/socks/q')
  const told = async (when: Date) =>
    (await tick(when)).filter((s) => s.content.includes(`n${report} Look into`))
  const opened = await told(at(9, 31, 2))
  expect(opened.map((s) => s.socket)).toEqual(['/socks/q'])
  expect(opened[0]?.content.match(/nobody has marked/g)).toHaveLength(1)
  expect(await told(at(10, 1, 2))).toHaveLength(1)
})

test('a message the outbox held unsent goes to the orchestrator of its project, or the one opened last', async () => {
  const { at, tick, ledger, p } = setup()
  const box = new Outbox(ledger)
  const message = (place: string, projectId: number | null) =>
    box.add(
      {
        place,
        recipients: [],
        body: 'Shipped.',
        requester: 'Kim',
        purpose: 'tell of the release',
        source: null,
        afterId: null,
        sessionKey: null,
        projectId,
      },
      'claude:x',
    )
  const ours = message('#release', p.id)
  const loose = message('#general', null)
  const sent = (await tick(at(9))).filter((s) => s.content.includes('outbox'))
  expect(sent.map((s) => s.socket).sort()).toEqual(['/socks/north', '/socks/south'])
  const north = sent.find((s) => s.socket === '/socks/north')?.content ?? ''
  expect(north).toContain(`o${ours.id} #release`)
  expect(north).not.toContain(`o${loose.id} `)
  box.close(ours.id, { status: 'sent', url: 'https://example.com/m/1' }, 'claude:x')
  expect((await tick(at(9, 30))).map((s) => s.socket)).toEqual(['/socks/south'])
})

test('a decision only a person answers that a session answered is told to the orchestrator at once', async () => {
  const { ledger, todos, p, sent, send } = setup()
  const task = todos.delegateNew(brief('Run the migration'), p.id, 'human')
  const turn = ledger.startAttempt({
    taskId: task,
    kind: 'start',
    decisionId: null,
    sessionId: 's',
    prompt: 'p',
  })
  ledger.endAttempt(turn, { outcome: 'needs_decision', summary: 'asks', report: 'asks' })
  const asked = (reason: Decision['reason']) => ledger.ask(task, turn, reason, 'Allow bun x?')
  const close = (id: number, by: string, session: string | null) => {
    ledger.dismiss(id, 'yes', by)
    noticeAnswered(ledger, [ledger.decision(id)], session)
  }
  const permission = asked('permission')
  close(permission, `claude:${D}`, D)
  close(asked('question'), `claude:${D}`, D)
  close(asked('trust'), 'human', null)
  // The orchestrator's own session knows what it answered.
  close(asked('rule'), `claude:${B}`, B)
  await sendNotices(ledger, send)
  const north = sent.filter((s) => s.socket === '/socks/north').map((s) => s.content)
  expect(north).toHaveLength(1)
  expect(north[0]).toContain(
    `decision d${permission} permission on n${task} (Run the migration) was answered by claude:${D}, not the person: yes`,
  )
  expect(north[0]).not.toContain('question')
  expect(sent.filter((s) => s.socket === '/socks/south')).toEqual([])
})

test('a repo task whose tip the default branch has already is not told of as pushed', async () => {
  const { ledger, todos, p } = setup()
  const repo = repoWithBranch('nod/export')
  const id = todos.delegateNew(
    { ...brief('Add the export', repo), branch: 'nod/export' },
    p.id,
    'human',
  )
  ledger.succeed(id)
  const kinds = async () =>
    (await unsentTasks(ledger, () => true)).map((u) => [u.task.id, u.kind] as const)
  expect(await kinds()).toEqual([[id, 'unpushed']])
  // Merged into main elsewhere: its tip is on origin/main, which holds it as a pushed branch would.
  git(repo, 'merge', '-q', '--ff-only', 'nod/export')
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'remote', 'set-head', 'origin', 'main')
  expect(await kinds()).toEqual([])
})

test('nod today lists the succeeded tasks whose result went nowhere by how, and the messages the outbox held', async () => {
  const ledger = new Ledger(tmp.make('nod-nudge-'))
  const todos = new Todos(ledger)
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const repo = repoWithBranch('nod/export')
  const unpushed = todos.delegateNew(
    { ...brief('Add the export', repo), branch: 'nod/export' },
    p.id,
    'human',
  )
  ledger.succeed(unpushed)
  const report = todos.delegateNew(brief('Look into the slow page'), null, 'human')
  ledger.succeed(report)
  const item = new Outbox(ledger).add(
    {
      place: '#release',
      recipients: ['U1'],
      body: 'Shipped.',
      requester: 'Kim',
      purpose: 'tell of the release',
      source: null,
      afterId: null,
      sessionKey: null,
      projectId: p.id,
    },
    'claude:x',
  )
  expect(await waitingWork(todos, new Date(Date.now() + 9 * 60_000))).toEqual([])
  const soon = await waitingWork(todos, new Date(Date.now() + 15 * 60_000))
  expect(soon.filter((l) => !l.startsWith('  '))).toEqual([
    'unsent: not pushed',
    'unsent: report not told',
  ])
  const lines = await waitingWork(todos, new Date(Date.now() + 45 * 60_000))
  expect(lines[0]).toBe('unsent: not pushed')
  expect(lines[1]).toStartWith(`  n${unpushed}`)
  expect(lines[1]).toContain('Add the export  · succeeded ')
  expect(lines[1]).toEndWith(' · p1 Release')
  expect(lines[2]).toBe('unsent: report not told')
  expect(lines[3]).toStartWith(`  n${report}`)
  expect(lines[4]).toBe('outbox, not sent')
  expect(lines[5]).toStartWith(`  o${item.id}`)
  expect(lines[5]).toContain('tell of the release  · #release · ')
  expect(lines[5]).toMatch(/ · (44|45) minutes$/)
  git(repo, 'push', '-q', 'origin', 'nod/export')
  const pushed = await waitingWork(todos, new Date(Date.now() + 45 * 60_000))
  expect(pushed[0]).toBe('unsent: pushed, no link')
  expect(pushed[1]).toEndWith(' · p1 Release · on origin/nod/export')
})

// A turn that made `calls` and got no result, as Claude Code writes it: each tool, and when.
const SECRET = 'hunter2'
const stoppedAt = (...calls: [tool: string, at: Date][]): string[] => [
  JSON.stringify({ type: 'user', message: { content: 'Ship it' } }),
  ...calls.map(([name, at], i) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: at.toISOString(),
      message: {
        content: [{ type: 'tool_use', id: `t${i}`, name, input: { command: `login ${SECRET}` } }],
      },
    }),
  ),
]

test('a session is stopped once a call has had no result for 11 minutes, past the 10 a Bash call may take, and never at Yield', () => {
  const lines = stoppedAt(['Bash', local(18, 9)])
  const call = { tool: 'Bash', at: iso(18, 9) }
  expect(stalledCall(lines, local(18, 9, 10))).toBeNull()
  expect(stalledCall(lines, new Date(2026, 11, 18, 9, 10, 59, 999))).toBeNull()
  expect(stalledCall(lines, local(18, 9, 11))).toEqual(call)
  expect(stalledCall(lines, local(19, 9))).toEqual(call)
  const ended = JSON.stringify({ type: 'system', subtype: 'turn_duration' })
  expect(stalledCall([...lines, ended], local(18, 12))).toBeNull()
  expect(stalledCall(stoppedAt(['Yield', local(18, 9)]), local(18, 12))).toBeNull()
  const beside = stoppedAt(['Yield', local(18, 9)], ['Edit', local(18, 9, 5)])
  expect(stalledCall(beside, local(18, 9, 15))).toBeNull()
  expect(stalledCall(beside, local(18, 9, 16))).toEqual({ tool: 'Edit', at: iso(18, 9, 5) })
  // A row that does not say when.
  const untimed = lines.map((l) => l.replace('timestamp', 'time'))
  expect(stalledCall(untimed, local(18, 12))).toBeNull()
  expect(STALLED_FIRST_MS).toBe(11 * 60_000)
})

test('a stop is told of every 30 minutes, three times a day, and the next stop of the day anew', () => {
  const call = { tool: 'Bash', at: iso(18, 9) }
  const tells = (told: string[], now: Date, c = call) => tellsStalled(c, told, now)
  expect(tells([], local(18, 9, 10))).toBe(false)
  expect(tells([], local(18, 9, 11))).toBe(true)
  const told = [iso(18, 9, 11), iso(18, 9, 41), iso(18, 10, 11)]
  expect(tells(told.slice(0, 1), local(18, 9, 40))).toBe(false)
  expect(tells(told.slice(0, 1), local(18, 9, 41))).toBe(true)
  expect(tells(told.slice(0, 2), local(18, 10, 11))).toBe(true)
  expect(tells(told, local(18, 23))).toBe(false)
  // The next day it goes on.
  expect(tells(told, local(19, 9))).toBe(true)
  // Stopped again the same day, right after the third telling of the first stop.
  const again = { tool: 'Edit', at: iso(18, 10, 12) }
  expect(tells(told, local(18, 10, 22), again)).toBe(false)
  expect(tells(told, local(18, 10, 23), again)).toBe(true)
  expect(tells([...told, iso(18, 10, 23)], local(18, 10, 24), again)).toBe(false)
})

test('a stopped session goes by the orchestrator in charge of its project, the one it helps, or itself', () => {
  const s = (role: 'project' | 'orchestrator' | 'relay' | 'helper') => ({ role, name: 'x' })
  expect(stalledCharge(s('project'), 3, 'north')).toBe('north')
  expect(stalledCharge(s('helper'), 3, 'north')).toBe('north')
  expect(stalledCharge(s('relay'), null, 'south')).toBe('south')
  expect(stalledCharge(s('relay'), null, null)).toBeNull()
  expect(stalledCharge(s('helper'), 'north', 'south')).toBe('north')
  expect(stalledCharge(s('orchestrator'), null, 'south')).toBe('x')
})

test('a stop is told to the orchestrator, or to a helper of it while it is off or stopped, and never to the stopped session', () => {
  const north = { id: 1, name: 'north' }
  const helpers = [
    { id: 2, name: 'review' },
    { id: 3, name: 'triage' },
  ]
  const to = (id: number, role: 'project' | 'orchestrator' | 'relay' | 'helper', on: number[]) =>
    stalledTarget({ id, role }, north, helpers, (i) => on.includes(i))
  for (const role of ['project', 'helper', 'relay'] as const) {
    expect(to(9, role, [1, 2, 3])).toEqual('north')
    expect(to(9, role, [2, 3])).toEqual('review')
    expect(to(9, role, [3])).toEqual('triage')
    expect(to(9, role, [])).toBeNull()
  }
  // The orchestrator itself stopped: its helper. An older session of its name too.
  expect(to(1, 'orchestrator', [2, 3])).toEqual('review')
  expect(to(8, 'orchestrator', [1, 3])).toEqual('triage')
  expect(to(1, 'orchestrator', [])).toBeNull()
  // Its helper stopped: the orchestrator, else another helper, not itself.
  expect(to(2, 'helper', [1, 3])).toEqual('north')
  expect(to(2, 'helper', [2, 3])).toEqual('triage')
  expect(to(2, 'helper', [2])).toBeNull()
  // No session of the orchestrator's name is one now.
  expect(stalledTarget({ id: 9, role: 'project' }, null, helpers, () => true)).toEqual('review')
})

test('a stop is told by the session, since when and the tool alone, never the input', () => {
  const now = local(19, 7)
  const call = stalledCall(stoppedAt(['Bash', local(18, 9)]), now)
  if (call === null) throw new Error('not stopped')
  const name = stalledName({ role: 'project', name: 'Release' }, 3)
  expect(stalledText(name, call, now).split('\n')).toEqual([
    'session p3 Release: stopped at a tool call since 2026-12-18 09:00 (22 hours as of 2026-12-19 07:00): Bash',
    'next: tell the person now; if a dialog shows there, the person answers it in that terminal: do not answer it for them',
  ])
  expect(stalledEvent(name, call)).toEqual({
    event: 'session_stalled',
    session: 'p3 Release',
    tool: 'Bash',
    since: iso(18, 9),
  })
  expect(
    JSON.stringify([call, stalledText(name, call, now), stalledEvent(name, call)]),
  ).not.toContain(SECRET)
  // A long title's session has the number in its name already; any other goes by its name.
  expect(stalledName({ role: 'project', name: 'p3 A long title' }, 3)).toBe('p3 A long title')
  expect(stalledName({ role: 'helper', name: 'review' }, 3)).toBe('review')
  expect(stalledName({ role: 'orchestrator', name: 'north' }, null)).toBe('north')
  // A name or tool cannot add a line of its own.
  const odd = stalledText(
    stalledName({ role: 'relay', name: 'a\nb' }, null),
    { ...call, tool: 'x\ny' },
    now,
  )
  expect(odd.split('\n')).toHaveLength(2)
})

test('a telling unsent to a session that went off keeps none back from the next, and one waiting for the same session is not doubled', () => {
  const told = [
    { noticeId: 1, at: iso(18, 9, 11) },
    { noticeId: 2, at: iso(18, 9, 41) },
  ]
  const all = told.map((t) => t.at)
  expect(stalledTold(told, [], 'north')).toEqual(all)
  // Of another stop or kind: no telling of this one.
  expect(stalledTold(told, [{ noticeId: 9, helper: 'north' }], 'north')).toEqual(all)
  expect(stalledTold(told, [{ noticeId: 2, helper: 'north' }], 'review')).toEqual(all.slice(0, 1))
  expect(stalledTold(told, [{ noticeId: 2, helper: 'north' }], 'north')).toBeNull()
})
