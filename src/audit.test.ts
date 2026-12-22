import { expect, test } from 'bun:test'
import { audit, auditLines, byAgent, span, type TurnReport } from './audit'
import type { Decision, DecisionReason, Task } from './ledger'
import type { OutboxItem } from './outbox'

const NOW = new Date('2026-12-17T09:00:00.000Z')
// The period of one day before NOW starts here.
const SINCE = '2026-12-16T09:00:00.000Z'
const at = (hoursBeforeNow: number): string =>
  new Date(NOW.getTime() - hoursBeforeNow * 3_600_000).toISOString()

let ids = 0
// A decision asked `asked` hours before now and answered `answered` hours before now, if at all.
const decision = (
  taskId: number,
  reason: DecisionReason,
  asked: number,
  answered: number | null,
  answeredBy: string | null,
  answer: string | null = answered === null ? null : 'yes',
  question = `${reason}?\nmore`,
): Decision => ({
  id: ++ids,
  taskId,
  attemptId: 1,
  reason,
  question,
  answer,
  createdAt: at(asked),
  answeredAt: answered === null ? null : at(answered),
  answeredBy,
})
const task = (id: number, over: Partial<Task>): Task => ({
  id,
  brief: `Task ${id}\nwith more`,
  repo: null,
  branch: null,
  fromCommit: null,
  checkCmd: null,
  skipReview: 0,
  model: null,
  issue: null,
  retroId: null,
  todoId: null,
  rootSession: null,
  workspace: null,
  collectedAt: null,
  head: null,
  account: null,
  status: 'running',
  error: null,
  createdAt: at(48),
  finishedAt: null,
  ...over,
})

let turns = 0
// A turn of task `taskId` that ended `ended` hours before now (null: still open) with `report`.
const turn = (taskId: number, ended: number | null, report: string | null): TurnReport => ({
  id: ++turns,
  taskId,
  finishedAt: ended === null ? null : at(ended),
  report,
})

test('a Claude session or a nod worker answers as an agent; a person, the web screen and nod do not', () => {
  expect(['claude', 'claude:aaaa1111', 'worker:3'].map(byAgent)).toEqual([true, true, true])
  expect(['human', 'human:ui', 'nod', 'claudette', 'workers', null].map(byAgent)).toEqual([
    false,
    false,
    false,
    false,
    false,
    false,
  ])
})

test('nod audit picks, from the decisions answered in the period or open now, what a person looks over', () => {
  ids = 0
  const permissionByClaude = decision(1, 'permission', 1, 0.9, 'claude:aaaa1111')
  const trustByWorker = decision(2, 'trust', 3, 2.5, 'worker:3')
  const landByPerson = decision(3, 'land', 1, 0.5, 'human')
  const landLongByUi = decision(3, 'land', 6, 3, 'human:ui', 'not now')
  const questionByClaude = decision(4, 'question', 2, 1, 'claude:bbbb2222', 'main\nbecause')
  const checkByClaude = decision(4, 'check_failed', 2, 1.5, 'claude', 'go on')
  // Answered before the period.
  const yesterday = decision(5, 'question', 30, 26, 'claude:aaaa1111')
  const open = decision(6, 'question', 0.5, null, null)
  const openLong = decision(6, 'permission', 50, null, null)
  // nod closed it as its turn went on: no time it was answered.
  const dismissed = decision(6, 'question', 3, null, 'nod', '(it went on without an answer)')
  // Closed before nod kept who did.
  const unknown = decision(7, 'question', 5, 2, null)
  // Exactly two hours, then a second more.
  const twoHours = decision(8, 'permission', 4, 2, 'human')
  const overTwoHours = {
    ...decision(8, 'permission', 4, 2, 'human'),
    createdAt: '2026-12-17T04:59:59.000Z',
  }
  const droppedByClaude = decision(9, 'question', 4, 3.5, 'claude:aaaa1111', '(dropped)')
  const droppedUnknown = decision(13, 'question', 4, 3, null, '(dropped)')
  // Answered right as the period starts, and a moment before.
  const atStart = decision(14, 'question', 25, 24, 'claude:aaaa1111')
  const beforeStart = {
    ...decision(14, 'question', 25, 24, 'claude:aaaa1111'),
    answeredAt: '2026-12-16T08:59:59.999Z',
  }
  // Only a person clears a stuck message, as nod's skill and decide tool have it; an interrupted
  // turn is the root session's to go on with.
  const stuckByClaude = decision(16, 'stuck', 1, 0.5, 'claude:cccc3333')
  const interruptedByWorker = decision(16, 'interrupted', 1, 0.5, 'worker:4', 'carry on')
  // Its landing stopped by a drop, which left it succeeded, then cancelled.
  const landingStopped = decision(18, 'land', 2, 1.5, 'human', '(dropped)')
  // Half a second over two hours.
  const halfSecondOver = {
    ...decision(17, 'permission', 4, 2, 'human'),
    createdAt: '2026-12-17T04:59:59.500Z',
  }
  const decisions = [
    permissionByClaude,
    trustByWorker,
    landByPerson,
    landLongByUi,
    questionByClaude,
    checkByClaude,
    yesterday,
    open,
    openLong,
    dismissed,
    unknown,
    twoHours,
    overTwoHours,
    droppedByClaude,
    droppedUnknown,
    atStart,
    beforeStart,
    stuckByClaude,
    interruptedByWorker,
    landingStopped,
    halfSecondOver,
  ]
  const tasks = [
    task(9, { status: 'cancelled', finishedAt: at(3.5) }),
    task(10, { status: 'cancelled', finishedAt: at(1), error: 'cancelled by human: not needed' }),
    task(11, { status: 'cancelled', finishedAt: at(30), error: 'cancelled by human' }),
    task(12, { status: 'succeeded', finishedAt: at(1) }),
    task(13, { status: 'cancelled', finishedAt: at(3) }),
    task(15, {
      status: 'cancelled',
      finishedAt: at(2),
      error: 'task n10 it waits for was cancelled',
    }),
    task(18, { status: 'cancelled', finishedAt: at(1), error: 'cancelled by claude:aaaa1111' }),
  ]

  const found = audit(decisions, tasks, [], [], NOW, 1)
  expect(found.since).toBe(SINCE)
  expect(found.personsByAgent).toEqual([
    {
      decision: permissionByClaude.id,
      task: 1,
      reason: 'permission',
      question: 'permission?',
      answer: 'yes',
      by: 'claude:aaaa1111',
    },
    {
      decision: trustByWorker.id,
      task: 2,
      reason: 'trust',
      question: 'trust?',
      answer: 'yes',
      by: 'worker:3',
    },
    {
      decision: stuckByClaude.id,
      task: 16,
      reason: 'stuck',
      question: 'stuck?',
      answer: 'yes',
      by: 'claude:cccc3333',
    },
  ])
  expect(found.agentAnswers.map((x) => [x.decision, x.task, x.reason, x.answer, x.by])).toEqual([
    [questionByClaude.id, 4, 'question', 'main', 'claude:bbbb2222'],
    [checkByClaude.id, 4, 'check_failed', 'go on', 'claude'],
    [droppedByClaude.id, 9, 'question', '(dropped)', 'claude:aaaa1111'],
    [atStart.id, 14, 'question', 'yes', 'claude:aaaa1111'],
    [interruptedByWorker.id, 16, 'interrupted', 'carry on', 'worker:4'],
  ])
  expect(found.waited.map((x) => [x.decision, x.waitSecs, x.open, x.by])).toEqual([
    [landLongByUi.id, 3 * 3600, false, 'human:ui'],
    [open.id, 30 * 60, true, null],
    [openLong.id, 50 * 3600, true, null],
    [unknown.id, 3 * 3600, false, null],
    [overTwoHours.id, 2 * 3600 + 1, false, 'human'],
    [halfSecondOver.id, 2 * 3600, false, 'human'],
  ])
  expect(found.ended).toEqual([
    { task: 9, title: 'Task 9', at: at(3.5), how: 'dropped', by: 'claude:aaaa1111', note: null },
    {
      task: 10,
      title: 'Task 10',
      at: at(1),
      how: 'cancelled',
      by: null,
      note: 'cancelled by human: not needed',
    },
    { task: 13, title: 'Task 13', at: at(3), how: 'dropped', by: null, note: null },
    {
      task: 15,
      title: 'Task 15',
      at: at(2),
      how: 'cancelled',
      by: null,
      note: 'task n10 it waits for was cancelled',
    },
    {
      task: 18,
      title: 'Task 18',
      at: at(1),
      how: 'cancelled',
      by: null,
      note: 'cancelled by claude:aaaa1111',
    },
  ])

  // Two days take in what one day leaves out, before the period.
  const two = audit(decisions, tasks, [], [], NOW, 2)
  expect(two.agentAnswers.map((x) => x.decision)).toContain(yesterday.id)
  expect(two.agentAnswers.map((x) => x.decision)).toContain(beforeStart.id)
  expect(two.ended.map((x) => x.task)).toEqual([9, 10, 11, 13, 15, 18])
})

test('nod audit prints each group that has anything, the question and the answer each on a line of their own, control characters as spaces, or one line for none', () => {
  ids = 0
  // Who and why come as given (NOD_ACTOR, nod cancel --reason), and print on one line.
  const tasks = [
    task(5, {
      status: 'cancelled',
      finishedAt: at(1),
      error: 'cancelled by claude:aaaa1111: not\nnow\u001b[2J',
    }),
  ]
  const found = audit(
    [
      decision(1, 'permission', 1, 0.5, 'worker:2\u001b[31m', 'yes', 'Allow git push?\nthe rest'),
      decision(2, 'question', 1, 0.5, 'claude:aaaa1111', 'main\nwhy', 'Which branch?'),
      decision(3, 'question', 3.5, null, null, null, 'Go on?'),
      decision(4, 'land', 5, 2, null, 'yes', 'Push again?'),
      decision(6, 'question', 2, 1, null, '(dropped)'),
    ],
    [...tasks, task(6, { status: 'cancelled', finishedAt: at(1) })],
    [turn(7, 1, 'Decided: kept the flag — both work\u001b[2J\nNOD: done | ok')],
    [],
    NOW,
    1,
  )
  expect(auditLines(found, 1)).toEqual([
    `nod audit, the last 1 day (since ${SINCE})`,
    '',
    'decisions only a person answers, answered by a session or a worker:',
    '  d1 permission n1 by worker:2 [31m: yes',
    '    Allow git push?',
    '',
    'decisions a session or a worker answered:',
    '  d2 question n2 by claude:aaaa1111',
    '    asked: Which branch?',
    '    answer: main',
    '',
    'what workers decided themselves instead of asking:',
    '  n7 kept the flag — both work [2J',
    '',
    'decisions that waited over 2h00m, and those open:',
    '  d3 question n3 open 3h30m: Go on?',
    '  d4 land n4 answered after 3h00m by ?: Push again?',
    '',
    'tasks dropped or cancelled:',
    '  n5 cancelled by claude:aaaa1111: not now [2J: Task 5',
    '  n6 dropped by ?: Task 6',
  ])
  expect(auditLines(audit([], [], [], [], NOW, 1), 1)).toEqual([
    'nothing to look at in the last 1 day',
  ])
  expect(auditLines(audit([], [], [], [], NOW, 7), 7)).toEqual([
    'nothing to look at in the last 7 days',
  ])
})

test('nod audit shows what workers decided themselves, each line once a task, as of the turn that first reported it', () => {
  turns = 0
  const before = turn(20, 30, 'Decided: a — said yesterday\nNOD: question | Which one?')
  const again = turn(20, 1, 'Decided: a — said yesterday\n- Decided: b — new\nNOD: done | ok')
  const both = turn(21, 2, '**Decided:** c\nDecided: d\nNOD: done | ok')
  const repeated = turn(21, 1, 'Decided: c\nNOD: done | ok')
  // Another task's same words are its own choice.
  const other = turn(22, 1, 'Decided: c\nNOD: done | ok')
  const quoted = turn(23, 1, '```\nDecided: <what you chose> — <why>\n```\nNOD: done | ok')
  const none = turn(23, 1, null)
  const open = turn(24, null, 'Decided: e')
  const atStart = turn(25, 24, 'Decided: f\nNOD: done | ok')
  const beforeStart = {
    ...turn(26, 24, 'Decided: g\nNOD: done | ok'),
    finishedAt: '2026-12-16T08:59:59.999Z',
  }
  // Given in any order, read in the order the turns ran.
  const reports = [repeated, again, both, before, other, quoted, none, open, atStart, beforeStart]
  const found = audit([], [], reports, [], NOW, 1)
  expect(found.decided).toEqual([
    { task: 20, at: at(1), text: 'b — new' },
    { task: 21, at: at(2), text: 'c' },
    { task: 21, at: at(2), text: 'd' },
    { task: 22, at: at(1), text: 'c' },
    { task: 25, at: SINCE, text: 'f' },
  ])
  expect(audit([], [], reports, [], NOW, 2).decided.map((x) => [x.task, x.text])).toEqual([
    [20, 'a — said yesterday'],
    [20, 'b — new'],
    [21, 'c'],
    [21, 'd'],
    [22, 'c'],
    [25, 'f'],
    [26, 'g'],
  ])
  expect(auditLines(found, 1).slice(1)).toEqual([
    '',
    'what workers decided themselves instead of asking:',
    '  n20 b — new',
    '  n21 c',
    '  n21 d',
    '  n22 c',
    '  n25 f',
  ])
})

test('nod audit shows the messages the outbox has held unsent a day or more, whenever added, neither sent nor dropped', () => {
  // A message added `hours` before now, by `actor`, to made-up places and people.
  const message = (
    id: number,
    hours: number,
    o: Partial<OutboxItem> = {},
    createdAt = at(hours),
  ): OutboxItem => ({
    id,
    place: `https://chat.example.com/archives/C1/p${id}`,
    recipients: ['U1', 'U2'],
    body: 'body',
    requester: 'U1',
    purpose: `reply ${id}\u001b[2J`,
    source: null,
    afterId: null,
    sessionKey: null,
    projectId: null,
    actor: 'claude:aaaa1111',
    status: 'added',
    sentUrl: null,
    note: null,
    createdAt,
    closedAt: null,
    closedBy: null,
    ...o,
  })
  const outbox = [
    message(4, 30, { recipients: [] }),
    message(1, 24),
    message(2, 24, {}, new Date(NOW.getTime() - 24 * 3_600_000 + 1).toISOString()),
    message(3, 50, { status: 'sent' }),
    message(5, 72, { status: 'dropped' }),
    message(6, 1),
    message(7, 24 * 10, { actor: 'worker:9' }),
  ]
  const found = audit([], [], [], outbox, NOW, 1)
  expect(found.unsent.map((x) => [x.item, x.waitSecs, x.actor])).toEqual([
    [1, 24 * 3600, 'claude:aaaa1111'],
    [4, 30 * 3600, 'claude:aaaa1111'],
    [7, 240 * 3600, 'worker:9'],
  ])
  expect(found.unsent[0]).toEqual({
    item: 1,
    place: 'https://chat.example.com/archives/C1/p1',
    recipients: ['U1', 'U2'],
    purpose: 'reply 1\u001b[2J',
    actor: 'claude:aaaa1111',
    waitSecs: 24 * 3600,
  })
  // The days asked for do not change it: what waits, waits.
  expect(audit([], [], [], outbox, NOW, 7).unsent).toEqual(found.unsent)
  expect(auditLines(found, 1)).toEqual([
    `nod audit, the last 1 day (since ${SINCE})`,
    '',
    'messages in the outbox 1d0h or longer, neither sent nor dropped:',
    '  o1 waiting 1d0h, to https://chat.example.com/archives/C1/p1 for U1, U2, added by claude:aaaa1111',
    '    for: reply 1 [2J',
    '  o4 waiting 1d6h, to https://chat.example.com/archives/C1/p4, added by claude:aaaa1111',
    '    for: reply 4 [2J',
    '  o7 waiting 10d0h, to https://chat.example.com/archives/C1/p7 for U1, U2, added by worker:9',
    '    for: reply 7 [2J',
  ])
})

test('a wait reads in minutes, hours and minutes, or days and hours', () => {
  expect(
    [0, 59, 60 * 59 + 59, 3600, 2 * 3600 + 5 * 60, 86_399, 86_400, 3 * 86_400 + 4 * 3600].map(span),
  ).toEqual(['0m', '0m', '59m', '1h00m', '2h05m', '23h59m', '1d0h', '3d4h'])
})
