import type { EngineInterface, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type {
  Board,
  DueRow,
  HelperRow,
  ProjectRow,
  RecentRow,
  Snapshot,
  TaskRow,
  TodoRow,
} from '../types'
import {
  bind,
  isLive,
  kinds,
  leadOf,
  noticeChange,
  type OrchestratorRead,
  pidOf,
  readsOften,
  type SeatRead,
  type SessionRead,
  seatName,
  sessionRows,
  showsBoard,
  statusOf,
} from './shape'
import { type Lang, langOf, WORDS, type Words, wordsIn } from './words'

// nod open 은 띄우는 세션마다 이 모드를 붙인다(--plugin-dir, src/settings.ts 의 openBoard). 창은 사람이 고른 보드
// 자리(nod board, /nod-board)인 세션만 띄우고, 다른 세션은 그 자리만 가볍게 읽는다(follow).
const PANE = 'nod-board'
// PATH 의 nod. 장부는 nod 처럼 NOD_HOME, 없으면 ~/.nod 에 있다(src/ledger.ts 의 nodHome).
const NOD = 'nod'
// 작업이 돌 때와 쉴 때 읽는 간격. 마지막으로 읽은 지 지금 간격의 두 배가 지났으면 값이 오래됐다고 본다.
const BUSY_MS = 10_000
const IDLE_MS = 120_000
// 할 일 목록 패널(오늘 집중·오늘 마감·마감 지남)에 보이는 줄 수. 넘치면 「외 N건」.
const TODOS_SHOWN = 8
// 할 일 줄에 p<프로젝트> 칸을 두는 가장 좁은 창 폭. 더 좁으면 그 칸을 빼 제목 자리를 지킨다
// (폭 24 에서 마감 지남 제목은 p 칸이 있으면 2칸, 없으면 6칸).
const PROJECT_MIN_W = 40
// 오케스트레이터와 보조 줄에 역할 칸을 두는 가장 좁은 창 폭. 더 좁으면 들여쓰기로만 보조임을 보인다
// (폭 24 에서 작업 상태 넷을 가진 보조 줄은 「보조」 칸이 있으면 줄지 않는 칸만 패널 안쪽 20칸을 넘었고,
// 오케스트레이터 줄은 「오케스트레이터」 칸 때문에 이름에 3칸만 남았다). 릴레이의 칸은 늘 둔다.
const ROLE_MIN_W = 40

const EMPTY: Board = { snapshot: null, error: null }
// ProjectRow 에 tasks 가 붙어 board-2, helpers 가 붙어 board-3. 작업에 startedAt·question, 스냅숏에
// readAt·running·recent 가 붙고 decisions 가 수로 바뀌어 board-6(board-4·5 는 건너뛴다).
// focus 가 수에서 할 일 목록으로 바뀌고 마감 지남 줄에 projectId 가 붙어 board-7.
// 스냅숏에 orchestrator(이 오케스트레이터와 그 보조)·relays 가 붙어 board-8, dueToday 가 붙어 board-9.
// 지난 판이 남긴 값은 받지 않는다.
const board = atom({ plugin: 'nod-board', key: 'board' } as const, EMPTY, { shape: 'board-9' })
// 숫자 칸 폭(글자 칸).
const NUM_W = 6
// 작업 카드 한 장의 가장 좁은 폭. 이 폭으로 한 줄에 들어가는 장수까지만 카드로 그리고, 넘치면 한 줄씩 목록으로.
const CARD_MIN = 22
// 최근 기록의 종류(장부 notices 의 event).
const KIND: Record<string, { glyph: string; label: Record<Lang, string>; tone: string }> = {
  succeeded: { glyph: '✓', label: WORDS.done, tone: 'success' },
  decision: { glyph: '◆', label: WORDS.asked, tone: 'warning' },
  error: { glyph: '✕', label: WORDS.error, tone: 'error' },
}
const firstLine = (s: string) => s.trim().replace(/\n[\s\S]*/, '')

// 장부는 읽기만 한다(-readonly). 세션 목록은 nod CLI 에 출력이 없어 표를 직접 읽는다.
const SQL = `select json_object(
  -- 오늘 집중인 열린 할 일. 머리 줄의 수도 이 목록의 길이로 세어 둘이 어긋나지 않는다.
  'focus', json((select json_group_array(json_object('id', f.id, 'title', f.title,
                                                     'projectId', f.project_id))
                 from (select id, title, project_id from todos
                       where focus = date('now', 'localtime')
                         and status in ('inbox', 'next', 'waiting')
                       order by id) f)),
  -- 마감이 오늘인 열린 할 일. 예정일이 지난 것은 마감 지남(nod 의 day)에 이미 있어 뺀다. 남의 답을
  -- 기다리는 것(waiting)이 8줄을 채워 지금 할 것을 가리지 않게 뒤에 두고, 그 안에서는 시각이 있는
  -- 마감(2026-01-02 18:00)이 먼저, 이른 것부터. rank 는 load 가 이 순서로 다시 세우는 값.
  'dueToday', json((select json_group_array(json_object('id', u.id, 'title', u.title,
                                                        'projectId', u.project_id, 'rank', u.rank))
                    from (select id, title, project_id,
                                 row_number() over (order by status = 'waiting', length(due) <= 10,
                                                             due, id) as rank
                          from todos
                          where substr(due, 1, 10) = date('now', 'localtime')
                            and (scheduled is null
                                 or substr(scheduled, 1, 10) >= date('now', 'localtime'))
                            and status in ('inbox', 'next', 'waiting')) u)),
  -- nod ls 가 보이는 작업(gc 하지 않은 것) 가운데 도는 것과 결정을 기다리는 것. nod ls 는 작업마다
  -- git 을 띄워 10초마다 부르기엔 무거워 여기서 센다.
  'running', (select count(*) from tasks where status = 'running' and collected_at is null),
  'decisions', (select count(*) from tasks
                where status = 'needs_decision' and collected_at is null),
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
    -- 끝나지 않은 nod 작업(nod 의 UNFINISHED) 가운데 nod ls 가 보이는 것(gc 하지 않은 것). 오류는 할 일이
    -- 아직 열린 것만 — 버린 일의 옛 오류는 뺀다. 시계는 지금 시도가 시작한 때부터, 결정 카드는 열린 결정의
    -- 질문을 보인다.
    'tasks', json((select json_group_array(json_object(
                     'id', k.id, 'status', k.status, 'title', d.title,
                     'startedAt', (select a.started_at from attempts a
                                   where a.task_id = k.id order by a.id desc limit 1),
                     'question', (select dc.question from decisions dc
                                  where dc.task_id = k.id and dc.answer is null
                                  order by dc.id desc limit 1)))
                   from tasks k join todos d on d.id = k.todo_id
                   where d.project_id = p.id
                     and k.status in ('queued', 'running', 'needs_decision', 'error')
                     and (k.status != 'error' or d.status in ('inbox', 'next', 'waiting'))
                     and k.collected_at is null))))
    from (select * from projects where status = 'active' order by id) p)),
  -- 보드가 보일 오케스트레이터(load 가 넣는 이름, shape.ts 의 leadOf)의 최신 세션과 그 보조. 그 이름의
  -- 최신 세션이 오케스트레이터가 아니면(보조로 옮겨 감) 없다(nod 의 namedSessions). 보조는 이름마다 그 이름의
  -- 최신 세션이 아직 이 오케스트레이터의 보조일 때만(nod 의 helperSessions).
  'orchestrator', json((select json_object('name', o.name, 'socket', o.socket,
    'helpers', json((select json_group_array(json_object('name', h.name, 'socket', h.socket,
      -- 그 보조 몫의 끝나지 않은 작업(nod 의 noProjectWork): nod hand 로 넘긴 것은 넘긴 이름이
      -- 그 보조이고 넘길 때 이 오케스트레이터의 일이던 것, 넘긴 적 없는 것은 그 보조의 이름인 세션이
      -- 넣은 것. 넘길 때 오케스트레이터가 적히지 않은 것(프로젝트 작업으로 넘긴 뒤 할 일이 프로젝트를
      -- 떠남)은 넣은 세션의 이름의 최신 세션으로 오케스트레이터를 정한다(nod 의 workOf). 프로젝트 줄의
      -- 작업처럼 할 일이 있는 것만(회고는 빠짐), 오류는 할 일이 열린 것만.
      'tasks', json((select json_group_array(k.status) from tasks k
                     join todos d on d.id = k.todo_id
                     left join task_hands th on th.task_id = k.id
                     left join sessions r on r.session_key = k.root_session
                     where d.project_id is null
                       and k.status in ('queued', 'running', 'needs_decision', 'error')
                       and (k.status != 'error' or d.status in ('inbox', 'next', 'waiting'))
                       and case when th.task_id is null
                                then r.role in ('orchestrator', 'helper') and r.name = h.name
                                else th.helper = h.name
                                     and coalesce(th.orchestrator,
                                       (select case a.role when 'orchestrator' then a.name
                                               else (select x.orchestrator from orchestrator_helpers x
                                                     where x.session_id = a.id) end
                                        from sessions a
                                        where r.role in ('orchestrator', 'helper')
                                          and a.id = (select max(n.id) from sessions n
                                                      where n.name = r.name and n.role != 'project')))
                                         = o.name end))))
      from (select s.name, s.socket from sessions s
            join orchestrator_helpers oh on oh.session_id = s.id
            where oh.orchestrator = o.name and s.role = 'helper'
              and s.id = (select max(n.id) from sessions n
                          where n.name = s.name and n.role != 'project')
            order by s.name) h)))
    from sessions o where o.role = 'orchestrator'
      and o.id = (select max(n.id) from sessions n where n.name = :lead and n.role != 'project'))),
  -- 릴레이는 이름마다 그 이름의 최신 세션이 아직 릴레이일 때 그 세션(nod 의 namedSessions).
  'relays', json((select json_group_array(json_object('name', s.name, 'socket', s.socket))
                  from (select s.name, s.socket from sessions s
                        where s.role = 'relay'
                          and s.id = (select max(n.id) from sessions n
                                      where n.name = s.name and n.role != 'project')
                        order by s.name) s)),
  -- 최근 기록: 작업 끝남·오류(setStatus 가 남김)와 결정 요청(ask 가 남김). attempts 의 outcome 은
  -- 차례(턴)마다 남아 검사 실패·착지로 이어진 작업도 끝난 것처럼 보이므로 notices 를 쓴다.
  'recent', json((select json_group_array(json_object(
      'id', r.id, 'kind', r.event, 'taskId', r.task_id, 'title', r.title, 'at', r.at))
    from (select n.id, n.event, n.task_id,
                 coalesce(d.title, substr(k.brief, 1, instr(k.brief || char(10), char(10)) - 1)) as title,
                 case when date(n.created_at, 'localtime') = date('now', 'localtime')
                      then strftime('%H:%M', n.created_at, 'localtime')
                      else strftime('%m-%d', n.created_at, 'localtime') end as at
          from notices n join tasks k on k.id = n.task_id left join todos d on d.id = k.todo_id
          where n.event in ('succeeded', 'error', 'decision')
          order by n.id desc limit 5) r)))`

// 가벼운 읽기: 사람이 고른 보드 자리와 이 세션의 자리. 창을 띄우지 않는 세션도 시계마다 읽어, 무거운 읽기는
// 창을 띄울 세션만 한다.
const SEAT_SQL = `select json_object(
  -- nod board 가 적은 자리: 이름 있는 세션의 이름이나 p<n>. 아무도 고르지 않았으면 null.
  'seat', (select seat from board_seat),
  -- 이 세션(세션 ID 가 readSeat 가 넣는 값인 행)의 자리. 이름 있는 세션은 그 이름의 최신 세션이 그 자리다(nod 의 latestNamed).
  'me', json((select json_object('role', l.role, 'name', l.name, 'project', ps.project_id,
                                 'orchestrator', oh.orchestrator, 'charge', po.orchestrator)
              from sessions s
              join sessions l on l.id = case when s.role = 'project' then s.id
                                             else (select max(n.id) from sessions n
                                                   where n.name = s.name and n.role != 'project') end
              left join project_sessions ps on ps.session_id = l.id
              left join orchestrator_helpers oh on oh.session_id = l.id
              left join project_orchestrators po on po.project_id = ps.project_id
              where s.session_key = :me)))`

type SeatResult = { seat: string | null; me: SeatRead | null }

type DbResult = {
  focus: TodoRow[]
  dueToday: (TodoRow & { rank: number })[]
  running: number
  decisions: number
  projects: {
    id: number
    title: string
    next: number
    waiting: number
    sockets: string[]
    helpers: { name: string; socket: string | null }[]
    tasks: TaskRow[]
  }[]
  orchestrator: OrchestratorRead | null
  relays: SessionRead[]
  recent: RecentRow[]
}
type CheckTodo = {
  id: number
  title: string
  projectId: number | null
  due: string | null
  scheduled: string | null
}
type CheckResult = {
  inbox: number
  overdue: CheckTodo[]
  untold: { project: { id: number }; count: number }[]
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// 보드의 언어와 그 글(words.ts). 세션이 뜰 때 정한다(readLang).
let lang: Lang = 'en'
let w: Words = wordsIn(lang)

// Claude Code 의 language 설정(/config 의 행), NOD_LANG, LANG 차례로 본다(langOf). 엔진이 /config 행을 주지
// 못하면 설정이 없는 것으로 본다.
async function readLang($: EngineInterface): Promise<Lang> {
  const rows = await $.config.list().catch(() => [])
  const setting = rows.find((row) => row.key === 'language')?.value
  return langOf(
    typeof setting === 'string' ? setting : undefined,
    await $.env.get('NOD_LANG'),
    await $.env.get('LANG'),
  )
}

async function run($: EngineInterface, argv: string[]): Promise<string> {
  const ran = await $.process.run(argv)
  if (ran.exitCode !== 0) {
    throw new Error(
      `${w.ranFailed(argv.slice(0, 3).join(' '), ran.exitCode)}: ${ran.stderr.trim().slice(0, 200)}`,
    )
  }
  return ran.stdout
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

// 마지막으로 장부에서 찾은 이 세션의 자리. /clear 는 대화를 새 세션 ID 로 이어 가 장부가 그 ID 를 모르게 되지만
// (nod session claim 전까지) 창은 같은 자리에 있으니, 그동안 이 값을 쓴다.
let known: SeatRead | null = null

async function readSeat($: EngineInterface): Promise<SeatResult> {
  // 엔진이 세션 ID 를 주지 못하면 장부의 어느 행과도 맞지 않는 빈 값으로 읽어, 이 세션의 자리는 없다.
  const me = await $.session.id().catch(() => '')
  const read: SeatResult = JSON.parse(
    await run($, ['/usr/bin/sqlite3', '-readonly', await ledgerPath($), bind(SEAT_SQL, 'me', me)]),
  )
  known = read.me ?? known
  return { seat: read.seat, me: known }
}

// 이 세션이 보드 자리인지 마지막으로 본 값(null: 아직 못 봄)과, 보드가 보일 오케스트레이터.
let shown: boolean | null = null
let lead: string | null = null
// 창이 기다린다는 안내줄을 띄웠는지(null: 모듈을 다시 읽어 모름).
let noticed: boolean | null = null

// 안내줄을 noticeChange 가 정한 대로 띄우거나 지운다(null 이면 그대로).
function notice($: EngineInterface, change: boolean | null): void {
  if (change === null) return
  $.ui.status(change ? w.narrow : undefined)
  noticed = change
}

// 보드 자리를 읽어, 이 세션이 그 자리가 되면 창을 열고 떠나면 닫는다. 자리인 동안 사람이 닫은 창은 다시 열지
// 않는다(/nod-board 로 연다). 닫기는 열린 창이 없으면 아무것도 하지 않아, 모듈을 다시 읽어 shown 을 모를 때도 닫는다.
// 창이 그려졌는지는 막 자리가 됐으면 연 답으로, 자리인 동안은 열린 창 목록으로 보고 안내줄을 맞춘다. 열기나 목록이
// 거절되면(다른 플러그인이 같은 id 를 쥠 등) 안내만 띄우지 않고, 자리 따르기와 장부 읽기는 그대로 간다.
async function follow($: EngineInterface): Promise<boolean> {
  const { seat, me } = await readSeat($)
  const shows = showsBoard(seat, me)
  lead = leadOf(me)
  const unknown = () => undefined
  let placed: boolean | undefined
  if (shows && shown !== true)
    placed = await $.ui.open({ id: PANE, title: 'nod' }).then((opened) => opened.isPlaced, unknown)
  else if (shows)
    placed = await $.ui.panes().then((panes) => panes.find((p) => p.id === PANE)?.isPlaced, unknown)
  if (!shows && shown !== false) await $.ui.close({ id: PANE })
  shown = shows
  notice($, noticeChange(shows, placed, noticed))
  return shows
}

async function load($: EngineInterface): Promise<Snapshot> {
  const [dbText, checkText, at, readAt] = await Promise.all([
    run($, ['/usr/bin/sqlite3', '-readonly', await ledgerPath($), bind(SQL, 'lead', lead)]),
    run($, [NOD, 'todo', 'check', '--json']),
    run($, ['/bin/date', '+%H:%M']),
    $.clock.now(),
  ])
  const db: DbResult = JSON.parse(dbText)
  const check: CheckResult = JSON.parse(checkText)

  const sessions = [db.orchestrator, ...(db.orchestrator?.helpers ?? []), ...db.relays]
  const pids = [
    ...db.projects.flatMap((p) => [...p.sockets, ...p.helpers.map((helper) => helper.socket)]),
    ...sessions.map((s) => s?.socket ?? null),
  ]
    .map((socket) => (socket === null ? null : pidOf(socket)))
    .filter((pid) => pid !== null)
  const alive = await livePids($, pids)
  const untold = new Map(check.untold.map((u) => [u.project.id, u.count]))

  const projects: ProjectRow[] = db.projects.map((p) => ({
    id: p.id,
    title: p.title.replace(/ — .*$/s, ''),
    next: p.next,
    waiting: p.waiting,
    isLive: p.sockets.some((socket) => isLive(alive, socket)),
    untold: untold.get(p.id) ?? 0,
    helpers: p.helpers.map(
      (helper): HelperRow => ({ name: helper.name, isLive: isLive(alive, helper.socket) }),
    ),
    tasks: p.tasks,
  }))
  const overdue: DueRow[] = check.overdue
    .map((t) => ({
      id: t.id,
      title: t.title,
      projectId: t.projectId ?? null,
      day: (t.due || t.scheduled || '').slice(5, 10),
    }))
    .sort((a, b) => a.day.localeCompare(b.day))

  return {
    at: at.trim(),
    readAt,
    // 번호 순(nod today 도 집중 묶음을 번호 순으로 보인다). json_group_array 의 순서는 보장이 없어
    // 다시 세운다. nod today 와 달리 마감이 지난 것도 빼지 않아, 그런 할 일은 마감 지남에도 나온다.
    focus: db.focus.sort((a, b) => a.id - b.id),
    dueToday: db.dueToday
      .sort((a, b) => a.rank - b.rank)
      .map(({ id, title, projectId }) => ({ id, title, projectId })),
    inbox: check.inbox,
    running: db.running,
    decisions: db.decisions,
    overdue,
    projects,
    ...sessionRows(db.orchestrator, db.relays, alive),
    // json_group_array 가 하위 질의의 순서를 지킨다는 보장이 없어 다시 줄 세운다.
    recent: db.recent.sort((a, b) => b.id - a.id),
  }
}

// 읽기는 앞의 것이 끝나기 전에 또 시작될 수 있다(10초 간격, /nod-board). 시작한 순번(started)을
// 매겨, 창에 쓴 값(valueAt)보다 먼저 시작한 읽기가 늦게 끝나면 그 결과는 버린다. 실패는 따로
// 센다(errorAt): 늦게 시작한 읽기가 먼저 실패해도 먼저 시작한 읽기의 값은 받고, 실패 표시는 둔다.
let started = 0
let valueAt = 0
let errorAt = 0

async function refresh($: EngineInterface): Promise<void> {
  const mine = ++started
  try {
    const snapshot = await load($)
    if (mine < valueAt) return
    valueAt = mine
    const isAfterError = mine > errorAt
    await update($, board, (prev) => ({ snapshot, error: isAfterError ? null : prev.error }))
  } catch (error) {
    if (mine < valueAt || mine < errorAt) return
    errorAt = mine
    // 지난 값은 두고 실패를 창에 그대로 보인다.
    await update($, board, (prev) => ({ ...prev, error: messageOf(error) }))
  }
}

// 마지막으로 읽기 시작한 때. 쉴 때의 간격을 이것으로 잰다.
let tried = 0
// 보드가 뜬 때(session.start). 그 뒤 IDLE_MS 동안은 막 뜬 것으로 본다(readsOften).
let startedAt = 0
const isStarting = (now: number) => now - startedAt < IDLE_MS

async function reload($: EngineInterface): Promise<void> {
  tried = await $.clock.now()
  await refresh($)
}

// 시계는 BUSY_MS 마다 울린다. 울릴 때마다 보드 자리를 가볍게 읽고(follow), 이 세션이 그 자리일 때만 장부를
// 읽는다: 막 자리가 됐으면 바로, 아니면 도는 작업이 없는 동안(readsOften) IDLE_MS 가 지났을 때만. 시계가 조금
// 일찍 울려도 한 번 거르지 않게 반 칸 여유를 둔다. 자리를 읽지 못하면 지난 판정대로 두고, 창이 떠 있으면 그
// 실패를 창에 보인다.
async function tick($: EngineInterface): Promise<void> {
  const wasShown = shown
  try {
    if (!(await follow($))) return
  } catch (error) {
    if (shown === true) await update($, board, (prev) => ({ ...prev, error: messageOf(error) }))
    return
  }
  // 읽기가 걸려 값이 바뀌지 않아도 창을 다시 그려, 읽은 지 오래된 것을 호박색으로 보이게 한다.
  $.ui.invalidate('ui.render')
  const [{ snapshot }, now] = await Promise.all([read($, board), $.clock.now()])
  const isDue = !readsOften(snapshot, isStarting(now)) && now - tried < IDLE_MS - BUSY_MS / 2
  if (wasShown === true && isDue) return
  await reload($)
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    lang = await readLang($)
    w = wordsIn(lang)
    await $.command.register({ name: 'nod-board', description: w.command })
    startedAt = await $.clock.now()
    void tick($)
    $.clock.every(BUSY_MS, () => void tick($))

    return next(e)
  })

  on('command.run', { command: 'nod-board' }, async ($, e) => {
    // 이 세션을 보드 자리로 삼는다(nod board <자리>). 창을 띄우던 다른 세션은 제 다음 시계에 창을 닫는다.
    let seat: string | null
    try {
      seat = seatName((await readSeat($)).me)
      if (seat !== null) await run($, [NOD, 'board', seat])
    } catch (error) {
      return { text: w.notMoved(messageOf(error)) }
    }
    if (seat === null) return { text: w.unknownSession }
    shown = true
    // 오른쪽 자리는 창 하나만 앞에 보이고 나머지는 탭으로 뒤에 깔린다. focus 로 nod 창을 앞으로 올린다.
    const opened = await $.ui.open({ id: PANE, title: 'nod', focus: true })
    notice($, noticeChange(true, opened.isPlaced, noticed))
    await reload($)
    const isShown = (await $.ui.panes()).some((pane) => pane.id === PANE && pane.isShown)
    // 터미널은 전체 화면이고 110칸 이상일 때만 창을 오른쪽에 붙이고, 그 밖에는 입력창 위에 둔다.
    const { isFullscreen, columns } = e.presentation
    const screen = w.screen(isFullscreen, columns, isShown)

    return {
      text: opened.isPlaced ? w.moved(seat, screen) : w.movedNoPane(seat, opened.reason, screen),
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    // 터미널·데스크톱은 화면 쪽 모듈(Client)로 연결선과 시계를 움직인다. 없는 곳은 멈춘 그림으로.
    const hasClient = 'Client' in els
    const W = Math.max(24, e.props.bodyColumns)
    const [{ snapshot, error }, now] = await Promise.all([read($, board), $.clock.now()])

    if (snapshot === null) {
      return (
        <Box flexDirection="column">
          {error === null && <Text color="subtle">{w.reading}</Text>}
          {error !== null && (
            <Text color="error">
              {w.readFailed}
              {error}
            </Text>
          )}
        </Box>
      )
    }

    const s = snapshot
    const tasks = s.projects
      .flatMap((p) => p.tasks.map((t) => ({ ...t, project: p })))
      .sort((a, b) => statusOf(a.status).order - statusOf(b.status).order)
    const isFlowing = s.running > 0
    // 읽기가 실패해 지난 값이 남았거나, 마지막으로 읽은 지 지금 간격의 두 배가 지났으면 오래된 값이다.
    const interval = readsOften(s, isStarting(now)) ? BUSY_MS : IDLE_MS
    const isStale = error !== null || now - s.readAt > 2 * interval
    // 결정 카드를 누르면 채팅 입력창에 답의 머리말을 채운다. 사람이 쓰던 글은 두고 끝에 붙이고
    // (append), 쓰던 글이 있으면 줄을 바꿔 그 글에 붙지 않게 한다.
    const answer = async (id: number) => {
      const { text } = await $.prompt.read()
      const sep = text === '' || text.endsWith('\n') ? '' : '\n'
      await $.prompt.fill({ text: `${sep}${w.answerPrefix(id)}`, mode: 'append' })
    }
    const question = (t: TaskRow, wrap: 'wrap' | 'truncate-end') => (
      <Button key={`answer-${t.id}`} plain onPress={() => answer(t.id)}>
        <Text color="warning" wrap={wrap}>
          {t.question === null ? w.answer : firstLine(t.question)}
        </Text>
      </Button>
    )

    // 패널 사이 연결선: 작업이 도는 동안만 점이 흐른다. marks 는 카드 가운데로 내려가는 갈래.
    const rail = (key: string, marks: number[] = [], isMerge = false) =>
      hasClient ? (
        <els.Client
          key={key}
          module="./rail.tsx"
          width={W}
          height={1}
          props={{
            active: isFlowing,
            width: W,
            color: 'suggestion',
            dim: 'subtle',
            marks,
            isMerge,
          }}
        />
      ) : (
        <Text color="subtle">{'─'.repeat(W)}</Text>
      )
    // 도는 작업의 시계. 지금 시도가 없으면 그리지 않고, 시각을 읽지 못하면 대시.
    const clock = (key: string, startedAt: string | null) => {
      if (startedAt === null) return null
      const since = Date.parse(startedAt)
      if (Number.isNaN(since)) return <Text color="subtle">—</Text>
      return hasClient ? (
        <els.Client key={key} module="./elapsed.tsx" props={{ since, now, color: 'subtle' }} />
      ) : (
        <Text color="subtle">{w.minutes(Math.floor((now - since) / 60_000))}</Text>
      )
    }
    const num = (value: number, tone?: string) => (
      <Box width={NUM_W} flexShrink={0} justifyContent="flex-end">
        <Text color={tone}>{value}</Text>
      </Box>
    )
    const dot = (isLive: boolean, offTone = 'inactive') => (
      <Box width={2} flexShrink={0}>
        <Text color={isLive ? 'success' : offTone}>{isLive ? '●' : '○'}</Text>
      </Box>
    )
    // 작업을 상태마다 글리프와 수로(◆1 ◐2), 사람이 손댈 것부터.
    const glyphs = (statuses: string[]) =>
      kinds(statuses).map(({ status, count }) => (
        <Text color={statusOf(status).tone}>
          {statusOf(status).glyph}
          {count}
        </Text>
      ))
    const helperRole = W >= ROLE_MIN_W ? w.helper : ''
    const leadRole = W >= ROLE_MIN_W ? w.orchestrator : ''
    // 세션 한 줄: 켜짐·꺼짐, 이름, 역할(빈 글이면 칸째 뺌), 그 세션 몫의 작업 글리프. 좁은 창에서는 이름만 잘린다. 꺼진
    // 세션은 흐리게, 꺼지면 사람이 다시 열어야 하는 것(isLoud: 릴레이)은 호박색으로 「꺼짐」 을 붙인다.
    const sessionLine = (
      row: { name: string; isLive: boolean },
      role: string,
      statuses: string[] = [],
      isLoud = false,
    ) => {
      const loud = isLoud && !row.isLive
      return (
        <Box>
          {dot(row.isLive, loud ? 'warning' : 'inactive')}
          <Box flexShrink={1}>
            <Text wrap="truncate-end" color={row.isLive || loud ? undefined : 'subtle'}>
              {row.name}
            </Text>
          </Box>
          <Box flexShrink={0} marginLeft={1} columnGap={1}>
            {role !== '' && (
              <Text color={loud ? 'warning' : 'subtle'}>{loud ? w.off(role) : role}</Text>
            )}
            {glyphs(statuses)}
          </Box>
        </Box>
      )
    }

    // ---- nod: 상태와 숫자 요약. 라벨은 흐리게, 숫자는 굵게, 0 이면 숫자도 흐리게.
    const stats = [
      { label: w.focus, value: s.focus.length, tone: 'success' },
      { label: w.inbox, value: s.inbox, tone: 'text' },
      { label: w.overdue, value: s.overdue.length, tone: 'error' },
      { label: w.decisions, value: s.decisions, tone: 'warning' },
    ]
    const mainPanel = (
      <Box flexDirection="column" borderStyle="round" borderColor="claude" paddingX={1}>
        <Box justifyContent="space-between">
          <Text bold color="claude">
            {w.ledger}
          </Text>
          <Text>
            <Text color={isFlowing ? 'suggestion' : 'inactive'}>
              {isFlowing ? w.running(s.running) : w.idle}
            </Text>
            <Text color={isStale ? 'warning' : 'subtle'}> · {s.at}</Text>
          </Text>
        </Box>
        <Box columnGap={3} flexWrap="wrap">
          {stats.map((stat) => (
            <Text>
              <Text color="subtle">{stat.label} </Text>
              <Text bold color={stat.value > 0 ? stat.tone : 'subtle'}>
                {stat.value}
              </Text>
            </Text>
          ))}
        </Box>
        {error !== null && (
          <Text color="error">
            {w.staleFailed}
            {error}
          </Text>
        )}
      </Box>
    )

    // ---- 작업: 한 줄에 들어가면 카드, 넘치면 한 줄씩 목록. 결정 대기·오류가 먼저 온다.
    // 카드 폭·갈래 자리·목록으로 바꾸는 배치는 claude-flightdeck(MIT, ../LICENSE-claude-flightdeck)를 옮겨 고쳤다.
    const fit = Math.max(1, Math.floor((W + 1) / (CARD_MIN + 1)))
    const cardW = Math.floor((W - (tasks.length - 1)) / Math.max(1, tasks.length))
    const centers = tasks.map((_, i) => i * (cardW + 1) + Math.floor(cardW / 2))
    const cards = (
      <Box columnGap={1}>
        {tasks.map((t) => {
          const st = statusOf(t.status)
          return (
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor={t.status === 'queued' ? 'suggestion' : st.tone}
              borderDimColor={t.status === 'queued'}
              paddingX={1}
              width={cardW}
            >
              <Text bold maxLines={2}>
                {t.title}
              </Text>
              <Box justifyContent="space-between" columnGap={1}>
                <Box flexShrink={1}>
                  <Text color="subtle" wrap="truncate-end">
                    p{t.project.id} {t.project.title}
                  </Text>
                </Box>
                <Text color="subtle">n{t.id}</Text>
              </Box>
              <Box justifyContent="space-between">
                <Text color={st.tone}>
                  {st.glyph} {st.label[lang]}
                </Text>
                {t.status === 'running' && clock(`clock-${t.id}`, t.startedAt)}
              </Box>
              {t.status === 'needs_decision' && question(t, 'wrap')}
            </Box>
          )
        })}
      </Box>
    )
    const taskList = (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="suggestion"
        borderDimColor={!isFlowing}
        paddingX={1}
      >
        <Text>
          <Text bold color="suggestion">
            {w.tasks}
          </Text>
          <Text color="subtle"> {tasks.length}</Text>
        </Text>
        {tasks.map((t) => {
          const st = statusOf(t.status)
          return (
            <Box flexDirection="column">
              <Box>
                <Box width={2} flexShrink={0}>
                  <Text color={st.tone}>{st.glyph}</Text>
                </Box>
                <Box width={6} flexShrink={0}>
                  <Text color="subtle">n{t.id}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <Text wrap="truncate-end">{t.title}</Text>
                </Box>
                <Box flexShrink={0} marginLeft={1}>
                  <Text color="subtle">p{t.project.id}</Text>
                </Box>
                {t.status === 'running' && t.startedAt !== null && (
                  <Box flexShrink={0} marginLeft={1}>
                    {clock(`clock-${t.id}`, t.startedAt)}
                  </Box>
                )}
              </Box>
              {t.status === 'needs_decision' && (
                <Box paddingLeft={2}>{question(t, 'truncate-end')}</Box>
              )}
            </Box>
          )
        })}
      </Box>
    )
    const flow =
      tasks.length === 0
        ? [rail('link')]
        : tasks.length <= fit
          ? [rail('fan-out', centers), cards, rail('merge', centers, true)]
          : [rail('link'), taskList, rail('link-2')]

    // ---- 최근 기록: 작업 끝남·결정 요청·오류를 새것부터. 도는 작업이 없어도 늘 그린다.
    const recentPanel = (
      <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1}>
        <Text bold>{w.recent}</Text>
        {s.recent.length === 0 && <Text color="subtle">{w.noneYet}</Text>}
        {s.recent.map((r) => {
          const kind = KIND[r.kind] ?? {
            glyph: '·',
            label: { ko: r.kind, en: r.kind },
            tone: 'subtle',
          }
          return (
            <Box>
              <Box width={6} flexShrink={0}>
                <Text color="subtle">{r.at}</Text>
              </Box>
              <Box width={12} flexShrink={0}>
                <Text color={kind.tone}>
                  {kind.glyph} {kind.label[lang]}
                </Text>
              </Box>
              <Box width={6} flexShrink={0}>
                <Text color="subtle">n{r.taskId}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <Text wrap="truncate-end">{r.title}</Text>
              </Box>
            </Box>
          )
        })}
      </Box>
    )

    // ---- 프로젝트: 작업 줄은 위 카드에 있으니 여기는 글리프 개수로만 요약한다.
    const projectPanel = (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="subtle"
        paddingX={1}
        marginTop={1}
      >
        <Box>
          <Box flexGrow={1}>
            <Text>
              <Text bold>{w.projects}</Text>
              <Text color="subtle"> {s.projects.length}</Text>
            </Text>
          </Box>
          <Box width={NUM_W} justifyContent="flex-end">
            <Text color="subtle">next</Text>
          </Box>
          <Box width={NUM_W} justifyContent="flex-end">
            <Text color="subtle">{w.waiting}</Text>
          </Box>
        </Box>
        {s.projects.map((p) => {
          // 세션이 없고 챙길 것도 없는 줄은 흐리게 둬서 눈이 가야 할 줄만 서게 한다.
          const isQuiet = !p.isLive && p.untold === 0 && p.tasks.length === 0 && p.next > 0
          const tone = isQuiet ? 'subtle' : undefined
          return (
            <Box flexDirection="column">
              <Box>
                {dot(p.isLive)}
                <Box flexShrink={1}>
                  <Text wrap="truncate-end" color={tone}>
                    <Text color="subtle">p{p.id}</Text> {p.title}
                  </Text>
                </Box>
                <Box flexShrink={0} marginLeft={2} columnGap={2}>
                  {p.untold > 0 && <Text color="error">{w.untold(p.untold)}</Text>}
                  {p.next === 0 && <Text color="warning">{w.noNext}</Text>}
                  {glyphs(p.tasks.map((t) => t.status))}
                </Box>
                <Box flexGrow={1} />
                {num(p.next, p.next === 0 ? 'warning' : tone)}
                {num(p.waiting, tone ?? 'subtle')}
              </Box>
              {/* JSX 가 h 로 그려서 변수 이름을 h 로 두지 않는다. */}
              {p.helpers.map((helper) => (
                <Box paddingLeft={2}>{sessionLine(helper, helperRole)}</Box>
              ))}
            </Box>
          )
        })}
      </Box>
    )

    // ---- 허브: 이 오케스트레이터와 그 아래 보조(이름 순, 그 보조 몫의 작업을 글리프 개수로), 그리고
    // 릴레이. 꺼진 릴레이는 바깥에서 온 말을 넘기지 못해 릴레이 가운데 맨 앞에 호박색으로 두고, 제목과
    // 테두리에도 보인다. 둘 다 없으면 패널째 자리를 차지하지 않는다.
    const offRelays = s.relays.filter((relay) => !relay.isLive).length
    const sessionPanel = (s.orchestrator !== null || s.relays.length > 0) && (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={offRelays > 0 ? 'warning' : 'subtle'}
        paddingX={1}
        marginTop={1}
      >
        <Text>
          <Text bold>{w.hub}</Text>
          {offRelays > 0 && <Text color="warning">{` ${w.off(w.relay)} ${offRelays}`}</Text>}
        </Text>
        {s.orchestrator !== null && sessionLine(s.orchestrator, leadRole)}
        {s.orchestrator?.helpers.map((helper) => (
          <Box paddingLeft={2}>{sessionLine(helper, helperRole, helper.tasks)}</Box>
        ))}
        {s.relays.map((relay) => sessionLine(relay, w.relay, [], true))}
      </Box>
    )

    // ---- 할 일 목록(오늘 집중·오늘 마감·마감 지남): 없으면 패널째 자리를 차지하지 않는다. 줄은 [날짜] t<번호> 제목
    // p<프로젝트>. 좁은 창에서는 제목만 잘리고 번호·날짜·프로젝트 칸은 줄지 않는다. PROJECT_MIN_W 보다
    // 좁으면 p 칸은 뺀다.
    const todoPanel = (label: string, tone: string, rows: (TodoRow & { day?: string })[]) =>
      rows.length > 0 && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={tone}
          borderDimColor
          paddingX={1}
          marginTop={1}
        >
          <Text>
            <Text bold color={tone}>
              {label}
            </Text>
            <Text color="subtle"> {rows.length}</Text>
          </Text>
          {rows.slice(0, TODOS_SHOWN).map((t) => (
            <Box>
              {t.day !== undefined && (
                <Box width={7} flexShrink={0}>
                  <Text color={tone}>{t.day || '--'}</Text>
                </Box>
              )}
              <Box width={7} flexShrink={0}>
                <Text color="subtle">t{t.id}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <Text wrap="truncate-end">{t.title}</Text>
              </Box>
              {t.projectId !== null && W >= PROJECT_MIN_W && (
                <Box flexShrink={0} marginLeft={1}>
                  <Text color="subtle">p{t.projectId}</Text>
                </Box>
              )}
            </Box>
          ))}
          {rows.length > TODOS_SHOWN && (
            <Text color="subtle">{w.more(rows.length - TODOS_SHOWN)}</Text>
          )}
        </Box>
      )

    return (
      <Box flexDirection="column">
        {mainPanel}
        {flow}
        {recentPanel}
        {sessionPanel}
        {projectPanel}
        {todoPanel(w.focusToday, 'success', s.focus)}
        {todoPanel(w.dueToday, 'warning', s.dueToday)}
        {todoPanel(w.overdue, 'error', s.overdue)}
        <Box justifyContent="flex-end">
          <Text color="subtle">{w.legend}</Text>
        </Box>
      </Box>
    )
  })
}
