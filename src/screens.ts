import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { transcriptPath } from './account'
import { message } from './proc'
import { type Session, takesMessages } from './todos'
import { lastTurnOver } from './transcript'

// The sessions nod open opens (a project's, a helper's) run in a terminal of the person's, which
// nod does not keep as it keeps its workers' (tmux.ts). nod tells whether one runs and whether its
// turn is over (sessionState), and reads what its terminal shows (nod peek p<n>) by a screen plugin:
// a terminal program's variable that names the pane it runs a process in (`env`, the value going
// into `{}` in the command's words), any others its command needs to reach the program (`pass`,
// given to the command as they were: tmux's server socket in TMUX, say), and the command that
// prints what that pane shows now. The person lists theirs in <home>/screens.json; tmux, which nod
// runs already, comes before them unless they list one of its name. The first whose variable the
// session's SessionStart hook has is where it shows (screenOf), so tmux, run in another terminal's
// pane, is the inner one. It only reads: nothing here types into a terminal.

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

export const screensPath = (home: string): string => join(home, 'screens.json')

// The plugins in the order they are looked for. A file that cannot be read throws, with its path.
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
  return names.includes(TMUX_SCREEN.name) ? listed : [TMUX_SCREEN, ...listed]
}

// Where a session shows, as its SessionStart hook found it: the plugin, its variable's value and
// what it passes on; or, when none of the plugins' variables was set, those looked for. A session
// with none recorded (null) opened before nod recorded screens, or without nod open's hooks.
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
// that fails (its exit code and stderr), or one that does not end in `timeoutMs`, which is killed.
export function readScreen(
  plugins: ScreenPlugin[],
  at: Extract<Screen, { plugin: string }>,
  timeoutMs = SCREEN_TIMEOUT_MS,
): string {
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
  let run: ReturnType<typeof Bun.spawnSync>
  try {
    run = Bun.spawnSync(argv, {
      env,
      stdin: 'ignore',
      timeout: timeoutMs,
      // Not the default SIGTERM, which a command may ignore and so run on past the limit.
      // ponytail: only the command itself; what it started (sh -c's children) may run on. A process
      // group of its own (runGroup in proc.ts) would end them, but is not synchronous.
      killSignal: 'SIGKILL',
    })
  } catch (error) {
    throw new Error(`${shown} could not start: ${message(error)}`)
  }
  if (run.exitedDueToTimeout) throw new Error(`${shown} did not end in ${timeoutMs} ms`)
  if (run.exitCode !== 0) {
    const why = run.stderr?.toString().trim() || 'nothing on stderr'
    throw new Error(`${shown} exited ${run.exitCode ?? run.signalCode}: ${why}`)
  }
  return run.stdout?.toString() ?? ''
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

// How a session nod open opened stands, as nod project shows it: off; on, and busy in a turn or idle
// at its prompt, by its transcript in the Claude account `config` (nod open's), or on alone when
// that has none of it or says nothing of a turn; then the screen plugin nod peek reads it by.
export function sessionState(
  session: Session | null,
  config = process.env.CLAUDE_CONFIG_DIR || null,
): string {
  if (!running(session)) return 'off'
  let over: boolean | null = null
  try {
    const path = transcriptPath(config, session.sessionKey)
    over = path === null ? null : lastTurnOver(path)
  } catch (error) {
    console.error(
      `nod: could not read the transcript of session ${session.sessionKey}: ${message(error)}`,
    )
  }
  const turn = over === null ? 'on' : over ? 'on, idle' : 'on, busy'
  const screen = screenIn(session)
  return screen !== null && 'plugin' in screen ? `${turn} · screen ${screen.plugin}` : turn
}

// What the session's row holds of its screen; null for none, or one nod cannot read.
function screenIn(session: Session): Screen | null {
  try {
    return parseScreen(session.screen)
  } catch {
    return null
  }
}

// `nod peek p<n>` and `nod peek <helper>`: what the terminal of `session`, the latest of what
// `ref` names, shows now, by the plugin its SessionStart hook found. `opens` is what nod open
// opens it by. Throws why it cannot: there is no such session, no Claude Code runs it, the plugins'
// file cannot be read, nod recorded no screen of it, none of the plugins' variables was set where
// it opened, or the plugin's command failed.
export function peekSession(
  home: string,
  session: Session | null,
  ref: string,
  opens: string,
): string {
  if (session === null) throw new Error(`${ref} has no session: nod open ${opens} opens one`)
  if (!running(session)) {
    throw new Error(`no Claude Code runs ${ref}'s session now; nod open ${opens} opens it`)
  }
  // First, as a file that could not be read when the session opened left only tmux looked for.
  const plugins = screenPlugins(home)
  const again = `/exit it and nod open ${opens} in its terminal again`
  const screen = parseScreen(session.screen)
  if (screen === null) {
    throw new Error(
      `nod recorded no screen of ${ref}'s session: it opened before nod recorded screens, or nod knows where it takes messages from no hook that says where it shows (claude --resume, nod session claim); ${again} records where it shows`,
    )
  }
  if ('looked' in screen) {
    throw new Error(
      `none of the variables the screen plugins looked for as ${ref}'s session opened (${screen.looked.join(', ')}) was set there: add the plugin of that terminal to ${screensPath(home)} if it is not there (README), then ${again}`,
    )
  }
  try {
    return readScreen(plugins, screen)
  } catch (error) {
    throw new Error(`could not read the screen of ${ref}'s session: ${message(error)}`)
  }
}
