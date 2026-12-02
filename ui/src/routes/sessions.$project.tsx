import { createFileRoute, Link, notFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { keep, SessionTags, sessionKind } from '../parts'
import { useShown } from '../terminal'
import { getSession, getSessionScreen, typeInSession } from '../todo-fns'
import type { ScreenRead, Sent } from '../todos.server'

// How long after one read of the screen the next starts, while the page is in sight. Each read runs
// the screen plugin's command in a process of its own (up to its 5-second limit), so the next waits
// for it: reads that follow one another do not pile up, however slow the command.
export const PEEK_MS = 2000

// `helper`: the name of the project's helper whose page it is; none for the project's own session.
// In the search, not the path, where a browser would take a helper named . or .. out of the address.
// The router reads a value typed in the address as JSON, `?helper=null` as null: as text, it is the
// name typed, and it takes the place of what the router read.
type Search = { helper?: string }

// A project's own session (/sessions/3) or its helper (/sessions/3?helper=docs), as the sidebar's
// line of it and its row on Projects lead here. An address no such session has is not found.
export const Route = createFileRoute('/sessions/$project')({
  validateSearch: (s: Record<string, unknown>): Search =>
    s.helper === undefined
      ? {}
      : { helper: typeof s.helper === 'string' ? s.helper : JSON.stringify(s.helper) },
  loaderDeps: ({ search }) => ({ helper: search.helper ?? null }),
  loader: (ctx) =>
    keep(ctx, async () => {
      const n = /^\d+$/.test(ctx.params.project) ? Number(ctx.params.project) : Number.NaN
      // A number too long to be a project's is none.
      const page = Number.isSafeInteger(n)
        ? await getSession({ data: { project: n, helper: ctx.deps.helper } })
        : null
      if (page === null) throw notFound()
      return page
    }),
  component: SessionPage,
})

// Its state reloads with the page every few seconds; its screen, as Peek reads it.
function SessionPage() {
  const { project, line, typing } = Route.useLoaderData()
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
        typing={typing}
      />
    </div>
  )
}

// The session's screen as nod peek reads it, or why it cannot be read: read as the page opens, and
// again PEEK_MS after each read while the page is in sight. Out of sight it reads nothing, and in
// sight again it reads at once. Under it, the box that types into its terminal (SendBox); each
// message sent reads it again at once, so what came of it shows.
function Peek({
  project,
  helper,
  title,
  typing,
}: {
  project: number
  helper: string | null
  title: string
  typing: string | null
}) {
  const shown = useShown()
  const [read, setRead] = useState<ScreenRead | null>(null)
  const [sent, setSent] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: each message sent reads it again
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
  }, [project, helper, shown, sent])
  // nod sends only what it can check against the screen first (sendSession).
  const sends = typing === null && read !== null && 'screen' in read
  return (
    // Not a worker's terminal, which takes keys as they are pressed: one the person opened, into
    // which the box types a whole message.
    <div className="window peek">
      <div className="window-bar">
        <span className="window-title">{title}</span>
        <span className="peek-mode">{sends ? 'types as you' : 'read only'}</span>
        <span>reads every {PEEK_MS / 1000}s</span>
      </div>
      {read !== null && 'error' in read ? (
        <div className="banner">{read.error}</div>
      ) : (
        <pre className="screen">{read?.screen}</pre>
      )}
      <SendBox
        project={project}
        helper={helper}
        typing={typing}
        sends={sends}
        sent={() => setSent((n) => n + 1)}
      />
      <div className="peek-note">
        {typing === null
          ? 'Not a worker: it runs in a terminal of yours. What you send is typed there as you, then Enter; while it works, Claude Code queues it. nod sends only while the screen shows Claude Code’s prompt and no dialog it knows (a permission prompt, say), but a dialog that opens as it sends, or one it does not know, would take the keys and the Enter. A draft left in that prompt goes with it.'
          : 'Not a worker: it runs in a terminal of yours. nod only reads its screen; type there.'}
      </div>
    </div>
  )
}

// What the person writes, typed into the session's terminal as they would type it there
// (sendSession): Enter sends and Shift+Enter starts a new line, as in Claude Code's own prompt. An
// Enter the input method takes, to end a syllable (Korean), sends nothing: it comes mid-composition
// (isComposing), or, in WebKit, just after the composition ended with keyCode 229 (find.tsx). What
// was written stays until it went in, and goes once it did; it cannot change while it is on its way.
// `typing`: why nod cannot type into this session, when it cannot. `sends`: whether it sends now,
// which it does not while the screen cannot be read (the window says why) and the box keeps what is
// written meanwhile.
function SendBox({
  project,
  helper,
  typing,
  sends,
  sent,
}: {
  project: number
  helper: string | null
  typing: string | null
  sends: boolean
  sent: () => void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const send = async () => {
    // An Enter pressed again while one is on its way waits.
    if (busy || !sends || text.trim() === '') return
    setBusy(true)
    setError(null)
    let got: Sent
    try {
      got = await typeInSession({ data: { project, helper, text } })
    } catch (e) {
      got = { error: e instanceof Error ? e.message : String(e) }
    }
    setBusy(false)
    if ('error' in got) {
      setError(got.error)
      return
    }
    setText('')
    sent()
  }
  return (
    <form
      className="composer peek-send"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      <textarea
        value={text}
        rows={2}
        disabled={typing !== null}
        // While a message is on its way, so nothing typed meanwhile goes as the box empties.
        readOnly={busy}
        placeholder="Type into its terminal…"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey) return
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          e.preventDefault()
          void send()
        }}
      />
      <div className="composer-actions">
        <span className="muted small">↵ to send · ⇧↵ new line</span>
        <button type="submit" disabled={busy || !sends || text.trim() === ''}>
          Send
        </button>
      </div>
      {/* Why it cannot send at all comes before why the last message did not go. */}
      {(typing ?? error) !== null && <div className="banner">{typing ?? error}</div>}
    </form>
  )
}
