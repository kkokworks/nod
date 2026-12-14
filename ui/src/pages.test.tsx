import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AnyRoute } from '@tanstack/react-router'
import type { ITerminalAddon, Terminal as XTerm } from '@xterm/xterm'
import { setCompact } from '../../src/env'
import { Todos } from '../../src/todos'
import { dialog } from '../../test/dialog'
import { tempDirs } from '../../test/tmp'

// The real pages and rows, in a DOM, under a router; the server functions are answered here.
GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// The sockets a worker's live screen opens (terminal.tsx), connected to nothing: the server's side
// has tests of its own (terminal.server.test.ts).
class Socket {
  static readonly OPEN = 1
  static made: Socket[] = []
  // How many of the next sockets fail to open, as `new WebSocket` throws.
  static refuse = 0
  readyState = 0
  binaryType = 'blob'
  sent: unknown[] = []
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) {
    if (Socket.refuse > 0) {
      Socket.refuse--
      throw new Error('refused')
    }
    Socket.made.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 3
  }
}
Object.assign(globalThis, { WebSocket: Socket })
// Loaded once here, so the screen's own import of them is done by the time a page settles.
const [{ Terminal }, , { Unicode11Addon }, { WebglAddon }] = await Promise.all([
  import('@xterm/xterm'),
  import('@xterm/addon-fit'),
  import('@xterm/addon-unicode11'),
  import('@xterm/addon-webgl'),
])

// What a GET answers, told which server function was called (`fn`, as a page imports it), what a
// POST does to it and answers, and the POSTs sent. Bun keeps a module mock for the rest of the run, which can't
// be undone, so no other test file may import the server functions.
let answer: (data: unknown, fn: unknown) => unknown = () => undefined
let onPost: (data: unknown) => unknown = () => {}
const posted: unknown[] = []
mock.module('@tanstack/react-start', () => ({
  createServerFn: ({ method }: { method: 'GET' | 'POST' }) => {
    const fn = {
      validator: () => fn,
      handler: () => {
        const call = async ({ data }: { data?: unknown } = {}) => {
          if (method === 'GET') return answer(data, call)
          posted.push(data)
          return onPost(data)
        }
        return call
      },
    }
    return fn
  },
}))

// The pages reach the ledger as they load, so they load at an empty home. Test files share the
// loaded server module, and another may use this home's ledger after this file is done, so the
// home goes when the run does.
const tmp = tempDirs()
process.on('exit', tmp.removeAll)
const before = process.env.NOD_HOME
process.env.NOD_HOME = tmp.make('nod-ui-pages-')
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const R = await import('@tanstack/react-router')
const tasks = await import('./routes/tasks.$id')
const todos = await import('./routes/todos_.$id')
const { TodoRow, UndoBar } = await import('./todo-parts')
const { Search } = await import('./search')
const projects = await import('./routes/projects')
const sessionRoute = await import('./routes/sessions.$project')
const { getSession } = await import('./todo-fns')
const start = await import('./routes/index')
const focus = await import('./routes/focus')
const settings = await import('./routes/settings')
const settingsPages = [
  [await import('./routes/settings.index'), '/'],
  [await import('./routes/settings.rules'), '/rules'],
  [await import('./routes/settings.orchestrators'), '/orchestrators'],
  [await import('./routes/settings.relays'), '/relays'],
  [await import('./routes/settings.compact'), '/compact'],
] as const
const {
  compact,
  home,
  ledger,
  orchestrators,
  overview: sidebarData,
  relays,
} = await import('./nod.server')
const { projectsPage, sessionPage, sessionScreen, sessionSend } = await import('./todos.server')
const { sessionMessage, sessionRef } = await import('./input')
// What tells a stopped Claude Code says each one here runs: ps may not run where the tests do (a
// sandbox), and src/screens.test.ts tests ps.
const { PROCESS_STATE } = await import('../../src/screens')
PROCESS_STATE.command = ['echo', 'S']
const { Failed, localTime, NotFound } = await import('./parts')
const { RETRY_MS, TERMINAL } = await import('./terminal')
const { SHOW_STORED } = await import('./panes')
const shell = await import('./routes/__root')
if (before === undefined) delete process.env.NOD_HOME
else process.env.NOD_HOME = before

// The pages in a layout, as the real root puts them beside the sidebar.
const root = R.createRootRoute({
  component: () => (
    <div className="layout">
      <R.Outlet />
    </div>
  ),
}) as unknown as AnyRoute
// A list of todo rows, as the list pages show them.
let rows: ReturnType<typeof todoItem>[] = []
const rowsRoute = R.createRoute({
  getParentRoute: () => root,
  path: '/rows',
  loader: () => rows,
  component: function Rows() {
    return (rowsRoute.useLoaderData() as typeof rows).map((t) => (
      <TodoRow key={t.id} t={t as never} today="2026-10-23" usual="next" />
    ))
  },
})
// The same rows, with a move offered back as the real root offers it.
const undoRoute = R.createRoute({
  getParentRoute: () => root,
  path: '/undo',
  loader: () => rows,
  component: function Undoable() {
    return (
      <UndoBar>
        {(undoRoute.useLoaderData() as typeof rows).map((t) => (
          <TodoRow key={t.id} t={t as never} today="2026-10-23" usual="next" />
        ))}
      </UndoBar>
    )
  },
})
// The sidebar's search box, on a page of its own.
const findRoute = R.createRoute({ getParentRoute: () => root, path: '/find', component: Search })
const router = R.createRouter({
  routeTree: root.addChildren([
    findRoute,
    tasks.Route.update({
      id: '/tasks/$id',
      path: '/tasks/$id',
      getParentRoute: () => root,
    } as never),
    todos.Route.update({
      id: '/todos_/$id',
      path: '/todos/$id',
      getParentRoute: () => root,
    } as never),
    projects.Route.update({
      id: '/projects',
      path: '/projects',
      getParentRoute: () => root,
    } as never),
    sessionRoute.Route.update({
      id: '/sessions/$project',
      path: '/sessions/$project',
      getParentRoute: () => root,
    } as never),
    focus.Route.update({ id: '/focus', path: '/focus', getParentRoute: () => root } as never),
    settings.Route.update({
      id: '/settings',
      path: '/settings',
      getParentRoute: () => root,
    } as never).addChildren(
      settingsPages.map(([page, path]) =>
        page.Route.update({ id: path, path, getParentRoute: () => settings.Route } as never),
      ),
    ),
    rowsRoute,
    undoRoute,
  ]),
  history: R.createMemoryHistory({ initialEntries: ['/'] }),
  // As router.tsx has them.
  defaultNotFoundComponent: NotFound,
  defaultErrorComponent: Failed,
})
const view = createRoot(document.body.appendChild(document.createElement('div')))
await act(async () => view.render(<R.RouterProvider router={router as never} />))

beforeEach(() => {
  posted.length = 0
  onPost = () => {}
})
// A test that moved the clock puts it back, even when it fails.
afterEach(() => setSystemTime())
afterAll(async () => {
  act(() => view.unmount())
  await GlobalRegistrator.unregister()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: undefined })
})

type Device = { prefersColorScheme: string }

// Lets the sends and reloads a click started finish.
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)))
const go = async (href: string) => {
  await act(() => router.navigate({ href }))
  await settle()
}
// The page's 5 second reload.
const reload = async () => {
  await act(() => router.invalidate())
  await settle()
}

function field<T extends HTMLInputElement | HTMLTextAreaElement>(selector: string): T {
  const el = document.querySelector(selector)
  if (el === null) throw new Error(`no ${selector}`)
  return el as T
}
// As typing does: React sees the change only through the element's own setter and an input event.
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === text)
  if (button === undefined) throw new Error(`no ${text} button`)
  act(() => button.click())
  await settle()
}
async function submit(selector: string) {
  act(() => {
    field(selector).form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}
async function press(code: string, key: string) {
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { code, key, bubbles: true }),
    )
  })
  await settle()
}
const banners = () => [...document.querySelectorAll('.banner')].map((b) => b.textContent)

const AT = '2026-10-23T09:00:00.000Z'

const todoItem = (id: number, title: string) => ({
  id,
  title,
  notes: 'first',
  status: 'next',
  projectId: null,
  waitingOn: null as string | null,
  due: null,
  scheduled: null,
  start: null,
  repeat: null,
  focus: null,
  watch: null,
  source: 'cli',
  sourceKey: null,
  createdAt: AT,
  statusAt: AT,
  followed: null,
  project: null,
  waitingFor: null,
})

// The task pages: tasks 3 to 5, each with the decision open on it, if any.
const open: Record<number, { id: number; reason: string } | undefined> = {}
const detail = (id: number) => ({
  task: {
    id,
    brief: `task ${id}`,
    collectedAt: null,
    createdAt: AT,
    finishedAt: null,
    issue: null,
    repo: null,
    branch: null,
    checkCmd: null,
    rootSession: null,
    workspace: `/work/${id}`,
    error: null,
  },
  status: 'running',
  links: [],
  after: [],
  attempts: [{ id: 1, kind: 'start', outcome: null, startedAt: AT, finishedAt: null }],
  runs: [],
  decisions: [open[id]]
    .filter((d) => d !== undefined)
    .map((d) => ({ ...d, taskId: id, attemptId: 1, question: 'ok?', answer: null, createdAt: AT })),
  place: { todo: null, project: null },
  retro: null,
  screen: null as string | null,
  root: null,
})
// The same with its session alive.
const live = (id: number) => ({ ...detail(id), screen: 'working' })

test('a live session is only its terminal, a decision open on it too; a task with none keeps the box to message it', async () => {
  answer = (id) => live(id as number)
  await go('/tasks/23')
  const terminalOnly = () => {
    expect(document.querySelector('.term')).not.toBeNull()
    expect(document.querySelector('.composer')).toBeNull()
    expect(document.querySelector('.computer')?.textContent).not.toContain('nod attach')
  }
  terminalOnly()
  // A worker's, by its task's number: the screens of project sessions and helpers are by their names.
  expect(document.querySelector('.window-title')?.textContent).toBe('n23')
  // A decision is answered on the screen, where the worker asks it.
  for (const reason of ['question', 'permission', 'trust']) {
    open[23] = { id: 30, reason }
    await reload()
    terminalOnly()
  }
  open[23] = undefined
  // With the session gone, the box is the way to the worker.
  answer = (id) => detail(id as number)
  await reload()
  expect(document.querySelector('.term')).toBeNull()
  expect(field<HTMLTextAreaElement>('.composer textarea').placeholder).toBe('Message the worker…')
})

test('a live session shows Yes and No under its terminal for landing and rules only, which its terminal has no dialog for, and they wait a moment after one opens', async () => {
  answer = (id) => live(id as number)
  await go('/tasks/24')
  expect(document.querySelector('.composer')).toBeNull()
  const buttons = () => [...document.querySelectorAll('.composer button')].map((b) => b.textContent)
  // No on landing only stops it: the work stands.
  for (const [id, reason, no] of [
    [31, 'land', 'No — stop landing'],
    [32, 'rule', 'No — end the task'],
  ] as const) {
    open[24] = { id, reason }
    await reload()
    expect(document.querySelector('.term')).not.toBeNull()
    expect(buttons()).toEqual(['Yes', no])
    expect(document.querySelector('.composer textarea')).toBeNull()
    // Just opened where the person may be about to click: not yet an answer.
    await click('Yes')
    expect(posted.splice(0)).toEqual([])
    expect(banners().join()).toContain(`d${id}`)
    setSystemTime(new Date(Date.now() + 1500))
    onPost = () => {
      open[24] = undefined
    }
    await click('Yes')
    expect(posted.splice(0)).toEqual([{ taskId: 24, decisionId: id, text: 'yes' }])
    // Answered, the terminal is all there is again.
    expect(document.querySelector('.composer')).toBeNull()
  }
  // Landing asks while a question before it is still open: its buttons show all the same.
  const asked = (id: number, reason: string) => ({
    id,
    reason,
    taskId: 24,
    attemptId: 1,
    question: 'ok?',
    answer: null,
    createdAt: AT,
  })
  answer = () => ({ ...live(24), decisions: [asked(33, 'question'), asked(34, 'land')] })
  await reload()
  expect(buttons()).toEqual(['Yes', 'No — stop landing'])
  expect(document.querySelector('.composer-label')?.textContent).toContain('decision d34')
})

test('a live session whose message is stuck takes the answer under its terminal, in words: anything but yes goes to the worker', async () => {
  open[24] = { id: 35, reason: 'stuck' }
  answer = (id) => live(id as number)
  await go('/tasks/24')
  await reload()
  expect(document.querySelector('.term')).not.toBeNull()
  expect(document.querySelector('.composer-label')?.textContent).toContain('decision d35')
  expect(field<HTMLTextAreaElement>('.composer textarea').placeholder).toBe('Your answer…')
  open[24] = undefined
})

test("a worker's terminal looks as in a terminal app: its font, weights, cursor and dark theme to the box's edges, drawn with WebGL at Unicode 11 widths, its colours as the worker sets them", async () => {
  expect(TERMINAL).toMatchObject({
    fontSize: 14,
    fontWeight: '300',
    fontWeightBold: '500',
    cursorStyle: 'block',
    cursorBlink: true,
  })
  // xterm.js's own, 1: no colour of the worker's is lightened.
  expect(TERMINAL).not.toHaveProperty('minimumContrastRatio')
  expect(TERMINAL.fontFamily).toStartWith('"SF Mono", "Menlo", "Monaco"')
  expect(TERMINAL.theme).toMatchObject({ background: '#282c34', foreground: '#ffffff' })
  // What the screen loads into its terminal. WebGL fails to start here, as where a browser has
  // none, and the terminal goes on with the renderer it has.
  const loadAddon = Terminal.prototype.loadAddon
  const loaded: { term: XTerm; addon: ITerminalAddon }[] = []
  const loading = spyOn(Terminal.prototype, 'loadAddon').mockImplementation(function (
    this: XTerm,
    addon: ITerminalAddon,
  ) {
    loaded.push({ term: this, addon })
    loadAddon.call(this, addon)
  })
  try {
    answer = (id) => live(id as number)
    await go('/tasks/25')
  } finally {
    loading.mockRestore()
  }
  expect(document.querySelector<HTMLElement>('.term')?.style.background).toMatch(
    /#282c34|rgb\(40, 44, 52\)/,
  )
  expect(loaded.some(({ addon }) => addon instanceof Unicode11Addon)).toBe(true)
  expect(loaded.some(({ addon }) => addon instanceof WebglAddon)).toBe(true)
  expect(loaded.map(({ term }) => term.unicode.activeVersion)).toContain('11')
})

test('a live screen whose attach failed leaves no terminal of it behind once it attaches again', async () => {
  answer = (id) => live(id as number)
  Socket.made.length = 0
  Socket.refuse = 1
  await go('/tasks/27')
  expect(Socket.made).toHaveLength(0)
  // Out of sight and back, which attaches again at once, as the retry does after a while.
  const sight = (state: string) =>
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
  try {
    sight('hidden')
    await settle()
    sight('visible')
    await settle()
  } finally {
    Reflect.deleteProperty(document, 'visibilityState')
  }
  expect(Socket.made).toHaveLength(1)
  expect(document.querySelectorAll('.term .xterm')).toHaveLength(1)
})

test('the terminal pane opens at the width stored in the browser, and a drag or ← → sets and stores a new one', async () => {
  const KEY = 'nod-pane-width-term'
  const root = document.documentElement
  // happy-dom lays nothing out: the terminal's column 500px wide, in a page 1200px wide.
  const rects = spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.matches('.computer') ? 500 : this.matches('.task-layout') ? 1200 : 0
    return { width } as DOMRect
  })
  try {
    localStorage.setItem(KEY, '480')
    answer = (id) => live(id as number)
    // As the page's head does as it loads.
    new Function(SHOW_STORED)()
    await go('/tasks/28')
    expect(root.style.getPropertyValue('--term-w')).toBe('480px')
    const edge = document.querySelector<HTMLElement>('.splitter-term')
    if (edge === null) throw new Error('no edge')
    // ← widens the pane at the right, by its 500px measured now.
    act(() => {
      edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(root.style.getPropertyValue('--term-w')).toBe('516px')
    expect(localStorage.getItem(KEY)).toBe('516')
    expect(edge.getAttribute('aria-valuenow')).toBe('57')
    // With a modifier, ← is the browser's: ⌘← and Alt+← go back.
    const back = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      edge.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(false)
    // A drag sets the width as it goes and stores it when it ends; the page keeps its 320px.
    const pointer = (type: string, clientX: number, buttons = 1) =>
      act(() => {
        edge.dispatchEvent(new PointerEvent(type, { clientX, button: 0, buttons, bubbles: true }))
      })
    pointer('pointerdown', 700)
    pointer('pointermove', 600)
    expect(root.style.getPropertyValue('--term-w')).toBe('600px')
    expect(root.classList.contains('resizing')).toBe(true)
    expect(localStorage.getItem(KEY)).toBe('516')
    pointer('pointermove', 0)
    expect(root.style.getPropertyValue('--term-w')).toBe('880px')
    pointer('lostpointercapture', 0)
    expect(localStorage.getItem(KEY)).toBe('880')
    expect(root.classList.contains('resizing')).toBe(false)
    // A move after the drag ended does nothing.
    pointer('pointermove', 650)
    expect(root.style.getPropertyValue('--term-w')).toBe('880px')
    // A move with no button held ends a drag whose end did not come (the capture failed).
    pointer('pointerdown', 700)
    pointer('pointermove', 690)
    pointer('pointermove', 600, 0)
    expect(localStorage.getItem(KEY)).toBe('510')
    expect(root.classList.contains('resizing')).toBe(false)
    expect(root.style.getPropertyValue('--term-w')).toBe('510px')
    // A drag the page moves on in the middle of ends there, its width stored, the page's text free.
    pointer('pointerdown', 700)
    pointer('pointermove', 650)
    await go('/find')
    expect(root.classList.contains('resizing')).toBe(false)
    expect(localStorage.getItem(KEY)).toBe('550')
    // The pane made again keeps the newest width, on the root, not one stored before (as when
    // storing failed).
    localStorage.setItem(KEY, '480')
    await go('/tasks/28')
    expect(root.style.getPropertyValue('--term-w')).toBe('550px')
  } finally {
    rects.mockRestore()
    localStorage.removeItem(KEY)
    root.style.removeProperty('--term-w')
  }
})

test("a live worker's screen attaches to its session, takes keys, and lets go when the page moves on or the session ends", async () => {
  answer = (id) => live(id as number)
  Socket.made.length = 0
  await go('/tasks/20')
  const [socket] = Socket.made
  expect(socket?.url).toMatch(/^ws:\/\/[^/]*\/terminal\/20\?cols=\d+&rows=\d+$/)
  if (socket === undefined) return
  // The screen as it was shows until the first bytes come.
  const shown = () => !field('.term-box .screen').hidden
  expect(shown()).toBe(true)
  socket.readyState = Socket.OPEN
  act(() => socket.onmessage?.({ data: new TextEncoder().encode('live').buffer }))
  expect(shown()).toBe(false)
  // As a key typed into xterm.js's field comes.
  act(() => {
    field('.xterm-helper-textarea').dispatchEvent(
      new InputEvent('input', { data: 'y', inputType: 'insertText', bubbles: true }),
    )
  })
  expect(socket.sent).toContainEqual(['in', 'y'])
  // The page's reload keeps it attached.
  await reload()
  expect(Socket.made).toEqual([socket])

  await go('/tasks/21')
  expect(socket.readyState).toBe(3)
  const next = Socket.made[1]
  expect(next?.url).toContain('/terminal/21?')
  answer = (id) => detail(id as number)
  await reload()
  expect(next?.readyState).toBe(3)
  expect(document.querySelector('.term')).toBeNull()
})

// What a key does to xterm.js's field: its key events, an edit (beforeinput with the field as it
// was, then input with it as it is) and composition events. `isComposing` last, false if left out.
// `screen`: what the worker's side writes to the box. `open`: its connection opens (open from the
// start if left out). `later`: a while passes with no key.
type Step =
  | ['down' | 'up', key: string, keyCode: number, isComposing?: boolean]
  | ['edit', inputType: string, data: string, value: string, isComposing?: boolean]
  | ['compositionstart' | 'compositionupdate' | 'compositionend' | 'screen', data: string]
  | ['open' | 'later']

// Plays the steps into a live box and gives what it sent its worker. Timers run after each key
// event (`turnEnds`), as they do between keystrokes; an edit comes in the same task as the key
// events around it. The clock stands still but for `later`.
// `browser`: input events composed and a keypress after a space's keydown, as WebKit makes them;
// otherwise as a script makes them, which is all the record shows.
async function typeInto(
  id: number,
  steps: Step[],
  browser: boolean,
  turnEnds = ['down', 'up'],
): Promise<string[]> {
  answer = (task) => live(task as number)
  Socket.made.length = 0
  await go(`/tasks/${id}`)
  const socket = Socket.made[0]
  if (socket === undefined) throw new Error('no socket')
  if (!steps.some((s) => s[0] === 'open')) socket.readyState = Socket.OPEN
  const box = field<HTMLTextAreaElement>('.xterm-helper-textarea')
  setSystemTime(new Date('2026-11-30T12:00:00Z'))
  for (const step of steps) {
    if (step[0] === 'later') setSystemTime(new Date(Date.now() + 1000))
    act(() => {
      if (step[0] === 'open') socket.readyState = Socket.OPEN
      else if (step[0] === 'later') return
      else if (step[0] === 'edit') {
        const [, inputType, data, value, isComposing = false] = step
        const init = { data, inputType, isComposing, composed: browser, bubbles: true }
        // WebKit selects the letter it replaces.
        if (inputType === 'insertReplacementText') {
          box.setSelectionRange(box.value.length - 1, box.value.length)
        }
        box.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))
        box.value = value
        box.setSelectionRange(value.length, value.length)
        box.dispatchEvent(new InputEvent('input', init))
      } else if (step[0] === 'down' || step[0] === 'up') {
        const [kind, key, keyCode, isComposing = false] = step
        const init = { key, keyCode, isComposing, bubbles: true, cancelable: true }
        box.dispatchEvent(new KeyboardEvent(`key${kind}`, init))
        if (browser && kind === 'down' && keyCode === 32) {
          box.dispatchEvent(new KeyboardEvent('keypress', init))
        }
      } else if (step[0] === 'screen') {
        socket.onmessage?.({ data: new TextEncoder().encode(step[1]).buffer })
      } else {
        box.dispatchEvent(Object.assign(new Event(step[0], { bubbles: true }), { data: step[1] }))
      }
    })
    // xterm.js reads what is written to it on a timer too.
    if ([...turnEnds, 'screen', 'later'].includes(step[0])) {
      await new Promise((done) => setTimeout(done, 0))
    }
  }
  return socket.sent.flatMap((m) => (Array.isArray(m) && m[0] === 'in' ? [m[1] as string] : []))
}
// The worker's input line after what it was sent: DEL takes off the character before it.
function line(sent: string[]): string {
  const chars: string[] = []
  for (const c of sent.join('')) {
    if (c === '\x7f') chars.pop()
    else chars.push(c)
  }
  return chars.join('')
}

// 「리뷰 한글 」 typed in the app on 2026-11-30 (macOS Korean 2-Set, keys sent as key codes) in a state
// where WebKit sends no composition events, in the order the page saw: each syllable an insertText
// of its first letter, edited in place as it grows, each key's keydown (229) after its edit.
const INPLACE: Step[] = [
  ['edit', 'insertText', 'ㄹ', 'ㄹ'],
  ['down', 'ㄹ', 229],
  ['up', 'ㄹ', 70],
  ['up', 'ㅣ', 76],
  ['edit', 'insertReplacementText', '리', '리'],
  ['down', 'ㅣ', 229],
  ['edit', 'insertReplacementText', '립', '립'],
  ['down', 'ㅂ', 229],
  ['up', 'ㅂ', 81],
  ['edit', 'insertReplacementText', '리', '리'],
  ['edit', 'insertText', '뷰', '리뷰'],
  ['down', 'ㅠ', 229],
  ['up', 'ㅠ', 66],
  ['up', ' ', 32],
  ['edit', 'insertReplacementText', '뷰', '리뷰'],
  ['down', ' ', 32],
  ['edit', 'insertText', ' ', '리뷰 '],
  ['edit', 'insertText', 'ㅎ', '리뷰 ㅎ'],
  ['down', 'ㅎ', 229],
  ['up', 'ㅎ', 71],
  ['edit', 'insertReplacementText', '하', '리뷰 하'],
  ['down', 'ㅏ', 229],
  ['up', 'ㅏ', 75],
  ['edit', 'insertReplacementText', '한', '리뷰 한'],
  ['down', 'ㄴ', 229],
  ['up', 'ㄴ', 83],
  ['edit', 'insertReplacementText', '한', '리뷰 한'],
  ['edit', 'insertText', 'ㄱ', '리뷰 한ㄱ'],
  ['down', 'ㄱ', 229],
  ['up', 'ㄱ', 82],
  ['up', 'ㅡ', 77],
  ['edit', 'insertReplacementText', '그', '리뷰 한그'],
  ['down', 'ㅡ', 229],
  ['edit', 'insertReplacementText', '글', '리뷰 한글'],
  ['down', 'ㄹ', 229],
  ['up', 'ㄹ', 70],
  ['edit', 'insertReplacementText', '글', '리뷰 한글'],
  ['down', ' ', 32],
  ['edit', 'insertText', ' ', '리뷰 한글 '],
  ['up', ' ', 32],
]

test('Hangul that WebKit edits in place without composition events goes to the worker as typed, each edit as DELs over the letter it replaced', async () => {
  // As the page's probe saw the events: xterm.js sends every insertText, as the worker got ㄹ뷰 ㅎㄱ.
  const sent = await typeInto(29, INPLACE, false)
  expect(line(sent)).toBe('리뷰 한글 ')
  // A letter kept as it was sends nothing.
  expect(sent).toEqual([
    'ㄹ',
    '\x7f리',
    '\x7f립',
    '\x7f리',
    '뷰',
    ' ',
    'ㅎ',
    '\x7f하',
    '\x7f한',
    'ㄱ',
    '\x7f그',
    '\x7f글',
    ' ',
  ])
  // As WebKit makes them, xterm.js sends the space on its keypress, and leaves out the ㅎ right
  // after it (its keyup has not come): the box sends it.
  const made = await typeInto(30, INPLACE, true)
  expect(line(made)).toBe('리뷰 한글 ')
  expect(made).toEqual([
    'ㄹ',
    '\x7f리',
    '\x7f립',
    '\x7f리',
    '뷰',
    ' ',
    'ㅎ',
    '\x7f하',
    '\x7f한',
    'ㄱ',
    '\x7f그',
    '\x7f글',
    ' ',
  ])
  // Enter, letters, digits and a paste after it go as ever.
  const box = field<HTMLTextAreaElement>('.xterm-helper-textarea')
  const at = made.length
  act(() => {
    for (const [key, keyCode] of [
      ['Enter', 13],
      ['a', 65],
      ['1', 49],
    ] as const) {
      box.dispatchEvent(
        new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true }),
      )
    }
    box.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: { getData: () => 'x y' } as unknown as DataTransfer,
        bubbles: true,
      }),
    )
  })
  expect(Socket.made[0]?.sent.slice(at)).toEqual([
    ['in', '\r'],
    ['in', 'a'],
    ['in', '1'],
    ['in', 'x y'],
  ])
})

test('a letter that WebKit deletes in place, as Backspace inside a syllable, is taken back from the worker', async () => {
  // In the order xterm.js's own tests of this state give (not measured in the app).
  const sent = await typeInto(
    32,
    [
      ['edit', 'insertText', 'ㅇ', 'ㅇ'],
      ['down', 'ㅇ', 229],
      ['up', 'ㅇ', 68],
      ['edit', 'deleteContentBackward', '', ''],
      ['down', 'Backspace', 229],
      ['up', 'Backspace', 8],
    ],
    true,
  )
  expect(sent).toEqual(['ㅇ', '\x7f'])
  // Were the Backspace's keydown to come as itself (8) after the edit it made, it is not sent again.
  const once = await typeInto(
    33,
    [
      ['edit', 'insertText', 'ㄱ', 'ㄱ'],
      ['down', 'ㄱ', 229],
      ['up', 'ㄱ', 82],
      ['edit', 'insertReplacementText', '가', '가'],
      ['down', 'ㅏ', 229],
      ['up', 'ㅏ', 75],
      ['edit', 'insertReplacementText', 'ㄱ', 'ㄱ'],
      ['down', 'Backspace', 8],
      ['up', 'Backspace', 8],
    ],
    true,
  )
  expect(once).toEqual(['ㄱ', '\x7f가', '\x7fㄱ'])
  // A Backspace a while after an edit that came with no key (a pick with the mouse) is the person's.
  const later = await typeInto(
    38,
    [
      ['edit', 'insertText', 'ㅎ', 'ㅎ'],
      ['down', 'ㅎ', 229],
      ['up', 'ㅎ', 71],
      ['edit', 'insertReplacementText', '하', '하'],
      ['later'],
      ['down', 'Backspace', 8],
      ['up', 'Backspace', 8],
    ],
    true,
  )
  expect(later).toEqual(['ㅎ', '\x7f하', '\x7f'])
})

test('a letter typed before the connection opened is not taken back from the worker', async () => {
  const sent = await typeInto(
    39,
    [
      ['edit', 'insertText', 'ㄹ', 'ㄹ'],
      ['down', 'ㄹ', 229],
      ['up', 'ㄹ', 70],
      ['open'],
      ['edit', 'insertReplacementText', '리', '리'],
      ['down', 'ㅣ', 229],
      ['up', 'ㅣ', 76],
    ],
    true,
  )
  expect(sent).toEqual(['리'])
})

test('an edit that comes in the turn of a keydown of 229, as where the keydown comes first, is left to xterm.js as before', async () => {
  // xterm.js reads the field again on the next turn and sends what changed: no letter goes twice.
  const sent = await typeInto(
    40,
    [
      ['down', 'ㄹ', 229],
      ['edit', 'insertText', 'ㄹ', 'ㄹ'],
      ['up', 'ㄹ', 70],
      ['down', 'ㅣ', 229],
      ['edit', 'insertReplacementText', '리', '리'],
      ['up', 'ㅣ', 76],
    ],
    true,
    ['up'],
  )
  expect(sent).toEqual(['ㄹ', '리'])
})

test("the terminal's own answer between a letter and its edit does not keep the edit from taking the letter back", async () => {
  // The worker's side asks where the cursor is as ㅎ is typed, and xterm.js answers.
  const sent = await typeInto(
    37,
    [
      ['edit', 'insertText', 'ㅎ', 'ㅎ'],
      ['down', 'ㅎ', 229],
      ['up', 'ㅎ', 71],
      ['screen', '\x1b[6n'],
      ['edit', 'insertReplacementText', '하', '하'],
      ['down', 'ㅏ', 229],
      ['up', 'ㅏ', 75],
    ],
    true,
  )
  expect(sent).toEqual(['ㅎ', '\x1b[1;1R', '\x7f하'])
})

test('a syllable xterm.js leaves out as keys overlap goes to the worker once', async () => {
  // 「가나 」 with ㄴ still down as ㅏ is typed: xterm.js skips the insertText of 나, which comes after
  // ㄴ's keydown and before its keyup, and 나 is not edited again.
  const sent = await typeInto(
    34,
    [
      ['edit', 'insertText', 'ㄱ', 'ㄱ'],
      ['down', 'ㄱ', 229],
      ['up', 'ㄱ', 82],
      ['edit', 'insertReplacementText', '가', '가'],
      ['down', 'ㅏ', 229],
      ['up', 'ㅏ', 75],
      ['edit', 'insertReplacementText', '간', '간'],
      ['down', 'ㄴ', 229],
      ['edit', 'insertReplacementText', '가', '가'],
      ['edit', 'insertText', '나', '가나'],
      ['down', 'ㅏ', 229],
      ['up', 'ㄴ', 83],
      ['up', 'ㅏ', 75],
      ['edit', 'insertReplacementText', '나', '가나'],
      ['down', ' ', 32],
      ['edit', 'insertText', ' ', '가나 '],
      ['up', ' ', 32],
    ],
    true,
  )
  expect(sent).toEqual(['ㄱ', '\x7f가', '\x7f간', '\x7f가', '나', ' '])
  // A letter that is not Hangul, left out so, is not sent by the box: an edit of it goes without a
  // DEL, and the letter before it stays.
  const kept = await typeInto(
    36,
    [
      ['edit', 'insertText', 'ㄱ', 'ㄱ'],
      ['down', 'ㄱ', 229],
      ['edit', 'insertText', 'x', 'ㄱx'],
      ['up', 'ㄱ', 82],
      ['edit', 'insertReplacementText', 'y', 'ㄱy'],
    ],
    true,
  )
  expect(kept).toEqual(['ㄱ', 'y'])
})

test('Hangul composed with composition events goes to the worker as xterm.js sends it, each syllable once', async () => {
  // 「리뷰 」 as WebKit composes it where it sends composition events, one update put as an edit in
  // place, as an input method may: still xterm.js's to send.
  const sent = await typeInto(
    31,
    [
      ['down', 'ㄹ', 229],
      ['compositionstart', ''],
      ['compositionupdate', 'ㄹ'],
      ['edit', 'insertCompositionText', 'ㄹ', 'ㄹ', true],
      ['up', 'ㄹ', 70],
      ['down', 'ㅣ', 229, true],
      ['compositionupdate', '리'],
      ['edit', 'insertCompositionText', '리', '리', true],
      ['up', 'ㅣ', 76],
      ['down', 'ㅂ', 229, true],
      ['compositionupdate', '립'],
      ['edit', 'insertReplacementText', '립', '립', true],
      ['up', 'ㅂ', 81],
      ['down', 'ㅠ', 229, true],
      ['compositionupdate', '리'],
      ['edit', 'insertCompositionText', '리', '리', true],
      ['compositionend', '리'],
      ['compositionstart', ''],
      ['compositionupdate', '뷰'],
      ['edit', 'insertCompositionText', '뷰', '리뷰', true],
      ['up', 'ㅠ', 66],
      ['down', ' ', 229, true],
      ['compositionend', '뷰'],
      ['edit', 'insertText', ' ', '리뷰 '],
      ['up', ' ', 32],
    ],
    true,
  )
  expect(sent).toEqual(['리', '뷰 '])
  // Were a browser to put the syllable as an insertText as its composition ends, xterm.js sends it a
  // moment later, and it goes once.
  const ended = await typeInto(
    35,
    [
      ['down', 'ㅎ', 229],
      ['compositionstart', ''],
      ['compositionupdate', 'ㅎ'],
      ['edit', 'insertCompositionText', 'ㅎ', 'ㅎ', true],
      ['up', 'ㅎ', 71],
      ['down', 'ㅏ', 229, true],
      ['compositionupdate', '하'],
      ['edit', 'insertCompositionText', '하', '하', true],
      ['up', 'ㅏ', 75],
      ['down', 'Enter', 229, true],
      ['compositionend', '하'],
      ['edit', 'insertText', '하', '하'],
      ['up', 'Enter', 13],
    ],
    true,
  )
  expect(ended).toEqual(['하'])
})

test("a live worker's screen lets go while the page is out of sight, and attaches again when it shows or a while after its connection closed", async () => {
  answer = (id) => live(id as number)
  Socket.made.length = 0
  await go('/tasks/22')
  // As a hidden app window or a tab behind others is.
  const sight = (state: 'hidden' | 'visible') =>
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
  try {
    sight('hidden')
    await settle()
    expect(Socket.made.map((s) => s.readyState)).toEqual([3])
    sight('visible')
    await settle()
    expect(Socket.made.map((s) => s.readyState)).toEqual([3, 0])
  } finally {
    Reflect.deleteProperty(document, 'visibilityState')
  }
  // The UI server went away: it attaches again once the page would have reloaded.
  jest.useFakeTimers()
  try {
    act(() => Socket.made[1]?.onclose?.())
    act(() => jest.advanceTimersByTime(RETRY_MS - 1))
    expect(Socket.made).toHaveLength(2)
    act(() => jest.advanceTimersByTime(1))
  } finally {
    jest.useRealTimers()
  }
  await settle()
  expect(Socket.made).toHaveLength(3)
  expect(Socket.made[2]?.url).toContain('/terminal/22?')
})

test('what is written to one task does not go to another', async () => {
  answer = (id) => detail(id as number)
  await go('/tasks/3')
  type(field('.composer textarea'), 'for three')
  await go('/tasks/4')
  expect(field<HTMLTextAreaElement>('.composer textarea').value).toBe('')
  type(field('.composer textarea'), 'for four')
  await submit('.composer textarea')
  expect(posted.splice(0)).toEqual([{ taskId: 4, decisionId: null, text: 'for four' }])
})

test('a message does not answer a decision that opened while it was written', async () => {
  answer = (id) => detail(id as number)
  await go('/tasks/4')
  type(field('.composer textarea'), 'carry on')
  open[4] = { id: 7, reason: 'question' }
  await reload()
  await submit('.composer textarea')
  expect(posted).toEqual([])
  expect(banners().join()).toContain('Decision d7')
  expect(field<HTMLTextAreaElement>('.composer textarea').value).toBe('carry on')
  // Sent again, having seen it, it answers the decision.
  await submit('.composer textarea')
  expect(posted.splice(0)).toEqual([{ taskId: 4, decisionId: 7, text: 'carry on' }])

  // And an answer to a decision that closed meanwhile does not become a message.
  type(field('.composer textarea'), 'use the first')
  open[4] = undefined
  await reload()
  await submit('.composer textarea')
  expect(posted).toEqual([])
  expect(banners().join()).toContain('Decision d7')
})

test('answering with a button keeps what was being written', async () => {
  answer = (id) => detail(id as number)
  await go('/tasks/5')
  type(field('.composer textarea'), 'half a thought')
  open[5] = { id: 8, reason: 'land' }
  onPost = () => {
    open[5] = undefined
  }
  await reload()
  setSystemTime(new Date(Date.now() + 1500))
  await click('Yes')
  expect(posted.splice(0)).toEqual([{ taskId: 5, decisionId: 8, text: 'yes' }])
  expect(field<HTMLTextAreaElement>('.composer textarea').value).toBe('half a thought')
})

test('a button does not answer a decision that just took the place of another', async () => {
  answer = (id) => detail(id as number)
  open[6] = { id: 10, reason: 'land' }
  await go('/tasks/6')
  // The answer is taken, and the next asks just as the person clicks again.
  onPost = () => {
    open[6] = { id: 11, reason: 'land' }
  }
  await click('Yes')
  await click('Yes')
  expect(posted.splice(0)).toEqual([{ taskId: 6, decisionId: 10, text: 'yes' }])
  expect(banners().join()).toContain('Decision d11')
  // A moment on, the person has seen it.
  setSystemTime(new Date(Date.now() + 1500))
  await click('Yes')
  expect(posted.splice(0)).toEqual([{ taskId: 6, decisionId: 11, text: 'yes' }])
})

test('⌘↵ pressed again before the message is through sends it once', async () => {
  answer = (id) => detail(id as number)
  await go('/tasks/7')
  type(field('.composer textarea'), 'hi')
  const send = () =>
    act(() => {
      field('.composer textarea').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }),
      )
    })
  send()
  send()
  await settle()
  expect(posted.splice(0)).toEqual([{ taskId: 7, decisionId: null, text: 'hi' }])
})

test("a task's root shows as its project session, with the command that reopens it, else as the session's ID", async () => {
  const project = { id: 3, title: 'Release', outcome: null, status: 'active', createdAt: AT }
  const rootTag = () =>
    [...document.querySelectorAll('.tag')].find((t) => t.textContent?.startsWith('root'))
  answer = (id) => ({
    ...detail(id as number),
    root: { project, command: 'nod open p3', addedFrom: 'ffff6666' },
  })
  await go('/tasks/8')
  expect(rootTag()?.textContent).toBe('root p3 Release nod open p3')
  expect(rootTag()?.getAttribute('title')).toContain('added from session ffff6666')
  const base = detail(9)
  answer = () => ({ ...base, task: { ...base.task, rootSession: 'ffff6666' } })
  await go('/tasks/9')
  expect(rootTag()?.textContent).toBe('root ffff6666')
})

test('a finished task whose terminal is closed says a message goes on, where one cut off says to resume it', async () => {
  // Task 10 is a retrospective that ended, which takes no message.
  const idle = (id: number, status: string) => {
    const d = detail(id)
    const retro = id === 10 ? { id: 1, ofTaskId: 2, outcome: 'none', rules: [] } : null
    return { ...d, task: { ...d.task, status }, status, retro, screen: null }
  }
  answer = (id) => idle(id as number, id === 9 ? 'running' : 'succeeded')
  const note = () => document.querySelector('.idle-note')?.textContent ?? ''
  await go('/tasks/8')
  expect(note()).toContain('a message goes on in the same conversation')
  expect(note()).not.toContain('nod resume')
  await go('/tasks/9')
  expect(note()).toContain('nod resume n9 reopens it')
  await go('/tasks/10')
  expect(note()).toContain('No live session')
  expect(note()).not.toContain('a message goes on')
})

test('a task that failed before it started has no box to message it, having no conversation', async () => {
  answer = (id) => {
    const d = detail(id as number)
    const failed = { ...d.attempts[0], outcome: 'error', finishedAt: AT }
    const task = { ...d.task, status: 'error', workspace: null, error: 'it did not start' }
    return { ...d, task, status: 'error', attempts: [failed], screen: null }
  }
  await go('/tasks/11')
  expect(document.querySelector('textarea')).toBeNull()
  expect(document.querySelector('.idle-note')).toBeNull()
})

test('the last report is the result at the end of the page, and those before it fold under their turns', async () => {
  const turn = (id: number, kind: string, report: string | null) => ({
    id,
    kind,
    report,
    outcome: 'succeeded',
    summary: `${kind} summary`,
    startedAt: AT,
    finishedAt: AT,
  })
  const folds = () => [...document.querySelectorAll('.timeline details')].map((d) => d.textContent)
  const result = () => document.querySelector('.card')?.textContent
  const turns = {
    // A turn in between reported nothing, and so did the one after the last report.
    12: [
      turn(1, 'start', 'the work report'),
      turn(2, 'answer', null),
      turn(3, 'retry', 'the retry report'),
      turn(4, 'land', 'the pull request'),
      turn(5, 'followup', null),
    ],
    // Two the same stay apart: the earlier still folds under its turn.
    13: [turn(1, 'start', 'the same report'), turn(2, 'land', 'the same report')],
    14: [turn(1, 'start', 'the only report')],
  } as Record<number, unknown[]>
  answer = (id) => ({ ...detail(id as number), attempts: turns[id as number] })
  await go('/tasks/12')
  expect(folds()).toEqual(['reportthe work report', 'reportthe retry report'])
  // Named by its turn, as `nod show` names it: a later turn may have reported nothing.
  expect(result()).toBe('attempt 4 · landthe pull request')
  await go('/tasks/13')
  expect(folds()).toEqual(['reportthe same report'])
  expect(result()).toBe('attempt 2 · landthe same report')
  await go('/tasks/14')
  expect(folds()).toEqual([])
  expect(result()).toBe('attempt 1 · startthe only report')
})

test('a change to the todo keeps what is being typed in the form and says so', async () => {
  let todo = todoItem(9, 'old title')
  const changes = [{ actor: 'human', at: AT, text: 'captured' }]
  answer = () => ({ today: '2026-10-23', todo, links: [], tasks: [], changes, projects: [] })
  await go('/todos/9?edit=true')
  const title = () => field<HTMLInputElement>('.todo-form input').value
  type(field('.todo-form input'), 'new title')
  expect(banners()).toEqual([])

  // A worker sets whom it waits on.
  todo = { ...todo, waitingOn: 'Kim' }
  changes.push({ actor: 'worker:1', at: AT, text: 'waiting on Kim' })
  await reload()
  expect(title()).toBe('new title')
  expect(field<HTMLInputElement>('input[placeholder="who"]').value).toBe('Kim')
  expect(banners().join()).toContain('changed')

  // A line added to the notes shows in them, and the title stays.
  onPost = () => {
    todo = { ...todo, notes: 'first\nsecond' }
    changes.push({ actor: 'human:ui', at: AT, text: 'notes + second' })
  }
  type(field('input[placeholder="Add a line to the notes…"]'), 'second')
  await click('Add')
  expect(posted.splice(0)).toEqual([{ id: 9, edit: { addNote: 'second' } }])
  expect(field<HTMLTextAreaElement>('.todo-form textarea').value).toBe('first\nsecond')
  expect(title()).toBe('new title')

  // Added below notes being rewritten, the line goes below what is typed too.
  type(field('.todo-form textarea'), 'first, edited\nsecond')
  onPost = () => {
    todo = { ...todo, notes: 'first\nsecond\nthird' }
    changes.push({ actor: 'human:ui', at: AT, text: 'notes + third' })
  }
  type(field('input[placeholder="Add a line to the notes…"]'), 'third')
  await click('Add')
  expect(posted.splice(0)).toEqual([{ id: 9, edit: { addNote: 'third' } }])
  expect(field<HTMLTextAreaElement>('.todo-form textarea').value).toBe(
    'first, edited\nsecond\nthird',
  )
  onPost = () => {}

  // Saving sends only what the person changed, so a change the page has not reloaded yet stays.
  todo = { ...todo, status: 'done' }
  await click('Save')
  expect(posted.splice(0)).toEqual([
    { id: 9, edit: { title: 'new title', notes: 'first, edited\nsecond\nthird' } },
  ])
})

const statusField = () => {
  const status = document.querySelector<HTMLSelectElement>('.todo-form select')
  if (status === null) throw new Error('no status field')
  return status
}
// As choosing from the list does: React sees a select's change through its change event.
const pick = (value: string) => {
  const status = statusField()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(status, value)
    status.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

test('a status picked in the form, or put back with Undo, moves the todo only from the status shown', async () => {
  let todo = { ...todoItem(10, 'Reply to Kim'), status: 'waiting' }
  answer = () => ({ today: '2026-10-23', todo, links: [], tasks: [], changes: [], projects: [] })
  await go('/todos/10?edit=true')
  pick('next')
  // Another session closes it before Save, and the page reloads: the pick was made from waiting.
  todo = { ...todo, status: 'done' }
  await reload()
  await click('Save')
  expect(posted.splice(0)).toEqual([{ id: 10, edit: { status: 'next' }, from: 'waiting' }])
  // Opened again, the form shows it done, and a pick reopens it from there.
  await go('/todos/10?edit=true')
  pick('next')
  await click('Save')
  expect(posted.splice(0)).toEqual([{ id: 10, edit: { status: 'next' }, from: 'done' }])

  rows = [todoItem(1, 'one')]
  await go('/undo')
  act(() => document.querySelector<HTMLElement>('.todo-title')?.focus())
  await press('KeyX', 'x')
  expect(posted.splice(0)).toEqual([{ id: 1, edit: { status: 'done' }, from: 'next' }])
  await click('Undo')
  expect(posted.splice(0)).toEqual([{ id: 1, edit: { status: 'next' }, from: 'done' }])
})

test('a save refused because the todo moved lets go of the status picked, and of nothing else', async () => {
  let todo = { ...todoItem(13, 'Reply to Kim'), status: 'waiting' }
  answer = () => ({ today: '2026-10-23', todo, links: [], tasks: [], changes: [], projects: [] })
  await go('/todos/13?edit=true')
  pick('next')
  type(field('.todo-form textarea'), 'a long note')

  // Refused for another reason, with the todo where it was: the pick stays.
  onPost = () => {
    throw new Error('empty title')
  }
  await click('Save')
  expect(banners().join()).toContain('empty title')
  expect(statusField().value).toBe('next')
  posted.length = 0

  // Closed elsewhere: the pick could only be refused again, so it goes, and the note can be saved.
  todo = { ...todo, status: 'done' }
  await reload()
  onPost = () => {
    throw new Error('t13 is done, not waiting')
  }
  await click('Save')
  expect(posted.splice(0)).toEqual([
    { id: 13, edit: { status: 'next', notes: 'a long note' }, from: 'waiting' },
  ])
  expect(banners().join()).toContain('t13 is done, not waiting')
  expect(statusField().value).toBe('done')
  expect(field<HTMLTextAreaElement>('.todo-form textarea').value).toBe('a long note')
  onPost = () => {}
  await click('Save')
  expect(posted.splice(0)).toEqual([{ id: 13, edit: { notes: 'a long note' } }])
})

test('a key pressed again before the move is through moves the todo once', async () => {
  rows = [todoItem(6, 'six')]
  await go('/rows')
  act(() => document.querySelector<HTMLElement>('.todo-title')?.focus())
  setSystemTime(new Date(Date.now() + 1500))
  // Back to back: the first send is still going when the second key comes.
  const x = () =>
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { code: 'KeyX', key: 'x', bubbles: true }),
      )
    })
  x()
  x()
  await settle()
  expect(posted.splice(0)).toEqual([{ id: 6, edit: { status: 'done' }, from: 'next' }])
})

test("a refresh that fails keeps a todo's form as it is being typed", async () => {
  const todo = todoItem(12, 'old title')
  answer = () => ({ today: '2026-10-23', todo, links: [], tasks: [], changes: [], projects: [] })
  await go('/todos/12?edit=true')
  const title = () => field<HTMLInputElement>('.todo-form input')
  type(title(), 'new title')
  act(() => title().focus())
  // The server restarts.
  answer = () => {
    throw new Error('server restarting')
  }
  await reload()
  expect(banners()).toEqual([])
  expect(title().value).toBe('new title')
  expect(document.activeElement === title()).toBe(true)
  // The todo is gone from the ledger: that is no failure to keep the page through.
  answer = () => null
  await reload()
  expect(document.querySelector('.layout .page h1')?.textContent).toBe('Not found')
})

test('a key pressed as the refresh takes its row away does not act on the next row', async () => {
  rows = [todoItem(1, 'one'), todoItem(2, 'two'), todoItem(3, 'three')]
  await go('/rows')
  const focused = () => document.activeElement?.textContent
  act(() => [...document.querySelectorAll<HTMLElement>('.todo-title')][0]?.focus())
  expect(focused()).toBe('one')

  // The CLI finishes the todo being read, and the refresh hands its focus to the next row.
  rows = rows.slice(1)
  await reload()
  expect(focused()).toBe('two')
  await press('KeyX', 'x')
  await press('KeyS', 's')
  expect(posted).toEqual([])
  // `s` would have opened the status menu and focused its current status.
  expect(focused()).toBe('two')

  // A moment on, the keys are for the row in front of the person.
  setSystemTime(new Date(Date.now() + 1500))
  onPost = () => {
    rows = rows.slice(1)
  }
  await press('KeyX', 'x')
  expect(posted.splice(0)).toEqual([{ id: 2, edit: { status: 'done' }, from: 'next' }])
  // Its own row gone, the next takes keys at once.
  expect(focused()).toBe('three')
  await press('KeyX', 'x')
  expect(posted.splice(0)).toEqual([{ id: 3, edit: { status: 'done' }, from: 'next' }])

  // A change done here that the next refresh brings, the reload after it having been cut short.
  rows = [todoItem(4, 'four'), todoItem(5, 'five')]
  await reload()
  act(() => [...document.querySelectorAll<HTMLElement>('.todo-title')][0]?.focus())
  onPost = () => {}
  await press('KeyX', 'x')
  expect(posted.splice(0)).toEqual([{ id: 4, edit: { status: 'done' }, from: 'next' }])
  rows = rows.slice(1)
  await reload()
  expect(focused()).toBe('five')
  await press('KeyX', 'x')
  expect(posted.splice(0)).toEqual([{ id: 5, edit: { status: 'done' }, from: 'next' }])
})

// What the search finds for each ref, as `Todos.find` would; a number is a task page, and no data
// the Projects page, where p3 is done.
const found: Record<string, unknown[]> = {
  r2: [{ kind: 'retro', id: 2, ref: 'r2', title: 'of n4: task 4', status: 'queued', taskId: 5 }],
  '3': [
    { kind: 'task', id: 3, ref: 'n3', title: 'task 3', status: 'running', taskId: 3 },
    { kind: 'project', id: 3, ref: 'p3', title: 'Health', status: 'done' },
  ],
  '9': [],
}
const project = (id: number, title: string, status: string) => ({
  id,
  title,
  outcome: null,
  status,
  createdAt: AT,
  statusAt: AT,
  next: 0,
  waiting: 0,
  todos: [],
  sessions: [],
})
const searchAnswer = (data: unknown) =>
  typeof data === 'string'
    ? found[data]
    : data === undefined
      ? {
          today: '2026-10-23',
          projects: [project(1, 'Travel', 'active'), project(3, 'Health', 'done')],
        }
      : detail(data as number)
const cards = () => [...document.querySelectorAll('.card')].map((c) => c.className + c.textContent)
const search = async (ref: string) => {
  type(field('.side-search input'), ref)
  await submit('.side-search input')
}
const picks = () =>
  [...document.querySelectorAll('.side-search a')].map((a) => a.getAttribute('href'))
const at = () =>
  `${router.state.location.pathname}${router.state.location.hash && '#'}${router.state.location.hash}`

test('a search opens the one match, lists several to pick from, and says when none', async () => {
  answer = searchAnswer
  await go('/find')
  // A retrospective opens the task it runs in.
  await search('r2')
  expect(at()).toBe('/tasks/5')

  await go('/find')
  await search('3')
  expect(at()).toBe('/find')
  expect(picks()).toEqual(['/tasks/3', '/projects#p3'])
  act(() => document.querySelector<HTMLElement>('.side-search a[href="/projects#p3"]')?.click())
  await settle()
  expect(at()).toBe('/projects#p3')
  // A finished project shows when picked, and only then.
  expect(cards().filter((c) => c.includes('Health'))).toEqual([
    expect.stringMatching(/^card picked.*done/),
  ])
  await go('/projects')
  expect(cards().filter((c) => c.includes('Health'))).toEqual([])
  expect(cards().filter((c) => c.includes('Travel'))).toHaveLength(1)

  await go('/find')
  await search('9')
  expect(picks()).toEqual([])
  expect(document.querySelector('.side-search')?.textContent).toContain('No match for 9')

  // A search that fails says why, without the last one's matches.
  answer = (data) => {
    if (data === '4') throw new Error('ledger is busy')
    return searchAnswer(data)
  }
  await search('3')
  expect(picks()).toHaveLength(2)
  await search('4')
  expect(picks()).toEqual([])
  expect(banners()).toEqual(['ledger is busy'])
})

test('a search answered after a later one does not take its place', async () => {
  // The first search's answer is held until the second's has shown.
  let release: () => void = () => {}
  answer = (data) =>
    data === '3'
      ? new Promise((done) => {
          release = () => done(found['3'])
        })
      : searchAnswer(data)
  await go('/find')
  await search('3')
  await search('9')
  expect(document.querySelector('.side-search')?.textContent).toContain('No match for 9')
  await act(async () => release())
  await settle()
  expect(picks()).toEqual([])
  expect(document.querySelector('.side-search')?.textContent).toContain('No match for 9')
})

test('a task or todo that is not there, an unknown page and a page that fails show in the layout with a way out', async () => {
  const shown = () => ({
    title: document.querySelector('.layout .page h1')?.textContent,
    out: document.querySelector('.layout .page a')?.getAttribute('href'),
  })
  // As the server functions' validators do, a number that is not a whole one is refused. Task 1000
  // is there, which /tasks/1e3 does not name.
  answer = (id) => {
    if (!Number.isInteger(id)) throw new Error('id must be an integer')
    return id === 1000 ? detail(1000) : null
  }
  const hrefs = [
    '/tasks/999999',
    '/todos/999999',
    '/nope',
    '/tasks/abc',
    '/todos/1.5',
    '/tasks/1e3',
  ]
  for (const href of hrefs) {
    await go(href)
    expect(shown()).toEqual({ title: 'Not found', out: '/focus' })
    expect(document.querySelector('.layout .subtitle')?.textContent).toBe(`Nothing is at ${href}.`)
  }

  answer = () => {
    throw new Error('ledger is busy')
  }
  await go('/tasks/3')
  expect(shown()).toEqual({ title: 'Something went wrong', out: '/focus' })
  expect(banners()).toEqual(['ledger is busy'])
  // The next reload that works shows the page.
  answer = (id) => detail(id as number)
  await reload()
  expect(document.querySelector('.layout .task-title')?.textContent).toBe('task 3')
})

test('Focus names the oldest next actions and waiting todos with no due date, linked to each, and counts the rest', async () => {
  const trust = { inbox: 0, oldestInbox: null, overdue: [], today: [], stuck: [], stale: [] }
  const page = (n: number) => ({
    today: '2026-10-23',
    limit: 6,
    events: { kind: 'none' },
    trust: {
      ...trust,
      noDue: Array.from({ length: n }, (_, i) => ({ id: i + 1, title: `todo ${i + 1}` })),
      sinceReview: null,
      untold: [],
    },
    focus: [],
    day: [],
    next: [],
    upcoming: [],
  })
  answer = () => page(5)
  await go('/focus')
  expect(document.querySelector('.needs')?.textContent).toBe(
    'No due date: todo 1, todo 2, todo 3 and 2 more',
  )
  const links = [...document.querySelectorAll('.needs a')].map((a) => a.getAttribute('href'))
  expect(links).toEqual(['/todos/1', '/todos/2', '/todos/3'])
  answer = () => page(3)
  await reload()
  expect(document.querySelector('.needs')?.textContent).toBe('No due date: todo 1, todo 2, todo 3')
  answer = () => page(0)
  await reload()
  expect(document.querySelector('.title')?.textContent).toBe('Focus')
  expect(document.querySelector('.needs')).toBeNull()
})

test("Focus shows each project nod could not tell, with how much waits, linked to the project's card, and nothing when none waits", async () => {
  const trust = {
    inbox: 0,
    oldestInbox: null,
    overdue: [],
    today: [],
    stuck: [],
    stale: [],
    noDue: [],
  }
  const page = (untold: unknown[]) => ({
    today: '2026-10-23',
    limit: 6,
    events: { kind: 'none' },
    trust: { ...trust, sinceReview: null, untold },
    focus: [],
    day: [],
    next: [],
    upcoming: [],
  })
  answer = () =>
    page([
      { project: { id: 1, title: 'Release' }, count: 25, words: 16, since: '2026-10-05' },
      { project: { id: 2, title: 'Health' }, count: 1, words: 0, since: '2026-10-22' },
    ])
  await go('/focus')
  expect(document.querySelector('.needs')?.textContent).toBe(
    'Not told: Release (25 since Oct 5, 16 by nod tell), Health (1 since yesterday, 0 by nod tell)',
  )
  const links = [...document.querySelectorAll('.needs a')].map((a) => a.getAttribute('href'))
  expect(links).toEqual(['/projects#p1', '/projects#p2'])
  answer = () => page([])
  await reload()
  expect(document.querySelector('.title')?.textContent).toBe('Focus')
  expect(document.querySelector('.needs')).toBeNull()
})

// The real root, in a router of its own, without the document shell around it.
const realRoot = () =>
  R.createRouter({
    routeTree: R.createRootRoute({
      loader: shell.Route.options.loader,
      component: shell.Route.options.component,
    } as never) as unknown as AnyRoute,
    history: R.createMemoryHistory({ initialEntries: ['/'] }),
    defaultNotFoundComponent: () => <p className="here">page</p>,
  })
// What the sidebar gets with nothing in the ledger, from a server of `build`; '' is this page's.
const overview = (build: string) => ({
  decisions: [],
  groups: [],
  collected: { items: [], total: 0 },
  inbox: 0,
  build,
})

test("a page from another build than the server's loads itself again, once for that build, when nothing typed in it would be lost", async () => {
  // The other pages' router shows a page with no fields meanwhile.
  rows = []
  await go('/rows')
  const reloads = spyOn(location, 'reload').mockImplementation(() => {})
  const box = document.body.appendChild(document.createElement('div'))
  let own = createRoot(box)
  const load = async (app: ReturnType<typeof realRoot>) => {
    await act(async () => own.render(<R.RouterProvider router={app as never} />))
    await settle()
  }
  sessionStorage.clear()
  try {
    answer = () => overview('')
    const app = realRoot()
    await load(app)
    expect(reloads).not.toHaveBeenCalled()
    // The server was built again (ui.sh install) while a search was being typed: not yet.
    answer = () => overview('newer')
    const search = box.querySelector<HTMLInputElement>('.side-search input')
    if (search === null) throw new Error('no search box')
    type(search, 'r2')
    await act(() => app.invalidate())
    await settle()
    expect(reloads).not.toHaveBeenCalled()
    type(search, '')
    await act(() => app.invalidate())
    await settle()
    expect(reloads).toHaveBeenCalledTimes(1)
    // Loaded anew and still told of another build: not again, or it would reload for good.
    act(() => own.unmount())
    own = createRoot(box)
    await load(realRoot())
    expect(reloads).toHaveBeenCalledTimes(1)
  } finally {
    reloads.mockRestore()
    sessionStorage.clear()
    act(() => own.unmount())
    box.remove()
  }
})

test("the sidebar's data failing to load leaves the layout without its lists, and a refresh that reads brings them", async () => {
  const app = realRoot()
  const box = document.body.appendChild(document.createElement('div'))
  const own = createRoot(box)
  // The layout's 5 second refresh.
  const refresh = async () => {
    await act(() => app.invalidate())
    await settle()
  }
  try {
    answer = () => {
      throw new Error('ledger is busy')
    }
    await act(async () => own.render(<R.RouterProvider router={app as never} />))
    await settle()
    expect(box.querySelector('.sidebar a[href="/inbox"]')).not.toBeNull()
    expect(box.querySelector('.side-summary')).toBeNull()
    expect(box.querySelector('.main h1')?.textContent).toBe('Something went wrong')
    expect(box.querySelector('.main .banner')?.textContent).toBe('ledger is busy')
    // A refresh that fails again keeps what is being typed in the sidebar.
    const search = box.querySelector<HTMLInputElement>('.side-search input')
    if (search === null) throw new Error('no search box')
    type(search, 'r2')
    await refresh()
    expect(box.querySelector<HTMLInputElement>('.side-search input')?.value).toBe('r2')
    // Nothing loaded is kept, so none of it is said to be from before.
    expect(box.querySelector('.main h1')?.textContent).toBe('Something went wrong')
    expect(box.querySelector('.side-foot [role="status"]')?.textContent).toBeUndefined()

    answer = () => ({ ...overview(''), inbox: 2 })
    await refresh()
    expect(box.querySelector('.side-summary')?.textContent).toContain('0 tasks')
    expect(box.querySelector('.main .here')).not.toBeNull()
  } finally {
    act(() => own.unmount())
    box.remove()
  }
})

test('a refresh that fails, the first after the page came from the server too, keeps the page as it was, what is typed in it and where, and says so until one works; a task that fails as it opens shows its error', async () => {
  // The real root with a task's page in it, the error component as router.tsx has it. The first
  // load stands for the server's, which the page comes with: the browser's loaders do not run.
  let served = false
  type Loader = (ctx: never) => unknown
  const rootLoader = shell.Route.options.loader as Loader
  const taskLoader = tasks.Route.options.loader as Loader
  const top = R.createRootRoute({
    loader: (ctx: never) => (served ? rootLoader(ctx) : answer(undefined, null)),
    component: shell.Route.options.component,
  } as never) as unknown as AnyRoute
  const app = R.createRouter({
    routeTree: top.addChildren([
      R.createRoute({
        getParentRoute: () => top,
        path: '/tasks/$id',
        loader: (ctx: never) => (served ? taskLoader(ctx) : answer(14, null)),
        component: tasks.Route.options.component,
      } as never),
    ]),
    history: R.createMemoryHistory({ initialEntries: ['/tasks/14'] }),
    defaultErrorComponent: Failed,
  })
  const box = document.body.appendChild(document.createElement('div'))
  const own = createRoot(box)
  const refresh = async () => {
    await act(() => app.invalidate())
    await settle()
  }
  const text = (selector: string) => box.querySelector(selector)?.textContent
  const composer = () => box.querySelector<HTMLTextAreaElement>('.composer textarea')
  // The sidebar's data, and each task's page; `down` fails to answer.
  let brief = 'task 14'
  const page = (id: number) => {
    const d = detail(id)
    return { ...d, task: { ...d.task, brief: id === 14 ? brief : d.task.brief } }
  }
  const down = () => {
    throw new Error('server restarting')
  }
  try {
    answer = (id) => (id === undefined ? { ...overview(''), inbox: 2 } : page(id as number))
    await act(async () => own.render(<R.RouterProvider router={app as never} />))
    await settle()
    served = true
    expect(text('.main .task-title')).toBe('task 14')
    expect(text('.side-foot')).toContain('refreshes every 5s')
    const box14 = composer()
    if (box14 === null) throw new Error('no box to message the worker')
    type(box14, 'half a thought')
    act(() => box14.focus())

    // Everything fails: the page, the sidebar's lists and what is typed stay, and the sidebar says so.
    answer = down
    await refresh()
    expect(text('.main .task-title')).toBe('task 14')
    expect(composer() === box14).toBe(true)
    expect(box14.value).toBe('half a thought')
    expect(document.activeElement === box14).toBe(true)
    expect(box.querySelector('.side-nav .side-count')?.textContent).toBe('2')
    expect(box.querySelectorAll('.banner').length).toBe(0)
    expect(text('.side-foot [role="status"]')).toBe(
      'Refresh failed: server restarting. Trying again every 5s.',
    )
    // The sidebar reads again, the page not yet.
    answer = (id) => (id === undefined ? overview('') : down())
    await refresh()
    expect(text('.side-nav .side-count')).toBeUndefined()
    expect(text('.main .task-title')).toBe('task 14')
    expect(text('.side-foot')).toContain('Refresh failed: server restarting.')
    // Both read again: the page's new data shows, and the note goes.
    brief = 'task 14, renamed'
    answer = (id) => (id === undefined ? overview('') : page(id as number))
    await refresh()
    expect(text('.main .task-title')).toBe('task 14, renamed')
    expect(composer()?.value).toBe('half a thought')
    expect(text('.side-foot')).toContain('refreshes every 5s')
    expect(text('.side-foot [role="status"]')).toBeUndefined()

    // On another task, the first refresh failing keeps that page too. The sidebar's data was loaded
    // on the task before, and is the same on every page.
    await act(() => app.navigate({ href: '/tasks/16' }))
    await settle()
    const box16 = composer()
    if (box16 === null) throw new Error('no box to message the worker')
    type(box16, 'for sixteen')
    answer = down
    await refresh()
    expect(text('.main .task-title')).toBe('task 16')
    expect(composer()?.value).toBe('for sixteen')
    expect(text('.side-summary')).toContain('0 tasks')
    expect(text('.side-foot')).toContain('Refresh failed: server restarting.')

    // A refresh still out as the page moves on, which fails once that page is gone, leaves the next
    // page's data to keep.
    let release = () => {}
    answer = (id) =>
      id === 16
        ? new Promise((_, fail) => {
            release = () => fail(new Error('too late'))
          })
        : id === undefined
          ? overview('')
          : page(id as number)
    void app.invalidate()
    await settle()
    await act(() => app.navigate({ href: '/tasks/17' }))
    await settle()
    expect(text('.main .task-title')).toBe('task 17')
    const box17 = composer()
    if (box17 === null) throw new Error('no box to message the worker')
    type(box17, 'for seventeen')
    await act(async () => release())
    await settle()
    answer = down
    await refresh()
    expect(text('.main .task-title')).toBe('task 17')
    expect(composer()?.value).toBe('for seventeen')

    // Another task, which fails as it opens, has nothing to keep: its error shows, and its refresh
    // failing again keeps the error.
    answer = (id) => (id === undefined ? overview('') : id === 15 ? down() : page(id as number))
    await act(() => app.navigate({ href: '/tasks/15' }))
    await settle()
    expect(text('.main h1')).toBe('Something went wrong')
    expect(text('.main .banner')).toBe('server restarting')
    await refresh()
    expect(text('.main h1')).toBe('Something went wrong')
    expect(text('.main .task-title')).toBeUndefined()
  } finally {
    act(() => own.unmount())
    box.remove()
  }
})

test('/settings goes to Rules, and each page of Settings has its own address and link', async () => {
  answer = () => []
  await go('/settings')
  expect(router.state.location.pathname).toBe('/settings/rules')
  expect(document.querySelector('.layout h1')?.textContent).toBe('Settings')
  expect(document.querySelector('.muted')?.textContent).toBe('No rules yet.')
  const links = () => [...document.querySelectorAll<HTMLAnchorElement>('nav.tags a')]
  expect(links().map((a) => a.textContent)).toEqual(['Rules', 'Orchestrators', 'Relays', 'Compact'])
  for (const page of ['Orchestrators', 'Relays', 'Compact', 'Rules']) {
    const link = links().find((a) => a.textContent === page)
    act(() => {
      link?.focus()
      link?.click()
    })
    await settle()
    expect(router.state.location.pathname).toBe(`/settings/${page.toLowerCase()}`)
    expect(document.querySelector('nav.tags .active')?.textContent).toBe(page)
    // Going by the keyboard, the link followed keeps the focus.
    expect(document.activeElement).toBe(link as Element)
  }
})

test('under the real stylesheet, the link to the page of Settings open now stands out in either theme, and a Not found inside Settings adds no padding', async () => {
  // Whole, as a rule further down it can outweigh the one that marks the link.
  const css = await Bun.file(`${import.meta.dir}/styles.css`).text()
  const sheet = document.head.appendChild(document.createElement('style'))
  const device = (window as unknown as { happyDOM: { settings: { device: Device } } }).happyDOM
    .settings.device
  const theme = device.prefersColorScheme
  try {
    answer = () => []
    await go('/settings/relays')
    const look = (a: Element | undefined) => {
      const { backgroundColor, color } = getComputedStyle(a as Element)
      return { backgroundColor, color }
    }
    const [rules, , relays] = document.querySelectorAll('nav.tags a')
    for (const [scheme, accent, bg] of [
      ['light', '#1c1b19', '#f7f6f3'],
      ['dark', '#ecebe8', '#191918'],
    ] as const) {
      device.prefersColorScheme = scheme
      // Put in anew: happy-dom reads the media queries as a sheet comes in.
      sheet.textContent = css
      expect(look(relays)).toEqual({ backgroundColor: accent, color: bg })
      expect(look(rules).backgroundColor).not.toBe(accent)
    }
    await go('/settings/nope')
    const pages = [...document.querySelectorAll('.page')]
    expect(pages.map((p) => getComputedStyle(p).paddingTop)).toEqual(['40px', '0px'])
  } finally {
    device.prefersColorScheme = theme
    sheet.remove()
  }
})

test('an address under Settings that is not there, or a page of it that fails as it opens, shows under its links, which lead on', async () => {
  const shows = (title: string) => {
    expect([...document.querySelectorAll('.layout h1')].map((h) => h.textContent)).toEqual([
      'Settings',
      title,
    ])
    expect(document.querySelectorAll('nav.tags a')).toHaveLength(4)
  }
  await go('/settings/nope')
  shows('Not found')
  answer = () => {
    throw new Error('ledger is busy')
  }
  await go('/settings/relays')
  shows('Something went wrong')
})

test('the Compact page shows whether nod compact is on, as the home has it, and the command that turns it the other way', async () => {
  answer = () => compact()
  const row = () => document.querySelector('.todo-row')?.textContent
  await go('/settings/compact')
  expect(row()).toBe('At 60% of its windowonnod compact offturns it off')
  setCompact(home, false) // nod compact off
  try {
    await reload()
    expect(row()).toBe('When Claude Code would on its ownoffnod compact onturns it on')
  } finally {
    setCompact(home, true)
  }
  await reload()
  expect(row()).toBe('At 60% of its windowonnod compact offturns it off')
})

test('the Rules page lists every rule, one that is off faded, with what made it', async () => {
  const rule = { changedAt: AT }
  answer = () => [
    { ...rule, id: 1, text: 'check first', state: 'on', retroId: null, retroTaskId: null },
    { ...rule, id: 2, text: 'keep short', state: 'off', retroId: 4, retroTaskId: 9 },
  ]
  await go('/settings/rules')
  const [on, off] = document.querySelectorAll('.todo-row')
  expect(on?.textContent).toBe(`1check firstonby handchanged ${localTime(AT)}`)
  expect(on?.className).toBe('todo-row')
  expect(off?.textContent).toBe(`2keep shortoffr4changed ${localTime(AT)}`)
  expect(off?.className).toBe('todo-row rule-off')
  expect(off?.querySelector('a')?.getAttribute('href')).toBe('/tasks/9')
})

// A role's page, a row at a time.
const sessionRows = () =>
  [...document.querySelectorAll('.todo-row')].map((row) => ({
    name: row.querySelector('.todo-title')?.textContent,
    on: row.querySelector('.chip')?.textContent,
    lit: row.querySelector('.chip.running') !== null,
    cwd: row.querySelector('.tag')?.textContent,
    created: row.querySelector('.todo-tags span:last-child')?.textContent,
    // A `tag`, which wraps a long title.
    links: [...row.querySelectorAll('a.tag')].map((a) => [a.textContent, a.getAttribute('href')]),
  }))

test('Orchestrators and Relays show each name once, by its latest session, on or off, and an orchestrator its projects', async () => {
  const todos = new Todos(ledger)
  const home = tmp.make('nod-ui-sessions-')
  const session = (
    role: 'orchestrator' | 'relay',
    name: string,
    cwd: string,
    socket: 'there' | 'gone' | null = null,
  ) => {
    const key = `${role}${cwd}`
    const made = todos.addSession({ role, name }, key, cwd)
    if (socket !== null) {
      const path = join(home, key.replaceAll('/', '-'))
      if (socket === 'there') writeFileSync(path, '')
      todos.setSocket(key, path)
    }
    return made
  }
  // A name's older session being on does not make the name on.
  session('orchestrator', 'north', '/work/north-old', 'there')
  const north = session('orchestrator', 'north', '/work/north')
  const south = session('orchestrator', 'south', '/work/south', 'there')
  const east = session('orchestrator', 'east', '/work/east', 'gone')
  session('relay', 'port', '/work/port-old')
  const port = session('relay', 'port', '/work/port', 'there')
  const dock = session('relay', 'dock', '/work/dock')
  const [release, later, closed, other] = ['Release', 'Later', 'Closed', 'Other'].map((title) =>
    todos.addProject({ title, outcome: null }, 'human'),
  )
  if (!release || !later || !closed || !other) throw new Error('no project')
  // A project's session is on neither page.
  todos.addSession(release.id, 'project-session', '/work/release')
  for (const p of [release, later, closed]) {
    todos.setProject(p.id, { orchestrator: 'north' }, 'human')
  }
  todos.setProject(later.id, { status: 'someday' }, 'human')
  todos.setProject(closed.id, { status: 'done' }, 'human')
  todos.setProject(other.id, { orchestrator: 'south' }, 'human')
  const row = (s: typeof north, on: string, links: string[][] = []) => ({
    name: s.name,
    on,
    lit: on === 'on',
    cwd: s.cwd,
    created: `created ${localTime(s.createdAt)}`,
    links,
  })

  answer = () => orchestrators()
  await go('/settings/orchestrators')
  expect(sessionRows()).toEqual([
    row(east, 'off'),
    row(south, 'on', [[`p${other.id} Other`, `/projects#p${other.id}`]]),
    row(north, 'off', [
      [`p${release.id} Release`, `/projects#p${release.id}`],
      [`p${later.id} Later (someday)`, `/projects#p${later.id}`],
      [`p${closed.id} Closed (done)`, `/projects#p${closed.id}`],
    ]),
  ])
  expect(document.querySelector('.count')?.textContent).toBe('3')
  expect(document.querySelector('.todo-row')?.textContent).toContain('no projects')

  answer = () => relays()
  await go('/settings/relays')
  expect(sessionRows()).toEqual([row(dock, 'off'), row(port, 'on')])
  expect(document.querySelector('.page')?.textContent).not.toContain('no projects')

  // The browser gets what the rows show, and neither the session's key nor its socket.
  const { name, cwd, createdAt } = north
  expect(orchestrators().at(-1)).toEqual({
    name,
    cwd,
    createdAt,
    on: false,
    projects: [
      { id: release.id, title: 'Release', status: 'active' },
      { id: later.id, title: 'Later', status: 'someday' },
      { id: closed.id, title: 'Closed', status: 'done' },
    ],
  })
  expect(relays().at(-1)).toEqual({
    name: port.name,
    cwd: port.cwd,
    createdAt: port.createdAt,
    on: true,
  })
})

// A ledger with a project whose own session runs in a terminal of a fake plugin, a helper that runs
// with no screen recorded and one that is off, and a project never opened; the plugin's command
// prints what the file of that pane holds now, and its send command adds the text to the pane's
// file of what was typed (`<pane>.typed`). `restore` puts the account and the plugins back.
// Made once: helper names are the ledger's, and no two projects' helpers share one.
let peeked: ReturnType<typeof peekedSessions> | undefined
function peekedLedger() {
  peeked ??= peekedSessions()
  const { account, printer, typist } = peeked
  const plugins = join(home, 'screens.json')
  writeFileSync(
    plugins,
    JSON.stringify([
      {
        name: 'fake',
        env: 'FAKE_PANE',
        command: [printer, '{}'],
        send: [[typist, '{}', '{text}']],
      },
    ]),
  )
  const configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = account
  const restore = () => {
    if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = configBefore
    writeFileSync(plugins, '[]')
  }
  return { ...peeked, plugins, restore }
}

function peekedSessions() {
  const todos = new Todos(ledger)
  const dir = tmp.make('nod-ui-peek-')
  // The account nod open's sessions are in (sessionStand), where docs is in a turn.
  const account = join(dir, 'account')
  const transcripts = join(account, 'projects', 'somewhere')
  mkdirSync(transcripts, { recursive: true })
  const turn = [
    { type: 'user', message: { role: 'user', content: 'Ship it' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] } },
  ]
  writeFileSync(join(transcripts, 'key-docs.jsonl'), turn.map((r) => JSON.stringify(r)).join('\n'))
  // A terminal of its own, whose pane shows what the file of that name holds now.
  const panes = join(dir, 'panes')
  mkdirSync(panes)
  writeFileSync(join(panes, 'pane-1'), 'first screen\n\n')
  const printer = join(dir, 'fake-term')
  writeFileSync(printer, `#!/bin/sh\ncat "${panes}/$1"\n`, { mode: 0o755 })
  const typist = join(dir, 'fake-type')
  writeFileSync(typist, `#!/bin/sh\nprintf '%s\\n' "$2" >> "${panes}/$1.typed"\n`, {
    mode: 0o755,
  })
  const p = todos.addProject({ title: 'Peeked', outcome: null }, 'human')
  const unopened = todos.addProject({ title: 'Unopened', outcome: null }, 'human')
  // Running as this process does, at a socket of its own; where it shows as its hook found it.
  const on = (key: string, screen: object | null) => {
    mkdirSync(join(dir, key))
    const socket = join(dir, key, `${process.pid}.sock`)
    writeFileSync(socket, '')
    todos.setSocket(key, socket, undefined, screen === null ? null : JSON.stringify(screen))
  }
  todos.addSession(p.id, 'key-p', dir)
  on('key-p', { plugin: 'fake', value: 'pane-1', env: {} })
  todos.addSession({ role: 'helper', name: 'docs', project: p.id }, 'key-docs', dir)
  on('key-docs', null)
  todos.addSession({ role: 'helper', name: 'old', project: p.id }, 'key-old', dir)
  return { p, unopened, account, printer, typist, panes }
}

// A session's page: its line as Projects has it, its project, and its screen.
const sessionShown = () => {
  const w = document.querySelector('.session-page .window.peek')
  return {
    head: [...(document.querySelector('.session-page h1.todo-tags')?.children ?? [])].map(
      (c) => c.textContent,
    ),
    crumb: document.querySelector('.session-page .crumbs a')?.getAttribute('href'),
    title: w?.querySelector('.window-title')?.textContent,
    badge: w?.querySelector('.peek-mode')?.textContent,
    screen: w?.querySelector('pre.screen')?.textContent ?? null,
    // Why the screen cannot be read: the window's own, not the box's (sendShown).
    why: [...(w?.children ?? [])].find((c) => c.classList.contains('banner'))?.textContent ?? null,
  }
}

// The box under a session's screen: what is in it, whether it takes keys, and why it did not send.
const sendShown = () => {
  const form = document.querySelector('.session-page .window.peek form.peek-send')
  const box = form?.querySelector('textarea')
  return {
    text: box?.value ?? null,
    disabled: box?.disabled ?? null,
    why: [...(form?.querySelectorAll('.banner') ?? [])].map((b) => b.textContent),
  }
}

test('Projects shows how each project’s session and helpers stand, as nod project does, each with a link to the page of its screen, and reads no screen itself', async () => {
  const { p, unopened, restore } = peekedLedger()
  try {
    const asked: unknown[] = []
    answer = (data) => {
      if (data === undefined) return projectsPage()
      asked.push(data)
    }
    await go('/projects')
    const rows = (id: number) => [
      ...(document.getElementById(`p${id}`)?.querySelectorAll('.session-row') ?? []),
    ]
    const lines = (id: number) =>
      rows(id).map((r) =>
        [...(r.querySelector('.todo-tags')?.children ?? [])]
          .filter((c) => !c.classList.contains('todo-actions'))
          .map((c) => c.textContent),
      )
    expect(lines(p.id)).toEqual([
      [`p${p.id}`, 'project session', 'on', 'screen fake'],
      ['docs', 'helper', 'on, busy'],
      ['old', 'helper', 'off'],
    ])
    expect(lines(unopened.id)).toEqual([[`p${unopened.id}`, 'project session', 'no session']])
    // Each leads to its own page, the one never opened too, which says how to open it.
    const links = (id: number) =>
      rows(id).map((r) => {
        const a = r.querySelector('.todo-actions a')
        return [a?.textContent, a?.getAttribute('href')]
      })
    expect(links(p.id)).toEqual([
      ['Screen', `/sessions/${p.id}`],
      ['Screen', `/sessions/${p.id}?helper=docs`],
      ['Screen', `/sessions/${p.id}?helper=old`],
    ])
    expect(links(unopened.id)).toEqual([['Screen', `/sessions/${unopened.id}`]])
    expect(document.querySelector('.window')).toBeNull()
    expect(asked).toEqual([])
  } finally {
    restore()
  }
})

test('a session’s page shows how it stands and its screen as nod peek reads it, read as the page opens, with a box that types into it and apart from a worker’s; or why it cannot; an address of no such session is not found', async () => {
  const { p, unopened, plugins, restore } = peekedLedger()
  try {
    // The server reads a screen in a process of its own; the test waits for that read.
    let reading: Promise<unknown> = Promise.resolve()
    const asked: unknown[] = []
    // Through the server functions' validator, as the server takes them.
    answer = (data, fn) => {
      if (fn === getSession) return sessionPage(sessionRef(data))
      asked.push(data)
      reading = sessionScreen(sessionRef(data))
      return reading
    }
    const open = async (href: string) => {
      await go(href)
      await act(() => reading)
      await settle()
    }

    await open(`/sessions/${p.id}`)
    expect(sessionShown()).toEqual({
      head: [`p${p.id}`, 'project session', 'on', 'screen fake'],
      crumb: `/projects#p${p.id}`,
      title: `p${p.id} · project session`,
      badge: 'types as you',
      screen: 'first screen',
      why: null,
    })
    expect(asked[0]).toEqual({ project: p.id, helper: null })
    // A box that types a whole message, not a terminal that takes each key: nothing of a worker's
    // window.
    const window = document.querySelector('.session-page .window.peek')
    expect(window?.querySelectorAll('.term, .lights, .live')).toHaveLength(0)
    expect(sendShown()).toEqual({ text: '', disabled: false, why: [] })
    expect(window?.querySelector('.peek-note')?.textContent).toContain('Not a worker')

    // Why it cannot be read, in nod peek's words: no screen recorded, not running, no session.
    const helper = (name: string) => `'${name}' --role helper --project p${p.id}`
    await open(`/sessions/${p.id}?helper=docs`)
    expect(sessionShown()).toEqual({
      head: ['docs', 'helper', 'on, busy'],
      crumb: `/projects#p${p.id}`,
      title: `docs · helper of p${p.id}`,
      // Nothing it can check before it sends: it sends nothing.
      badge: 'read only',
      screen: null,
      why: `nod recorded no screen of docs's session: it opened before nod recorded screens, or with no hook that says where it shows (claude --resume, nod session claim) and no nod command run in it since found a screen plugin's variable; any nod command run in it records where it shows, as /exit and nod open ${helper('docs')} in its terminal again do (add the plugin of its terminal to ${plugins} if it is not there, README)`,
    })
    await open(`/sessions/${p.id}?helper=old`)
    expect(sessionShown().head).toEqual(['old', 'helper', 'off'])
    expect(sessionShown().why).toBe(
      `nod knows of no Claude Code running old's session: nod open ${helper('old')} opens it, or any nod command run in it says where it takes messages if it runs`,
    )
    await open(`/sessions/${unopened.id}`)
    expect(sessionShown().head).toEqual([`p${unopened.id}`, 'project session', 'no session'])
    expect(sessionShown().why).toBe(
      `p${unopened.id} has no session: nod open p${unopened.id} opens one`,
    )
    // The browser names a session by its project and helper alone: once as the page opens, and
    // again a while after if a page took that long.
    expect([...new Set(asked.map((a) => JSON.stringify(a)))].map((a) => JSON.parse(a))).toEqual([
      { project: p.id, helper: null },
      { project: p.id, helper: 'docs' },
      { project: p.id, helper: 'old' },
      { project: unopened.id, helper: null },
    ])

    // No such helper of the project, no such project, and an address that names neither.
    const read = asked.length
    for (const href of [
      `/sessions/${p.id}?helper=nobody`,
      `/sessions/${unopened.id}?helper=docs`,
      `/sessions/${p.id}/docs`,
      '/sessions/999999',
      `/sessions/p${p.id}`,
      '/sessions/1.5',
      `/sessions/${'9'.repeat(400)}`,
    ]) {
      await go(href)
      expect(document.querySelector('.layout .page h1')?.textContent).toBe('Not found')
    }
    expect(asked).toHaveLength(read)
  } finally {
    // Off the page, which reads its screen again in a while.
    await go('/find')
    restore()
  }
})

test('a session’s page types what is written into its terminal: Enter sends it whole, its lines too, and Shift+Enter and the Enter that ends a syllable send nothing; once sent the box empties and the screen is read at once; what did not go in stays with why', async () => {
  const { p, panes, plugins, restore } = peekedLedger()
  const typed = join(panes, 'pane-1.typed')
  // Claude Code at its prompt, between two rules as wide as the terminal.
  const rule = '─'.repeat(40)
  const idle = `● Done.\n\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`
  writeFileSync(join(panes, 'pane-1'), idle)
  try {
    // The server reads a screen and types in processes of their own; the test waits for each.
    let reading: Promise<unknown> = Promise.resolve()
    let sending: Promise<unknown> = Promise.resolve()
    const reads: unknown[] = []
    // Through the server functions' validators, as the server takes them.
    answer = (data, fn) => {
      if (fn === getSession) return sessionPage(sessionRef(data))
      reads.push(data)
      reading = sessionScreen(sessionRef(data))
      return reading
    }
    onPost = (data) => {
      sending = sessionSend(sessionMessage(data))
      return sending
    }
    const done = async () => {
      await act(() => sending)
      await act(() => reading)
      await settle()
    }
    await go(`/sessions/${p.id}`)
    await done()
    const box = () => field<HTMLTextAreaElement>('.session-page .peek-send textarea')
    // keyCode is 229 for a key the input method took.
    const key = (init: KeyboardEventInit & { keyCode?: number }) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      Object.defineProperty(event, 'keyCode', { value: init.keyCode ?? 0 })
      act(() => box().dispatchEvent(event))
      return event
    }
    const enter = (init: KeyboardEventInit & { keyCode?: number } = {}) =>
      key({ key: 'Enter', code: 'Enter', ...init })

    type(box(), 'fix the test;')
    // Shift+Enter is the box's own new line.
    expect(enter({ shiftKey: true }).defaultPrevented).toBe(false)
    type(box(), 'fix the test;\n$(rm -rf x) now')
    // The Enter that ends a syllable: mid-composition, and in WebKit just after it ends.
    enter({ keyCode: 229, isComposing: true })
    enter({ isComposing: true })
    enter({ keyCode: 229 })
    await settle()
    expect(posted).toEqual([])
    const before = reads.length
    expect(enter().defaultPrevented).toBe(true)
    // On its way, it takes no change, and Enter again sends it once.
    expect(box().readOnly).toBe(true)
    enter()
    await done()
    expect(box().readOnly).toBe(false)
    expect(posted).toEqual([
      { project: p.id, helper: null, text: 'fix the test;\n$(rm -rf x) now' },
    ])
    expect(sendShown()).toEqual({ text: '', disabled: false, why: [] })
    expect(readFileSync(typed, 'utf8')).toBe('fix the test;\n$(rm -rf x) now\n')
    // Read again at once, not a while after.
    expect(reads.length).toBe(before + 1)

    // Nothing written sends nothing.
    type(box(), '  \n')
    enter()
    await settle()
    expect(posted).toHaveLength(1)

    // A dialog on the screen, which the keys could answer: nothing goes, and what was written stays.
    writeFileSync(join(panes, 'pane-1'), dialog('rm -rf build'))
    type(box(), 'yes')
    await click('Send')
    await done()
    expect(posted).toHaveLength(2)
    expect(sendShown()).toEqual({
      text: 'yes',
      disabled: false,
      why: [
        `p${p.id}'s session shows a dialog, which the keys and the Enter could answer, so nod sent nothing: answer it in its terminal, then send again`,
      ],
    })
    expect(readFileSync(typed, 'utf8')).toBe('fix the test;\n$(rm -rf x) now\n')

    // No Claude Code prompt: a shell has the terminal, whose keys would run as a command.
    writeFileSync(join(panes, 'pane-1'), 'user@host ~ % ')
    await click('Send')
    await done()
    expect(sendShown().why[0]).toContain(
      `nod sees no Claude Code prompt at the foot of p${p.id}'s screen`,
    )
    expect(sendShown().text).toBe('yes')
    expect(readFileSync(typed, 'utf8')).toBe('fix the test;\n$(rm -rf x) now\n')
    writeFileSync(join(panes, 'pane-1'), idle)

    // While its screen cannot be read, the window says why and nothing goes.
    rmSync(join(panes, 'pane-1'))
    await go('/find')
    await go(`/sessions/${p.id}`)
    await done()
    expect(sessionShown().why).toContain('could not read the screen')
    expect(sessionShown().badge).toBe('read only')
    type(box(), 'later')
    enter()
    await settle()
    expect(posted).toHaveLength(3)
    expect(sendShown()).toEqual({ text: 'later', disabled: false, why: [] })
    writeFileSync(join(panes, 'pane-1'), idle)

    // A plugin with no send commands: the box takes nothing, says why, and the window is read only.
    const { printer } = peekedLedger()
    writeFileSync(
      plugins,
      JSON.stringify([{ name: 'fake', env: 'FAKE_PANE', command: [printer, '{}'] }]),
    )
    await go('/find')
    await go(`/sessions/${p.id}`)
    await done()
    expect(sessionShown()).toMatchObject({ badge: 'read only', why: null })
    expect(sendShown()).toEqual({
      text: '',
      disabled: true,
      why: [
        `the screen plugin fake has no send commands, so nod cannot type into its terminal: add them to ${plugins} (README), or type there`,
      ],
    })
    expect(posted).toHaveLength(3)
    expect(document.querySelector('.session-page .peek-note')?.textContent).toBe(
      'Not a worker: it runs in a terminal of yours. nod only reads its screen; type there.',
    )
  } finally {
    await go('/find')
    rmSync(typed, { force: true })
    writeFileSync(join(panes, 'pane-1'), 'first screen\n\n')
    restore()
  }
})

test('a session’s page reads its screen again a while after each read while in sight, nothing while out of sight, at once when back; a read answered after the page went out of sight or moved on shows nowhere', async () => {
  const project = { id: 7, title: 'Watched' }
  const own = { kind: 'project', name: 'p7', turn: 'on', screen: 'fake' }
  // A helper's line by its name; `null` names one too.
  const helper = (name: string) => ({ kind: 'helper', name, turn: 'on', screen: 'fake' })
  const reads: { project: number; helper: string | null }[] = []
  // How many of the next reads wait until they are answered by hand, in the order they came.
  let hold = 0
  const held: ((read: unknown) => void)[] = []
  answer = (data, fn) => {
    const ref = data as { project: number; helper: string | null }
    if (fn === getSession) {
      return { project, line: ref.helper === null ? own : helper(ref.helper), typing: null }
    }
    reads.push(ref)
    if (hold > 0) {
      hold--
      return new Promise((done) => held.push(done))
    }
    return { screen: `${ref.helper ?? 'own'} ${reads.length}` }
  }
  const sight = (state: 'hidden' | 'visible') =>
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
  // The read's answer and what it sets, with no timer: the clock is fake below.
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
  const after = async (ms: number) => {
    act(() => jest.advanceTimersByTime(ms))
    await flush()
  }
  const screen = () => sessionShown().screen
  try {
    // Opened out of sight, it reads nothing.
    sight('hidden')
    await go('/sessions/7')
    expect(sessionShown().title).toBe('p7 · project session')
    expect(reads).toEqual([])
    jest.useFakeTimers()
    try {
      sight('visible')
      await flush()
      expect(screen()).toBe('own 1')
      await after(sessionRoute.PEEK_MS - 1)
      expect(reads).toHaveLength(1)
      await after(1)
      expect(screen()).toBe('own 2')
      await after(sessionRoute.PEEK_MS)
      expect(screen()).toBe('own 3')
      // Out of sight it keeps the last screen and reads no more; back, it reads at once.
      sight('hidden')
      await after(sessionRoute.PEEK_MS * 5)
      expect(reads).toHaveLength(3)
      expect(screen()).toBe('own 3')
      sight('visible')
      await flush()
      expect(screen()).toBe('own 4')
      // A read under way as the page goes out of sight neither shows nor starts another.
      hold = 1
      await after(sessionRoute.PEEK_MS)
      expect(reads).toHaveLength(5)
      sight('hidden')
      await act(async () => held[0]?.({ screen: 'an older screen' }))
      await after(sessionRoute.PEEK_MS * 5)
      expect(reads).toHaveLength(5)
      expect(screen()).toBe('own 4')
    } finally {
      jest.useRealTimers()
    }
    // Moved to another session, it shows nothing of the first under the other's name while the
    // other's first read is under way, nor a read of the first answered after.
    hold = 2
    sight('visible')
    await settle()
    expect(reads).toHaveLength(6)
    expect(screen()).toBe('own 4')
    await go('/sessions/7?helper=scribe')
    expect(reads).toHaveLength(7)
    expect(reads.at(-1)).toEqual({ project: 7, helper: 'scribe' })
    expect(sessionShown().title).toBe('scribe · helper of p7')
    expect(screen()).toBe('')
    await act(async () => held[1]?.({ screen: 'own, from before' }))
    await settle()
    expect(screen()).toBe('')
    await act(async () => held[2]?.({ screen: 'scribe now' }))
    await settle()
    expect(screen()).toBe('scribe now')
    expect(reads.slice(0, 6)).toEqual(Array(6).fill({ project: 7, helper: null }))
    // The helper named null, its address typed as the router reads it (JSON, null), is not the
    // project's own session, and its page starts anew from the project's.
    await go('/sessions/7')
    expect(screen()).toStartWith('own ')
    hold = 1
    await go('/sessions/7?helper=null')
    expect(reads.at(-1)).toEqual({ project: 7, helper: 'null' })
    expect(sessionShown().title).toBe('null · helper of p7')
    expect(screen()).toBe('')
  } finally {
    Reflect.deleteProperty(document, 'visibilityState')
    await go('/find')
  }
})

test('the sidebar shows each project’s session and helpers above its tasks, set in and unnumbered, in Projects’ words; a line leads to the page of its screen and is lit there; a project with no task shows while a session of it runs', async () => {
  const todos = new Todos(ledger)
  const dir = tmp.make('nod-ui-side-')
  // Terminals of their own, whose panes show what the files of those names hold.
  const panes = join(dir, 'panes')
  mkdirSync(panes)
  writeFileSync(join(panes, 'pane-ship'), 'shipping screen\n')
  writeFileSync(join(panes, 'pane-watch'), 'watching screen\n')
  const printer = join(dir, 'fake-term')
  writeFileSync(printer, `#!/bin/sh\ncat "${panes}/$1"\n`, { mode: 0o755 })
  const plugins = join(home, 'screens.json')
  writeFileSync(
    plugins,
    JSON.stringify([{ name: 'fake', env: 'FAKE_PANE', command: [printer, '{}'] }]),
  )
  // The Claude account nod open's sessions are in, with no transcript of them.
  const configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'account')
  // Running as this process does, at a socket of its own, in the terminal of that pane.
  const on = (key: string, pane: string) => {
    mkdirSync(join(dir, key))
    const socket = join(dir, key, `${process.pid}.sock`)
    writeFileSync(socket, '')
    todos.setSocket(
      key,
      socket,
      undefined,
      JSON.stringify({ plugin: 'fake', value: pane, env: {} }),
    )
  }
  const brief = {
    brief: 'x',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  }
  // The real sidebar beside the real Projects page and a session's page, each loaded from the
  // ledger, and a screen read as the server reads it.
  const top = R.createRootRoute({
    loader: () => sidebarData(),
    component: shell.Route.options.component,
  } as never) as unknown as AnyRoute
  const app = R.createRouter({
    routeTree: top.addChildren([
      R.createRoute({
        getParentRoute: () => top,
        path: '/projects',
        loader: () => projectsPage(),
        component: projects.Route.options.component,
      } as never),
      R.createRoute({
        getParentRoute: () => top,
        path: '/sessions/$project',
        validateSearch: sessionRoute.Route.options.validateSearch,
        loaderDeps: sessionRoute.Route.options.loaderDeps,
        loader: sessionRoute.Route.options.loader,
        component: sessionRoute.Route.options.component,
      } as never),
    ]),
    history: R.createMemoryHistory({ initialEntries: ['/'] }),
    defaultNotFoundComponent: () => <p className="here">page</p>,
  })
  const box = document.body.appendChild(document.createElement('div'))
  const own = createRoot(box)
  try {
    const [ship, watch, ended, fresh] = ['Shipping', 'Watching', 'Wound down', 'Fresh'].map(
      (title) => todos.addProject({ title, outcome: null }, 'human'),
    )
    if (!ship || !watch || !ended || !fresh) throw new Error('no project')
    todos.delegateNew(brief, ship.id, 'human')
    todos.delegateNew(brief, fresh.id, 'human')
    todos.addSession(ship.id, 'side-ship', dir)
    on('side-ship', 'pane-ship')
    todos.addSession({ role: 'helper', name: 'scribe', project: ship.id }, 'side-scribe', dir)
    // A name a browser takes out of a path.
    todos.addSession({ role: 'helper', name: '..', project: ship.id }, 'side-dots', dir)
    // No session of its own, and no task: its helper alone runs.
    todos.addSession({ role: 'helper', name: 'watcher', project: watch.id }, 'side-watch', dir)
    on('side-watch', 'pane-watch')
    // No task, and its session ended.
    todos.addSession(ended.id, 'side-ended', dir)

    let reading: Promise<unknown> = Promise.resolve()
    const asked: unknown[] = []
    answer = (data, fn) => {
      if (fn === getSession) return sessionPage(data as never)
      asked.push(data)
      reading = sessionScreen(data as never)
      return reading
    }
    await act(async () => own.render(<R.RouterProvider router={app as never} />))
    await settle()

    const groups = () => [...box.querySelectorAll('.sidebar details.side-group')]
    const group = (title: string) =>
      groups().find((g) => g.querySelector('summary')?.textContent === title)
    const lines = (title: string) =>
      [...(group(title)?.querySelectorAll('a.side-item') ?? [])].map((a) => ({
        session: a.classList.contains('side-session'),
        text: a.querySelector('.side-text')?.textContent,
        numbered: a.querySelector('.side-id') !== null,
        dot: a.querySelector('.dot') !== null,
        state: a.querySelector('.chip')?.textContent ?? null,
        lit: a.querySelector('.chip.running') !== null,
      }))
    const session = (text: string, state: string) => ({
      session: true,
      text,
      numbered: false,
      dot: false,
      state,
      lit: state.startsWith('on'),
    })
    const task = { session: false, numbered: true, dot: true, state: null, lit: false }
    // Above the project's tasks; none for a project whose session nod open never opened.
    expect(lines('Shipping')).toEqual([
      session('project session', 'on'),
      session('.. helper', 'off'),
      session('scribe helper', 'off'),
      { ...task, text: expect.stringContaining(' x') },
    ])
    expect(lines('Fresh')).toEqual([{ ...task, text: expect.stringContaining(' x') }])
    expect(lines('Watching')).toEqual([session('watcher helper', 'on')])
    expect(group('Wound down')).toBeUndefined()
    // After the groups with tasks.
    const titles = groups().map((g) => g.querySelector('summary')?.textContent)
    expect(titles.indexOf('Watching')).toBeGreaterThan(titles.indexOf('Shipping'))
    expect(titles.indexOf('Watching')).toBeGreaterThan(titles.indexOf('Fresh'))
    expect(asked).toEqual([])

    const link = (title: string, text: string) => {
      const a = [...(group(title)?.querySelectorAll('a.side-session') ?? [])].find(
        (l) => l.querySelector('.side-text')?.textContent === text,
      )
      if (a === undefined) throw new Error(`no ${text} in ${title}`)
      return a as HTMLAnchorElement
    }
    const follow = async (a: HTMLAnchorElement) => {
      act(() => a.click())
      await settle()
      await act(() => reading)
      await settle()
    }
    const where = () => {
      const { pathname, search, hash } = app.state.location
      return { pathname, search, hash }
    }
    const peek = () => {
      const w = box.querySelector('.session-page .window.peek')
      return w === null
        ? null
        : {
            title: w.querySelector('.window-title')?.textContent,
            screen: w.querySelector('pre.screen')?.textContent ?? null,
            // The window's own, not the box's under it (sendShown).
            why: [...w.children].find((c) => c.classList.contains('banner'))?.textContent ?? null,
          }
    }
    const lit = (a: HTMLAnchorElement) => a.classList.contains('active')

    // The project's own session: to its page, which reads its screen as it opens.
    const shipLink = link('Shipping', 'project session')
    expect(shipLink.getAttribute('href')).toBe(`/sessions/${ship.id}`)
    await follow(shipLink)
    expect(where()).toEqual({ pathname: `/sessions/${ship.id}`, search: {}, hash: '' })
    expect(peek()).toEqual({
      title: `p${ship.id} · project session`,
      screen: 'shipping screen',
      why: null,
    })
    expect(lit(link('Shipping', 'project session'))).toBe(true)
    expect(lit(link('Shipping', 'scribe helper'))).toBe(false)

    // A helper, from a project with no task.
    const watchLink = link('Watching', 'watcher helper')
    expect(watchLink.getAttribute('href')).toBe(`/sessions/${watch.id}?helper=watcher`)
    await follow(watchLink)
    expect(where()).toEqual({
      pathname: `/sessions/${watch.id}`,
      search: { helper: 'watcher' },
      hash: '',
    })
    expect(peek()).toEqual({
      title: `watcher · helper of p${watch.id}`,
      screen: 'watching screen',
      why: null,
    })
    expect(lit(link('Watching', 'watcher helper'))).toBe(true)
    expect(lit(link('Shipping', 'project session'))).toBe(false)
    // One that is off, with why it has no screen; the project's own line, whose address starts its
    // own, is not lit there.
    await follow(link('Shipping', 'scribe helper'))
    expect(peek()?.why).toBe(
      `nod knows of no Claude Code running scribe's session: nod open 'scribe' --role helper --project p${ship.id} opens it, or any nod command run in it says where it takes messages if it runs`,
    )
    expect(lit(link('Shipping', 'scribe helper'))).toBe(true)
    expect(lit(link('Shipping', 'project session'))).toBe(false)
    // As the browser reads its address, the helper named .. keeps its name, and its page is its own.
    const dots = link('Shipping', '.. helper')
    const url = new URL(dots.getAttribute('href') ?? '', 'http://127.0.0.1:4800')
    expect([url.pathname, url.searchParams.get('helper')]).toEqual([`/sessions/${ship.id}`, '..'])
    await follow(dots)
    expect(peek()?.title).toBe(`.. · helper of p${ship.id}`)
    expect(lit(dots)).toBe(true)
    expect(lit(link('Shipping', 'project session'))).toBe(false)
    // Each read once as its page opened, and again a while after if a page took that long.
    expect(asked.filter((a, i) => JSON.stringify(a) !== JSON.stringify(asked[i - 1]))).toEqual([
      { project: ship.id, helper: null },
      { project: watch.id, helper: 'watcher' },
      { project: ship.id, helper: 'scribe' },
      { project: ship.id, helper: '..' },
    ])
  } finally {
    act(() => own.unmount())
    box.remove()
    if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = configBefore
    writeFileSync(plugins, '[]')
  }
})

test('the home page lists the groups with tasks alone: a project whose sessions alone run is the sidebar’s, and with only such there are no tasks', async () => {
  const watching = {
    project: { id: 9001, title: 'Watching from afar' },
    tasks: [],
    sessions: [{ kind: 'helper', name: 'farwatcher', turn: 'on', screen: null }],
  }
  const shipping = {
    project: { id: 9002, title: 'Shipping soon' },
    tasks: [
      {
        id: 9003,
        status: 'running',
        title: 'ship it',
        note: '',
        issue: null,
        todoId: null,
        retroId: null,
        projectId: 9002,
      },
    ],
    sessions: [],
  }
  let groups: unknown[] = [watching]
  // The real sidebar beside the real home page, the ledger's stats with these groups.
  const top = R.createRootRoute({
    loader: () => ({ ...sidebarData(), decisions: [], groups }),
    component: shell.Route.options.component,
  } as never) as unknown as AnyRoute
  const app = R.createRouter({
    routeTree: top.addChildren([
      R.createRoute({
        getParentRoute: () => top,
        path: '/',
        component: start.Route.options.component,
      } as never),
    ]),
    history: R.createMemoryHistory({ initialEntries: ['/'] }),
  })
  const box = document.body.appendChild(document.createElement('div'))
  const own = createRoot(box)
  const sections = () => [...box.querySelectorAll('.main .section')].map((s) => s.textContent)
  const side = () =>
    [...box.querySelectorAll('.sidebar details.side-group summary')].map((s) => s.textContent)
  try {
    await act(async () => own.render(<R.RouterProvider router={app as never} />))
    await settle()
    expect(sections()).toEqual(['Tasks0', 'Stats'])
    expect(box.querySelector('.main')?.textContent).toContain(
      'No tasks. Hand work over with nod add.',
    )
    expect(side()).toEqual(['Watching from afar'])
    groups = [shipping, watching]
    await act(() => app.invalidate())
    await settle()
    expect(sections()).toEqual(['Shipping soon1', 'Stats'])
    expect(side()).toEqual(['Shipping soon', 'Watching from afar'])
  } finally {
    act(() => own.unmount())
    box.remove()
  }
})

test('a role with no session says how to get one', async () => {
  answer = () => []
  for (const [path, role] of [
    ['/settings/orchestrators', 'orchestrator'],
    ['/settings/relays', 'relay'],
  ]) {
    await go(path as string)
    expect(document.querySelector('.todo-row')).toBeNull()
    expect([...document.querySelectorAll('.muted code')].map((c) => c.textContent)).toEqual([
      `nod open <name> --role ${role}`,
      `nod session claim <name> --role ${role}`,
    ])
  }
})
