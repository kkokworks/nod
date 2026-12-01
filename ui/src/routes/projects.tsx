import { createFileRoute, useLocation, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import type { SessionLine } from '../nod.server'
import { keep } from '../parts'
import { changeProject, getProjects, getSessionScreen, newProject } from '../todo-fns'
import { Section, TodoRow, useChange } from '../todo-parts'
import type { ProjectsPage, ScreenRead } from '../todos.server'

// `session`: the name of a session of the project the hash picks (p<n> for its own, as nod peek
// takes it), whose screen opens as the page does: the sidebar's session lines link here.
type Search = { session?: string }

export const Route = createFileRoute('/projects')({
  validateSearch: (s: Record<string, unknown>): Search =>
    typeof s.session === 'string' ? { session: s.session } : {},
  loader: (ctx) => keep(ctx, () => getProjects()),
  component: ProjectsView,
})

// `nod project`: each project with its sessions and open todos. One with no next action says so;
// an open decision on one of its tasks counts as one. The sessions are here, not on a page of their
// own as the orchestrators' and relays' are, because each is a project's (nod project shows them).
function ProjectsView() {
  const { today, projects } = Route.useLoaderData()
  const hash = useLocation({ select: (l) => l.hash })
  const active = projects.filter((p) => p.status === 'active')
  const someday = projects.filter((p) => p.status === 'someday')
  // A finished project shows only when a link picks it, so it can be read or reopened.
  const finished = projects.filter(
    (p) => (p.status === 'done' || p.status === 'dropped') && hash === `p${p.id}`,
  )
  return (
    <div className="page">
      <h1 className="title">Projects</h1>
      <p className="subtitle">
        {active.length} active · {active.filter((p) => p.next === 0).length} with no next action
      </p>
      {finished.map((p) => (
        <ProjectCard key={p.id} p={p} today={today} />
      ))}
      <AddProject />
      {active.map((p) => (
        <ProjectCard key={p.id} p={p} today={today} />
      ))}
      {someday.length > 0 && (
        <Section title="Someday" count={someday.length} bare>
          {someday.map((p) => (
            <ProjectCard key={p.id} p={p} today={today} />
          ))}
        </Section>
      )}
    </div>
  )
}

function ProjectCard({ p, today }: { p: ProjectsPage['projects'][number]; today: string }) {
  const { busy, error, run } = useChange()
  // A link to one project (Focus's "No next action" and "Not told") lands on its card and marks it.
  const picked = useLocation({ select: (l) => l.hash === `p${p.id}` })
  const status = (s: string) =>
    run(() => changeProject({ data: { id: p.id, edit: { status: s } } }))
  const stuck = p.status === 'active' && p.next === 0
  return (
    <div className={picked ? 'card picked' : 'card'} id={`p${p.id}`}>
      <div className="card-head">
        <span className="side-id">p{p.id}</span>
        <strong>{p.title}</strong>
        <span className="muted">
          {p.next} next · {p.waiting} waiting
        </span>
        {stuck && <span className="warn-text">no next action</span>}
        {(p.status === 'done' || p.status === 'dropped') && (
          <span className="muted">{p.status}</span>
        )}
        <span className="todo-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => void status(p.status === 'active' ? 'someday' : 'active')}
          >
            {p.status === 'active' ? 'Someday' : 'Activate'}
          </button>
          <button type="button" disabled={busy} onClick={() => void status('done')}>
            Done
          </button>
        </span>
      </div>
      {p.outcome !== null && <div className="muted small">{p.outcome}</div>}
      {p.sessions.map((s) => (
        <SessionRow key={`${s.kind} ${s.name}`} project={p.id} s={s} />
      ))}
      {p.todos.map((t) => (
        <TodoRow key={t.id} t={t} today={today} usual="next" />
      ))}
      {error !== null && <div className="banner">{error}</div>}
    </div>
  )
}

// A session of the project as nod project shows it, and its screen as nod peek reads it, which
// opens below the row and reads again only when asked (Refresh), or as the sidebar's line of it
// leads here.
function SessionRow({ project, s }: { project: number; s: SessionLine }) {
  const [read, setRead] = useState<ScreenRead | null>(null)
  const [shown, setShown] = useState(false)
  const [busy, setBusy] = useState(false)
  const navigate = useNavigate()
  const linked = Route.useSearch({ select: (q) => q.session === s.name })
  const picked = useLocation({ select: (l) => l.hash === `p${project}` }) && linked
  // The latest read asked for: one answered after a later one does not take its place.
  const asked = useRef(0)
  const load = async () => {
    const n = ++asked.current
    setBusy(true)
    let got: ScreenRead
    try {
      const helper = s.kind === 'helper' ? s.name : null
      got = await getSessionScreen({ data: { project, helper } })
    } catch (e) {
      got = { error: e instanceof Error ? e.message : String(e) }
    }
    if (n !== asked.current) return
    setRead(got)
    setBusy(false)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once each time a link picks it, not as load is made anew
  useEffect(() => {
    if (!picked) return
    setShown(true)
    void load()
  }, [picked])
  const kind = s.kind === 'project' ? 'project session' : 'helper'
  return (
    <div className="todo-row session-row">
      <div className="todo-tags">
        <span className="todo-title">{s.name}</span>
        <span>{kind}</span>
        <span className={s.turn.startsWith('on') ? 'chip running' : 'chip'}>
          {s.turn === 'none' ? 'no session' : s.turn}
        </span>
        {s.screen !== null && <span className="tag">screen {s.screen}</span>}
        <span className="todo-actions">
          <button
            type="button"
            onClick={() => {
              setShown(!shown)
              if (!shown) void load()
              // Hidden, the link no longer opens it, so the sidebar's line of it opens it again.
              else if (linked) {
                void navigate({ to: '/projects', search: {}, hash: `p${project}`, replace: true })
              }
            }}
          >
            {shown ? 'Hide screen' : 'Screen'}
          </button>
        </span>
      </div>
      {shown && (
        // Not a worker's terminal, which takes keys: one the person opened, which nod only reads.
        <div className="window peek">
          <div className="window-bar">
            <span className="window-title">
              {s.name} · {kind}
              {s.kind === 'helper' && ` of p${project}`}
            </span>
            <span className="read-only">read only</span>
            <span className="todo-actions">
              <button type="button" disabled={busy} onClick={() => void load()}>
                {busy ? 'Reading…' : 'Refresh'}
              </button>
            </span>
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
      )}
    </div>
  )
}

function AddProject() {
  const [title, setTitle] = useState('')
  const [outcome, setOutcome] = useState('')
  const { busy, error, run } = useChange()
  return (
    <form
      className="composer capture"
      onSubmit={(e) => {
        e.preventDefault()
        if (title.trim() === '') return
        void run(() => newProject({ data: { title: title.trim(), outcome } })).then((ok) => {
          if (!ok) return
          setTitle('')
          setOutcome('')
        })
      }}
    >
      <input value={title} placeholder="New project…" onChange={(e) => setTitle(e.target.value)} />
      <input
        value={outcome}
        placeholder="What done looks like"
        onChange={(e) => setOutcome(e.target.value)}
      />
      <button type="submit" disabled={busy || title.trim() === ''}>
        Add
      </button>
      {error !== null && <div className="banner">{error}</div>}
    </form>
  )
}
