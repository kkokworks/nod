import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { transcriptPath } from './account'
import { type CalendarEvent, calendarBuild, readEvents } from './calendar'
import { addDays, dayOf, localDay, localTime, parseWhen, REPEATS, type Repeat } from './days'
import { type Teller, unheardWork } from './inbox'
import type { Task } from './ledger'
import {
  age,
  OUTBOX_FIRST_MS,
  UNSENT,
  UNSENT_FIRST_MS,
  type Unsent,
  unsentTasks,
  waitedLong,
} from './nudge'
import { forWhom, Outbox } from './outbox'
import { message } from './proc'
import { running, sessionState } from './screens'
import { openBoard, openMcp, openSettings } from './settings'
import { quote } from './tmux'
import {
  type Change,
  cleared,
  helperTitle,
  type NamedRole,
  type NamedSeat,
  namesTask,
  OPEN,
  OPEN_ROLES,
  type OpenRole,
  oneOf,
  PROJECT_STATUSES,
  type Project,
  type ProjectHelper,
  parseRef,
  type Session,
  seatHelps,
  sessionTitle,
  TODO_STATUSES,
  type Todo,
  type TodoDecision,
  type TodoStatus,
  type Todos,
  UNFINISHED,
  type WatchCheck,
  withLine,
} from './todos'
import { SCHEDULE_OFF, scheduleEnv, tryWatch } from './triggers'
import {
  NO_DUE_SHOWN,
  noDue,
  nudgeLine,
  reviewDue,
  STALE_DAYS,
  type Trust,
  UNTOLD_HOURS,
} from './trust'
import { changeText, clean, cutLine, helperOpens, indent, oneLine } from './view'

// How much of a description a list shows: a sentence or two, enough to pick a project by.
const DESCRIPTION_CUT = 100

export const TODO_USAGE = `  nod in <what...> [--notes <text>] [--source <channel> --key <id>] [--link <url>]
         [--project <p>]
                                   capture a todo into the inbox, in the project when given. A
                                   channel's key is captured once; capturing it again prints the
                                   todo it became, left where it is
  nod todo [inbox|next|waiting|someday] [--project <p>] [--all] [--json]
                                   todos (default: inbox, next and waiting; --all: every status,
                                   finished ones too). Open decisions come first, as next
                                   actions: answer with nod <decision> <answer>. Todos of someday
                                   projects show only with --project or --all, and todos that
                                   start later only with --all. --json prints each todo as a
                                   JSON line, with its links, and no decisions
  nod todo <todo>                  one todo: notes, links, the tasks it was delegated to (nod add
                                   --todo) with what they reported, and who changed what
  nod todo set <todo> [--status <s>] [--title <text>] [--notes <text> | --add-note <line>]
                      [--from <s>] [--project <p>] [--waiting-on <who>] [--link <url>]...
                      [--due <day>] [--on <day>] [--start <day>] [--focus <day>]
                      [--repeat daily|weekly|monthly] [--watch <command>]
                                   clarify and organize it; an empty value clears a field.
                                   --from names the status it was read in: when it is in another
                                   by now, nothing changes, and nod says who moved it and when,
                                   so a plan made from an old read does not undo a newer change.
                                   A done or dropped todo is reopened only with --from done or
                                   --from dropped.
                                   Leaving waiting forgets whom it waited on and its watch.
                                   --watch gives a waiting todo a command that nod's tick runs
                                   in <home> every 5 minutes (cd to a repo in it); once it exits
                                   0, or can no longer run, the todo is a next action again, with
                                   a note. It runs once when given, with the schedule's PATH; one
                                   that does not parse, passes already, or that the shell cannot
                                   run, is refused. When it last ran and how it ended show with
                                   the todo. Keep secrets out of it: it is kept in the notes and
                                   history. A <day> is YYYY-MM-DD, today or tomorrow; --due and
                                   --on also take a time, '<day> HH:MM'. --due is the day it is
                                   to be done by: every next action and waiting todo gets one,
                                   and an edit that leaves one with neither --due nor --on says
                                   so, though it goes in. --on is a day- or time-specific action,
                                   --start leaves it out of the lists until that day, and --focus
                                   picks it for that day. Done makes a repeating todo's next one,
                                   its dates whole periods on from the schedule
  nod today [<day>] [--days <n>]   the day's events, read from macOS Calendar, then its open
                                   todos: overdue, scheduled, due, the waiting ones overdue or
                                   due apart (due, waiting), and picked for its focus. For today
                                   also the succeeded tasks whose result went nowhere, 10 minutes
                                   on, as nod tick tells of them, by how (unsent: not pushed,
                                   pushed, no link, report not told), the messages the outbox has
                                   held 30 minutes (outbox, not sent), and above all how long ago
                                   the last weekly review was, once over 7 days.
                                   --days goes on for n days, showing those that hold something
  nod todo check [--nudge|--json]  whether the lists can be trusted: the inbox and its oldest
                                   todo, overdue, today, projects with no next action, people
                                   waited on with nothing recorded for ${STALE_DAYS} days, next actions and
                                   waiting todos with no due date (the oldest ${NO_DUE_SHOWN} named),
                                   projects with notices not delivered for over ${UNTOLD_HOURS} hours,
                                   days since the last weekly review (the last done todo from
                                   --source review). --nudge prints it once a day as a Claude Code
                                   SessionStart message, and nothing when all is well; --json
                                   prints it all as JSON
  nod todo done|drop <todo...> [--from <s>]
                                   all of them, or none when one is missing or, with --from, in
                                   another status
  nod project add <title...> [--outcome <what done looks like>]
         [--description <what it is about>]
  nod project [ls] [--all]         active projects with their next and waiting counts, open
                                   decisions among the next; one with no next action says so
                                   (--all: every status). The orchestrator in charge shows on its
                                   line. A description shows on the line below, its first
                                   ${DESCRIPTION_CUT} characters, to tell which project work is for
  nod project <project>            one project: the orchestrator in charge, its whole description,
                                   its session and helpers (on while a Claude Code runs it, busy or
                                   idle by its transcript, and the screen plugin nod peek reads it
                                   by; a helper's unfinished tasks and its description or none),
                                   its open todos and who changed what
  nod project set <project> [--title <text>] [--outcome <text>] [--description <text>]
         [--orchestrator <name>] [--status <s>]
                                   an empty --outcome, --description or --orchestrator clears it.
                                   --orchestrator puts the orchestrator session of that name in
                                   charge of the project, whose session only it then tells among
                                   orchestrators (nod tell p<n>); it may have many projects. A name
                                   no orchestrator session has is refused
  nod project done <project>       only once none of its todos is open
                                   Todos are t<n>; projects are p<n> or their exact title. Each
                                   change records who made it: $NOD_ACTOR if set, else
                                   worker:<task> in a nod worker, claude:<session> in a Claude
                                   session, human otherwise; nod when a delegated todo follows
                                   its task`

// The lists `nod todo <list>` names. Finished todos are listed with --all, since `nod todo done`
// finishes todos.
const LISTS = ['inbox', 'next', 'waiting', 'someday'] as const
// `nod today --days`: a weekly review looks two weeks ahead.
const MAX_DAYS = 31

// Who is changing a todo or a project. An explicit NOD_ACTOR wins (the web UI, a script); else a
// nod worker, a Claude session (by its session, so a change can be traced to it), or a person at
// a terminal.
export function actorFromEnv(env: Record<string, string | undefined> = process.env): string {
  if (env.NOD_ACTOR) return env.NOD_ACTOR
  if (env.NOD_TASK) return `worker:${env.NOD_TASK}`
  if (env.CLAUDECODE) {
    const session = sessionFromEnv(env)
    return session ? `claude:${session.slice(0, 8)}` : 'claude'
  }
  return 'human'
}

// The whole id of the Claude session acting, when actorFromEnv names one: `nod add` records it as
// the task's root session, and `--mine` picks the tasks it added. Null otherwise, an explicit
// NOD_ACTOR and a nod worker included.
export function sessionFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env.NOD_ACTOR || env.NOD_TASK || !env.CLAUDECODE) return null
  return env.CLAUDE_CODE_SESSION_ID || null
}

// `nod in`: capture first, clarify later, so it asks for nothing but the words.
export function capture(todos: Todos, args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      notes: { type: 'string' },
      source: { type: 'string' },
      key: { type: 'string' },
      link: { type: 'string' },
      project: { type: 'string' },
    },
  })
  const title = positionals.join(' ').trim()
  if (title === '') throw new Error(TODO_USAGE)
  if (values.key !== undefined && values.source === undefined) {
    throw new Error('--key needs --source: a key is the id a channel gave the item')
  }
  const { todo, created } = todos.capture(
    {
      title,
      notes: cleared(values.notes) ?? null,
      source: values.source ?? 'cli',
      sourceKey: values.key ?? null,
      url: values.link ?? null,
      projectId: values.project === undefined ? null : todos.findProject(values.project).id,
    },
    actorFromEnv(),
  )
  console.log(created ? line(todos, todo) : `${line(todos, todo)}  (already captured)`)
}

// What Claude in a session of no project hears of its role, as it opens or claims it.
const ROLE_DUTIES: Record<OpenRole, string> = {
  orchestrator:
    "it belongs to no project, keeps the person's todos with the gtd skills, hears of the tasks it adds in no project, and passes a project's work to that project's session (nod tell p<n>). It picks the project by the descriptions in nod project ls, which also shows each project's orchestrator: it talks, by SendMessage too, only to the sessions of projects in its charge or in no orchestrator's.",
  relay:
    "it belongs to no project, takes messages from outside, picks the project each is for by the descriptions in nod project ls, passes it to that project's session (nod tell p<n>) or puts it in as a todo (nod in), hands over no task itself, and nod tells it of no task.",
}
export const roleLine = (role: OpenRole, name: string): string =>
  `the ${role} ${name}: ${ROLE_DUTIES[role]}`
// What Claude in a helper session hears of it, as it opens or claims it, a project's helper or an
// orchestrator's (`of` its name): then what it is for (describeHelper), when anything is, with what
// would break a terminal kept out, as nod session claim prints it. Not said to be the person's: any
// session that runs nod may set it.
const HELPER_DUTIES =
  "nod add here puts work in that project, and nod tells this session of the project's tasks it adds or is handed (nod hand) while it takes messages; the project's own session hears of the rest, and of these while this one is off."
const ORCHESTRATOR_HELPER_DUTIES =
  "it belongs to no project; nod add here takes work in no project alone, as the orchestrator's does, and nod tells this session of the tasks in no project it adds or is handed (nod hand) while it takes messages; the orchestrator hears of the rest, and of these while this one is off. A project's work goes to that project's session (nod tell p<n>), of a project in the orchestrator's charge or in no orchestrator's."
export const helperLine = (
  of: Project | string,
  name: string,
  description: string | null,
): string => {
  const line =
    typeof of === 'string'
      ? `the helper ${name} of the orchestrator ${of}: ${ORCHESTRATOR_HELPER_DUTIES}`
      : `the helper ${name} of project p${of.id} ${of.title}: ${HELPER_DUTIES}`
  if (description === null) return line
  const said = description.split('\n').map(clean).join('\n')
  return `${line} The work this helper takes on, and what it keeps to: ${said}`
}
// What Claude in a project's own session hears of it, as it opens or claims it.
export const projectSessionLine = (p: Project): string =>
  `for project p${p.id} ${p.title}: nod add here puts work in that project, and the project's tasks and decisions are this session's.`

// The session of `name` that `role` and `project` or `orchestrator` give, as nod open and nod
// session claim take them: a helper needs the project or the orchestrator it helps, one of the two,
// and no other role takes either. Null for no role. `how`: the command, for the way to give them.
export function namedSeat(
  todos: Todos,
  how: string,
  name: string,
  role: NamedRole | undefined,
  project: string | undefined,
  orchestrator?: string,
): NamedSeat | null {
  const ways = (n: string): string =>
    `${how} ${n} --role helper --project <project>, or --orchestrator <name>`
  if (project !== undefined && orchestrator !== undefined) {
    throw new Error(
      `--project and --orchestrator do not go together, as a helper helps one: ${ways(name)}`,
    )
  }
  if (role === 'helper') {
    if (orchestrator !== undefined) return { role, name, orchestrator }
    if (project === undefined) {
      throw new Error(`a helper is a project's or an orchestrator's: ${ways(name)}`)
    }
    return { role, name, project: todos.findProject(project).id }
  }
  if (project !== undefined || orchestrator !== undefined) {
    throw new Error(
      `--project names the project of a helper, --orchestrator the orchestrator of one: ${ways('<name>')}`,
    )
  }
  return role === undefined ? null : { role, name }
}

// All nod open tells apart by what it opens: a session of no project with `role`, a helper of a
// project or an orchestrator, or by its name when no project goes by `ref`, else a project. `of`:
// how nod names it, `owner`: whose a new session is, `name`: the session's, `line`: what Claude in
// it hears, read once nod open has kept a helper's description, `opens`: what nod open takes to
// open it again, `latest`: the one that stands for it.
function opening(
  todos: Todos,
  ref: string,
  role: NamedRole | undefined,
  project: string | undefined,
  orchestrator: string | undefined,
) {
  const named = (r: OpenRole, latest: Session | null) => ({
    of: ref,
    opens: ref,
    owner: { role: r, name: ref },
    name: ref,
    line: () => `nod open opened this session as ${roleLine(r, ref)}`,
    latest,
  })
  // A project's helper, by its project, or an orchestrator's, by the orchestrator's name.
  const helping = (of: Project | string, latest: Session | null) => {
    const helps = typeof of === 'string' ? of : of.id
    const owner: NamedSeat =
      typeof helps === 'string'
        ? { role: 'helper', name: ref, orchestrator: helps }
        : { role: 'helper', name: ref, project: helps }
    return {
      of: clean(ref),
      opens: helperOpens(ref, helps),
      owner,
      name: helperTitle(of, ref),
      line: () =>
        `nod open opened this session as ${helperLine(of, ref, todos.helperDescription(helps, ref))}`,
      latest,
    }
  }
  const seat = namedSeat(todos, 'nod open', ref, role, project, orchestrator)
  if (seat !== null) {
    todos.checkName(seat)
    const latest = todos.latestNamed(ref)
    if ('project' in seat) return helping(todos.project(seat.project), latest)
    if ('orchestrator' in seat) return helping(seat.orchestrator, latest)
    return named(seat.role, latest)
  }
  if (!todos.namesProject(ref)) {
    const latest = todos.latestNamed(ref)
    if (latest === null) {
      throw new Error(
        `no project or session named ${ref}; nod open ${ref} --role <${OPEN_ROLES.join('|')}> opens its first session, nod open ${ref} --role helper --project <project> a project's helper, --orchestrator <name> an orchestrator's`,
      )
    }
    const helps = latest.role === 'helper' ? todos.helps(latest.id) : null
    if (typeof helps === 'number') return helping(todos.project(helps), latest)
    if (typeof helps === 'string') return helping(helps, latest)
    return named(oneOf('session role', latest.role, OPEN_ROLES), latest)
  }
  const p = todos.findProject(ref)
  return {
    of: `p${p.id}`,
    opens: `p${p.id}`,
    owner: p.id,
    name: sessionTitle(p),
    line: () => `nod open opened this session ${projectSessionLine(p)}`,
    latest: todos.latestSession(p.id),
  }
}

// A transcript line of something said, by the person or by Claude.
const SAID = /"type":"(user|assistant)"/

// Whether nod open goes back into `last` (`again`), by its transcript in the account `config`
// (`kept`, and `said`: something was said in it): when something was said, or none is kept (closed
// before a word, or kept in another account's folder); not when its transcript holds nothing said.
function goingBack(config: string | null, last: Session | null) {
  const kept = last === null ? null : transcriptPath(config, last.sessionKey)
  // ponytail: reads the whole transcript once per open; one of 69 MB took about 50 ms.
  const said = kept !== null && SAID.test(readFileSync(kept, 'utf8'))
  const again = last !== null && (said || kept === null) ? last : null
  return { kept, said, again }
}

// Why nod open cannot go back into `again`: the folder it was opened in is gone. `of`, `opens`: as
// opening names it.
const goneFolder = (again: Session | null, of: string, opens: string): string | null =>
  again !== null && !existsSync(again.cwd)
    ? `${of}'s session was opened in ${again.cwd}, which is gone; nod open ${opens} --new opens a new one here`
    : null

// Why `nod open <helper>` of the orchestrator `helps` refuses to go back into its latest session,
// `latest`, as above; null when it does not. Asked before nod splits a pane for it, as a pane whose
// nod open fails may close with its error.
export const helperGone = (config: string | null, latest: Session, helps: string): string | null =>
  goneFolder(goingBack(config, latest).again, clean(latest.name), helperOpens(latest.name, helps))

// What `nod open` runs, and in which folder. The project's latest session is resumed in the folder
// it was opened in; a new one (`fresh`, or none yet) is recorded with `cwd` first and is the
// project's from then on. Either way the session has the project's tasks and decisions as its own
// (isMine). A session of no project opens by its name the same way (opening), the latest of the
// name standing for it; its work is what it added. So does a project's helper, `project` naming the
// project of a new one; its work is the project's tasks it added or was handed, and the project's
// latest session stays the one it was; and an orchestrator's, `orchestrator` naming it, whose work
// is the tasks in no project it added or was handed. The account in `config` may keep no conversation
// of the latest: none of a session closed before its first message, and none of one kept in another
// account's folder, as accounts need not share their projects/ folder. Claude Code (2.1.310) then
// opens it with neither `--resume` (no conversation found) nor, once a transcript file of it is
// there, even an empty one or a title alone, `--session-id` (already in use). So a session with no
// transcript starts again under the same ID and name, and one whose transcript holds nothing said
// gives way to a new one.
// Every way, the session gets its name, resumed too (Claude Code 2.1.310 records it in the
// transcript): a /rename goes back to it, and a new title shows once the project is retitled.
// `description`: what a helper is for from now on, null clearing it (describeHelper); left out, it
// keeps what it had.
export function openSession(
  todos: Todos,
  ref: string,
  fresh: boolean,
  cwd: string,
  config: string | null,
  role?: NamedRole,
  project?: string,
  description?: string | null,
  orchestrator?: string,
): { argv: string[]; cwd: string; orchestrator?: string } {
  const { of, opens, owner, name, line, latest } = opening(todos, ref, role, project, orchestrator)
  const helps = typeof owner === 'object' && owner.role === 'helper' ? seatHelps(owner) : null
  if (description !== undefined && helps === null) throw new Error(DESCRIBES)
  // The session's name is for the person; Claude in it learns its project or role from this line
  // alone, a helper what it is for too. Claude Code keeps a conversation's first system prompt on
  // resume until it compacts, so a resume passes it too. Its hooks tell nod where it takes its
  // notices (inbox.ts), and but for a relay's keep its question dialogs from hiding a draft
  // (onAsk). Nod's MCP server (mcp.ts), for the session's ID, in every role but a relay's, which
  // hears of no decision. And, in every role, the board (openBoard), which shows its pane in the
  // session the person picked (nod board) alone.
  const relays = typeof owner === 'object' && owner.role === 'relay'
  const orchestrates = typeof owner === 'object' && owner.role === 'orchestrator'
  const told = (key: string): string[] => [
    '--append-system-prompt',
    line(),
    '--settings',
    openSettings(relays),
    ...(relays ? [] : openMcp(key)),
    ...openBoard(),
  ]
  const last = fresh ? null : latest
  const { kept, said, again } = goingBack(config, last)
  const gone = goneFolder(again, of, opens)
  if (gone !== null) throw new Error(gone)
  if (description !== undefined && helps !== null) todos.describeHelper(helps, ref, description)
  // A named session's name is what nod open knows it by, kept; a project's follows the title.
  if (again?.role === 'project') todos.setSessionName(again.id, name)
  // An orchestrator's name, whose helpers nod open opens beside it (openHelpersBeside).
  const leads = orchestrates ? { orchestrator: ref } : {}
  if (again !== null && said) {
    return {
      argv: ['claude', '--resume', again.sessionKey, '--name', name, ...told(again.sessionKey)],
      cwd: again.cwd,
      ...leads,
    }
  }
  if (last !== null) {
    const why =
      kept === null
        ? "closed before a word, or kept in another account's folder), so it starts again under that ID"
        : 'nothing said in it), which Claude Code opens neither to resume nor anew, so a new one opens here'
    console.error(
      `nod: this Claude account has no conversation of ${of}'s session ${last.sessionKey} (${why}`,
    )
  }
  const session = again ?? todos.addSession(owner, crypto.randomUUID(), cwd)
  const key = session.sessionKey
  const argv = ['claude', '--name', name, '--session-id', key, ...told(key)]
  return { argv, cwd: session.cwd, ...leads }
}

// `nod board`: the session that shows the board (mods/nod-board), or with `ref`, the session to show
// it from now on, '' none, when each orchestrator's session does.
export function boardLine(todos: Todos, ref?: string): string {
  const seat = ref === undefined ? todos.boardSeat() : todos.setBoardSeat(cleared(ref) ?? null)
  if (seat === null) {
    return "no session is picked: each orchestrator's session shows the board (nod board <session> picks one)"
  }
  const project = /^p(\d+)$/.exec(seat)?.[1]
  const who =
    project === undefined
      ? `the ${todos.latestNamed(seat)?.role ?? 'session'} ${clean(seat)}`
      : `the sessions of p${project} ${todos.project(Number(project)).title}`
  return ref === undefined
    ? `${who} show${project === undefined ? 's' : ''} the board (nod board '' picks none)`
    : `${who} show${project === undefined ? 's' : ''} the board from now on: in a session nod open opened, it opens its pane within 10 s, and the one that showed it closes its own`
}

// `nod open <name> ... --split`: the orchestrator's helper nod open would open (opening), to open by
// nod open `args` in a pane beside the orchestrator's latest session (openBeside), which a Claude
// Code runs (`on`: running), the helper's latest not; what it is for from now on kept as nod open
// keeps it, once the rest holds. `opens`: what opens it in another terminal. Throws for any other
// session, and as nod open throws, its gone folder (the account `config`'s transcript) too: a pane
// whose nod open fails may close with its error.
export function helperBeside(
  todos: Todos,
  ref: string,
  fresh: boolean,
  role: NamedRole | undefined,
  project: string | undefined,
  description: string | null | undefined,
  orchestrator: string | undefined,
  config: string | null,
  on: (s: Session) => boolean = running,
): { orchestrator: Session; args: string[]; opens: string } {
  const { of, owner, latest, opens } = opening(todos, ref, role, project, orchestrator)
  const helps = typeof owner === 'object' && owner.role === 'helper' ? seatHelps(owner) : null
  if (typeof helps !== 'string') {
    throw new Error(
      `--split opens an orchestrator's helper in a pane beside it: nod open <name> --role helper --orchestrator <name> --split`,
    )
  }
  if (latest !== null && on(latest)) {
    throw new Error(`a Claude Code runs the helper ${clean(ref)} already, in its own terminal`)
  }
  const lead = todos.latestNamed(helps)
  if (lead?.role !== 'orchestrator' || !on(lead)) {
    throw new Error(
      `no Claude Code runs the orchestrator ${clean(helps)} now, so nod has no pane of it to split: nod open ${clean(quote(helps))} opens it with its helpers beside it`,
    )
  }
  const gone = goneFolder(goingBack(config, fresh ? null : latest).again, of, opens)
  if (gone !== null) throw new Error(gone)
  if (description !== undefined) todos.describeHelper(helps, ref, description)
  const args = [
    'open',
    ref,
    '--role',
    'helper',
    '--orchestrator',
    helps,
    ...(fresh ? ['--new'] : []),
  ]
  return { orchestrator: lead, args, opens: fresh ? `${opens} --new` : opens }
}

// The project `nod add` puts its work in, by the Claude session it runs in (`session`). One nod
// open opened for a project, or as its helper, hands over its project's work only: the work goes in that project, and
// work of another is refused with where it goes instead. One in a role of no project, or an
// orchestrator's helper, hands over no project's work, refused the same way; an orchestrator's work
// in no project, and its helper's, stays in none, and a
// relay's is refused, as no session would hear of it (relays hear of no task). Any other Claude
// session puts a project's work where it is told, and hears how to keep projects apart; work in no
// project it is refused, as no session would hear of it (Todos.listener). A shell, a script with
// NOD_ACTOR and the like (no session) put work where they are told.
export function placeWork(
  todos: Todos,
  session: string | null,
  project: string | undefined,
  todo: Todo | null,
): number | null {
  const given = project === undefined ? null : todos.findProject(project).id
  const other = todo === null ? given : todo.projectId
  const place = session === null ? null : todos.sessionPlace(session)
  if (place === null) {
    const opened = session === null ? null : todos.session(session)
    if (opened !== null && other !== null) {
      const p = todos.project(other)
      throw new Error(
        `this session is the ${opened.role} ${opened.name}, which hands over no project's work; p${p.id} ${p.title}'s goes to its session (nod tell p${p.id} <message...>) or in as a todo (nod in <what...> --project p${p.id})`,
      )
    }
    if (opened?.role === 'relay' && other === null) {
      throw new Error(
        `this session is the relay ${opened.name}, which hands over no work in no project, as no session would hear of it: pass it to the session of the project it is for (nod tell p<n> <message...>) or put it in as a todo (nod in <what...>)`,
      )
    }
    if (session !== null && opened === null && other === null) {
      throw new Error(
        'this Claude session is in no project and no role, so no session would hear of the work in no project it hands over: hand it over in an orchestrator session (nod open <name> --role orchestrator, or nod session claim <name> --role orchestrator in this one) or in a project session (nod open <project>)',
      )
    }
    if (session !== null && opened === null) {
      console.error(
        "hint: nod open <project> opens a Claude session for a project, which keeps each project's work apart",
      )
    }
    return given
  }
  const own = place.project
  if (other === null || other === own.id) return own.id
  const p = todos.project(other)
  const mine = `this session is for p${own.id} ${own.title}`
  throw new Error(
    todo === null
      ? `${mine}; p${p.id} ${p.title}'s work goes in as a todo (nod in <what...> --project p${p.id}) or is handed over in its session (nod open p${p.id})`
      : `${mine}, and t${todo.id} is in p${p.id} ${p.title}: hand it over in that project's session (nod open p${p.id})`,
  )
}

// What `nod tell` takes for the project's helper `name`: the name alone, or as nod open takes it
// (helperOpens) for one that reads as a task (namesTask).
export const helperTells = (name: string, projectId: number): string =>
  namesTask(name) ? helperOpens(name, projectId) : clean(quote(name))

// The project's helper `nod tell <helper> <message...>` names, and where its message starts (`at`):
// `<name> --role helper --project <project>` as nod open takes it, the two in either order, or the
// name alone, of the latest session of the name while that is a helper, when it reads as no task.
// Null for a task. nod tell takes an orchestrator, or an orchestrator's helper, by the name alone,
// as the latest session of the name is (`projectId` null); nod peek refuses one.
// ponytail: one whose name reads as a task stays the task's; nod open's form for it when one comes.
export function toldHelper(
  todos: Todos,
  [name = '', ...args]: string[],
  command = 'nod tell',
): { name: string; projectId: number | null; at: number } | null {
  const latest = todos.latestNamed(name)
  const helps =
    latest?.role === 'helper' ? (todos.sessionPlace(latest.sessionKey)?.project ?? null) : null
  const flags = new Map([
    [args[0], args[1]],
    [args[2], args[3]],
  ])
  const ref = flags.get('--project')
  if (flags.get('--role') === 'helper' && ref !== undefined) {
    if (!namesTask(name)) return { name, projectId: todos.findProject(ref).id, at: 5 }
    // A task's words may start so too: they stay the task's unless they name the project of the
    // helper of that name, as findProject reads it (p<n>, <n> or its title).
    if (helps !== null && [`p${helps.id}`, `${helps.id}`, helps.title].includes(ref)) {
      return { name, projectId: helps.id, at: 5 }
    }
  }
  if (namesTask(name)) return null
  const orchestrator = latest?.role === 'helper' ? todos.helps(latest.id) : null
  const tells = command === 'nod tell'
  if (tells && (latest?.role === 'orchestrator' || typeof orchestrator === 'string')) {
    return { name, projectId: null, at: 1 }
  }
  if (typeof orchestrator === 'string') {
    throw new Error(
      `${clean(name)} is the orchestrator ${clean(orchestrator)}'s helper, which ${command} does not reach: ${command} takes n<n>, t<n>, r<n>, p<n> or a project's helper's name`,
    )
  }
  if (helps === null) {
    throw new Error(
      tells
        ? `no task, helper or orchestrator named ${name}: ${command} takes n<n>, t<n>, r<n>, p<n>, a helper's or an orchestrator's name`
        : `no task or helper named ${name}: ${command} takes n<n>, t<n>, r<n>, p<n> or a helper's name`,
    )
  }
  return { name, projectId: helps.id, at: 1 }
}

// The seat the Claude session `session` tells from (Teller in inbox.ts), which nod tell reaches: a
// project's session (p<n>), a project's helper, an orchestrator or its helper, by the latest of it.
// Null for a shell, a worker, a relay and a session nod does not know, which nod tell reaches by no
// name, and for one whose name reads as a task.
export function tellerSeat(todos: Todos, session: string | null): Teller | null {
  const mine = session === null ? null : todos.session(session)
  if (mine === null || mine.role === 'relay') return null
  const helps = todos.helps(mine.id)
  if (mine.role === 'project')
    return typeof helps === 'number' ? { key: `p${helps}`, tells: `p${helps}` } : null
  if (typeof helps === 'number') return { key: mine.name, tells: helperTells(mine.name, helps) }
  return namesTask(mine.name) ? null : { key: mine.name, tells: clean(quote(mine.name)) }
}

// Refuses `nod tell <orchestrator>`, or its helper, from a project's session or helper when another
// orchestrator is in charge of the project: the other side of checkTell, so a project's talk stays
// with one. A project with none tells any orchestrator, and any other session and a shell tell as
// they do.
export function checkTellNamed(todos: Todos, session: string | null, name: string): void {
  const mine = session === null ? null : todos.session(session)
  const projectId = mine === null ? null : todos.helps(mine.id)
  if (mine === null || typeof projectId !== 'number') return
  const owner = todos.orchestratorOf(projectId)
  const told = todos.latestNamed(name)
  const helps = told?.role === 'helper' ? todos.helps(told.id) : null
  const orchestrator = typeof helps === 'string' ? helps : name
  if (owner === null || owner === orchestrator) return
  const p = todos.project(projectId)
  const of = `p${p.id} ${clean(p.title)}`
  const as = mine.role === 'project' ? `${of}'s session` : `the helper ${clean(mine.name)} of ${of}`
  const whom =
    typeof helps === 'string'
      ? `the helper ${clean(name)} of the orchestrator ${clean(orchestrator)}`
      : `the orchestrator ${clean(name)}`
  const charge = clean(owner)
  throw new Error(
    `this session is ${as}, which is the orchestrator ${charge}'s: what is for ${whom} goes through ${charge}, or to the person`,
  )
}

// Refuses `nod tell p<n>`, or `nod tell <helper>` of the project, from an orchestrator session, or
// an orchestrator's helper, when another orchestrator is in charge of the project, so a project's
// talk stays with one. Any session of its name, and its helpers, are in charge. A project with none
// takes any orchestrator's, and any other session and a shell tell as they always did.
export function checkTell(todos: Todos, session: string | null, projectId: number): void {
  const mine = session === null ? null : todos.session(session)
  const helps = mine?.role === 'helper' ? todos.helps(mine.id) : null
  const as =
    mine?.role === 'orchestrator'
      ? { name: mine.name, is: `the orchestrator ${clean(mine.name)}` }
      : typeof helps === 'string' && mine !== null
        ? { name: helps, is: `the helper ${clean(mine.name)} of the orchestrator ${clean(helps)}` }
        : null
  const owner = todos.orchestratorOf(projectId)
  if (as === null || owner === null || owner === as.name) return
  const p = todos.project(projectId)
  const charge = clean(owner)
  throw new Error(
    `this session is ${as.is}, and p${p.id} ${clean(p.title)} is the orchestrator ${charge}'s: what is for its session goes through ${charge}, or in as a todo (nod in <what...> --project p${p.id})`,
  )
}

export async function todoCommand(todos: Todos, home: string, args: string[]): Promise<void> {
  const [sub, ...rest] = args
  if (sub === 'check') {
    checkTodos(todos, home, rest)
  } else if (sub === 'set') {
    await setTodo(todos, home, rest)
  } else if (sub === 'done' || sub === 'drop') {
    finishTodos(todos, sub, rest)
  } else if (sub !== undefined && /^t?\d+$/.test(sub) && rest.length === 0) {
    showTodo(todos, parseRef(sub, 't'))
  } else {
    listTodos(todos, args)
  }
}

function listTodos(todos: Todos, args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: 'string' },
      all: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const [which, ...extra] = positionals
  const list = LISTS.find((s) => s === which)
  if (extra.length > 0 || (which !== undefined && list === undefined)) throw new Error(TODO_USAGE)
  if (values.all && list !== undefined) {
    throw new Error(`--all lists every status; leave out ${list}`)
  }
  const statuses = values.all ? [...TODO_STATUSES] : list !== undefined ? [list] : OPEN
  const projectId = values.project === undefined ? null : todos.findProject(values.project).id
  // A decision holds up a worker, so it comes before the other next actions. JSON lists only
  // todos, each with all its fields and links, for a Claude session to read.
  if (statuses.includes('next') && !values.json) {
    for (const d of todos.decisions()) {
      if (projectId === null || d.todo?.projectId === projectId) console.log(decisionLine(todos, d))
    }
  }
  const shown = todos.list({
    statuses,
    projectId,
    hideSomedayProjects: !values.all && values.project === undefined,
    day: values.all ? null : localDay(new Date()),
  })
  for (const t of shown) {
    const links = values.json ? todos.links(t.id).map((l) => l.url) : []
    console.log(values.json ? JSON.stringify({ ...t, links }) : line(todos, t))
  }
}

// `nod todo check`: whether the lists can be trusted. With --nudge, a line for Claude Code's
// SessionStart hook: once a day, never in a nod worker, and nothing when all is well.
function checkTodos(todos: Todos, home: string, args: string[]): void {
  const { values } = parseArgs({
    args,
    options: { nudge: { type: 'boolean' }, json: { type: 'boolean' } },
  })
  const today = localDay(new Date())
  if (values.json) {
    console.log(JSON.stringify(todos.trust(today)))
    return
  }
  if (!values.nudge) {
    for (const l of trustLines(todos.trust(today))) console.log(l)
    return
  }
  if (process.env.NOD_TASK !== undefined) return
  const stamp = join(home, '.nudged')
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === today) return
  writeFileSync(stamp, today)
  const nudge = nudgeLine(todos.trust(today), today)
  if (nudge !== null) console.log(JSON.stringify({ systemMessage: `${nudge} → /gtd:today` }))
}

function trustLines(t: Trust): string[] {
  const listed = (refs: string[]) => (refs.length === 0 ? '' : `: ${refs.join(', ')}`)
  const todo = (x: Todo) => `t${x.id} ${oneLine(x.title, 40)}`
  const review =
    t.sinceReview === null ? 'none done yet' : `the last was ${t.sinceReview} day(s) ago`
  // A hundred of these would not read, so the oldest few and how many more.
  const more = t.noDue.length - NO_DUE_SHOWN
  return [
    `inbox    ${t.inbox}${t.oldestInbox === null ? '' : `, the oldest captured ${t.oldestInbox}`}`,
    `overdue  ${t.overdue.length}${listed(t.overdue.map(todo))}`,
    `today    ${t.today.length}${listed(t.today.map(todo))}`,
    `stuck    ${t.stuck.length} active project(s) with no next action${listed(t.stuck.map((p) => `p${p.id} ${p.title}`))}`,
    `waiting  ${t.stale.length} on a person or a watch, unchanged for ${STALE_DAYS}+ days${listed(t.stale.map((x) => `${todo(x.todo)} (${x.todo.waitingOn ?? 'watched'}, ${x.days} days)`))}`,
    `no due   ${t.noDue.length} next or waiting with no due date${listed(t.noDue.slice(0, NO_DUE_SHOWN).map(todo))}${more > 0 ? ` and ${more} more` : ''}`,
    ...t.untold.map(
      (u) =>
        `untold   p${u.project.id} ${u.project.title}: ${u.count} since ${u.since}, ${u.words} of them words (nod tell)`,
    ),
    `review   weekly: ${review}`,
  ]
}

async function setTodo(todos: Todos, home: string, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: 'string' },
      from: { type: 'string' },
      title: { type: 'string' },
      notes: { type: 'string' },
      'add-note': { type: 'string' },
      project: { type: 'string' },
      'waiting-on': { type: 'string' },
      link: { type: 'string', multiple: true },
      due: { type: 'string' },
      on: { type: 'string' },
      start: { type: 'string' },
      focus: { type: 'string' },
      repeat: { type: 'string' },
      watch: { type: 'string' },
    },
  })
  const [ref, ...extra] = positionals
  if (ref === undefined || extra.length > 0) throw new Error(TODO_USAGE)
  const status =
    values.status === undefined ? undefined : oneOf('todo status', values.status, TODO_STATUSES)
  const from = fromOf(values.from)
  const { project } = values
  const id = parseRef(ref, 't')
  const added = values['add-note']
  if (added !== undefined && values.notes !== undefined) {
    throw new Error('--notes replaces the notes and --add-note adds a line to them; give one')
  }
  const watch = cleared(values.watch)
  const edit = {
    status,
    title: values.title,
    waitingOn: cleared(values['waiting-on']),
    due: cleared(values.due),
    scheduled: cleared(values.on),
    start: cleared(values.start),
    focus: cleared(values.focus),
    repeat: repeatOf(values.repeat),
    watch,
    projectId:
      project === undefined ? undefined : project === '' ? null : todos.findProject(project).id,
  }
  // A new watch runs once, which can take a while, so only for an edit that holds.
  if (typeof watch === 'string') todos.check(id, edit, from)
  const tried = typeof watch === 'string' ? { watch, ...(await tryWatch(watch, home)) } : null
  // A line added below the notes, so recording why leaves what was there alone. Read after the
  // watch ran, so nothing written meanwhile is lost.
  const notes = added === undefined ? cleared(values.notes) : withLine(todos.get(id).notes, added)
  const todo = todos.set(id, { ...edit, notes }, actorFromEnv(), values.link ?? [], from)
  if (tried !== null) todos.recordCheck(id, tried.watch, tried.code, tried.output)
  console.log(line(todos, todo))
  // Said, not refused: the edit stands. Capturing (nod in) is not clarifying, so it says nothing.
  if (noDue(todo)) console.error(`t${todo.id} has no due date; every todo gets one: --due <day>`)
  // Its tasks go with the todo, and so does who hears of them (Todos.listener): say who no longer
  // can, as nod add does (unheardWork). The edit stands whatever goes wrong here.
  if (project !== undefined) {
    try {
      const going = todos.tasks(id).filter(({ task }) => UNFINISHED.includes(task.status))
      const ids = going.map(({ task }) => task.id)
      for (const said of unheardWork(todos.ledger, sessionFromEnv(), ids)) console.error(said)
    } catch (error) {
      console.error(`nod: could not check who hears this work: ${message(error)}`)
    }
  }
  if (tried === null) return
  console.log(`  ${checkText(todos.lastCheck(todo))}`)
  if (scheduleEnv(home) === null) console.log(`  ${SCHEDULE_OFF}`)
}

// When a watch last ran and how it ended, so the person sees it is alive and why it has not passed.
function checkText(check: WatchCheck | null): string {
  if (check === null) return checkedWhen(check)
  const said = check.output === '' ? '' : `: ${oneLine(check.output, 200)}`
  return `${checkedWhen(check)}, exit ${check.code}${said}`
}

const checkedWhen = (check: WatchCheck | null): string =>
  check === null ? 'not checked yet' : `checked ${localTime(new Date(check.at))}`

function finishTodos(todos: Todos, sub: 'done' | 'drop', args: string[]): void {
  const { values, positionals: refs } = parseArgs({
    args,
    allowPositionals: true,
    options: { from: { type: 'string' } },
  })
  if (refs.length === 0) {
    throw new Error(`name the todos: nod todo ${sub} t<n>...; finished todos list with --all`)
  }
  const ids = refs.map((r) => parseRef(r, 't'))
  const to = sub === 'done' ? 'done' : 'dropped'
  const finished = todos.finish(ids, to, actorFromEnv(), fromOf(values.from))
  for (const t of finished) console.log(line(todos, t))
}

// `--from <s>`: the status the todo was read in, which it must still be in for the change to go in.
const fromOf = (v: string | undefined): TodoStatus | undefined =>
  v === undefined ? undefined : oneOf('todo status', v, TODO_STATUSES)

function showTodo(todos: Todos, id: number): void {
  const t = todos.get(id)
  console.log(`t${t.id} ${t.status}: ${t.title}`)
  const where = tags(todos, t)
  if (where.length > 0) console.log(`  ${where.join(' · ')}`)
  console.log(`  from ${t.source}${t.sourceKey === null ? '' : ` ${t.sourceKey}`}`)
  if (t.watch !== null) console.log(`  watch ${t.watch}\n    ${checkText(todos.lastCheck(t))}`)
  for (const l of todos.links(id)) {
    console.log(`  link ${l.url}${l.title === null ? '' : ` (${l.title})`}`)
  }
  for (const { task, summary, links } of todos.tasks(id)) {
    const said = summary === null ? '' : `: ${oneLine(summary, 80)}`
    console.log(`  task n${task.id} ${task.status}${said}`)
    for (const url of links) console.log(`    link ${url}`)
  }
  if (t.notes !== null) console.log(`  notes\n${indent(t.notes, 4)}`)
  printChanges(todos.changes(id))
}

export function projectCommand(todos: Todos, args: string[]): void {
  const [sub, ...rest] = args
  if (sub === 'add') {
    addProject(todos, rest)
  } else if (sub === undefined || sub === 'ls' || sub === '--all') {
    listProjects(todos, sub === 'ls' ? rest : args)
  } else if (sub === 'set') {
    setProject(todos, rest)
  } else if (sub === 'done') {
    const [ref, ...extra] = rest
    if (ref === undefined || extra.length > 0) throw new Error(TODO_USAGE)
    const p = todos.findProject(ref)
    console.log(projectBrief(todos, todos.setProject(p.id, { status: 'done' }, actorFromEnv())))
  } else if (rest.length === 0) {
    showProject(todos, todos.findProject(sub))
  } else {
    throw new Error(TODO_USAGE)
  }
}

function addProject(todos: Todos, args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { outcome: { type: 'string' }, description: { type: 'string' } },
  })
  const title = positionals.join(' ').trim()
  if (title === '') throw new Error(TODO_USAGE)
  const outcome = cleared(values.outcome) ?? null
  const description = cleared(values.description) ?? null
  console.log(
    projectBrief(todos, todos.addProject({ title, outcome, description }, actorFromEnv())),
  )
}

function listProjects(todos: Todos, args: string[]): void {
  const { values } = parseArgs({ args, options: { all: { type: 'boolean' } } })
  for (const p of todos.projects(values.all ? [...PROJECT_STATUSES] : ['active'])) {
    const counts = `${p.next} next  ${p.waiting} waiting`
    const stuck = p.status === 'active' && p.next === 0 ? '  · no next action' : ''
    console.log(projectBrief(todos, p, `  ${counts}${stuck}`))
  }
}

function setProject(todos: Todos, args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      title: { type: 'string' },
      outcome: { type: 'string' },
      description: { type: 'string' },
      orchestrator: { type: 'string' },
      status: { type: 'string' },
    },
  })
  const [ref, ...extra] = positionals
  if (ref === undefined || extra.length > 0) throw new Error(TODO_USAGE)
  const status =
    values.status === undefined
      ? undefined
      : oneOf('project status', values.status, PROJECT_STATUSES)
  const p = todos.findProject(ref)
  const edit = {
    title: values.title,
    outcome: cleared(values.outcome),
    description: cleared(values.description),
    orchestrator: cleared(values.orchestrator),
    status,
  }
  console.log(projectBrief(todos, todos.setProject(p.id, edit, actorFromEnv())))
}

function showProject(todos: Todos, p: Project): void {
  console.log(projectLine(p))
  const orchestrator = todos.orchestratorOf(p.id)
  if (orchestrator !== null) {
    console.log(`  orchestrator ${clean(orchestrator)}`)
    for (const h of todos.helpers(orchestrator)) console.log(indent(helperText(h), 4))
  }
  if (p.description !== null) {
    const lines = p.description.split('\n').map(clean).join('\n')
    console.log(`  description\n${indent(lines, 4)}`)
  }
  const own = todos.latestSession(p.id)
  if (own !== null) console.log(`  session ${sessionState(own)}`)
  for (const h of todos.helpers(p.id)) console.log(indent(helperText(h)))
  const open = { statuses: OPEN, projectId: p.id, hideSomedayProjects: false, day: null }
  for (const t of todos.list(open)) console.log(`  ${line(todos, t)}`)
  printChanges(todos.projectChanges(p.id))
}

// A helper as nod project shows it, a project's or its orchestrator's: its name, on while a Claude
// Code runs it, busy or idle, and off otherwise (sessionState), its unfinished tasks, then what it
// is for, or that nothing is said.
export function helperText(h: ProjectHelper): string {
  const tasks = `${h.unfinished} unfinished task${h.unfinished === 1 ? '' : 's'}`
  const head = `helper ${clean(h.session.name)} ${sessionState(h.session)} · ${tasks}`
  if (h.description === null) return `${head} · no description`
  return `${head}\n${indent(h.description.split('\n').map(clean).join('\n'))}`
}

// `nod session set <name> --description <text>`: what the helper of that name is for from now on;
// an empty one clears it. It prints the helper as nod project shows it, then when its Claude hears
// it: nod open gives it, and nod pushes nothing into a session already running. Whether a resumed
// conversation hears it before it compacts is unmeasured (docs/design.md).
export function describeHelper(todos: Todos, name: string, description: string | null): string {
  const latest = todos.latestNamed(name)
  const helps = latest?.role === 'helper' ? todos.helps(latest.id) : null
  if (helps === null) throw new Error(`no helper is named ${name}; ${DESCRIBES}`)
  todos.describeHelper(helps, name, description)
  const shown = todos.helpers(helps).find((h) => h.session.name === name)
  const what = todos.helperDescription(helps, name) === null ? 'no description' : 'this'
  const heard = `nod open ${helperOpens(name, helps)} gives its Claude ${what} from its next open on (a resumed conversation may keep what it first heard until it compacts; --new opens one that has it); a session of it running now goes on with what it was told`
  return shown === undefined ? heard : `${helperText(shown)}\n${heard}`
}
// Why --description is refused but for a helper.
export const DESCRIBES =
  "only a helper has a description: nod open <name> --role helper --project <project> --description <text>, or --orchestrator <name> for an orchestrator's"

// `nod today [<day>] [--days <n>]`: what each day holds for certain, then what was picked for it.
// Days after the first show only when they hold something.
export async function todayCommand(todos: Todos, home: string, args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { days: { type: 'string' } },
  })
  const [which, ...extra] = positionals
  if (extra.length > 0) throw new Error(TODO_USAGE)
  const count = values.days === undefined ? 1 : Number(values.days)
  if (!Number.isInteger(count) || count < 1 || count > MAX_DAYS) {
    throw new Error(`--days takes a number from 1 to ${MAX_DAYS}`)
  }
  const today = localDay(new Date())
  const first = which === undefined ? today : parseWhen(which, today, false)
  const read = await readEvents(home, first, count).then(
    (events) => ({ events }),
    (error: unknown) => ({ error: message(error) }),
  )
  // A calendar that could not be read says so, since no events would read as a free day.
  const unread =
    'error' in read
      ? `events: could not read the calendar, so none are shown: ${oneLine(read.error, 200)}`
      : read.events === null
        ? `events: no calendar; on macOS, build one with sh ${calendarBuild}`
        : null
  const calendar = 'error' in read || read.events === null ? [] : read.events
  const now = new Date()
  const trusted = first === today ? todos.trust(today) : null
  // A weekly review overdue goes above all, as the lists drift without one.
  if (trusted !== null && reviewDue(trusted)) {
    console.log(`weekly review: the last was ${trusted.sinceReview} days ago`)
  }
  for (let i = 0; i < count; i += 1) {
    const day = addDays(first, i)
    // An event that began before the first day is still going on it.
    const events = calendar.filter(
      (e) => dayOf(e.start) === day || (i === 0 && dayOf(e.start) < day),
    )
    // Overdue is as of the first day; on later days those todos are already listed. The waiting
    // todos due by the day show apart from the next actions: someone else holds them.
    const { overdue, scheduled, due, focus } = todos.day(day)
    const late = i === 0 ? overdue : []
    const waits = (t: Todo): boolean => t.status === 'waiting'
    const groups = Object.entries({
      overdue: late.filter((t) => !waits(t)),
      scheduled,
      due: due.filter((t) => !waits(t)),
      'due, waiting': [...late, ...due].filter(waits),
      focus,
    }).filter(([, ts]) => ts.length > 0)
    if (i > 0 && events.length === 0 && groups.length === 0) continue
    const weekday = new Date(`${day}T12:00`).toLocaleDateString('en-US', { weekday: 'short' })
    console.log(`${day} ${weekday}`)
    if (i === 0 && unread !== null) {
      console.log(unread)
    } else if (events.length > 0) {
      console.log('events')
      for (const e of events) console.log(`  ${eventLine(e)}`)
    } else if (count === 1) {
      console.log('events: none')
    }
    if (groups.length === 0 && count === 1) console.log('todos: none for the day')
    for (const [name, ts] of groups) {
      console.log(name)
      for (const t of ts) console.log(`  ${line(todos, t)}`)
    }
    if (i === 0 && trusted !== null) for (const l of await waitingWork(todos, now)) console.log(l)
  }
}

// What waits on a session now, as the tick tells of it (nudge.ts): the succeeded tasks whose result
// went nowhere, by how (unsentKind), each once UNSENT_FIRST_MS has passed since it succeeded, and
// the messages the outbox held unsent, each once it waited OUTBOX_FIRST_MS.
export async function waitingWork(todos: Todos, now: Date): Promise<string[]> {
  const unsent = await unsentTasks(
    todos.ledger,
    (t) => t.finishedAt !== null && waitedLong(t.finishedAt, now, UNSENT_FIRST_MS),
  )
  const items = new Outbox(todos.ledger)
    .list(['added'])
    .filter((i) => waitedLong(i.createdAt, now, OUTBOX_FIRST_MS))
  const projectOf = (t: Task): string => {
    const id = todos.projectOf(t)
    return id === null ? '' : ` · p${id} ${todos.project(id).title}`
  }
  const heads: Record<Unsent, string> = {
    unpushed: 'unsent: not pushed',
    unlinked: 'unsent: pushed, no link',
    untold: 'unsent: report not told',
  }
  const tasks = UNSENT.flatMap((kind) => {
    const of = unsent.filter((u) => u.kind === kind)
    if (of.length === 0) return []
    return [
      heads[kind],
      ...of.map(({ task: t, pushed }) => {
        const on = pushed.length === 0 ? '' : ` · on ${pushed.join(', ')}`
        return `  n${String(t.id).padEnd(4)} ${oneLine(t.brief, 80)}  · succeeded ${localTime(new Date(t.finishedAt ?? ''))}${projectOf(t)}${on}`
      }),
    ]
  })
  return [
    ...tasks,
    ...(items.length === 0 ? [] : ['outbox, not sent']),
    ...items.map(
      (i) =>
        `  o${String(i.id).padEnd(4)} ${clean(oneLine(i.purpose, 80))}  · ${clean(oneLine(i.place, 60))} · ${forWhom(i)} · ${age(i.createdAt, now)}`,
    ),
  ]
}

function eventLine(e: CalendarEvent): string {
  const when = e.allDay ? 'all day' : `${e.start.slice(11, 16)}-${e.end.slice(11, 16)}`
  const rest = [e.calendar, e.location ?? null, e.myStatus === 'pending' ? 'not answered' : null]
  return `${when.padEnd(11)} ${oneLine(e.title, 60)}  · ${rest.filter((x) => x !== null).join(' · ')}`
}

// `--repeat ''` stops it repeating.
function repeatOf(v: string | undefined): Repeat | null | undefined {
  if (v === undefined) return undefined
  if (v === '') return null
  const repeat = REPEATS.find((r) => r === v)
  if (repeat === undefined) throw new Error(`--repeat is one of ${REPEATS.join(', ')}`)
  return repeat
}

function line(todos: Todos, t: Todo): string {
  const rest = tags(todos, t)
  const after = rest.length > 0 ? `  · ${rest.join(' · ')}` : ''
  return `t${String(t.id).padEnd(4)} ${t.status.padEnd(9)} ${oneLine(t.title, 80)}${after}`
}

// `d12 decide`, the decision `nod d12 <answer>` answers.
function decisionLine(todos: Todos, { decision, task, todo }: TodoDecision): string {
  const project = todo === null || todo.projectId === null ? null : todos.project(todo.projectId)
  const rest = [
    decision.reason,
    `task n${task.id}`,
    project === null ? null : `p${project.id} ${project.title}`,
    `since ${localTime(new Date(decision.createdAt))}`,
  ].filter((x) => x !== null)
  const title = oneLine(todo?.title ?? task.brief, 80)
  return `d${String(decision.id).padEnd(4)} ${'decide'.padEnd(9)} ${title}  · ${rest.join(' · ')}`
}

function tags(todos: Todos, t: Todo): string[] {
  const project = t.projectId === null ? null : todos.project(t.projectId)
  const finished = t.status === 'done' || t.status === 'dropped'
  const on = t.status === 'waiting' ? todos.waitingFor(t) : null
  return [
    project === null ? null : `p${project.id} ${project.title}`,
    on === null ? null : `waiting on ${on}`,
    t.watch === null ? null : `watched, ${checkedWhen(todos.lastCheck(t))}`,
    t.scheduled === null ? null : `scheduled ${t.scheduled}`,
    t.due === null ? null : `due ${t.due}`,
    t.start === null ? null : `starts ${t.start}`,
    t.repeat === null ? null : `repeats ${t.repeat}`,
    t.focus === null ? null : `focus ${t.focus}`,
    t.status === 'inbox' || t.status === 'waiting'
      ? `since ${localTime(new Date(t.statusAt))}`
      : null,
    finished ? `on ${localTime(new Date(t.statusAt))}` : null,
  ].filter((x) => x !== null)
}

const projectLine = (p: Project): string => {
  const outcome = p.outcome === null ? '' : ` — ${oneLine(p.outcome, 60)}`
  return `p${String(p.id).padEnd(4)} ${p.status.padEnd(8)} ${p.title}${outcome}`
}

// A project as a list shows it: `after` and its orchestrator on its line, and its description cut
// on the next, as a session picks a project by it and nod project <project> has the rest.
const projectBrief = (todos: Todos, p: Project, after = ''): string => {
  const orchestrator = todos.orchestratorOf(p.id)
  const charge = orchestrator === null ? '' : `  · orchestrator ${clean(orchestrator)}`
  const head = `${projectLine(p)}${after}${charge}`
  if (p.description === null) return head
  return `${head}\n      ${cutLine(p.description, DESCRIPTION_CUT)}`
}

function printChanges(changes: Change[]): void {
  console.log('  changes')
  for (const c of changes) {
    console.log(`    ${localTime(new Date(c.at))}  ${c.actor}  ${changeText(c)}`)
  }
}
