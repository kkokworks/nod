import { createFileRoute } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { compact } from '../nod.server'
import { keep } from '../parts'
import { Section } from '../todo-parts'

const getCompact = createServerFn({ method: 'GET' }).handler(() => compact())

export const Route = createFileRoute('/settings/compact')({
  loader: (ctx) => keep(ctx, () => getCompact()),
  component: CompactPage,
})

// `nod compact` changes it.
function CompactPage() {
  const { on, pct } = Route.useLoaderData()
  return (
    <>
      <p className="subtitle">
        When the Claude Code nod starts (workers, <code>nod open</code>) compacts its conversation.
        A <code>CLAUDE_AUTOCOMPACT_PCT_OVERRIDE</code> set in the shell or Claude Code's settings
        wins either way. To change it, use <code>nod compact on</code> or{' '}
        <code>nod compact off</code>; workers running now take it when their Claude Code starts
        again (<code>nod restart</code>).
      </p>
      <Section title="Compact early" bare>
        <div className="todo-row">
          <div className="todo-line">
            <span className="todo-title">
              {on ? `At ${pct}% of its window` : 'When Claude Code would on its own'}
            </span>
          </div>
          <div className="todo-tags">
            <span className={on ? 'chip running' : 'chip'}>{on ? 'on' : 'off'}</span>
            <code>nod compact {on ? 'off' : 'on'}</code>
            <span>turns it {on ? 'off' : 'on'}</span>
          </div>
        </div>
      </Section>
    </>
  )
}
