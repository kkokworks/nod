import {
  isNotFound,
  isRedirect,
  Link,
  rootRouteId,
  useLocation,
  useMatches,
} from '@tanstack/react-router'
import { type ComponentProps, createContext, type ReactNode, useContext } from 'react'
import ReactMarkdown, { type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Decision } from '../../src/ledger'
import type { SessionLine, TaskRow } from './nod.server'

// Briefs, reports and questions are Markdown that workers and people wrote. react-markdown leaves
// raw HTML out and drops unsafe link protocols by default, so this text cannot run in the page.
// An image would load as the page opens, its address carrying whatever a worker put there past
// its sandbox, so it shows as a link to follow by hand; in a link, as a badge is, it is that link's
// text, since an anchor in an anchor would split the link.
const InLink = createContext(false)
const a = ({ node: _, ...props }: ComponentProps<'a'> & ExtraProps) => (
  <InLink.Provider value>
    <a {...props} />
  </InLink.Provider>
)
function Img({ src, alt }: { src?: string; alt?: string }) {
  const text = alt || src
  return useContext(InLink) ? (
    text
  ) : (
    <a href={src} target="_blank" rel="noreferrer">
      {text}
    </a>
  )
}

export function Markdown({ text, inline = false }: { text: string; inline?: boolean }) {
  const md = (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={
        inline
          ? { a, img: Img, p: ({ children }: { children?: ReactNode }) => children }
          : { a, img: Img }
      }
    >
      {text}
    </ReactMarkdown>
  )
  // A span inline, since a div cannot sit inside a heading.
  return inline ? <span className="md-inline">{md}</span> : <div className="md">{md}</div>
}

// Links come from the ledger, so only web addresses become anchors.
export function Url({ url }: { url: string }) {
  return /^https?:\/\//.test(url) ? (
    <a href={url} target="_blank" rel="noreferrer">
      {url.replace(/^https?:\/\//, '')}
    </a>
  ) : (
    <span>{url}</span>
  )
}

// A task's number after the name the person knows it by, as `nod ls` shows it: its
// retrospective's, else its todo's.
export function TaskId({
  id,
  todoId,
  retroId,
}: {
  id: number
  todoId: number | null
  retroId: number | null
}) {
  const name = retroId !== null ? `r${retroId}` : todoId !== null ? `t${todoId}` : null
  return (
    <span className="side-id">
      {name ?? `n${id}`}
      {name !== null && <small className="task-no">n{id}</small>}
    </span>
  )
}

// A CSS class per status: 'session ended' → 'session_ended'.
export const statusClass = (status: string): string => status.replaceAll(' ', '_')

// A task on one line, to its page: in the sidebar, and on the Done page for the collected ones.
export function TaskItem({ t }: { t: TaskRow }) {
  return (
    <Link
      to="/tasks/$id"
      params={{ id: String(t.id) }}
      className="side-item"
      activeProps={{ className: 'active' }}
    >
      <span className={`dot ${statusClass(t.status)}`} title={t.status} />
      <span className="side-text">
        <TaskId id={t.id} todoId={t.todoId} retroId={t.retroId} /> {t.title}
      </span>
    </Link>
  )
}

// The page of a project's session or helper, which shows its screen: the sidebar's line of it and
// its row on Projects lead there.
export const sessionLink = (project: number, s: SessionLine) =>
  ({
    to: '/sessions/$project/{-$helper}',
    params: { project: String(project), helper: s.kind === 'helper' ? s.name : undefined },
  }) as const

export const sessionKind = (s: SessionLine): string =>
  s.kind === 'project' ? 'project session' : 'helper'

// How a project's session or helper stands, as nod project shows it: its name, kind, state and the
// screen plugin of its terminal. On its row on Projects and atop its page.
export function SessionTags({ s }: { s: SessionLine }) {
  return (
    <>
      <span className="todo-title">{s.name}</span>
      <span>{sessionKind(s)}</span>
      <span className={s.turn.startsWith('on') ? 'chip running' : 'chip'}>
        {s.turn === 'none' ? 'no session' : s.turn}
      </span>
      {s.screen !== null && <span className="tag">screen {s.screen}</span>}
    </>
  )
}

export function Status({ status }: { status: string }) {
  return (
    <span className={`chip ${statusClass(status)}`}>
      <span className="dot" />
      {status.replace('_', ' ')}
    </span>
  )
}

// A decision on one card; `head` puts its task above it, where the card stands alone.
export function DecisionCard({ d, head }: { d: Decision; head?: ReactNode }) {
  return (
    <div className={`decision ${d.answer === null ? 'open' : 'answered'}`}>
      {head}
      <div className="decision-head">
        <span className="decision-reason">{d.reason.replace('_', ' ')}</span>
        <span className="muted">decision d{d.id}</span>
        {d.answeredAt !== null && (
          <span className="muted">· answered after {duration(d.createdAt, d.answeredAt)}</span>
        )}
      </div>
      <Markdown text={d.question} />
      {d.answer === null ? (
        <div className="hint">
          <code>nod d{d.id} &lt;answer&gt;</code> or <code>nod drop d{d.id}</code>
        </div>
      ) : (
        <div className="answer">{d.answer}</div>
      )}
    </div>
  )
}

export function duration(from: string, to: string): string {
  const secs = Math.round((Date.parse(to) - Date.parse(from)) / 1000)
  if (secs < 60) return `${secs}s`
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${secs % 60}s`
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`
}

// What the router shows for a page that is not there (an unknown address, a task or todo no longer
// in the ledger) and for one that failed to load. Both sit in the layout, the sidebar beside them,
// with a way on: the desktop app's window has no address bar or back button.
export function NotFound() {
  const path = useLocation({ select: (l) => l.pathname })
  return (
    <WayOut title="Not found">
      <p className="subtitle">
        Nothing is at <code>{path}</code>.
      </p>
    </WayOut>
  )
}

export function Failed({ error }: { error: unknown }) {
  return (
    <WayOut title="Something went wrong">
      <div className="banner">{error instanceof Error ? error.message : String(error)}</div>
    </WayOut>
  )
}

// What each route last loaded, for which params and deps, how many loads of it have begun, and why
// the data a page shows is from before a refresh that failed.
const shown = new Map<string, { key: string; data: unknown }>()
const begun = new Map<string, number>()
const stale = new WeakMap<object, string>()
// Every match has all the address's params. The root's data, the sidebar's, is the same on every
// page, and the root does not load again as the page changes.
const keyOf = (routeId: string, params: object, deps: unknown) =>
  JSON.stringify([routeId === rootRouteId ? {} : params, deps])

// The data the page came with from the server, which no `keep` in the browser loaded, kept for a
// refresh that fails before one works.
export function keepShown(
  matches: readonly {
    routeId: string
    status: string
    params: object
    loaderDeps: unknown
    loaderData?: unknown
  }[],
) {
  for (const m of matches) {
    if (m.status === 'success') {
      shown.set(m.routeId, { key: keyOf(m.routeId, m.params, m.loaderDeps), data: m.loaderData })
    }
  }
}

// A loader's work, run so that a refresh failing (the server restarting, the connection dropping
// a moment) keeps the page as it was, with what is typed in it, and the layout says so
// (`useStale`); the next refresh that works shows the new data. A page that fails as it opens, or
// as another task or todo comes in its place, has nothing of its own to show: its error shows.
export async function keep<T>(
  ctx: {
    cause: 'enter' | 'stay' | 'preload'
    route: { id: string }
    params: object
    deps: unknown
  },
  load: () => Promise<T>,
): Promise<T> {
  // A page loaded ahead, not shown: what it loads is not what the page shows.
  if (ctx.cause === 'preload') return load()
  const id = ctx.route.id
  const key = keyOf(id, ctx.params, ctx.deps)
  // A load that a later one of the route overtook (a refresh still out as the page moved on) is
  // the router's to drop: it leaves what the later one noted.
  const n = (begun.get(id) ?? 0) + 1
  begun.set(id, n)
  try {
    const data = await load()
    if (begun.get(id) === n) shown.set(id, { key, data })
    return data
  } catch (e) {
    if (begun.get(id) !== n) throw e
    const last = shown.get(id)
    const kept =
      ctx.cause === 'stay' && last?.key === key && !isNotFound(e) && !isRedirect(e)
        ? last.data
        : undefined
    if (typeof kept !== 'object' || kept === null) {
      shown.delete(id)
      throw e
    }
    stale.set(kept, e instanceof Error ? e.message : String(e))
    return kept as T
  }
}

// Why some of what the page shows is from before the last refresh, or undefined.
export const useStale = (): string | undefined =>
  useMatches({
    select: (ms) =>
      ms.map((m) => stale.get(m.loaderData as object)).find((why) => why !== undefined),
  })

function WayOut({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="page">
      <h1 className="title">{title}</h1>
      {children}
      <Link to="/focus" className="todo-open">
        Go to Focus →
      </Link>
    </div>
  )
}

// A fixed format, not toLocaleString or "3m ago": the server and the browser must render the same
// text, or hydration fails.
export function localTime(at: string): string {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
