import {
  createRootRoute,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  useRouter,
} from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import xtermCss from '@xterm/xterm/css/xterm.css?url'
import { type ReactNode, type Ref, useEffect, useRef } from 'react'
import { BUILD } from '../build'
import { FindBar } from '../find'
import { bindKeys, ignoreOnPage, KEYS } from '../keys'
import { type Overview, overview, type SessionLine } from '../nod.server'
import { SHOW_STORED, Splitter } from '../panes'
import { Failed, keep, keepShown, sessionLink, TaskId, TaskItem, useStale } from '../parts'
import { Search } from '../search'
import css from '../styles.css?url'
import { focusRow, STATUS_ICONS, UndoBar } from '../todo-parts'

// Workers change the ledger while the page is open, so it reloads its data this often.
const REFRESH_MS = 5000
// The server's build a page last loaded itself again for.
const RELOADED = 'nod-reloaded-for-build'

const getOverview = createServerFn({ method: 'GET' }).handler(() => overview())

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'nod' },
    ],
    links: [
      { rel: 'stylesheet', href: css },
      // For the worker's terminal on a task page (terminal.tsx).
      { rel: 'stylesheet', href: xtermCss },
      // The SVG follows the system's light or dark; the PNG is for browsers without SVG icons.
      { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
      { rel: 'icon', href: '/favicon.png', type: 'image/png', sizes: '64x64' },
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
    ],
  }),
  // A refresh failing keeps the sidebar's lists (`keep`). Its data failing to load with none to keep
  // leaves the layout without its lists, the error in place of the page, and the refresh brings the
  // page back once the ledger reads again. Caught here, not in an error component, which each failed
  // refresh would build anew, losing what the sidebar holds (a search being typed).
  loader: (ctx) =>
    keep(ctx, () => getOverview()).catch((e: unknown) => ({
      failed: e instanceof Error ? e.message : String(e),
    })),
  shellComponent: Shell,
  component: Root,
})

function Shell({ children }: { children: ReactNode }) {
  return (
    // The script sets the stored pane widths on <html> before React takes the page over.
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
        <script
          // biome-ignore lint/security/noDangerouslySetInnerHtml: a constant of ours, run as text before the page is drawn
          dangerouslySetInnerHTML={{ __html: SHOW_STORED }}
        />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  )
}

// Whether a field of the page holds something (a message being written, a todo's form, a search).
// xterm.js's own field holds nothing of the person's.
const typing = (): boolean =>
  [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some(
    (f) => f.value !== '' && f.closest('.xterm') === null && !UNTYPED.has(f.type),
  )
const UNTYPED = new Set(['checkbox', 'radio', 'hidden', 'button', 'submit', 'reset'])

function Root() {
  const data = Route.useLoaderData()
  // A page from before the server was built again (`ui.sh install`) goes on running the old code,
  // which the app's window keeps until it loads a page anew, so the page loads itself again: at a
  // refresh with nothing typed in it that loading would lose, and once for each build of the
  // server's, as a page and a server that do not agree must not reload for good.
  useEffect(() => {
    if ('failed' in data || data.build === BUILD || typing()) return
    try {
      if (sessionStorage.getItem(RELOADED) === data.build) return
      sessionStorage.setItem(RELOADED, data.build)
    } catch {
      return
    }
    location.reload()
  }, [data])
  return 'failed' in data ? (
    <Layout data={null}>
      <Failed error={data.failed} />
    </Layout>
  ) : (
    <Layout data={data}>
      <Outlet />
    </Layout>
  )
}

function Layout({ data, children }: { data: Overview | null; children: ReactNode }) {
  const router = useRouter()
  useEffect(() => {
    const timer = setInterval(() => router.invalidate(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [router])
  // The page came with its data from the server, which no `keep` here loaded: noted, for a refresh
  // that fails before one works. The sidebar's failing to load is no data to keep.
  useEffect(() => {
    if (data !== null) keepShown(router.state.matches)
  }, [router, data])
  const help = useRef<HTMLDivElement>(null)
  useEffect(
    () =>
      bindKeys(
        window,
        { list: () => focusRow(null, 0), help: () => help.current?.togglePopover() },
        ignoreOnPage,
      ),
    [],
  )
  return (
    <div className="app">
      <Sidebar data={data} />
      <Splitter name="side" />
      <main className="main">
        <UndoBar>{children}</UndoBar>
      </main>
      <KeysHelp ref={help} />
      <FindBar />
    </div>
  )
}

// Every shortcut, from the list the keys are bound from. `?` or the sidebar's button opens it;
// Escape or a click outside closes it.
function KeysHelp({ ref }: { ref: Ref<HTMLDivElement> }) {
  return (
    <div
      id="keys-help"
      ref={ref}
      popover="auto"
      role="dialog"
      aria-labelledby="keys-help-title"
      className="keys-help"
    >
      <h2 id="keys-help-title" className="section">
        Keyboard shortcuts
      </h2>
      <table>
        <tbody>
          {Object.values(KEYS).map((k) => (
            <tr key={k.does}>
              <td>
                {k.show.map((s) => (
                  <kbd key={s}>{s}</kbd>
                ))}
              </td>
              <td>{k.does}</td>
              <td className="muted">{k.where}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Line icons for the pages, drawn on a 16-unit grid.
const ICONS = {
  focus: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <circle cx="8" cy="8" r="2.75" />
    </>
  ),
  inbox: (
    <path d="M2 9h3.5l1 1.5h3l1-1.5H14M3.5 3h9L14 9v3.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5V9z" />
  ),
  projects: (
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3L8 4.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
  ),
  // As the status menu draws these lists.
  someday: STATUS_ICONS.someday,
  waiting: STATUS_ICONS.waiting,
  done: STATUS_ICONS.done,
  settings: (
    <>
      <circle cx="8" cy="8" r="4.25" />
      <circle cx="8" cy="8" r="1.75" />
      <path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2M3.6 3.6L5 5M11 11l1.4 1.4M12.4 3.6L11 5M5 11l-1.4 1.4" />
    </>
  ),
}

function NavIcon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  )
}

// A session of the project, above its tasks and apart from them: set in, with no number and no
// dot, its state as the Projects page shows it. It leads to its screen, as a task's line does. A
// project whose session nod open never opened has no line: the Projects page says how to open one.
function SessionItem({ project, s }: { project: number; s: SessionLine }) {
  if (s.turn === 'none') return null
  return (
    <Link
      {...sessionLink(project, s)}
      className="side-item side-session"
      activeProps={{ className: 'active' }}
      // Not lit on the page of one of the project's helpers, whose address is its own with a search.
      activeOptions={{ exact: true }}
    >
      <span className="side-text">
        {s.kind === 'project' ? 'project session' : s.name}
        {s.kind === 'helper' && <small className="muted"> helper</small>}
      </span>
      <span className={s.turn.startsWith('on') ? 'chip running' : 'chip'}>{s.turn}</span>
    </Link>
  )
}

// What the sidebar lists while its data fails to load.
const NOTHING: Pick<Overview, 'decisions' | 'groups' | 'collected' | 'inbox'> = {
  decisions: [],
  groups: [],
  collected: { items: [], total: 0 },
  inbox: 0,
}

function Sidebar({ data }: { data: Overview | null }) {
  const { decisions, groups, collected, inbox } = data ?? NOTHING
  const stale = useStale()
  const active = groups.reduce((n, g) => n + g.tasks.length, 0)
  return (
    <aside className="sidebar">
      <Link to="/" className="brand">
        {/* The app icon's mark, in the text's colors. */}
        <svg className="brand-mark" viewBox="0 0 64 64" aria-hidden="true">
          <rect x="2" y="2" width="60" height="60" rx="14" fill="currentColor" />
          <path
            d="M18 33l9.5 9.5L47 21"
            fill="none"
            stroke="var(--side)"
            strokeWidth="8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        nod
      </Link>
      <Search />
      <nav className="side-nav">
        <Link to="/focus" className="side-item" activeProps={{ className: 'active' }}>
          <NavIcon name="focus" />
          Focus
        </Link>
        <Link to="/inbox" className="side-item" activeProps={{ className: 'active' }}>
          <NavIcon name="inbox" />
          Inbox
          {inbox > 0 && <span className="side-count">{inbox}</span>}
        </Link>
        {/* Mindwtr's lists, folded away when not wanted. */}
        <details className="side-lists" open>
          <summary className="side-label">Lists</summary>
          <Link to="/projects" className="side-item" activeProps={{ className: 'active' }}>
            <NavIcon name="projects" />
            Projects
          </Link>
          <Link to="/someday" className="side-item" activeProps={{ className: 'active' }}>
            <NavIcon name="someday" />
            Someday/Maybe
          </Link>
          <Link to="/waiting" className="side-item" activeProps={{ className: 'active' }}>
            <NavIcon name="waiting" />
            Waiting For
          </Link>
          <Link to="/done" className="side-item" activeProps={{ className: 'active' }}>
            <NavIcon name="done" />
            Done
          </Link>
        </details>
      </nav>
      {/* Not "0 tasks" when there is no telling. */}
      {data !== null && (
        <div className="side-summary">
          <span>{active} tasks</span>
          <span className={decisions.length > 0 ? 'attention' : ''}>
            {decisions.length} to decide
          </span>
        </div>
      )}

      {decisions.length > 0 && (
        <div className="side-group">
          <div className="side-label">Waiting for you</div>
          {decisions.map((d) => (
            <Link
              key={d.id}
              to="/tasks/$id"
              params={{ id: String(d.taskId) }}
              className="side-item"
              activeProps={{ className: 'active' }}
            >
              <span className="dot needs_decision" />
              <span className="side-text">
                <TaskId id={d.taskId} todoId={d.todoId} retroId={d.retroId} />{' '}
                {d.reason.replace('_', ' ')}: {d.question}
              </span>
            </Link>
          ))}
        </div>
      )}

      {groups.map((g) => (
        <details key={g.project?.id ?? 0} className="side-group" open>
          <summary className="side-label">{g.project?.title ?? 'No project'}</summary>
          {g.project !== null &&
            g.sessions.map((s) => <SessionItem key={s.name} project={g.project?.id ?? 0} s={s} />)}
          {g.tasks.map((t) => (
            <TaskItem key={t.id} t={t} />
          ))}
        </details>
      ))}

      {collected.total > 0 && (
        <details className="side-group">
          <summary className="side-label">Collected ({collected.total})</summary>
          {collected.items.map((t) => (
            <TaskItem key={t.id} t={t} />
          ))}
          {collected.items.length < collected.total && (
            <Link to="/done" hash="collected" className="side-item side-more">
              See all in Done →
            </Link>
          )}
        </details>
      )}

      {/* Settings, apart from the lists, at the foot. */}
      <nav className="side-nav side-settings">
        <Link to="/settings" className="side-item" activeProps={{ className: 'active' }}>
          <NavIcon name="settings" />
          Settings
        </Link>
      </nav>
      <div className="side-foot">
        <button
          type="button"
          className="keys-button"
          popoverTarget="keys-help"
          aria-keyshortcuts={KEYS.help.aria}
        >
          Keyboard shortcuts <kbd>{KEYS.help.show}</kbd>
        </button>
        {stale === undefined ? (
          `refreshes every ${REFRESH_MS / 1000}s`
        ) : (
          <span className="attention" role="status">
            Refresh failed: {stale}. Trying again every {REFRESH_MS / 1000}s.
          </span>
        )}
      </div>
    </aside>
  )
}
