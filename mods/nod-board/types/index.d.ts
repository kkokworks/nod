export type TaskRow = { id: number; status: string; title: string }

export type HelperRow = { name: string; isLive: boolean }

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

export type DueRow = { id: number; title: string; day: string }

export type Snapshot = {
  at: string
  focus: number
  inbox: number
  decisions: number[]
  overdue: DueRow[]
  projects: ProjectRow[]
}

export type Board = { snapshot: Snapshot | null; error: string | null }

declare module 'claude-code' {
  interface PluginState {
    'nod-board': { board: Shaped<Board>; folded: Shaped<number[]> }
  }
}
