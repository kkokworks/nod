import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import {
  bind,
  isLive,
  kinds,
  leadOf,
  noticeChange,
  pidOf,
  readsOften,
  type SeatRead,
  seatName,
  sessionRows,
  showsBoard,
} from './hooks/shape'
import { langOf, WORDS } from './hooks/words'

const PANE = {
  plugin: 'nod-board',
  component: 'Pane',
  requestId: 'nod-board',
  props: {
    title: 'nod',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const
// /nod-board 를 사람이 입력한 것처럼.
const RUN = {
  command: 'nod-board',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const
const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const
// 도는 작업 n830 의 지금 시도가 01:30 에 시작했고(대기열에 든 것은 01:00), 지금은 01:42.
const NOW = Date.parse('2026-12-03T01:42:00.000Z')

const DB = {
  // 오늘 집중: 장부가 준 순서와 상관없이 번호 순으로 보인다.
  focus: [
    { id: 1210, title: '자료 읽기', projectId: null },
    { id: 1201, title: '초안 쓰기', projectId: 15 },
    { id: 1205, title: '답장 보내기', projectId: 3 },
  ],
  dueToday: [],
  running: 1,
  // 프로젝트 카드에 없는 결정도 센다.
  decisions: 2,
  projects: [
    // 프로젝트 세션은 없고 보조만 살아 있다.
    {
      id: 3,
      title: 'api-server — 긴 결과 설명',
      next: 3,
      waiting: 1,
      sockets: [],
      helpers: [{ name: '리뷰어', socket: '/tmp/cc-socks/333.sock' }],
      tasks: [],
    },
    // 프로젝트 세션은 살아 있고, 보조는 끝나 소켓이 없다.
    {
      id: 15,
      title: 'web-app',
      next: 34,
      waiting: 15,
      sockets: ['/tmp/cc-socks/111.sock'],
      helpers: [{ name: '문서', socket: null }],
      tasks: [
        {
          id: 830,
          status: 'running',
          title: '느린 화면 원인 찾기',
          startedAt: '2026-12-03T01:30:00.000Z',
          question: null,
        },
        {
          id: 831,
          status: 'needs_decision',
          title: '배포 확인',
          startedAt: '2026-12-03T01:10:00.000Z',
          question: '배포해도 될까요?\n검사는 모두 통과했습니다.',
        },
      ],
    },
    {
      id: 1,
      title: '블로그',
      next: 0,
      waiting: 8,
      sockets: ['/tmp/cc-socks/222.sock'],
      helpers: [],
      tasks: [],
    },
  ],
  // 이 세션은 장부에서 오케스트레이터가 아니고, 릴레이도 없다.
  orchestrator: null,
  relays: [],
  // 장부가 준 순서와 상관없이 새것(id 가 큰 것)부터 보인다.
  recent: [
    { id: 40, kind: 'succeeded', taskId: 820, title: '로그 정리', at: '10:30' },
    { id: 44, kind: 'decision', taskId: 831, title: '배포 확인', at: '10:41' },
    { id: 36, kind: 'decision', taskId: 812, title: '옛 결정', at: '12-02' },
    { id: 42, kind: 'error', taskId: 825, title: '빌드 고치기', at: '10:35' },
    { id: 38, kind: 'succeeded', taskId: 815, title: '어제 끝난 일', at: '12-02' },
  ],
}
// 이 보드를 띄운 세션은 오케스트레이터 lead 이고, 그 보조 mail(소켓 없음)·notes(작업 셋)와 릴레이
// 둘이 있다. mail-relay 는 소켓은 있지만 그 pid 의 claude 가 끝났다. 보조와 릴레이는 장부가 이름 순으로 준다.
const SESSIONS_DB = {
  ...DB,
  orchestrator: {
    name: 'lead',
    socket: '/tmp/cc-socks/444.sock',
    helpers: [
      { name: 'mail', socket: null, tasks: [] },
      {
        name: 'notes',
        socket: '/tmp/cc-socks/555.sock',
        tasks: ['running', 'needs_decision', 'running'],
      },
    ],
  },
  relays: [
    { name: 'chat-relay', socket: '/tmp/cc-socks/666.sock' },
    { name: 'mail-relay', socket: '/tmp/cc-socks/777.sock' },
  ],
}
// 아무 작업도 돌지 않는 장부.
const IDLE_DB = {
  ...DB,
  running: 0,
  decisions: 0,
  projects: DB.projects.map((p) => ({ ...p, tasks: [] })),
}
const CHECK = JSON.stringify({
  inbox: 2,
  overdue: [
    { id: 1150, title: '나중 마감', projectId: null, due: '2026-11-28', scheduled: null },
    { id: 1030, title: '먼저 마감', projectId: 15, due: '2026-11-27', scheduled: null },
  ],
  untold: [{ project: { id: 3 }, count: 1 }],
})
function ran(stdout: string, exitCode = 0) {
  return {
    value: {
      exitCode,
      stdout,
      stderr: exitCode === 0 ? '' : 'database is locked',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }
}

// 장부가 아는 이 세션의 자리: 오케스트레이터 lead.
const LEAD_ME: SeatRead = {
  role: 'orchestrator',
  name: 'lead',
  project: null,
  orchestrator: null,
  charge: null,
}

type Host = {
  // null 이면 엔진이 세션 ID 를 주지 못한다(장부가 이 세션을 모른다).
  session?: string | null
  dbExit?: number
  env?: Record<string, string>
  check?: string
  db?: unknown
  draft?: string
  // Claude Code 의 language 설정(/config 의 행). 기본은 korean, null 이면 엔진이 /config 행을 주지 못한다.
  language?: string | null
}

function fakeHost(on: On, host: Host = {}) {
  const calls = {
    registered: 0,
    opened: 0,
    ledgers: [] as string[],
    sqls: [] as string[],
    seats: 0,
    boards: [] as string[],
    closed: 0,
    fills: [] as unknown[],
    // 입력창 아래 안내줄($.ui.status)에 쓴 글, undefined 는 지움.
    statuses: [] as (string | undefined)[],
  }
  // 시험 도중에 바꿀 수 있게: 장부 읽기의 종료 코드, date 가 답하는 시각, 그리고 isHeld 인 동안
  // 시작한 장부 읽기는 release 까지 붙잡는다(그 답은 시작할 때의 값으로).
  const held: (() => void)[] = []
  const state = {
    // nod board 가 고른 자리(null: 아무도 고르지 않음).
    seat: null as string | null,
    dbExit: host.dbExit ?? 0,
    at: '10:42',
    isHeld: false,
    release: () => {
      state.isHeld = false
      for (const go of held.splice(0)) go()
    },
  }
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, host.env ?? { HOME: '/home/someone', NOD_HOME: '/data/nod' })
  on('command.register', () => {
    calls.registered++
    return { value: { command: 'nod-board' } }
  })
  on('ui.open', () => {
    calls.opened++
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    calls.closed++
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    calls.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: [{ id: 'nod-board', title: 'nod', isShown: true, isFocused: false, isPlaced: true }],
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('config.list', () => {
    if (host.language === null) throw new Error('no config rows')
    const value = host.language ?? 'korean'
    const provider = { plugin: 'engine', tier: 'core' } as const
    return {
      value: [
        { key: 'language', label: 'Language', kind: 'text', value, provider, isLocked: false },
      ],
    }
  })
  // 이 세션의 ID: nod open 이 --session-id 로 넘겨 장부의 sessions.session_key 에도 있는 값.
  on('session.id', () => {
    if (host.session === null) throw new Error('no session id')
    return { value: host.session ?? 'key-lead' }
  })
  // 사람의 입력창 대신: 쓰던 글은 draft, 채운 것은 fills 에 남긴다.
  on('prompt.read', () => ({ value: { text: host.draft ?? '', cursor: 0 } }))
  on('prompt.fill', (_, e) => {
    calls.fills.push({ text: e.text, mode: e.mode })
    return { isFilled: true }
  })
  on('process.run', (_, e) => {
    const [bin, first, ledger] = e.argv
    // 보드 자리를 가볍게 읽기(SEAT_SQL). 장부 읽기의 실패(dbExit)는 무거운 읽기에만.
    if (bin === '/usr/bin/sqlite3' && (e.argv[3] ?? '').includes('board_seat')) {
      calls.seats++
      calls.sqls.push(e.argv[3] ?? '')
      const me = host.session === null ? null : LEAD_ME
      return ran(JSON.stringify({ seat: state.seat, me }))
    }
    if (bin === 'nod' && first === 'board') {
      calls.boards.push(e.argv[2] ?? '')
      state.seat = e.argv[2] ?? null
      return ran('')
    }
    if (bin === '/usr/bin/sqlite3') {
      calls.ledgers.push(ledger ?? '')
      calls.sqls.push(e.argv[3] ?? '')
      const answer = ran(JSON.stringify(host.db ?? DB), state.dbExit)
      if (!state.isHeld) return answer
      return new Promise<typeof answer>((resolve) => held.push(() => resolve(answer)))
    }
    if (bin === '/bin/date') return ran(`${state.at}\n`)
    // 111·333·444·555·666 은 살아 있는 claude, 222 는 다른 프로그램이 같은 pid 를 씀, 777 은 끝남.
    // 물은 pid 만 답한다.
    if (bin === '/bin/ps') {
      const procs: Record<string, string> = {
        '111': 'claude',
        '222': 'zsh',
        '333': 'claude',
        '444': 'claude',
        '555': 'claude',
        '666': 'claude',
      }
      const asked = (e.argv[2] ?? '').split(',')
      return ran(
        asked.flatMap((pid) => (procs[pid] ? [`  ${pid} ${procs[pid]}\n`] : [])).join(''),
        1,
      )
    }
    // nod 는 PATH 에서 찾는다.
    if (bin === 'nod' && first === 'todo') return ran(host.check ?? CHECK)
    // 그 밖의 명령(작업마다 git 을 띄우는 nod ls 등)은 부르면 실패한다.
    return ran('', 127)
  })
  return { calls, clock, state }
}

type Drawing = {
  findAll: (q: { type: 'Text' }) => Promise<{ text: string; props: Record<string, unknown> }[]>
}
const textsOf = async (ui: Drawing) => (await ui.findAll({ type: 'Text' })).map((t) => t.text)
// 읽은 시각의 색. 그 시각을 감싼 Text 들도 같은 글을 품어서 글이 꼭 같은 것을 고른다.
const atColor = async (ui: Drawing, at = '10:42') =>
  (await ui.findAll({ type: 'Text' })).find((t) => t.text === ` · ${at}`)?.props.color

test('세션이 열리면 명령과 창을 만들고, 장부는 NOD_HOME 에서 읽는다', async ($, on) => {
  const { calls } = fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)
  expect(calls.registered).toBe(1)
  expect(calls.opened).toBeGreaterThan(0)
  expect(calls.ledgers.at(-1)).toBe('/data/nod/nod.db')
})

test('NOD_HOME 이 없으면 장부는 ~/.nod 에 있다', async ($, on) => {
  const { calls } = fakeHost(on, { env: { HOME: '/home/someone' } })
  await $.session.start(START)
  await $.command.run(RUN)
  expect(calls.ledgers.at(-1)).toBe('/home/someone/.nod/nod.db')
})

test('nod 패널에 상태와 숫자 요약, 넓은 창에는 작업 카드(결정 대기 먼저), 프로젝트와 마감 지남 패널', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = await textsOf(ui)
    expect(texts).toContain('● 1 도는 중')
    expect(texts).toContain(' · 10:42')
    // 라벨 뒤 숫자: 집중 3, 마감 지남 2, 결정 2(프로젝트에 없는 n826 도 센다).
    expect(texts).toContain('집중 3')
    expect(texts).toContain('마감 지남 2')
    expect(texts).toContain('결정 2')
    // 카드는 결정 대기가 도는 작업보다 앞.
    const cards = texts.filter((t) => t === '배포 확인' || t === '느린 화면 원인 찾기')
    expect(cards.slice(0, 2)).toEqual(['배포 확인', '느린 화면 원인 찾기'])
    expect(texts).toContain('◆ 결정 대기')
    expect(texts).toContain('◐ 도는 중')
    expect(texts).toContain('n830')
    // 제목 끝의 « — 설명» 은 떼고 보인다.
    expect((await ui.find({ type: 'Text', text: /^p3/ }))?.text).toBe('p3 api-server')
    expect(texts).toContain('못 전한 말 1')
    expect(texts).toContain('다음 행동 없음')
    // 프로젝트 줄은 작업을 글리프 개수로만.
    expect(texts).toContain('◆1')
    expect(texts).toContain('◐1')
    // 마감 지남은 오래된 것부터, 프로젝트가 있으면 p<번호>. 최근 기록에도 날짜가, 오늘 집중에도
    // 할 일 번호가 있어 그 패널 제목부터 본다.
    const due = texts.slice(texts.lastIndexOf('마감 지남'))
    expect(due.find((t) => /^\d\d-\d\d$/.test(t))).toBe('11-27')
    expect(due.filter((t) => /^t\d+$/.test(t))).toEqual(['t1030', 't1150'])
    expect(due.filter((t) => /^p\d+$/.test(t))).toEqual(['p15'])
    // 도는 작업이 있어도 최근 기록 패널이 있다.
    expect(texts).toContain('최근 기록')
    await ui.unmount()
  }
})

test('보조 세션은 프로젝트 줄 아래에 ●/○ 와 이름으로 보이고, 프로젝트 줄의 ● 는 프로젝트 세션만 뜻한다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = await textsOf(ui)
    const rows = ['p3 api-server', '리뷰어', 'p15 web-app', '문서', 'p1 블로그']
    // 카드에도 프로젝트 이름이 있어 프로젝트 패널부터 본다.
    const panel = texts.slice(texts.indexOf('프로젝트'))
    expect(panel.filter((t) => rows.includes(t))).toEqual(rows)
    // p3 은 보조만 살아 있어 ○, 그 보조 리뷰어는 ●. p15 는 ●, 소켓이 없는 보조 문서는 ○.
    const dots = (await ui.findAll({ type: 'Text', text: /^[●○]$/ })).map((t) => t.text)
    expect(dots).toEqual(['○', '●', '●', '○', '○'])
    await ui.unmount()
  }
})

test('좁은 창에 카드가 다 안 들어가면 작업을 한 줄씩 목록으로 보인다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, bodyColumns: 40 },
    surface: 'terminal',
  })
  const texts = await textsOf(ui)
  expect(texts).toContain('작업 2')
  expect(texts).toContain('◆')
  expect(texts).toContain('n831')
  expect(texts).not.toContain('◆ 결정 대기')
  // 목록에서도 결정 줄 아래에 질문이 있고, 누를 수 있다.
  expect((await ui.find({ key: 'answer-831' }))?.text).toBe('배포해도 될까요?')
  await ui.unmount()
})

test('마감 지난 것이 없으면 그 패널은 그리지 않는다', async ($, on) => {
  fakeHost(on, { check: JSON.stringify({ inbox: 0, overdue: [], untold: [] }) })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  // 요약의 「마감 지남 0」 은 남고, 패널 제목 「마감 지남」 은 없다.
  expect(texts).toContain('마감 지남 0')
  expect(texts).not.toContain('마감 지남')
  // 할 일 번호는 오늘 집중의 것뿐이다.
  expect(texts.filter((t) => /^t\d+$/.test(t))).toEqual(['t1201', 't1205', 't1210'])
  await ui.unmount()
})

test('오늘 집중 패널은 마감 지남 위에 할 일을 번호 순으로 t<번호>·제목·p<프로젝트>로 보인다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = await textsOf(ui)
    expect(texts).toContain('오늘 집중 3')
    // 오늘 집중 패널에서 마감 지남 패널 제목까지: 비면 순서가 틀린 것이다.
    const focus = texts.slice(texts.indexOf('오늘 집중'), texts.lastIndexOf('마감 지남'))
    expect(focus.filter((t) => /^t\d+$/.test(t))).toEqual(['t1201', 't1205', 't1210'])
    expect(focus.filter((t) => ['초안 쓰기', '답장 보내기', '자료 읽기'].includes(t))).toEqual([
      '초안 쓰기',
      '답장 보내기',
      '자료 읽기',
    ])
    // 프로젝트가 없는 t1210 은 p 칸이 없다.
    expect(focus.filter((t) => /^p\d+$/.test(t))).toEqual(['p15', 'p3'])
    // 오늘 집중에는 날짜 칸이 없다.
    expect(focus.filter((t) => /^\d\d-\d\d$/.test(t))).toEqual([])
    await ui.unmount()
  }
})

test('오늘 마감 패널은 오늘 집중과 마감 지남 사이에 장부가 준 순위대로 8줄까지 보인다', async ($, on) => {
  // 순위는 뒤섞어 준다: 1510 이 1위, 1501 이 10위.
  const dueToday = Array.from({ length: 10 }, (_, i) => ({
    id: 1501 + i,
    title: `오늘 할 일 ${i + 1}`,
    projectId: i === 9 ? 15 : null,
    rank: 10 - i,
  }))
  fakeHost(on, { db: { ...DB, dueToday } })
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = await textsOf(ui)
    const from = texts.indexOf('오늘 마감')
    expect(from).toBeGreaterThan(texts.indexOf('오늘 집중'))
    const due = texts.slice(from, texts.lastIndexOf('마감 지남'))
    expect(due.filter((t) => /^t\d+$/.test(t))).toEqual(
      [1510, 1509, 1508, 1507, 1506, 1505, 1504, 1503].map((id) => `t${id}`),
    )
    expect(due.filter((t) => /^p\d+$/.test(t))).toEqual(['p15'])
    expect(due).toContain('외 2건')
    // 모두 오늘이라 날짜 칸이 없다.
    expect(due.filter((t) => /^\d\d-\d\d$/.test(t))).toEqual([])
    await ui.unmount()
  }
})

test('오늘 마감이 없으면 그 패널은 그리지 않는다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await textsOf(ui)).not.toContain('오늘 마감')
  await ui.unmount()
})

test('오늘 집중이 없으면 그 패널은 그리지 않는다', async ($, on) => {
  fakeHost(on, { db: { ...DB, focus: [] } })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  expect(texts).toContain('집중 0')
  expect(texts).not.toContain('오늘 집중')
  // 할 일 번호는 마감 지남의 것뿐이다.
  expect(texts.filter((t) => /^t\d+$/.test(t))).toEqual(['t1030', 't1150'])
  await ui.unmount()
})

test('오늘 집중과 마감 지남은 8줄까지 보이고 나머지는 「외 N건」으로 센다', async ($, on) => {
  const focus = Array.from({ length: 11 }, (_, i) => ({
    id: 1300 + i,
    title: `집중 할 일 ${i + 1}`,
    projectId: null,
  }))
  const overdue = Array.from({ length: 9 }, (_, i) => ({
    id: 1400 + i,
    title: `마감 할 일 ${i + 1}`,
    projectId: null,
    due: `2026-11-${10 + i}`,
    scheduled: null,
  }))
  fakeHost(on, {
    db: { ...DB, focus },
    check: JSON.stringify({ inbox: 0, overdue, untold: [] }),
  })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  // 머리 줄의 수는 목록 전체의 길이.
  expect(texts).toContain('집중 11')
  expect(texts).toContain('마감 지남 9')
  const shown = texts.filter((t) => /^t\d+$/.test(t))
  expect(shown.filter((t) => t.startsWith('t13'))).toHaveLength(8)
  expect(shown.filter((t) => t.startsWith('t14'))).toHaveLength(8)
  expect(texts.filter((t) => /^외 \d+건$/.test(t))).toEqual(['외 3건', '외 1건'])
  await ui.unmount()
})

test('가장 좁은 창에서는 할 일 줄의 p 칸을 빼고, 제목만 잘리며 번호·날짜 칸은 줄지 않는다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  // 창 폭은 24칸 밑으로 내려가지 않는다(W). 시험 키트는 칠하지 않아 줄의 모양(속성)으로 본다.
  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, bodyColumns: 10 },
    surface: 'terminal',
  })
  expect((await ui.find({ type: 'Text', text: '초안 쓰기' }))?.props.wrap).toBe('truncate-end')
  // 줄은 그 번호를 품은 Box 가운데 칸이 여럿인 가장 안쪽 것.
  const row = async (id: string) =>
    (await ui.findAll({ type: 'Box', text: id })).findLast((b) => b.children.length > 1)
  const shrinks = (b: { children: unknown[] } | undefined) =>
    ((b?.children ?? []) as { props: Record<string, unknown> }[]).map((c) => c.props.flexShrink)
  // 프로젝트가 있는 할 일도 p 칸이 없다. 날짜·t 칸은 줄지 않고(flexShrink 0) 제목 칸만 줄어든다.
  const focusRow = await row('t1201')
  expect(focusRow?.text).toBe('t1201초안 쓰기')
  expect(focusRow?.props.flexWrap).toBeUndefined()
  expect(shrinks(focusRow)).toEqual([0, 1])
  const dueRow = await row('t1030')
  expect(dueRow?.text).toBe('11-27t1030먼저 마감')
  expect(shrinks(dueRow)).toEqual([0, 0, 1])
  await ui.unmount()
})

test('읽기가 실패하면 그 이유를 창에 보인다', async ($, on) => {
  fakeHost(on, { dbExit: 1 })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /읽기 실패/ }))?.text).toContain('database is locked')
  await ui.unmount()
})

test('결정 카드는 질문의 첫 줄을 보이고, 누르면 입력창 끝에 「n<작업> 결정 답: 」 을 채운다', async ($, on) => {
  const { calls } = fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ key: 'answer-831' }))?.text).toBe('배포해도 될까요?')
    // 질문은 결정 대기 카드에만.
    expect(await ui.find({ key: 'answer-830' })).toBeUndefined()
    await ui.press({ key: 'answer-831' })
    await ui.unmount()
  }
  // 사람이 쓰던 글은 지우지 않는다(append).
  expect(calls.fills).toEqual([
    { text: 'n831 결정 답: ', mode: 'append' },
    { text: 'n831 결정 답: ', mode: 'append' },
  ])
})

test('입력창에 쓰던 글이 있으면 줄을 바꿔 그 뒤에 채운다', async ($, on) => {
  const { calls } = fakeHost(on, { draft: '먼저 쓰던 말' })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'answer-831' })
  await ui.unmount()
  expect(calls.fills).toEqual([{ text: '\nn831 결정 답: ', mode: 'append' }])
})

test('작업이 돌 때는 10초마다 읽는다', async ($, on) => {
  const { calls, clock } = fakeHost(on)
  await $.session.start(START)
  await clock.settle()
  expect(calls.ledgers).toHaveLength(1)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(2)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(3)
})

test('도는 작업이 없으면 2분마다 읽는다', async ($, on) => {
  const { calls, clock } = fakeHost(on, { db: IDLE_DB })
  await $.session.start(START)
  await clock.settle()
  expect(calls.ledgers).toHaveLength(1)
  await clock.advance(110_000)
  expect(calls.ledgers).toHaveLength(1)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(2)
  await clock.advance(110_000)
  expect(calls.ledgers).toHaveLength(2)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(3)
})

test('읽기가 실패해 지난 값이 남으면 읽은 시각을 호박색으로 보인다', async ($, on) => {
  const { clock, state } = fakeHost(on)
  await $.session.start(START)
  await clock.settle()

  const fresh = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await atColor(fresh)).toBe('subtle')
  await fresh.unmount()

  state.dbExit = 1
  await clock.advance(10_000)
  const stale = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await atColor(stale)).toBe('warning')
  expect(await stale.find({ type: 'Text', text: /지난 값 표시 중/ })).toBeDefined()
  await stale.unmount()
})

test('마지막으로 읽은 지 지금 간격의 두 배가 지나면 열려 있는 창의 읽은 시각이 호박색이 된다', async ($, on) => {
  // 도는 작업이 있어 간격은 10초, 20초가 지나면 오래된 값.
  const { calls, clock, state } = fakeHost(on)
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await atColor(ui)).toBe('subtle')

  // 다음 읽기들이 끝나지 않아 값은 그대로인 채 시간이 간다. 실패도 아직 없다.
  state.isHeld = true
  await clock.advance(20_000)
  expect(await atColor(ui)).toBe('subtle')
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(4)
  expect(await atColor(ui)).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /읽기 실패/ })).toBeUndefined()

  // 붙잡힌 읽기가 끝나면 다시 새 값이다.
  state.release()
  await clock.settle()
  expect(await atColor(ui)).toBe('subtle')
  await ui.unmount()
})

test('먼저 시작한 읽기가 늦게 끝나면 그 결과는 버린다', async ($, on) => {
  const { calls, clock, state } = fakeHost(on)
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // 10초의 읽기는 붙잡히고, 20초의 읽기가 10:43 으로 먼저 끝난다.
  state.isHeld = true
  await clock.advance(10_000)
  state.isHeld = false
  state.at = '10:43'
  await clock.advance(10_000)
  expect(await atColor(ui, '10:43')).toBe('subtle')
  // 붙잡힌 10:42 의 읽기가 이제 끝나도 창은 10:43 이다.
  state.release()
  await clock.settle()
  expect(await atColor(ui, '10:43')).toBe('subtle')
  expect(await atColor(ui, '10:42')).toBeUndefined()

  // 붙잡힌 읽기가 늦게 실패해도 새 값에 실패를 붙이지 않는다.
  state.isHeld = true
  state.dbExit = 1
  await clock.advance(10_000)
  state.isHeld = false
  state.dbExit = 0
  state.at = '10:44'
  await clock.advance(10_000)
  state.release()
  await clock.settle()
  expect(calls.ledgers).toHaveLength(5)
  expect(await atColor(ui, '10:44')).toBe('subtle')
  expect(await ui.find({ type: 'Text', text: /읽기 실패/ })).toBeUndefined()

  // 늦게 시작한 읽기가 먼저 실패해도, 먼저 시작해 나중에 끝난 읽기의 값은 받고 실패 표시는 둔다.
  state.isHeld = true
  state.at = '10:45'
  await clock.advance(10_000)
  state.isHeld = false
  state.dbExit = 1
  await clock.advance(10_000)
  state.release()
  await clock.settle()
  expect(calls.ledgers).toHaveLength(7)
  expect(await atColor(ui, '10:45')).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /읽기 실패/ })).toBeDefined()
  await ui.unmount()
})

test('도는 작업의 시계는 지금 시도가 시작한 때부터 재고, 시도가 없으면 시계를 보이지 않는다', async ($, on) => {
  const db = {
    ...DB,
    projects: DB.projects.map((p) =>
      p.id === 15
        ? {
            ...p,
            tasks: [
              ...p.tasks,
              { id: 832, status: 'running', title: '막 받은 일', startedAt: null, question: null },
            ],
          }
        : p,
    ),
  }
  fakeHost(on, { db })
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 100 }, surface })
    // 대기열에 든 01:00 이 아니라 시도가 시작한 01:30 부터: 12분.
    expect((await ui.find({ type: 'Text', in: 'clock-830' }))?.text).toBe('12:00')
    expect(await ui.find({ key: 'clock-832' })).toBeUndefined()
    await ui.unmount()
  }
})

test('최근 기록은 끝남·결정 요청·오류를 새것부터 보이고, 도는 작업이 없어도 보인다', async ($, on) => {
  fakeHost(on, { db: IDLE_DB })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  const recent = texts.slice(texts.indexOf('최근 기록'), texts.indexOf('프로젝트'))
  expect(recent.filter((t) => /^n\d+$/.test(t))).toEqual(['n831', 'n825', 'n820', 'n815', 'n812'])
  expect(recent.filter((t) => /^[✓◆✕] /.test(t))).toEqual([
    '◆ 결정 요청',
    '✕ 오류',
    '✓ 끝남',
    '✓ 끝남',
    '◆ 결정 요청',
  ])
  expect(recent).toContain('10:41')
  expect(texts).toContain('○ 쉬는 중')
  await ui.unmount()
})

test('소켓 이름의 pid 가 claude 로 살아 있을 때만 켜짐이다', () => {
  expect(pidOf('/tmp/cc-socks/123.sock')).toBe('123')
  expect(pidOf('/tmp/cc-socks/inbox')).toBeNull()
  const alive = new Set(['123'])
  expect(isLive(alive, '/tmp/cc-socks/123.sock')).toBe(true)
  expect(isLive(alive, '/tmp/cc-socks/124.sock')).toBe(false)
  expect(isLive(alive, '/tmp/cc-socks/inbox')).toBe(false)
  expect(isLive(alive, null)).toBe(false)
})

test('작업은 상태마다 세어 결정 대기·오류·도는 중·대기열 차례로, 모르는 상태는 맨 뒤에 둔다', () => {
  expect(kinds(['queued', 'running', 'odd', 'needs_decision', 'running', 'error'])).toEqual([
    { status: 'needs_decision', count: 1 },
    { status: 'error', count: 1 },
    { status: 'running', count: 2 },
    { status: 'queued', count: 1 },
    { status: 'odd', count: 1 },
  ])
  expect(kinds([])).toEqual([])
})

test('세션 줄: 오케스트레이터와 보조(이름 순)에 켜짐·꺼짐을 붙이고, 릴레이는 꺼진 것부터 이름 순으로 둔다', () => {
  const alive = new Set(['1', '2', '4', '5'])
  // 장부가 준 차례와 상관없이.
  const orchestrator = {
    name: 'lead',
    socket: '/s/1.sock',
    helpers: [
      { name: 'notes', socket: '/s/2.sock', tasks: ['running'] },
      { name: 'mail', socket: null, tasks: [] },
    ],
  }
  const relays = [
    { name: 'd-relay', socket: '/s/5.sock' },
    { name: 'c-relay', socket: null },
    { name: 'b-relay', socket: '/s/4.sock' },
    { name: 'a-relay', socket: '/s/3.sock' },
  ]
  expect(sessionRows(orchestrator, relays, alive)).toEqual({
    orchestrator: {
      name: 'lead',
      isLive: true,
      helpers: [
        { name: 'mail', isLive: false, tasks: [] },
        { name: 'notes', isLive: true, tasks: ['running'] },
      ],
    },
    relays: [
      { name: 'a-relay', isLive: false },
      { name: 'c-relay', isLive: false },
      { name: 'b-relay', isLive: true },
      { name: 'd-relay', isLive: true },
    ],
  })
  expect(sessionRows(null, [], alive)).toEqual({ orchestrator: null, relays: [] })
})

test('도는 작업이 있거나, 막 떴는데 이 오케스트레이터 줄이나 그 보조 줄이 꺼짐일 때만 짧은 간격으로 읽는다', () => {
  const lead = (isLive: boolean, ...helpers: boolean[]) => ({
    name: 'lead',
    isLive,
    helpers: helpers.map((on, i) => ({ name: `h${i}`, isLive: on, tasks: [] })),
  })
  expect(readsOften(null, true)).toBe(false)
  expect(readsOften({ running: 0, orchestrator: null }, true)).toBe(false)
  expect(readsOften({ running: 0, orchestrator: lead(true) }, true)).toBe(false)
  expect(readsOften({ running: 0, orchestrator: lead(false) }, true)).toBe(true)
  expect(readsOften({ running: 0, orchestrator: lead(false) }, false)).toBe(false)
  expect(readsOften({ running: 2, orchestrator: lead(true) }, false)).toBe(true)
  // 보조에서 뜬 보드: 시작 훅이 그 보조의 소켓을 적기 전.
  expect(readsOften({ running: 0, orchestrator: lead(true, true, false) }, true)).toBe(true)
  expect(readsOften({ running: 0, orchestrator: lead(true, true, false) }, false)).toBe(false)
  expect(readsOften({ running: 0, orchestrator: lead(true, true, true) }, true)).toBe(false)
})

test('이 오케스트레이터 줄이 꺼짐이면 도는 작업이 없어도 10초마다 읽고, 켜지면 2분마다로 돌아간다', async ($, on) => {
  // 보드가 nod 의 시작 훅보다 먼저 읽어 이 세션의 소켓이 장부에 아직 없다. 보조는 켜진 것만: 꺼진 보조도
  // 막 뜬 동안은 자주 읽게 한다.
  const lead = SESSIONS_DB.orchestrator
  const quiet = {
    ...SESSIONS_DB,
    running: 0,
    orchestrator: { ...lead, helpers: lead.helpers.filter((h) => h.socket !== null) },
  }
  const host: Host = { db: { ...quiet, orchestrator: { ...quiet.orchestrator, socket: null } } }
  const { calls, clock } = fakeHost(on, host)
  await $.session.start(START)
  await clock.settle()
  expect(calls.ledgers).toHaveLength(1)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(2)
  // 시작 훅이 소켓을 적었다: 이 읽기로 켜짐이 되고, 그 뒤는 2분마다.
  host.db = quiet
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(3)
  await clock.advance(110_000)
  expect(calls.ledgers).toHaveLength(3)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(4)
})

test('이 오케스트레이터 줄이 뜬 뒤 2분이 지나도록 꺼짐이면 다시 2분마다 읽는다', async ($, on) => {
  const quiet = { ...SESSIONS_DB, running: 0 }
  const { calls, clock } = fakeHost(on, {
    db: { ...quiet, orchestrator: { ...quiet.orchestrator, socket: null } },
  })
  await $.session.start(START)
  await clock.settle()
  // 0초와 10초마다 110초까지: 12번.
  await clock.advance(110_000)
  expect(calls.ledgers).toHaveLength(12)
  // 120초부터는 막 뜬 때가 아니다: 마지막 읽기(110초)에서 2분 뒤인 230초에 읽는다.
  await clock.advance(110_000)
  expect(calls.ledgers).toHaveLength(12)
  await clock.advance(10_000)
  expect(calls.ledgers).toHaveLength(13)
})

test('이 오케스트레이터 줄이 꺼짐이라 10초마다 읽는 동안은 20초가 지나면 읽은 시각이 호박색이 된다', async ($, on) => {
  const quiet = { ...SESSIONS_DB, running: 0 }
  const { clock, state } = fakeHost(on, {
    db: { ...quiet, orchestrator: { ...quiet.orchestrator, socket: null } },
  })
  await $.session.start(START)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await atColor(ui)).toBe('subtle')
  // 다음 읽기들이 끝나지 않는다. 쉴 때의 간격(2분)이면 4분까지는 새 값으로 보였다.
  state.isHeld = true
  await clock.advance(30_000)
  expect(await atColor(ui)).toBe('warning')
  state.release()
  await clock.settle()
  await ui.unmount()
})

test('장부가 모르는 세션(엔진이 세션 ID 를 주지 못함)은 창을 띄우지 않고 장부도 읽지 않으며, /nod-board 는 옮기지 못한다고 답한다', async ($, on) => {
  const { calls, clock } = fakeHost(on, { session: null, db: SESSIONS_DB })
  await $.session.start(START)
  await clock.advance(30_000)
  expect(calls.sqls.at(-1)).toContain("s.session_key = ''")
  const result = await $.command.run(RUN)
  expect(result?.text).toContain('nod 장부가 이 세션을 몰라')
  expect([calls.opened, calls.ledgers.length, calls.boards]).toEqual([0, 0, []])
})

test('자리 읽기에는 이 세션의 ID 를, 장부 읽기에는 보드가 보일 오케스트레이터 이름을 SQL 문자열로 넣는다', async ($, on) => {
  expect(bind('where a = :me or b = :me', 'me', "it's")).toBe("where a = 'it''s' or b = 'it''s'")
  expect(bind('where a = :me', 'me', '$&')).toBe("where a = '$&'")
  expect(bind('where a = :lead', 'lead', null)).toBe('where a = null')

  const { calls } = fakeHost(on, { session: 'key-lead' })
  await $.session.start(START)
  await $.command.run(RUN)
  const [seatSql, sql] = [calls.sqls.find((q) => q.includes('board_seat')), calls.sqls.at(-1)]
  expect(seatSql).toContain("s.session_key = 'key-lead'")
  expect(sql).toContain("n.name = 'lead'")
  expect([seatSql, sql].some((q) => q?.includes(':me') || q?.includes(':lead'))).toBe(false)
})

test('보드 자리 판정: 고른 자리가 이 세션의 자리일 때만, 아무도 고르지 않았으면 오케스트레이터마다', () => {
  const seat = (role: string, name: string, more: Partial<SeatRead> = {}): SeatRead => ({
    role,
    name,
    project: null,
    orchestrator: null,
    charge: null,
    ...more,
  })
  const orch = seat('orchestrator', 'orch')
  const helper = seat('helper', 'orch-helper', { orchestrator: 'orch' })
  const project = seat('project', 'Site', { project: 3, charge: 'orch' })
  const projectHelper = seat('helper', 'review', { project: 3, charge: 'orch' })
  const relay = seat('relay', 'gate')
  const all = [orch, helper, project, projectHelper, relay]

  expect(all.map(seatName)).toEqual(['orch', 'orch-helper', 'p3', 'review', 'gate'])
  expect(all.map((me) => showsBoard(null, me))).toEqual([true, false, false, false, false])
  expect(all.map((me) => showsBoard('orch-helper', me))).toEqual([false, true, false, false, false])
  expect(all.map((me) => showsBoard('p3', me))).toEqual([false, false, true, false, false])
  expect(showsBoard(null, null)).toBe(false)
  // 어느 세션에서 떠도 같은 오케스트레이터, 찾지 못하면 null.
  expect([...all, null].map(leadOf)).toEqual(['orch', 'orch', 'orch', 'orch', null, null])
})

test('nod board 로 자리가 옮겨 가면 다음 시계에 창을 닫고 장부를 더 읽지 않으며, 돌아오면 다시 연다', async ($, on) => {
  const { calls, clock, state } = fakeHost(on)
  await $.session.start(START)
  await clock.settle()
  expect([calls.opened, calls.ledgers.length, calls.closed]).toEqual([1, 1, 0])
  state.seat = 'orch-helper'
  await clock.advance(10_000)
  expect(calls.closed).toBe(1)
  await clock.advance(300_000)
  expect(calls.ledgers).toHaveLength(1)
  state.seat = 'lead'
  await clock.advance(10_000)
  expect([calls.opened, calls.ledgers.length]).toEqual([2, 2])
})

test('/nod-board 는 이 세션의 자리로 nod board 를 돌리고 창을 연다', async ($, on) => {
  const { calls } = fakeHost(on)
  await $.session.start(START)
  const result = await $.command.run(RUN)
  expect(calls.boards).toEqual(['lead'])
  expect(result?.text).toContain('nod 보드를 이 세션(lead)으로 옮기고')
})

test('허브 패널은 최근 기록과 프로젝트 사이에 이 오케스트레이터, 그 아래 보조와 작업, 꺼진 릴레이부터 릴레이를 보인다', async ($, on) => {
  fakeHost(on, { db: SESSIONS_DB })
  await $.session.start(START)
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = await textsOf(ui)
    const panel = texts.slice(texts.indexOf('허브'), texts.indexOf('프로젝트'))
    expect(panel.indexOf('허브')).toBe(0)
    expect(texts.indexOf('최근 기록')).toBeLessThan(texts.indexOf('허브'))
    expect(panel).toContain(' 릴레이 꺼짐 1')
    const shown = ['lead', 'mail', 'notes', 'mail-relay', 'chat-relay']
    expect(panel.filter((t) => shown.includes(t))).toEqual(shown)
    const roles = ['오케스트레이터', '보조', '릴레이', '릴레이 꺼짐']
    expect(panel.filter((t) => roles.includes(t))).toEqual([
      '오케스트레이터',
      '보조',
      '보조',
      '릴레이 꺼짐',
      '릴레이',
    ])
    // notes 몫의 작업은 글리프 개수로, 결정 대기부터.
    expect(panel.filter((t) => /^[◆✕◐…]\d+$/.test(t))).toEqual(['◆1', '◐2'])
    // lead ●, mail ○, notes ●, mail-relay ○(호박색), chat-relay ●. 그 뒤는 프로젝트 패널의 것.
    const dots = await ui.findAll({ type: 'Text', text: /^[●○]$/ })
    expect(dots.slice(0, 5).map((t) => [t.text, t.props.color])).toEqual([
      ['●', 'success'],
      ['○', 'inactive'],
      ['●', 'success'],
      ['○', 'warning'],
      ['●', 'success'],
    ])
    // 꺼진 릴레이는 제목의 수와 그 줄의 역할 칸 모두 호박색.
    const offs = await ui.findAll({ type: 'Text', text: /^ ?릴레이 꺼짐/ })
    expect(offs.map((t) => [t.text, t.props.color])).toEqual([
      [' 릴레이 꺼짐 1', 'warning'],
      ['릴레이 꺼짐', 'warning'],
    ])
    await ui.unmount()
  }
})

test('오케스트레이터가 아닌 세션에서는 허브 패널에 릴레이만 보인다', async ($, on) => {
  fakeHost(on, { db: { ...SESSIONS_DB, orchestrator: null } })
  await $.session.start(START)
  await $.command.run(RUN)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  const panel = texts.slice(texts.indexOf('허브'), texts.indexOf('프로젝트'))
  expect(panel.filter((t) => ['lead', 'notes', 'mail-relay', 'chat-relay'].includes(t))).toEqual([
    'mail-relay',
    'chat-relay',
  ])
  expect(panel).not.toContain('오케스트레이터')
  await ui.unmount()
})

test('허브 패널은 오케스트레이터도 릴레이도 없으면 그리지 않는다', async ($, on) => {
  fakeHost(on)
  await $.session.start(START)
  await $.command.run(RUN)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await textsOf(ui)).not.toContain('허브')
  await ui.unmount()
})

test('가장 좁은 창에서도 세션 줄은 이름만 잘리고 켜짐 점·역할·작업 칸은 줄지 않으며, 오케스트레이터와 보조 줄은 역할 칸을 뺀다', async ($, on) => {
  fakeHost(on, { db: SESSIONS_DB })
  await $.session.start(START)
  await $.command.run(RUN)

  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, bodyColumns: 10 },
    surface: 'terminal',
  })
  // 줄은 그 이름을 품은 Box 가운데 칸이 여럿인 가장 안쪽 것.
  const row = async (name: string) =>
    (await ui.findAll({ type: 'Box', text: name })).findLast((b) => b.children.length > 1)
  const shrinks = (b: { children: unknown[] } | undefined) =>
    ((b?.children ?? []) as { props: Record<string, unknown> }[]).map((c) => c.props.flexShrink)
  for (const [name, text] of [
    ['lead', '●lead'],
    ['notes', '●notes◆1◐2'],
    ['mail-relay', '○mail-relay릴레이 꺼짐'],
  ] as const) {
    const line = await row(name)
    expect(line?.text).toBe(text)
    expect(line?.props.flexWrap).toBeUndefined()
    expect(shrinks(line)).toEqual([0, 1, 0])
    expect((await ui.find({ type: 'Text', text: name }))?.props.wrap).toBe('truncate-end')
  }
  await ui.unmount()
})

test('보드의 언어: Claude Code 의 language 설정, 없으면 NOD_LANG, 그다음 LANG. ko·한국으로 시작하면 한국어, 그 밖은 영어', () => {
  expect(langOf('korean', 'en', 'en_US.UTF-8')).toBe('ko')
  expect(langOf('Korean')).toBe('ko')
  expect(langOf('한국어')).toBe('ko')
  // 설정이 있으면 환경 변수는 보지 않는다.
  expect(langOf('english', 'ko', 'ko_KR.UTF-8')).toBe('en')
  expect(langOf('japanese', 'ko', 'ko_KR.UTF-8')).toBe('en')
  // 설정을 비워 두면 /config 행은 「Default (English)」 를 준다: 고르지 않은 것.
  expect(langOf('Default (English)', undefined, 'ko_KR.UTF-8')).toBe('ko')
  expect(langOf(undefined, 'ko', 'en_US.UTF-8')).toBe('ko')
  expect(langOf(undefined, 'en', 'ko_KR.UTF-8')).toBe('en')
  expect(langOf(undefined, '', 'ko_KR.UTF-8')).toBe('ko')
  expect(langOf(undefined, undefined, 'C.UTF-8')).toBe('en')
  expect(langOf()).toBe('en')
})

test('엔진이 언어 설정을 주지 못하고 환경 변수도 없으면 보드와 /nod-board 는 영어이고, 가장 좁은 창에서도 허브 줄의 모양은 같다', async ($, on) => {
  fakeHost(on, { language: null, db: SESSIONS_DB })
  await $.session.start(START)
  const result = await $.command.run(RUN)
  expect(result?.text).toContain('Moved the nod board to this session (lead)')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = await textsOf(ui)
  for (const label of ['nod ledger', '● 1 running', 'Focus 3', 'Overdue 2', 'Recent', 'Projects'])
    expect(texts).toContain(label)
  expect(texts).toContain('◆ Needs decision')
  expect(texts).toContain('◆ Decision')
  const panel = texts.slice(texts.indexOf('Hub'), texts.indexOf('Projects'))
  expect(panel.indexOf('Hub')).toBe(0)
  expect(panel).toContain(' Relay off 1')
  const roles = ['Orchestrator', 'Helper', 'Relay', 'Relay off']
  expect(panel.filter((t) => roles.includes(t))).toEqual([
    'Orchestrator',
    'Helper',
    'Helper',
    'Relay off',
    'Relay',
  ])
  await ui.unmount()

  const narrow = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, bodyColumns: 10 },
    surface: 'terminal',
  })
  const row = async (name: string) =>
    (await narrow.findAll({ type: 'Box', text: name })).findLast((b) => b.children.length > 1)
  const shrinks = (b: { children: unknown[] } | undefined) =>
    ((b?.children ?? []) as { props: Record<string, unknown> }[]).map((c) => c.props.flexShrink)
  for (const [name, text] of [
    ['lead', '●lead'],
    ['notes', '●notes◆1◐2'],
    ['mail-relay', '○mail-relayRelay off'],
  ] as const) {
    const line = await row(name)
    expect(line?.text).toBe(text)
    expect(shrinks(line)).toEqual([0, 1, 0])
  }
  await narrow.unmount()
})

test('사전의 키마다 한국어와 영어가 모두 있다', () => {
  for (const both of Object.values(WORDS)) expect(Object.keys(both).sort()).toEqual(['en', 'ko'])
})

test('보드 자리인데 창이 그려지지 않고 기다리면 안내줄을 한 번만 띄우고, 그려지거나 자리를 떠나거나 사람이 닫으면 지운다', () => {
  // 막 자리가 됐는데 창이 기다린다: 띄운다. 다음 시계에도 기다리면 그대로(되풀이하지 않음).
  expect(noticeChange(true, false, false)).toBe(true)
  expect(noticeChange(true, false, true)).toBeNull()
  // 창이 그려졌다(터미널이 넓어짐, /nod-board), 자리를 떠났다, 사람이 창을 닫았다: 지운다.
  expect(noticeChange(true, true, true)).toBe(false)
  expect(noticeChange(false, undefined, true)).toBe(false)
  expect(noticeChange(true, undefined, true)).toBe(false)
  // 띄운 적 없으면 그대로, 모듈을 다시 읽어 모르면 맞춘다.
  expect(noticeChange(true, true, false)).toBeNull()
  expect(noticeChange(true, false, null)).toBe(true)
  expect(noticeChange(false, undefined, null)).toBe(false)
})
