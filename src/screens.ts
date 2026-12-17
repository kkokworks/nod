import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { transcriptPath } from './account'
import { dialogOn } from './dialog'
import { message, runGroup } from './proc'
import { knownDialog, promptOn } from './sending'
import { pasted, quote } from './tmux'
import { noHelper, type Session, type Todos, takesMessages } from './todos'
import { lastTurnOver } from './transcript'
import { clean, helperOpens } from './view'

// The sessions nod open opens (a project's, a helper's) run in a terminal of the person's, which
// nod does not keep as it keeps its workers' (tmux.ts). nod tells whether one runs and whether its
// turn is over (sessionState), reads what its terminal shows (nod peek p<n>), and types what the
// person writes on the web page into it (sendSession), by a screen plugin: a terminal program's
// variable that names the pane it runs a process in (`env`, the value going into `{}` in the
// commands' words), any others its commands need to reach the program (`pass`, given to them as
// they were: tmux's server socket in TMUX, say), the command that prints what that pane shows now,
// and the commands that type a text into it and press Enter (`send`, the text going into `{text}`
// and to their stdin), and the command that splits that pane and runs a shell line in the new one
// (`split`, the line going into `{command}`: nod open opens an orchestrator's helpers so,
// openHelpersBeside). nod comes with those of tmux, Orca, WezTerm and kitty (DEFAULT_SCREENS); the
// person adds others in <home>/screens.json, which come after tmux, and one of a default's name
// stands in for it, in its place. The first whose variable the session's SessionStart hook, or a
// nod command run in it, has is where it shows (screenOf), so tmux, run in another terminal's pane,
// is the inner one, and so is a terminal of the file's: it may be another multiplexer.

const SCREEN_TIMEOUT_MS = 5000
const Variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name')
const Command = z.array(z.string()).min(1)
const Plugin = z
  .object({
    name: z.string().min(1),
    env: Variable,
    pass: z.array(Variable).optional(),
    command: Command,
    // None (`[]`) keeps a default's terminal from being typed into.
    send: z.array(Command).optional(),
    // None (`[]`) keeps a default's pane from being split.
    split: z.array(z.string()).optional(),
  })
  .strict()
export type ScreenPlugin = z.infer<typeof Plugin>

// tmux takes the server from TMUX when no -L or -S says one, so the pane is the session's server's
// though nod peek runs under another (a worker's, in nod's own). The text goes by stdin into a
// buffer of the pane's name, not as a word: tmux takes a word that ends in `;` as the end of a
// command, and drops that `;` (3.6a, measured). Pasted as a bracketed paste where the program asked
// for one, with its newlines as they are (-r), as nod's workers get theirs (tmux.ts), then Enter.
// The pane first (list-panes fails for one there is not, as display-message does not): a paste to one
// that is gone fails after the buffer is loaded, and leaves the text in the person's server.
// ponytail: a pane gone between the check and the paste still leaves it.
// A split puts the new pane on the right (-h) and leaves the person in theirs (-d), and runs the line
// with sh -c: several words run as they are, where one would go to the person's default-shell, which
// may read the line otherwise (fish) (tmux(1), 3.0 and later).
export const TMUX_SCREEN: ScreenPlugin = {
  name: 'tmux',
  env: 'TMUX_PANE',
  pass: ['TMUX'],
  command: ['tmux', 'capture-pane', '-p', '-t', '{}'],
  send: [
    ['tmux', 'list-panes', '-t', '{}', '-F', ''],
    ['tmux', 'load-buffer', '-b', 'nod-send-{}', '-'],
    ['tmux', 'paste-buffer', '-p', '-r', '-d', '-b', 'nod-send-{}', '-t', '{}'],
    ['tmux', 'send-keys', '-t', '{}', 'Enter'],
  ],
  split: ['tmux', 'split-window', '-d', '-h', '-t', '{}', 'sh', '-c', '{command}'],
}

// tmux first, as said above. Orca's read was measured reading a session's screen (README); its
// send is its help's: with --enter it pastes into an agent it knows (Claude Code) as a bracketed
// paste, with the escapes in it made inert, and `--text=` takes a text that starts with `--`, which
// `--text <text>` would read as an option (its argument parser). WezTerm's and kitty's are their
// documentation's, as neither ran here: each reads the text from stdin (kitty reads escapes such as
// \e in a word, wezterm's options a word that starts with -), pastes it as a bracketed paste where
// the program asked for one, then sends a carriage return. wezterm cli goes to the instance
// WEZTERM_UNIX_SOCKET names, when set, before it looks for a running one, so a pane number is the
// session's instance's as TMUX makes it the session's tmux server's. Their splits put the new pane on
// the right too: Orca's (its guide, orca skills get orca-cli, and its code: the line goes to the new
// pane's shell once that is ready, so the person's shell reads it) left to right, WezTerm's and
// kitty's (their documentation) with sh -c, as both run a program, not a line; kitty's in the tab of
// the session's window, next to it, the person kept there.
export const DEFAULT_SCREENS: ScreenPlugin[] = [
  TMUX_SCREEN,
  {
    name: 'orca',
    env: 'ORCA_TERMINAL_HANDLE',
    command: ['orca', 'terminal', 'read', '--terminal', '{}', '--screen'],
    send: [['orca', 'terminal', 'send', '--terminal', '{}', '--text={text}', '--enter']],
    split: [
      'orca',
      'terminal',
      'split',
      '--terminal',
      '{}',
      '--direction',
      'vertical',
      '--command={command}',
    ],
  },
  {
    name: 'wezterm',
    env: 'WEZTERM_PANE',
    pass: ['WEZTERM_UNIX_SOCKET'],
    command: ['wezterm', 'cli', 'get-text', '--pane-id', '{}'],
    send: [
      ['wezterm', 'cli', 'send-text', '--pane-id', '{}'],
      ['wezterm', 'cli', 'send-text', '--pane-id', '{}', '--no-paste', '\r'],
    ],
    split: [
      'wezterm',
      'cli',
      'split-pane',
      '--pane-id',
      '{}',
      '--right',
      '--',
      'sh',
      '-c',
      '{command}',
    ],
  },
  {
    name: 'kitty',
    env: 'KITTY_WINDOW_ID',
    pass: ['KITTY_LISTEN_ON'],
    command: ['kitty', '@', 'get-text', '--match', 'id:{}'],
    send: [
      ['kitty', '@', 'send-text', '--match', 'id:{}', '--stdin', '--bracketed-paste=auto'],
      ['kitty', '@', 'send-text', '--match', 'id:{}', '\\r'],
    ],
    split: [
      'kitty',
      '@',
      'launch',
      '--match',
      'window_id:{}',
      '--next-to',
      'id:{}',
      '--location',
      'vsplit',
      '--keep-focus',
      'sh',
      '-c',
      '{command}',
    ],
  },
]

export const screensPath = (home: string): string => join(home, 'screens.json')

// Whether `p` reads the pane as the default `d` does: a line copied from README before nod came with
// the default, or with send or split commands. Only then are the send and split commands it does not
// give the default's: another command or variable may reach another pane than they would.
const sameRead = (p: ScreenPlugin, d: ScreenPlugin): boolean =>
  p.env === d.env &&
  JSON.stringify(p.pass ?? []) === JSON.stringify(d.pass ?? []) &&
  JSON.stringify(p.command) === JSON.stringify(d.command)

// The plugins in the order they are looked for: tmux, the file's others in its order, then the
// other defaults; each default as the file has it if it names it, with the default's send and split
// commands where it gives none and reads as the default does (sameRead). A file that cannot be read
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
  const defaults = DEFAULT_SCREENS.map((d) => {
    const p = listed.find((l) => l.name === d.name)
    if (p === undefined) return d
    return sameRead(p, d) ? { ...d, ...p, send: p.send ?? d.send, split: p.split ?? d.split } : p
  })
  const others = listed.filter((p) => !DEFAULT_SCREENS.some((d) => d.name === p.name))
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

type At = Extract<Screen, { plugin: string }>

function pluginAt(plugins: ScreenPlugin[], at: At): ScreenPlugin {
  const plugin = plugins.find((p) => p.name === at.plugin)
  if (plugin !== undefined) return plugin
  const names = plugins.map((p) => p.name).join(', ')
  throw new Error(`the screen plugin ${at.plugin} it opened with is not set now (only ${names})`)
}

// A command's words with the pane's value in place of each `{}` inside them, and each of `named` in
// place of its mark (`{text}`, `{command}`), a mark not given left as it is; in one pass, so a mark
// inside what goes in is none, nor one of an object's own (`{constructor}`). A function, so a `// inside what goes in is none, nor one of an object's own (`{constructor}`). A function, so a `// inside what goes in is none. A function, so a `$&` or `$$` in it is no replacement pattern.`
// or `$` in it is no replacement pattern.`
// or `$` in it is no replacement pattern.
const filled = (words: string[], value: string, named: Record<string, string> = {}): string[] =>
  words.map((word) =>
    word.replace(/\{(\w*)\}/g, (mark, key: string) =>
      key === '' ? value : Object.hasOwn(named, key) ? (named[key] ?? mark) : mark,
    ),
  )

// Runs `argv`, a command of the plugin's for the pane `at`, with no shell, so what went into its
// words stays one word whatever it holds, and returns its stdout. `shown`: how its errors name it.
// Throws why it could not: a command that cannot start, one that fails (its exit code and stderr),
// or one that does not end in `timeoutMs`, which is killed with what it started. Not synchronous,
// so the web page's server answers other requests meanwhile.
async function runPlugin(
  plugin: ScreenPlugin,
  at: At,
  argv: string[],
  shown: string,
  timeoutMs: number,
  stdin?: string,
): Promise<string> {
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
    run = await runGroup(argv, { env, timeoutMs, killOnExit: true, stdin })
  } catch (error) {
    throw new Error(`${shown} could not start: ${message(error)}`)
  }
  if (run.timedOut) {
    throw Object.assign(new Error(`${shown} did not end in ${timeoutMs} ms`), { timedOut: true })
  }
  if (run.code !== 0) {
    const why = run.stderr.trim() || 'nothing on stderr'
    throw Object.assign(new Error(`${shown} exited ${run.code}: ${why}`), { stderr: run.stderr })
  }
  return run.stdout
}

// What the pane `at` shows now, by the plugin of its name among `plugins`: its command, with the
// value in its words (runPlugin). Throws why it could not: no such plugin now, or runPlugin's.
export async function readScreen(
  plugins: ScreenPlugin[],
  at: At,
  timeoutMs = SCREEN_TIMEOUT_MS,
): Promise<string> {
  const plugin = pluginAt(plugins, at)
  const argv = filled(plugin.command, at.value)
  return runPlugin(
    plugin,
    at,
    argv,
    `the screen plugin ${plugin.name}'s command ${JSON.stringify(argv)}`,
    timeoutMs,
  )
}

// Types `text` into the pane `at` and presses Enter, by the send commands of the plugin of its name
// among `plugins`, one after another, each with the value in its words, the text in place of each
// `{text}` and on its stdin (runPlugin). Throws why it could not: no such plugin now, one with no
// send commands, or runPlugin's of the first that failed, which says those before it ran, and then
// that the text may be in the prompt, as it may when the one that failed ran out of time with its
// work done. Its errors show the commands with `{text}` as it is, as the text is the person's and
// may be long. What is sent is the caller's (sendSession).
export async function typeInto(
  plugins: ScreenPlugin[],
  at: At,
  text: string,
  timeoutMs = SCREEN_TIMEOUT_MS,
): Promise<void> {
  const plugin = pluginAt(plugins, at)
  const send = plugin.send ?? []
  if (send.length === 0) throw new Error(`the screen plugin ${plugin.name} has no send commands`)
  for (const [i, words] of send.entries()) {
    const which =
      send.length === 1
        ? ''
        : ` (${i + 1} of ${send.length}${i === 0 ? '' : ', after those before it ran'})`
    const shown = `the screen plugin ${plugin.name}'s send command ${JSON.stringify(filled(words, at.value))}${which}`
    try {
      await runPlugin(plugin, at, filled(words, at.value, { text }), shown, timeoutMs, text)
    } catch (error) {
      if (i === 0 && (error as { timedOut?: boolean }).timedOut !== true) throw error
      throw new Error(
        `${message(error)}; the text may be in its prompt: look at its screen before sending again`,
      )
    }
  }
}

// How long a split command may take: Orca waits up to 30 s for the new pane before it says the pane
// may still open, and its CLI up to 60 s for an answer (its code), which comes first.
const SPLIT_TIMEOUT_MS = 90_000

// The pane to split for `screen`, where a session shows, by `plugins`; else why not: nod has no
// screen of it, none of the plugins' variables was set there, its plugin is not set now, or that has
// no split command, or one with no `{command}`, whose new pane would not run the line.
export function splitTarget(
  home: string,
  plugins: ScreenPlugin[],
  screen: Screen | null,
): At | string {
  if (screen === null) return 'nod recorded no screen of it'
  const file = screensPath(home)
  if ('looked' in screen) {
    return `none of the screen plugins' variables (${screen.looked.join(', ')}) was set where it shows: add its terminal's plugin to ${file} (README)`
  }
  const plugin = plugins.find((p) => p.name === screen.plugin)
  if (plugin === undefined) return `the screen plugin ${screen.plugin} it shows by is not set now`
  if ((plugin.split ?? []).length === 0) {
    return `the screen plugin ${plugin.name} has no split command: add one to ${file} (README)`
  }
  if (!plugin.split?.some((word) => word.includes('{command}'))) {
    return `the screen plugin ${plugin.name}'s split command has no {command}, where the new pane's line goes: add it in ${file} (README)`
  }
  return screen
}

// The shell line a split pane runs: nod's `args` by this nod (`nod`: the words before them, bun and
// nod's cli), in `cwd`, with the PATH, nod home and Claude account of `env`, as the new pane's shell
// may have others (a tmux server's, a terminal's started from the Dock). Each word quoted, so it is
// one word whatever it holds, in sh and the shells like it.
export function openLine(
  nod: string[],
  args: string[],
  cwd: string,
  home: string,
  env: Record<string, string | undefined>,
): string {
  const vars = Object.entries({
    PATH: env.PATH,
    NOD_HOME: resolve(home),
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
  }).flatMap(([key, value]) => (value ? [`${key}=${quote(value)}`] : []))
  return [`cd ${quote(cwd)} &&`, ...vars, ...[...nod, ...args].map(quote)].join(' ')
}

// Splits the pane `at` by the split command of the plugin of its name among `plugins`, with the
// value in its words and the shell line `command` in place of each `{command}`, so the new pane runs
// it. One whose error says to run it again with --retry-split <id> (Orca's, when the new pane did
// not show in time: it may still open and run the line) runs again so, once, to wait for that pane,
// as a second split would run the line twice. Throws why it could not: no such plugin now, one with
// no split command, or runPlugin's; and, when the split ran out of time or the wait failed, that the
// pane may still open, so the line is not run elsewhere before a look.
export async function splitPane(
  plugins: ScreenPlugin[],
  at: At,
  command: string,
  timeoutMs = SPLIT_TIMEOUT_MS,
): Promise<void> {
  const plugin = pluginAt(plugins, at)
  const words = plugin.split ?? []
  if (words.length === 0) throw new Error(`the screen plugin ${plugin.name} has no split command`)
  const argv = filled(words, at.value, { command })
  const shown = `the screen plugin ${plugin.name}'s split command ${JSON.stringify(filled(words, at.value))}`
  const mayOpen = (error: unknown) =>
    new Error(`${message(error)}; its pane may still open and run the line: look for it first`)
  try {
    await runPlugin(plugin, at, argv, shown, timeoutMs)
  } catch (error) {
    const split = /--retry-split (\S+)/.exec((error as { stderr?: string }).stderr ?? '')?.[1]
    if (split === undefined) {
      throw (error as { timedOut?: boolean }).timedOut === true ? mayOpen(error) : error
    }
    const again = [...argv, '--retry-split', split]
    try {
      await runPlugin(plugin, at, again, `${shown} with --retry-split ${split}`, timeoutMs)
    } catch (retried) {
      throw mayOpen(retried)
    }
  }
}

// The helpers of these no Claude Code runs (`on`: running), which nod open opens beside.
export const closedHelpers = (
  helpers: Session[],
  on: (s: Session) => boolean = running,
): Session[] => helpers.filter((s) => !on(s))

// `nod open <orchestrator>`, before its Claude Code opens: each of its helpers no Claude Code runs,
// by nod open in a pane split from the one this runs in (screenOf `env`), in `cwd` (openLine). Where
// nod cannot split it (splitTarget, or the split failed), stderr says why and the nod open that opens
// it; one nod open would refuse (`gone`: why, its folder gone, say) it says why, and splits nothing
// for, as a pane whose nod open fails may close with its error. Nothing here keeps the orchestrator
// from opening. A project's helpers could open the same way, given the project for the orchestrator.
// ponytail: each split halves the orchestrator's pane; splitting the last helper's instead needs the
// new pane's id, which each terminal prints its own way.
export async function openHelpersBeside(
  home: string,
  todos: Todos,
  orchestrator: string,
  cwd: string,
  nod: string[],
  gone: (helper: Session) => string | null = () => null,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const closed = closedHelpers(todos.helperSessions(orchestrator))
  if (closed.length === 0) return
  let plugins: ScreenPlugin[] = []
  let target: At | string
  try {
    plugins = screenPlugins(home)
    target = splitTarget(home, plugins, screenOf(plugins, env))
  } catch (error) {
    target = message(error)
  }
  for (const helper of closed) {
    const { name } = helper
    const refused = gone(helper)
    if (refused !== null) {
      console.error(`nod: the helper ${clean(name)} opens in no pane beside this one: ${refused}`)
      continue
    }
    const args = ['open', name, '--role', 'helper', '--orchestrator', orchestrator]
    try {
      if (typeof target === 'string') throw new Error(target)
      await splitPane(plugins, target, openLine(nod, args, cwd, home, env))
    } catch (error) {
      console.error(
        `nod: the helper ${clean(name)} opens in no pane beside this one (${message(error)}): unless a pane of it opened, nod open ${helperOpens(name, orchestrator)} in another terminal opens it`,
      )
    }
  }
}

// `nod open <helper> --split`: nod open `args` in a pane split from the one the orchestrator's
// latest session shows in, as its hook or a nod command run in it recorded it, in `cwd`. Throws why
// it cannot: splitTarget's, or the split failed.
export async function openBeside(
  home: string,
  orchestrator: Session,
  args: string[],
  cwd: string,
  nod: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const plugins = screenPlugins(home)
  const target = splitTarget(home, plugins, parseScreen(orchestrator.screen))
  if (typeof target === 'string') throw new Error(target)
  await splitPane(plugins, target, openLine(nod, args, cwd, home, env))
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

// Where the terminal of the project's latest session, or of its helper of that name, shows it, as
// its SessionStart hook or a nod command run in it found it, with the plugins to reach it by and
// the session's name in nod's words. Throws why it cannot: there is no such project or session, no
// Claude Code runs it, the plugins' file cannot be read, nod recorded no screen of it, or none of
// the plugins' variables was set where it opened.
function sessionAt(
  home: string,
  todos: Todos,
  projectId: number,
  helper: string | null,
): { ref: string; plugins: ScreenPlugin[]; at: At; session: Session } {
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
  return { ref, plugins, at: screen, session }
}

// `nod peek p<n>` and `nod peek <helper>`, and the web page's session page: what the terminal of
// the project's latest session, or of its helper of that name, shows now. Throws why it cannot:
// sessionAt's, or the plugin's command failed.
export async function peekSession(
  home: string,
  todos: Todos,
  projectId: number,
  helper: string | null,
): Promise<string> {
  const { ref, plugins, at } = sessionAt(home, todos, projectId, helper)
  try {
    return await readScreen(plugins, at)
  } catch (error) {
    throw new Error(`could not read the screen of ${ref}'s session: ${message(error)}`)
  }
}

const noSend = (home: string, plugin: string): string =>
  `the screen plugin ${plugin} has no send commands, so nod cannot type into its terminal: add them to ${screensPath(home)} (README), or type there`

const sends = (plugin: ScreenPlugin): boolean => (plugin.send ?? []).length > 0

// Why the web page cannot type into a session that shows by the plugin of that name: it has no send
// commands. Null when it has, and when nod cannot tell (no such plugin now, a file that cannot be
// read), as reading the screen says that.
export function cannotSend(home: string, plugin: string): string | null {
  try {
    const found = screenPlugins(home).find((p) => p.name === plugin)
    return found !== undefined && !sends(found) ? noSend(home, plugin) : null
  } catch {
    return null
  }
}

// The command that prints the state of the process whose pid goes after its words: ps's starts with
// T for a stopped one (macOS, Linux). In the open so a test can stand in for it where ps cannot run
// (a sandbox: macOS's is setuid).
export const PROCESS_STATE = { command: ['ps', '-o', 'stat=', '-p'] }

// Whether the process `pid` is stopped, as one that Ctrl+Z suspended is. Throws when it cannot tell:
// a pid of none, or a command that cannot start, fails or hangs (no ps there, or one that knows of no
// such process, as one that ended since).
async function stopped(pid: number | null): Promise<boolean> {
  if (pid === null) throw new Error('its socket names no process')
  const argv = [...PROCESS_STATE.command, String(pid)]
  let run: Awaited<ReturnType<typeof runGroup>>
  try {
    run = await runGroup(argv, { env: process.env, timeoutMs: SCREEN_TIMEOUT_MS })
  } catch (error) {
    throw new Error(`${argv.join(' ')} could not start: ${message(error)}`)
  }
  if (run.timedOut) throw new Error(`${argv.join(' ')} did not end in ${SCREEN_TIMEOUT_MS} ms`)
  if (run.code !== 0) {
    throw new Error(
      `${argv.join(' ')} exited ${run.code}: ${run.stderr.trim() || 'nothing on stderr'}`,
    )
  }
  return run.stdout.trim().startsWith('T')
}

// The sends going on, by the pane they type into: one waits for the one before it, so two pages that
// send to a session at once neither interleave their keys nor share tmux's buffer of the pane, and
// what a send read of the screen is what it types into.
const typing = new Map<string, Promise<unknown>>()

// Runs `send` once those before it for `key` are done, whatever came of them.
export async function inTurn<T>(key: string, send: () => Promise<T>): Promise<T> {
  const mine = (typing.get(key) ?? Promise.resolve()).then(send, send)
  const done = mine.catch(() => {})
  typing.set(key, done)
  try {
    return await mine
  } finally {
    if (typing.get(key) === done) typing.delete(key)
  }
}

// The web page's session page: types `text` into the terminal of the project's latest session, or
// of its helper of that name, and presses Enter, as if the person typed it there (typeInto), so
// Claude Code takes it as the person's words; a turn going on queues it (docs/design.md, 「차례 끝
// 무렵 보낸 메시지」). Control characters but newline and tab go first, as from what nod pastes to
// a worker (pasted in tmux.ts): an escape in it could end a bracketed paste early and type the rest
// as keys; then the blank ends. Lines stay one message, pasted together. First it reads the screen,
// and sends nothing unless Claude Code's prompt shows there (promptOn), nor while a dialog shows
// that the keys and the Enter could answer: one that asks for a permission (dialogOn), or that nod
// closes for its workers (knownDialog). One send at a time to a pane (inTurn).
// ponytail: a dialog that opens between that read and the keys, or that nod does not know drawn
// over the prompt, takes them; the page says so. A draft left in the terminal's prompt goes with
// the text.
// Throws why it did not send: sessionAt's, an empty text, a plugin with no send commands, a stopped
// Claude Code or one it cannot tell is not (stopped), a screen it could not read, no prompt or a
// dialog, or a send command that failed.
export async function sendSession(
  home: string,
  todos: Todos,
  projectId: number,
  helper: string | null,
  text: string,
): Promise<void> {
  const typed = pasted(text).trim()
  if (typed === '') throw new Error('nothing to send')
  const { ref, plugins, at, session } = sessionAt(home, todos, projectId, helper)
  const plugin = plugins.find((p) => p.name === at.plugin)
  if (plugin !== undefined && !sends(plugin)) throw new Error(noSend(home, plugin.name))
  await inTurn(JSON.stringify(at), async () => {
    // Its terminal's keys go to its shell then, under its last screen. Not knowing, it sends nothing.
    let stops: boolean
    try {
      stops = await stopped(socketPid(session.socket ?? ''))
    } catch (error) {
      throw new Error(
        `nod could not tell whether the Claude Code of ${ref}'s session is stopped (Ctrl+Z), when its terminal's keys go to the shell, so nod sent nothing: ${message(error)}`,
      )
    }
    if (stops) {
      throw new Error(
        `the Claude Code of ${ref}'s session is stopped (Ctrl+Z), so its terminal's keys go to the shell: nod sent nothing. fg there brings it back`,
      )
    }
    let screen: string
    try {
      screen = await readScreen(plugins, at)
    } catch (error) {
      throw new Error(
        `could not read the screen of ${ref}'s session to see that Claude Code's prompt takes the keys there, so nod sent nothing: ${message(error)}`,
      )
    }
    if (dialogOn(screen) !== null || knownDialog(screen)) {
      throw new Error(
        `${ref}'s session shows a dialog, which the keys and the Enter could answer, so nod sent nothing: answer it in its terminal, then send again`,
      )
    }
    if (!promptOn(screen)) {
      throw new Error(
        `nod sees no Claude Code prompt at the foot of ${ref}'s screen (another program in its terminal, bash or memory mode, or a screen nod does not know), where the keys would go as they are, so nod sent nothing: type there`,
      )
    }
    try {
      await typeInto(plugins, at, typed)
    } catch (error) {
      throw new Error(`could not send to ${ref}'s session: ${message(error)}`)
    }
  })
}
