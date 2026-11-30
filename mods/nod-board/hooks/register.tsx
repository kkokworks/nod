import type { EngineInterface, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type { Board, DueRow, HelperRow, ProjectRow, Snapshot, TaskRow } from '../types'

// nod open 이 오케스트레이터 세션을 띄울 때만 이 모드를 붙인다(--plugin-dir, src/settings.ts 의 openBoard).
const PANE = 'nod-board'
// PATH 의 nod. 장부는 nod 처럼 NOD_HOME, 없으면 ~/.nod 에 있다(src/ledger.ts 의 nodHome).
const NOD = 'nod'
const REFRESH_MS = 120_000
const OVERDUE_SHOWN = 8

const EMPTY: Board = { snapshot: null, error: null }
// ProjectRow 에 tasks 가 붙어 board-2, helpers 가 붙어 board-3. 지난 판이 남긴 값은 받지 않는다.
const board = atom({ plugin: 'nod-board', key: 'board' } as const, EMPTY, { shape: 'board-3' })
// 접어 둔 프로젝트 id. 기본은 모두 펼침이라 새로 생긴 작업이 바로 보인다.
const folded = atom({ plugin: 'nod-board', key: 'folded' } as const, [], { shape: 'folded-1' })

const STATUS: Record<string, string> = {
  queued: '대기열',
  running: '도는 중',
  needs_decision: '결정 대기',
  error: '오류',
}
// 테마 색 이름을 써서 밝은·어두운 테마 모두에서 읽히게 한다.
const TONE: Record<string, string> = {
  queued: 'subtle',
  running: 'suggestion',
  needs_decision: 'warning',
  error: 'error',
}
// 칸 폭(글자 칸). 한글은 한 자에 두 칸이라 제목 칸을 넉넉히 둔다.
const TITLE_W = 24
const NUM_W = 6

// 장부는 읽기만 한다(-readonly). 세션 목록은 nod CLI 에 출력이 없어 표를 직접 읽는다.
const SQL = `select json_object(
  'focus', (select count(*) from todos
            where focus = date('now', 'localtime') and status in ('inbox', 'next', 'waiting')),
  'projects', json((select json_group_array(json_object(
    'id', p.id, 'title', p.title,
    'next', (select count(*) from todos t where t.project_id = p.id and t.status = 'next'),
    'waiting', (select count(*) from todos t where t.project_id = p.id and t.status = 'waiting'),
    'sockets', json((select json_group_array(s.socket) from sessions s
                     join project_sessions ps on ps.session_id = s.id
                     where ps.project_id = p.id and s.role = 'project' and s.socket is not null)),
    -- 보조 세션은 이름마다 그 이름의 최신 세션이 아직 이 프로젝트의 보조일 때만(nod 의 helpers).
    'helpers', json((select json_group_array(json_object('name', h.name, 'socket', h.socket))
                     from (select s.name, s.socket from sessions s
                           join project_sessions ps on ps.session_id = s.id
                           where ps.project_id = p.id and s.role = 'helper'
                             and s.id = (select max(n.id) from sessions n
                                         where n.name = s.name and n.role != 'project')
                           order by s.name) h)),
    -- 끝나지 않은 nod 작업(nod 의 UNFINISHED). 오류는 할 일이 아직 열린 것만 — 버린 일의 옛 오류는 뺀다.
    'tasks', json((select json_group_array(json_object('id', k.id, 'status', k.status, 'title', d.title))
                   from tasks k join todos d on d.id = k.todo_id
                   where d.project_id = p.id
                     and k.status in ('queued', 'running', 'needs_decision', 'error')
                     and (k.status != 'error' or d.status in ('inbox', 'next', 'waiting'))))))
    from (select * from projects where status = 'active' order by id) p)))`

type DbResult = {
  focus: number
  projects: {
    id: number
    title: string
    next: number
    waiting: number
    sockets: string[]
    helpers: { name: string; socket: string | null }[]
    tasks: TaskRow[]
  }[]
}
type CheckTodo = { id: number; title: string; due: string | null; scheduled: string | null }
type CheckResult = {
  inbox: number
  overdue: CheckTodo[]
  untold: { project: { id: number }; count: number }[]
}
type Task = { id: number; status: string }

async function run($: EngineInterface, argv: string[]): Promise<string> {
  const ran = await $.process.run(argv)
  if (ran.exitCode !== 0) {
    throw new Error(
      `${argv.slice(0, 3).join(' ')} 실패(${ran.exitCode}): ${ran.stderr.trim().slice(0, 200)}`,
    )
  }
  return ran.stdout
}

function pidOf(socket: string): string | null {
  return /(\d+)\.sock$/.exec(socket)?.[1] ?? null
}

async function livePids($: EngineInterface, pids: string[]): Promise<Set<string>> {
  if (pids.length === 0) return new Set()
  // ps 는 없는 pid 가 하나라도 있으면 1 로 끝나서 종료 코드는 보지 않는다.
  const { stdout } = await $.process.run(['/bin/ps', '-p', pids.join(','), '-o', 'pid=,comm='])
  const alive = stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .flatMap(([pid, comm]) => (pid && comm?.endsWith('claude') ? [pid] : []))
  return new Set(alive)
}

async function ledgerPath($: EngineInterface): Promise<string> {
  const home = (await $.env.get('NOD_HOME')) ?? `${await $.env.get('HOME')}/.nod`
  return `${home}/nod.db`
}

async function load($: EngineInterface): Promise<Snapshot> {
  const [dbText, checkText, tasksText, at] = await Promise.all([
    run($, ['/usr/bin/sqlite3', '-readonly', await ledgerPath($), SQL]),
    run($, [NOD, 'todo', 'check', '--json']),
    run($, [NOD, 'ls', '--json']),
    run($, ['/bin/date', '+%H:%M']),
  ])
  const db: DbResult = JSON.parse(dbText)
  const check: CheckResult = JSON.parse(checkText)
  const tasks: Task[] = tasksText
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))

  const pids = db.projects
    .flatMap((p) => [...p.sockets, ...p.helpers.map((helper) => helper.socket)])
    .map((socket) => (socket === null ? null : pidOf(socket)))
    .filter((pid) => pid !== null)
  const alive = await livePids($, pids)
  const isLive = (socket: string | null) => socket !== null && alive.has(pidOf(socket) ?? '')
  const untold = new Map(check.untold.map((u) => [u.project.id, u.count]))

  const projects: ProjectRow[] = db.projects.map((p) => ({
    id: p.id,
    title: p.title.replace(/ — .*$/s, ''),
    next: p.next,
    waiting: p.waiting,
    isLive: p.sockets.some(isLive),
    untold: untold.get(p.id) ?? 0,
    helpers: p.helpers.map(
      (helper): HelperRow => ({ name: helper.name, isLive: isLive(helper.socket) }),
    ),
    tasks: p.tasks,
  }))
  const overdue: DueRow[] = check.overdue
    .map((t) => ({ id: t.id, title: t.title, day: (t.due || t.scheduled || '').slice(5, 10) }))
    .sort((a, b) => a.day.localeCompare(b.day))

  return {
    at: at.trim(),
    focus: db.focus,
    inbox: check.inbox,
    decisions: tasks.filter((t) => t.status === 'needs_decision').map((t) => t.id),
    overdue,
    projects,
  }
}

async function refresh($: EngineInterface): Promise<void> {
  try {
    const snapshot = await load($)
    await update($, board, () => ({ snapshot, error: null }))
  } catch (error) {
    // 지난 값은 두고 실패를 창에 그대로 보인다.
    const message = error instanceof Error ? error.message : String(error)
    await update($, board, (prev) => ({ ...prev, error: message }))
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'nod-board', description: 'nod 장부 창을 열고 새로 읽는다' })
    void $.ui.open({ id: PANE, title: 'nod' })
    void refresh($)
    $.clock.every(REFRESH_MS, () => void refresh($))

    return next(e)
  })

  on('command.run', { command: 'nod-board' }, async ($, e) => {
    // 오른쪽 자리는 창 하나만 앞에 보이고 나머지는 탭으로 뒤에 깔린다. focus 로 nod 창을 앞으로 올린다.
    const opened = await $.ui.open({ id: PANE, title: 'nod', focus: true })
    await refresh($)
    const isShown = (await $.ui.panes()).some((pane) => pane.id === PANE && pane.isShown)
    // 터미널은 전체 화면이고 110칸 이상일 때만 창을 오른쪽에 붙이고, 그 밖에는 입력창 위에 둔다.
    const { isFullscreen, columns } = e.presentation
    const screen = `전체 화면 ${isFullscreen ? '켜짐' : '꺼짐'}, 폭 ${columns}칸, ${isShown ? '앞에 보임' : '다른 창 뒤 탭'}`

    return {
      text: opened.isPlaced
        ? `nod 창을 새로 읽었습니다 (${screen}).`
        : `nod 창을 열지 못했습니다: ${opened.reason} (${screen})`,
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const { snapshot, error } = await read($, board)
    const closed = await read($, folded)
    const toggle = (id: number) =>
      update($, folded, (ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))

    if (snapshot === null) {
      return (
        <Box flexDirection="column">
          {error === null && <Text color="subtle">장부를 읽는 중…</Text>}
          {error !== null && <Text color="error">⚠ 읽기 실패: {error}</Text>}
        </Box>
      )
    }

    const s = snapshot
    // 숫자는 굵게, 이름은 흐리게. 0 이면 숫자도 흐리게 두고, 챙길 것만 색을 입힌다.
    const stat = (label: string, value: number, tone: string) => (
      <Text>
        <Text bold color={value > 0 ? tone : 'subtle'}>
          {value}
        </Text>
        <Text color="subtle"> {label}</Text>
      </Text>
    )
    const num = (value: number, tone?: string) => (
      <Box width={NUM_W} justifyContent="flex-end">
        <Text color={tone}>{value}</Text>
      </Box>
    )
    const dot = (isLive: boolean) => (
      <Box width={2}>
        <Text color={isLive ? 'success' : 'inactive'}>{isLive ? '●' : '○'}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold>nod 장부</Text>
          <Text color="subtle">{s.at} 기준</Text>
        </Box>
        <Box gap={3} marginTop={1}>
          {stat('오늘 집중', s.focus, 'success')}
          {stat('마감 지남', s.overdue.length, 'error')}
          {stat('받은 일함', s.inbox, 'text')}
          {stat('열린 결정', s.decisions.length, 'warning')}
        </Box>
        {s.decisions.length > 0 && (
          <Text color="warning">결정 대기 {s.decisions.map((id) => `n${id}`).join('  ')}</Text>
        )}
        {error !== null && <Text color="error">⚠ 읽기 실패(지난 값 표시 중): {error}</Text>}

        <Box marginTop={1}>
          <Box width={TITLE_W + 2}>
            <Text bold>프로젝트</Text>
          </Box>
          <Box width={NUM_W} justifyContent="flex-end">
            <Text color="subtle">next</Text>
          </Box>
          <Box width={NUM_W} justifyContent="flex-end">
            <Text color="subtle">대기</Text>
          </Box>
        </Box>
        {s.projects.map((p) => {
          const isOpen = !closed.includes(p.id)
          // 세션이 없고 챙길 것도 없는 줄은 흐리게 둬서 눈이 가야 할 줄만 서게 한다.
          const isQuiet = !p.isLive && p.untold === 0 && p.tasks.length === 0 && p.next > 0
          const tone = isQuiet ? 'subtle' : undefined
          return (
            <Box flexDirection="column">
              <Box>
                {dot(p.isLive)}
                <Box width={TITLE_W}>
                  <Text wrap="truncate-end" color={tone}>
                    <Text color="subtle">p{p.id}</Text> {p.title}
                  </Text>
                </Box>
                {num(p.next, p.next === 0 ? 'warning' : tone)}
                {num(p.waiting, tone)}
                <Box marginLeft={2} gap={2}>
                  {p.untold > 0 && <Text color="error">못 전한 말 {p.untold}</Text>}
                  {p.next === 0 && <Text color="warning">다음 행동 없음</Text>}
                  {/* 작업 묶음만 누를 수 있다. 누르면 그 프로젝트의 작업 줄을 접거나 편다. */}
                  {p.tasks.length > 0 && (
                    <Button key={`p${p.id}`} plain onPress={() => toggle(p.id)}>
                      <Text color="suggestion">
                        {isOpen ? '▾' : '▸'} 작업 {p.tasks.length}
                      </Text>
                    </Button>
                  )}
                </Box>
              </Box>
              {/* 보조 세션은 접기와 상관없이 프로젝트 줄 바로 아래에 보인다. */}
              {/* JSX 가 h 로 그려서 변수 이름을 h 로 두지 않는다. */}
              {p.helpers.map((helper) => (
                <Box paddingLeft={2}>
                  {dot(helper.isLive)}
                  <Box flexGrow={1} flexShrink={1}>
                    <Text wrap="truncate-end">{helper.name}</Text>
                  </Box>
                </Box>
              ))}
              {isOpen &&
                p.tasks.map((t, i) => (
                  <Box paddingLeft={2}>
                    <Text color="subtle">{i === p.tasks.length - 1 ? '└ ' : '├ '}</Text>
                    <Box width={10}>
                      <Text color={TONE[t.status] ?? 'subtle'}>{STATUS[t.status] ?? t.status}</Text>
                    </Box>
                    <Box width={7}>
                      <Text color="subtle">n{t.id}</Text>
                    </Box>
                    <Box flexGrow={1} flexShrink={1}>
                      <Text wrap="truncate-end">{t.title}</Text>
                    </Box>
                  </Box>
                ))}
            </Box>
          )
        })}

        <Box marginTop={1}>
          <Text bold>마감 지남</Text>
        </Box>
        {s.overdue.length === 0 && <Text color="subtle">없음</Text>}
        {s.overdue.slice(0, OVERDUE_SHOWN).map((t) => (
          <Box>
            <Box width={7}>
              <Text color="error">{t.day || '--'}</Text>
            </Box>
            <Box width={7}>
              <Text color="subtle">t{t.id}</Text>
            </Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text wrap="truncate-end">{t.title}</Text>
            </Box>
          </Box>
        ))}
        {s.overdue.length > OVERDUE_SHOWN && (
          <Text color="subtle">외 {s.overdue.length - OVERDUE_SHOWN}건</Text>
        )}

        <Box marginTop={1}>
          <Text color="subtle">
            ● 세션 열림 ○ 세션 없음 · 들여 쓴 ●○ 줄은 보조 세션 · 작업 묶음을 누르면 접고 폅니다
          </Text>
        </Box>
      </Box>
    )
  })
}
