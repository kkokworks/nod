// 장부에서 읽어 온 줄을 창의 모양으로 바꾸는 판단. 장부도 프로세스도 읽지 않는 순수 함수라 시험이
// 바로 부른다(../nod-board.test.tsx).
import type { OrchestratorRow, RelayRow, Snapshot } from '../types'

// 작업 상태: 글리프·이름·색과 놓는 순서(사람이 손댈 것부터). 테마 색 이름이라 밝은·어두운 테마 모두에서 읽힌다.
const STATUS: Record<string, { glyph: string; label: string; tone: string; order: number }> = {
  needs_decision: { glyph: '◆', label: '결정 대기', tone: 'warning', order: 0 },
  error: { glyph: '✕', label: '오류', tone: 'error', order: 1 },
  running: { glyph: '◐', label: '도는 중', tone: 'suggestion', order: 2 },
  queued: { glyph: '…', label: '대기열', tone: 'subtle', order: 3 },
}
export const statusOf = (status: string) =>
  STATUS[status] ?? { glyph: '·', label: status, tone: 'subtle', order: 4 }

// 작업들을 상태마다 센 것(글리프 개수 요약), 사람이 손댈 것부터.
export function kinds(statuses: string[]): { status: string; count: number }[] {
  return [...new Set(statuses)]
    .sort((a, b) => statusOf(a).order - statusOf(b).order)
    .map((status) => ({ status, count: statuses.filter((s) => s === status).length }))
}

// 장부를 읽는 SQL 의 이 세션 ID 자리(:me)에 값을 SQL 문자열로 넣는다(작은따옴표는 겹쳐 씀). 세션 ID 는
// Claude Code 가 주는 것으로, 장부의 sessions.session_key 와 같다(nod open 이 --session-id 로 넘김).
export const withSession = (sql: string, session: string): string =>
  sql.replaceAll(':me', () => `'${session.replaceAll("'", "''")}'`)

// Claude Code 는 수신 소켓을 제 pid 로 이름 짓는다(<pid>.sock).
export function pidOf(socket: string): string | null {
  return /(\d+)\.sock$/.exec(socket)?.[1] ?? null
}

// 켜짐: 장부에 소켓이 있고, 그 이름의 pid 가 claude 로 살아 있다(alive, ps 로 본 것).
export const isLive = (alive: ReadonlySet<string>, socket: string | null): boolean =>
  socket !== null && alive.has(pidOf(socket) ?? '')

// 쉴 때의 긴 간격 대신 작업이 돌 때의 짧은 간격으로 읽을지: 도는 작업이 있거나, 보드가 막 떴고
// (isStarting) 이 오케스트레이터 줄이 꺼짐일 때. 보드는 nod 의 시작 훅이 이 세션의 소켓을 장부에 적기
// 전에 처음 읽을 수 있어, 그대로 두면 제가 도는 세션을 다음 읽기(2분 뒤)까지 꺼짐으로 보인다. 막 뜬
// 때로 한정해, 켜짐 판정이 늘 거짓인 곳(훅이 돌지 않아 소켓이 없는 세션 등)에서 줄곧 자주 읽지 않는다.
export const readsOften = (
  snapshot: Pick<Snapshot, 'running' | 'orchestrator'> | null,
  isStarting: boolean,
): boolean =>
  (snapshot?.running ?? 0) > 0 || (isStarting && snapshot?.orchestrator?.isLive === false)

// 장부가 준 세션 한 줄: 이름과 수신 소켓(없으면 null).
export type SessionRead = { name: string; socket: string | null }
// 이 보드를 띄운 오케스트레이터와 그 보조(이름 순). 보조의 tasks 는 그 보조 몫의 끝나지 않은 작업의 상태.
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
