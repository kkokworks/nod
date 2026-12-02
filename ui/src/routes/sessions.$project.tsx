import { createFileRoute, Link, notFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { keep, SessionTags, sessionKind } from '../parts'
import { useShown } from '../terminal'
import { getSession, getSessionScreen } from '../todo-fns'
import type { ScreenRead } from '../todos.server'

// How long after one read of the screen the next starts, while the page is in sight. Each read runs
// the screen plugin's command in a process of its own (up to its 5-second limit), so the next waits
// for it and reads do not pile up, however slow the command.
export const PEEK_MS = 2000

// `helper`: the name of the project's helper whose page it is; none for the project's own session.
// In the search, not the path, where a browser would take a helper named . or .. out of the address.
type Search = { helper?: string }

// A project's own session (/sessions/3) or its helper (/sessions/3?helper=docs), as the sidebar's
// line of it and its row on Projects lead here. An address no such session has is not found.
export const Route = createFileRoute('/sessions/$project')({
  validateSearch: (s: Record<string, unknown>): Search =>
    typeof s.helper === 'string' ? { helper: s.helper } : {},
  loaderDeps: ({ search }) => ({ helper: search.helper ?? null }),
  loader: (ctx) =>
    keep(ctx, async () => {
      const { project } = ctx.params
      const page = /^\d+$/.test(project)
        ? await getSession({ data: { project: Number(project), helper: ctx.deps.helper } })
        : null
      if (page === null) throw notFound()
      return page
    }),
  component: SessionPage,
})

// Its state reloads with the page every few seconds; its screen, as Peek reads it.
function SessionPage() {
  const { project, line } = Route.useLoaderData()
  const helper = line.kind === 'helper' ? line.name : null
  return (
    <div className="page session-page">
      <div className="crumbs">
        <Link to="/projects" hash={`p${project.id}`}>
          p{project.id} {project.title}
        </Link>
      </div>
      <h1 className="todo-tags session-head">
        <SessionTags s={line} />
      </h1>
      {/* Keyed, as moving to another session keeps this page: its screen does not show under the
          other's name. */}
      <Peek
        key={JSON.stringify([project.id, helper])}
        project={project.id}
        helper={helper}
        title={`${line.name} · ${sessionKind(line)}${helper === null ? '' : ` of p${project.id}`}`}
      />
    </div>
  )
}

// The session's screen as nod peek reads it, or why it cannot be read: read as the page opens, and
// again PEEK_MS after each read while the page is in sight. Out of sight it reads nothing, and in
// sight again it reads at once.
function Peek({
  project,
  helper,
  title,
}: {
  project: number
  helper: string | null
  title: string
}) {
  const shown = useShown()
  const [read, setRead] = useState<ScreenRead | null>(null)
  useEffect(() => {
    if (!shown) return
    // A read answered after the page went out of sight or left starts no other.
    let left = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      let got: ScreenRead
      try {
        got = await getSessionScreen({ data: { project, helper } })
      } catch (e) {
        got = { error: e instanceof Error ? e.message : String(e) }
      }
      if (left) return
      setRead(got)
      timer = setTimeout(load, PEEK_MS)
    }
    void load()
    return () => {
      left = true
      clearTimeout(timer)
    }
  }, [project, helper, shown])
  return (
    // Not a worker's terminal, which takes keys: one the person opened, which nod only reads.
    <div className="window peek">
      <div className="window-bar">
        <span className="window-title">{title}</span>
        <span className="read-only">read only</span>
        <span>reads every {PEEK_MS / 1000}s</span>
      </div>
      {read !== null && 'error' in read ? (
        <div className="banner">{read.error}</div>
      ) : (
        <pre className="screen">{read?.screen}</pre>
      )}
      <div className="peek-note">
        Not a worker: it runs in a terminal of yours. nod only reads its screen; type there.
      </div>
    </div>
  )
}
