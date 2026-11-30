import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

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

const DB = JSON.stringify({
  focus: 3,
  projects: [
    // 프로젝트 세션은 없고 보조만 살아 있다.
    {
      id: 13,
      title: '인프라 관리 — 긴 결과 설명',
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
      tasks: [{ id: 830, status: 'running', title: '느린 화면 원인 찾기' }],
    },
    {
      id: 10,
      title: '마케팅',
      next: 0,
      waiting: 8,
      sockets: ['/tmp/cc-socks/222.sock'],
      helpers: [],
      tasks: [],
    },
  ],
})
const CHECK = JSON.stringify({
  inbox: 2,
  overdue: [
    { id: 1150, title: '나중 마감', due: '2026-11-28', scheduled: null },
    { id: 1030, title: '먼저 마감', due: '2026-11-27', scheduled: null },
  ],
  untold: [{ project: { id: 13 }, count: 1 }],
})
const TASKS = `${JSON.stringify({ id: 826, status: 'needs_decision' })}\n${JSON.stringify({ id: 900, status: 'running' })}\n`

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

function fakeHost(
  on: On,
  dbExit = 0,
  env: Record<string, string> = { HOME: '/home/someone', NOD_HOME: '/data/nod' },
) {
  const calls = { registered: 0, opened: 0, ledgers: [] as string[] }
  mock.env(on, env)
  on('command.register', () => {
    calls.registered++
    return { value: { command: 'nod-board' } }
  })
  on('ui.open', () => {
    calls.opened++
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({
    value: [{ id: 'nod-board', title: 'nod', isShown: true, isFocused: false, isPlaced: true }],
  }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    const [bin, first, ledger] = e.argv
    if (bin === '/usr/bin/sqlite3') {
      calls.ledgers.push(ledger ?? '')
      return ran(DB, dbExit)
    }
    if (bin === '/bin/date') return ran('10:42\n')
    // 111·333 은 살아 있는 claude, 222 는 다른 프로그램이 같은 pid 를 씀. 물은 pid 만 답한다.
    if (bin === '/bin/ps') {
      const procs: Record<string, string> = { '111': 'claude', '222': 'zsh', '333': 'claude' }
      const asked = (e.argv[2] ?? '').split(',')
      return ran(
        asked.flatMap((pid) => (procs[pid] ? [`  ${pid} ${procs[pid]}\n`] : [])).join(''),
        1,
      )
    }
    // nod 는 PATH 에서 찾는다.
    if (bin === 'nod' && first === 'todo') return ran(CHECK)
    if (bin === 'nod' && first === 'ls') return ran(TASKS)
    return ran('', 127)
  })
  return calls
}

test('세션이 열리면 명령과 창을 만들고, 장부는 NOD_HOME 에서 읽는다', async ($, on) => {
  const calls = fakeHost(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)
  expect(calls.registered).toBe(1)
  expect(calls.opened).toBeGreaterThan(0)
  expect(calls.ledgers.at(-1)).toBe('/data/nod/nod.db')
})

test('NOD_HOME 이 없으면 장부는 ~/.nod 에 있다', async ($, on) => {
  const calls = fakeHost(on, 0, { HOME: '/home/someone' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)
  expect(calls.ledgers.at(-1)).toBe('/home/someone/.nod/nod.db')
})

test('세션 상태·못 전한 말·마감 지남을 보여 준다', async ($, on) => {
  fakeHost(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect((await ui.find({ type: 'Text', text: /기준$/ }))?.text).toBe('10:42 기준')
    expect((await ui.find({ type: 'Text', text: /오늘 집중/ }))?.text).toBe('3 오늘 집중')
    expect((await ui.find({ type: 'Text', text: /마감 지남$/ }))?.text).toBe('2 마감 지남')
    expect((await ui.find({ type: 'Text', text: /^결정 대기/ }))?.text).toBe('결정 대기 n826')
    // 제목 끝의 « — 설명» 은 떼고 보인다.
    expect((await ui.find({ type: 'Text', text: /^p13/ }))?.text).toBe('p13 인프라 관리')
    expect((await ui.find({ type: 'Text', text: /못 전한 말/ }))?.text).toBe('못 전한 말 1')
    expect((await ui.find({ type: 'Text', text: /다음 행동 없음/ }))?.text).toBe('다음 행동 없음')
    expect((await ui.find({ type: 'Text', text: /작업 1/ }))?.text).toBe('▾ 작업 1')
    expect((await ui.find({ type: 'Text', text: /^n830/ }))?.text).toBe('n830')
    expect((await ui.find({ type: 'Text', text: /느린 화면/ }))?.text).toBe('느린 화면 원인 찾기')
    // 마감 지남은 오래된 것부터.
    expect((await ui.find({ type: 'Text', text: /^\d\d-\d\d$/ }))?.text).toBe('11-27')
    expect((await ui.find({ type: 'Text', text: /^t\d+/ }))?.text).toBe('t1030')
    await ui.unmount()
  }
})

test('보조 세션은 프로젝트 줄 아래 작업 줄 위에 ●/○ 와 이름으로 보이고, 프로젝트 줄의 ● 는 프로젝트 세션만 뜻한다', async ($, on) => {
  fakeHost(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text)
    const rows = [
      'p13 인프라 관리',
      '리뷰어',
      'p15 web-app',
      '문서',
      '느린 화면 원인 찾기',
      'p10 마케팅',
    ]
    expect(texts.filter((t) => rows.includes(t))).toEqual(rows)
    // p13 은 보조만 살아 있어 ○, 그 보조 리뷰어는 ●. p15 는 ●, 소켓이 없는 보조 문서는 ○.
    const dots = (await ui.findAll({ type: 'Text', text: /^[●○]$/ })).map((t) => t.text)
    expect(dots).toEqual(['○', '●', '●', '○', '○'])
    await ui.unmount()
  }
})

test('작업이 있는 프로젝트 줄을 누르면 작업 줄이 접히고 다시 펴진다', async ($, on) => {
  fakeHost(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'p15' })
  expect(await ui.find({ type: 'Text', text: /n830/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /작업 1/ }))?.text).toBe('▸ 작업 1')
  // 보조 줄은 접어도 남는다.
  expect((await ui.find({ type: 'Text', text: /^문서$/ }))?.text).toBe('문서')

  await ui.press({ key: 'p15' })
  expect(await ui.find({ type: 'Text', text: /n830/ })).toBeDefined()
  await ui.unmount()
})

test('읽기가 실패하면 그 이유를 창에 보인다', async ($, on) => {
  fakeHost(on, 1)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(RUN)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /읽기 실패/ }))?.text).toContain('database is locked')
  await ui.unmount()
})
