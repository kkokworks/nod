// 장부에서 읽어 온 줄을 창의 모양으로 바꾸는 판단. 장부도 프로세스도 읽지 않는 순수 함수라 시험이
// 바로 부른다(../nod-board.test.tsx).
import type { OrchestratorRow, RelayRow, Snapshot } from '../types'
import { type Lang, WORDS } from './words'

// 작업 상태: 글리프·이름(언어마다)·색과 놓는 순서(사람이 손댈 것부터). 테마 색 이름이라 밝은·어두운 테마 모두에서 읽힌다.
type Status = { glyph: string; label: Record<Lang, string>; tone: string; order: number }
const STATUS: Record<string, Status> = {
  needs_decision: { glyph: '◆', label: WORDS.needsDecision, tone: 'warning', order: 0 },
  error: { glyph: '✕', label: WORDS.error, tone: 'error', order: 1 },
  running: { glyph: '◐', label: WORDS.runningTask, tone: 'suggestion', order: 2 },
  queued: { glyph: '…', label: WORDS.queued, tone: 'subtle', order: 3 },
}
export const statusOf = (status: string): Status =>
  STATUS[status] ?? { glyph: '·', label: { ko: status, en: status }, tone: 'subtle', order: 4 }

// 작업들을 상태마다 센 것(글리프 개수 요약), 사람이 손댈 것부터.
export function kinds(statuses: string[]): { status: string; count: number }[] {
  return [...new Set(statuses)]
    .sort((a, b) => statusOf(a).order - statusOf(b).order)
    .map((status) => ({ status, count: statuses.filter((s) => s === status).length }))
}

// 장부를 읽는 SQL 의 :<name> 자리에 값을 SQL 문자열로 넣는다(작은따옴표는 겹쳐 씀, null 은 null). 이 세션의
// ID(:me)는 Claude Code 가 주는 것으로, 장부의 sessions.session_key 와 같다(nod open 이 --session-id 로 넘김).
export const bind = (sql: string, name: string, value: string | null): string =>
  sql.replaceAll(`:${name}`, () => (value === null ? 'null' : `'${value.replaceAll("'", "''")}'`))

// 장부가 준 이 세션의 자리(register.tsx 의 SEAT_SQL 의 me). 이름 있는 세션은 그 이름의 최신 세션의 것(nod 의
// latestNamed). project: 프로젝트 세션과 프로젝트 보조의 프로젝트, orchestrator: 오케스트레이터 보조가 돕는
// 오케스트레이터, charge: 그 프로젝트를 맡은 오케스트레이터.
export type SeatRead = {
  role: string
  name: string
  project: number | null
  orchestrator: string | null
  charge: string | null
}

// 이 세션의 보드 자리 이름, nod board 가 받는 꼴: 프로젝트 세션은 p<n>, 그 밖에는 이름. 장부가 모르는 세션은 null.
export const seatName = (me: SeatRead | null): string | null =>
  me === null ? null : me.role === 'project' ? `p${me.project}` : me.name

// 이 세션이 보드 창을 띄울지: 사람이 고른 자리(seat, nod board·/nod-board)가 이 세션의 자리일 때. 아무도 고르지
// 않았으면 오케스트레이터 세션마다(nod board 전의 동작). 장부가 모르는 세션은 띄우지 않는다.
export const showsBoard = (seat: string | null, me: SeatRead | null): boolean =>
  me !== null && (seat === null ? me.role === 'orchestrator' : seat === seatName(me))

// 보드 자리의 창이 그려지지 않고 기다릴 때(엔진은 사람이 열지 않은 창을 144칸, 한 번 연 창을 110칸보다 좁은
// 터미널에서는 미룬다) 띄우는 안내줄을 띄울지(true)·지울지(false)·그대로 둘지(null). placed 는 그 창이 그려졌는지,
// 열린 창이 없으면(사람이 닫음) undefined. 띄운 안내(isUp)는 다시 띄우지 않아 10초마다 되풀이되지 않고, 창이
// 그려지거나 자리를 떠나면 지운다. 모듈을 다시 읽어 지금 안내줄을 모르면(isUp null) 어느 쪽이든 맞춘다.
export const noticeChange = (
  shows: boolean,
  placed: boolean | undefined,
  isUp: boolean | null,
): boolean | null => {
  const isWaiting = shows && placed === false
  return isWaiting === isUp ? null : isWaiting
}

// 보드가 보일 오케스트레이터의 이름: 어느 세션에서 떠도 같은 오케스트레이터를 보인다. 오케스트레이터는 자신,
// 오케스트레이터 보조는 돕는 오케스트레이터, 프로젝트 세션과 프로젝트 보조는 그 프로젝트를 맡은 오케스트레이터.
// 찾지 못하면(릴레이, 맡은 오케스트레이터가 없는 프로젝트, 장부가 모르는 세션) null: 오케스트레이터 줄이 빠진다.
export const leadOf = (me: SeatRead | null): string | null =>
  me === null ? null : me.role === 'orchestrator' ? me.name : (me.orchestrator ?? me.charge)

// Claude Code 는 수신 소켓을 제 pid 로 이름 짓는다(<pid>.sock).
export function pidOf(socket: string): string | null {
  return /(\d+)\.sock$/.exec(socket)?.[1] ?? null
}

// 켜짐: 장부에 소켓이 있고, 그 이름의 pid 가 claude 로 살아 있다(alive, ps 로 본 것).
export const isLive = (alive: ReadonlySet<string>, socket: string | null): boolean =>
  socket !== null && alive.has(pidOf(socket) ?? '')

// 쉴 때의 긴 간격 대신 작업이 돌 때의 짧은 간격으로 읽을지: 도는 작업이 있거나, 보드가 막 떴고
// (isStarting) 이 오케스트레이터 줄이나 그 보조 줄 가운데 꺼짐이 있을 때. 보드는 nod 의 시작 훅이 이 세션의
// 소켓을 장부에 적기 전에 처음 읽을 수 있어, 그대로 두면 제가 도는 세션(오케스트레이터나 그 보조)을 다음
// 읽기(2분 뒤)까지 꺼짐으로 보인다. 막 뜬 때로 한정해, 켜짐 판정이 늘 거짓인 곳(훅이 돌지 않아 소켓이 없는
// 세션, 닫힌 보조 등)에서 줄곧 자주 읽지 않는다.
export const readsOften = (
  snapshot: Pick<Snapshot, 'running' | 'orchestrator'> | null,
  isStarting: boolean,
): boolean => {
  const lead = snapshot?.orchestrator ?? null
  const rows = lead === null ? [] : [lead, ...lead.helpers]
  return (snapshot?.running ?? 0) > 0 || (isStarting && rows.some((row) => !row.isLive))
}

// 장부가 준 세션 한 줄: 이름과 수신 소켓(없으면 null).
export type SessionRead = { name: string; socket: string | null }
// 보드가 보일 오케스트레이터(leadOf)와 그 보조(이름 순). 보조의 tasks 는 그 보조 몫의 끝나지 않은 작업의 상태.
export type OrchestratorRead = SessionRead & { helpers: (SessionRead & { tasks: string[] })[] }

// 오케스트레이터(없으면 null)와 그 보조(이름 순), 릴레이를 켜짐·꺼짐으로. 릴레이는 꺼진 것부터, 같은
// 쪽은 이름 순: 꺼진 릴레이는 바깥에서 온 말을 넘기지 못해 사람이 다시 열어야 한다. json_group_array 는
// 하위 질의의 순서를 지킨다는 보장이 없어 여기서 줄 세운다.
export function sessionRows(
  orchestrator: OrchestratorRead | null,
  relays: SessionRead[],
  alive: ReadonlySet<string>,
): { orchestrator: OrchestratorRow | null; relays: RelayRow[] } {
  const row = (s: SessionRead) => ({ name: s.name, isLive: isLive(alive, s.socket) })
  // SQL 의 order by 처럼 이름의 코드값 순.
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  return {
    orchestrator:
      orchestrator === null
        ? null
        : {
            ...row(orchestrator),
            helpers: orchestrator.helpers.map((h) => ({ ...row(h), tasks: h.tasks })).sort(byName),
          },
    relays: relays.map(row).sort((a, b) => Number(a.isLive) - Number(b.isLive) || byName(a, b)),
  }
}
