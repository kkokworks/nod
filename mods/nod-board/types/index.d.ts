// startedAt: 그 작업의 지금 시도(attempts 의 마지막 줄)가 시작한 때, 시도가 없으면 null.
// question: 열린 결정(답이 없는 decisions)의 질문, 없으면 null.
export type TaskRow = {
  id: number
  status: string
  title: string
  startedAt: string | null
  question: string | null
}

export type HelperRow = { name: string; isLive: boolean }

// 오케스트레이터의 보조. tasks 는 그 보조 몫의 끝나지 않은 작업(프로젝트 없는 일)의 상태.
export type OrchestratorHelperRow = HelperRow & { tasks: string[] }

// 보드가 보일 오케스트레이터(hooks/shape.ts 의 leadOf)와 그 보조(이름 순).
export type OrchestratorRow = { name: string; isLive: boolean; helpers: OrchestratorHelperRow[] }

// 릴레이: 이름마다 최신 세션 하나.
export type RelayRow = { name: string; isLive: boolean }

export type ProjectRow = {
  id: number
  title: string
  next: number
  waiting: number
  isLive: boolean
  untold: number
  helpers: HelperRow[]
  tasks: TaskRow[]
}

// 할 일 한 줄. projectId 는 그 할 일의 프로젝트, 없으면 null.
export type TodoRow = { id: number; title: string; projectId: number | null }

// 마감 지난 할 일. day 는 마감(없으면 예정)의 MM-DD.
export type DueRow = TodoRow & { day: string }

// 장부의 notices 에서 작업 끝남(succeeded)·오류(error)·결정 요청(decision). at 은 오늘이면 HH:MM, 아니면 MM-DD.
export type RecentRow = { id: number; kind: string; taskId: number; title: string; at: string }

export type Snapshot = {
  at: string
  // 읽은 때(ms). 값이 오래됐는지 이것으로 잰다.
  readAt: number
  // 오늘 집중인 열린 할 일(inbox·next·waiting), 번호 순. 머리 줄의 수는 이 길이.
  focus: TodoRow[]
  // 마감이 오늘인 열린 할 일. 기다리는 것(waiting)은 뒤.
  dueToday: TodoRow[]
  inbox: number
  // nod ls 가 보이는 작업 가운데 도는 것과 결정을 기다리는 것의 수. 프로젝트에 없는 작업도 센다.
  running: number
  decisions: number
  overdue: DueRow[]
  projects: ProjectRow[]
  // 보드가 보일 오케스트레이터(leadOf), 찾지 못하면 null.
  orchestrator: OrchestratorRow | null
  // 꺼진 것부터, 같은 쪽은 이름 순.
  relays: RelayRow[]
  recent: RecentRow[]
}

export type Board = { snapshot: Snapshot | null; error: string | null }

declare module 'claude-code' {
  interface PluginState {
    'nod-board': { board: Shaped<Board> }
  }
}
