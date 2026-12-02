// The server functions of the todo pages. Their handlers run on the server only.
import { createServerFn } from '@tanstack/react-start'
import {
  type DoneShown,
  doneShown,
  int,
  type RawEdit,
  type RawProjectEdit,
  rawEdit,
  rawProjectEdit,
  record,
  type SessionMessage,
  type SessionRef,
  sessionMessage,
  sessionRef,
  text,
} from './input'
import {
  addProject,
  capture,
  donePage,
  editProject,
  editTodo,
  focusPage,
  lists,
  projectsPage,
  sessionPage,
  sessionScreen,
  sessionSend,
  todoPage,
} from './todos.server'

export const getLists = createServerFn({ method: 'GET' }).handler(() => lists())

export const getDone = createServerFn({ method: 'GET' })
  .validator((s: DoneShown) => doneShown(s))
  .handler(({ data }) => donePage(data))

export const getTodo = createServerFn({ method: 'GET' })
  .validator((id: number) => int(id, 'todo id'))
  .handler(({ data }) => todoPage(data))

export const getFocus = createServerFn({ method: 'GET' }).handler(() => focusPage())

export const getProjects = createServerFn({ method: 'GET' }).handler(() => projectsPage())

// A project's session or helper, by a project number and a helper's name (null for the project's
// own): how it stands, for its page, and the screen its page shows. Never what to run.
export const getSession = createServerFn({ method: 'GET' })
  .validator((r: SessionRef) => sessionRef(r))
  .handler(({ data }) => sessionPage(data))

export const getSessionScreen = createServerFn({ method: 'GET' })
  .validator((r: SessionRef) => sessionRef(r))
  .handler(({ data }) => sessionScreen(data))

// Types what the person wrote into the session's terminal. A POST, so the words go in its body: a
// GET would put them in the address, which logs and the history keep.
export const typeInSession = createServerFn({ method: 'POST' })
  .validator((m: SessionMessage) => sessionMessage(m))
  .handler(({ data }) => sessionSend(data))

export const captureTodo = createServerFn({ method: 'POST' })
  .validator((title: string) => text(title, 'title'))
  .handler(({ data }) => capture(data))

// `from`: the status the page showed, which the todo must still be in (nod todo set --from).
export const changeTodo = createServerFn({ method: 'POST' })
  .validator((c: { id: number; edit: RawEdit; from?: string }) => {
    const o = record(c, 'change')
    const from = o.from === undefined ? undefined : text(o.from, 'from')
    return { id: int(o.id, 'todo id'), edit: rawEdit(o.edit), from }
  })
  .handler(({ data }) => editTodo(data.id, data.edit, data.from))

export const newProject = createServerFn({ method: 'POST' })
  .validator((p: { title: string; outcome: string }) => {
    const o = record(p, 'project')
    return { title: text(o.title, 'title'), outcome: text(o.outcome, 'outcome') }
  })
  .handler(({ data }) => addProject(data.title, data.outcome))

export const changeProject = createServerFn({ method: 'POST' })
  .validator((c: { id: number; edit: RawProjectEdit }) => {
    const o = record(c, 'change')
    return { id: int(o.id, 'project id'), edit: rawProjectEdit(o.edit) }
  })
  .handler(({ data }) => editProject(data.id, data.edit))
