import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { transcriptPath } from './account'
import { message, runGroup } from './proc'
import { noHelper, type Session, type Todos, takesMessages } from './todos'
import { lastTurnOver } from './transcript'
import { clean, helperOpens } from './view'

// The sessions nod open opens (a project's, a helper's) run in a terminal of the person's, which
// nod does not keep as it keeps its workers' (tmux.ts). nod tells whether one runs and whether its
// turn is over (sessionState), and reads what its terminal shows (nod peek p<n>) by a screen plugin:
// a terminal program's variable that names the pane it runs a process in (`env`, the value going
// into `{}` in the command's words), any others its command needs to reach the program (`pass`,
// given to the command as they were: tmux's server socket in TMUX, say), and the command that
// prints what that pane shows now. nod comes with those of tmux, Orca, WezTerm and kitty
// (DEFAULT_SCREENS); the person adds others in <home>/screens.json, which come after tmux, and one
// of a default's name stands in for it, in its place. The first whose variable the session's
// SessionStart hook, or a nod command run in it, has is where it shows (screenOf), so tmux, run in
// another terminal's pane, is the inner one, and so is a terminal of the file's: it may be another
// multiplexer. It only reads: nothing here types into a terminal.

const SCREEN_TIMEOUT_MS = 5000
const Variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name')
const Plugin = z
  .object({
    name: z.string().min(1),
    env: Variable,
    pass: z.array(Variable).optional(),
    command: z.array(z.string()).min(1),
  })
  .strict()
export type ScreenPlugin = z.infer<typeof Plugin>

// tmux takes the server from TMUX when no -L or -S says one, so the pane is the session's server's
// though nod peek runs under another (a worker's, in nod's own).
export const TMUX_SCREEN: ScreenPlugin = {
  name: 'tmux',
  env: 'TMUX_PANE',
  pass: ['TMUX'],
  command: ['tmux', 'capture-pane', '-p', '-t', '{}'],
}

// tmux first, as said above. Orca's command was measured reading a session's screen (README);
// WezTerm's and kitty's are their documentation's, as neither ran here. wezterm cli goes to the
// instance WEZTERM_UNIX_SOCKET names, when set, before it looks for a running one, so a pane
// number is the session's instance's as TMUX makes it the session's tmux server's.
export const DEFAULT_SCREENS: ScreenPlugin[] = [
  TMUX_SCREEN,
  {
    name: 'orca',
    env: 'ORCA_TERMINAL_HANDLE',
    command: ['orca', 'terminal', 'read', '--terminal', '{}', '--screen'],
  },
  {
    name: 'wezterm',
    env: 'WEZTERM_PANE',
    pass: ['WEZTERM_UNIX_SOCKET'],
    command: ['wezterm', 'cli', 'get-text', '--pane-id', '{}'],
  },
  {
    name: 'kitty',
    env: 'KITTY_WINDOW_ID',
    pass: ['KITTY_LISTEN_ON'],
    command: ['kitty', '@', 'get-text', '--match', 'id:{}'],
  },
]

export const screensPath = (home: string): string => join(home, 'screens.json')

// The plugins in the order they are looked for: tmux, the file's others in its order, then the
// other defaults; each default as the file has it if it names it. A file that cannot be read
// throws, with its path.
export function screenPlugins(home: string): ScreenPlugin[] {
  const path = screensPath(home)
  let listed: ScreenPlugin[] = []
  try {
    if (existsSync(path)) listed = z.array(Plugin).parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    throw new Error(`${path}: ${message(error)}`)
  }
  const names = listed.map((p) => p.name)
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice !== undefined) throw new Error(`${path} names the screen plugin ${twice} twice`)
  const defaults = DEFAULT_SCREENS.map((d) => listed.find((p) => p.name === d.name) ?? d)
  const others = listed.filter((p) => !defaults.includes(p))
  return [...defaults.slice(0, 1), ...others, ...defaults.slice(1)]
}

// Where a session shows, as its SessionStart hook or a nod command run in it found it: the plugin,
// its variable's value and what it passes on; or, when none of the plugins' variables was set where
// its hook ran, those looked for. A session with none recorded (null) opened before nod recorded
// screens and ran no nod command since, or without nod open's hooks where its nod commands found
// none (onCommand).
const Recorded = z.union([
  z.object({ plugin: z.string(), value: z.string(), env: z.record(z.string(), z.string()) }),
  z.object({ looked: z.array(z.string()) }),
])
export type Screen = z.infer<typeof Recorded>
export const parseScreen = (json: string | null): Screen | null =>
  json === null ? null : Recorded.parse(JSON.parse(json))

// Where a process with the environment `env` shows: the first plugin whose variable it has.
export function screenOf(plugins: ScreenPlugin[], env: Record<string, string | undefined>): Screen {
  const found = plugins.find((p) => env[p.env])
  if (found === undefined) return { looked: plugins.map((p) => p.env) }
  const passed = (found.pass ?? []).flatMap((key) => {
    const value = env[key]
    return value ? [[key, value]] : []
  })
  return { plugin: found.name, value: env[found.env] ?? '', env: Object.fromEntries(passed) }
}

// What the pane `at` shows now, by the plugin of its name among `plugins`: its command, with the
// value put in place of each `{}` inside its words, run with no shell, so the value stays one word
// whatever it holds. Throws why it could not: no such plugin now, a command that cannot start, one
// that fails (its exit code and stderr), or one that does not end in `timeoutMs`, which is killed
// with what it started. Not synchronous, so the web page's server answers other requests meanwhile.
export async function readScreen(
  plugins: ScreenPlugin[],
  at: Extract<Screen, { plugin: string }>,
  timeoutMs = SCREEN_TIMEOUT_MS,
): Promise<string> {
  const plugin = plugins.find((p) => p.name === at.plugin)
  if (plugin === undefined) {
    const names = plugins.map((p) => p.name).join(', ')
    throw new Error(`the screen plugin ${at.plugin} it opened with is not set now (only ${names})`)
  }
  // A function, so a `$&` or `$$` in the value is no replacement pattern.
  const argv = plugin.command.map((word) => word.replaceAll('{}', () => at.value))
  const shown = `the screen plugin ${plugin.name}'s command ${JSON.stringify(argv)}`
  // What it passes on is the session's alone: one the session had not stays unset, as this
  // process's own (another tmux server's TMUX, say) would reach another terminal. Only those: the
  // row gives nothing else (PATH, say) to the command.
  const env = { ...process.env }
  for (const key of plugin.pass ?? []) {
    delete env[key]
    if (at.env[key] !== undefined) env[key] = at.env[key]
  }
  let run: Awaited<ReturnType<typeof runGroup>>
  try {
    // In a process group of its own, which the limit ends with SIGKILL: a command that ignores
    // SIGTERM, and what it started (sh -c's children), end too; and so does nod's exit, the web
    // page's server stopping.
    run = await runGroup(argv, { env, timeoutMs, killOnExit: true })
  } catch (error) {
    throw new Error(`${shown} could not start: ${message(error)}`)
  }
  if (run.timedOut) throw new Error(`${shown} did not end in ${timeoutMs} ms`)
  if (run.code !== 0) {
    const why = run.stderr.trim() || 'nothing on stderr'
    throw new Error(`${shown} exited ${run.code}: ${why}`)
  }
  return run.stdout
}

// The pid of the Claude Code whose socket it is, which Claude Code names after it (<pid>.sock in
// /tmp/cc-socks, 2.1.310 to 2.1.332, docs/design.md); null for a name that holds none.
const socketPid = (socket: string): number | null => {
  const pid = /^(\d+)\.sock$/.exec(basename(socket))?.[1]
  return pid === undefined ? null : Number(pid)
}

// Whether a Claude Code runs the session: it said where it takes messages, that socket is there
// (takesMessages), and the process it is named after has not ended, as one that crashed leaves its
// socket behind. A process of another user, or one a sandbox keeps nod from signalling, says EPERM,
// and runs; one there is not says ESRCH, in a sandbox too (macOS, measured). A socket whose name
// holds no pid counts while it is there.
// ponytail: a pid the OS gave another process since reads as running; Claude Code's record of its
// process (<config>/sessions/<pid>.json) would tell, but it is not documented.
export function running(session: Session | null): session is Session {
  if (!takesMessages(session)) return false
  const pid = socketPid(session.socket ?? '')
  if (pid === null) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: unknown }).code !== 'ESRCH'
  }
}

// How a session nod open opened stands: off; on, and busy in a turn or idle at its prompt, by its
// transcript in the Claude account `config` (nod open's), or on alone when that has none of it or
// says nothing of a turn; and, while on, the screen plugin nod peek reads it by (null for none).
export type SessionStand = { turn: 'off' | 'on' | 'on, busy' | 'on, idle'; screen: string | null }

export function sessionStand(
  session: Session | null,
  config = process.env.CLAUDE_CONFIG_DIR || null,
): SessionStand {
  if (!running(session)) return { turn: 'off', screen: null }
  let over: boolean | null = null
  try {
    const path = transcriptPath(config, session.sessionKey, session.cwd)
    over = path === null ? null : lastTurnOver(path)
  } catch (error) {
    console.error(
      `nod: could not read the transcript of session ${session.sessionKey}: ${message(error)}`,
    )
  }
  const screen = screenIn(session)
  return {
    turn: over === null ? 'on' : over ? 'on, idle' : 'on, busy',
    screen: screen !== null && 'plugin' in screen ? screen.plugin : null,
  }
}

// sessionStand as nod project shows it: `on, idle · screen tmux`.
export function sessionState(
  session: Session | null,
  config = process.env.CLAUDE_CONFIG_DIR || null,
): string {
  const { turn, screen } = sessionStand(session, config)
  return screen === null ? turn : `${turn} · screen ${screen}`
}

// What the session's row holds of its screen; null for none, or one nod cannot read.
function screenIn(session: Session): Screen | null {
  try {
    return parseScreen(session.screen)
  } catch {
    return null
  }
}

// `nod peek p<n>` and `nod peek <helper>`, and the web page's Projects: what the terminal of the
// project's latest session, or of its helper of that name, shows now, by the plugin its
// SessionStart hook or a nod command run in it found. Throws why it cannot: there is no such
// project or session, no Claude Code runs it, the plugins' file cannot be read, nod recorded no
// screen of it, none of the plugins' variables was set where it opened, or the plugin's command
// failed.
export async function peekSession(
  home: string,
  todos: Todos,
  projectId: number,
  helper: string | null,
): Promise<string> {
  todos.project(projectId)
  const session =
    helper === null ? todos.latestSession(projectId) : todos.helperNamed(helper, projectId)
  if (helper !== null && session === null) throw noHelper(projectId, helper)
  const ref = helper === null ? `p${projectId}` : clean(helper)
  // What nod open opens it by.
  const opens = helper === null ? ref : helperOpens(helper, projectId)
  if (session === null) throw new Error(`${ref} has no session: nod open ${opens} opens one`)
  if (session.socket === null) {
    // One whose hook ran before Claude Code had a socket runs, unknown to nod, until it says one.
    throw new Error(
      `nod knows of no Claude Code running ${ref}'s session: nod open ${opens} opens it, or any nod command run in it says where it takes messages if it runs`,
    )
  }
  if (!running(session)) {
    throw new Error(`no Claude Code runs ${ref}'s session now; nod open ${opens} opens it`)
  }
  // First, as a file that could not be read when the session opened left only the defaults looked
  // for.
  const plugins = screenPlugins(home)
  const again = `any nod command run in it records where it shows, as /exit and nod open ${opens} in its terminal again do`
  const screen = parseScreen(session.screen)
  if (screen === null) {
    throw new Error(
      `nod recorded no screen of ${ref}'s session: it opened before nod recorded screens, or with no hook that says where it shows (claude --resume, nod session claim) and no nod command run in it since found a screen plugin's variable; ${again} (add the plugin of its terminal to ${screensPath(home)} if it is not there, README)`,
    )
  }
  if ('looked' in screen) {
    throw new Error(
      `none of the variables the screen plugins looked for as ${ref}'s session opened (${screen.looked.join(', ')}) was set there: add the plugin of that terminal to ${screensPath(home)} if it is not there (README); then ${again}`,
    )
  }
  try {
    return await readScreen(plugins, screen)
  } catch (error) {
    throw new Error(`could not read the screen of ${ref}'s session: ${message(error)}`)
  }
}
