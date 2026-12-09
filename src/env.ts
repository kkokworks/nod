import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir } from './account'
import { socketsDir } from './place'

// The environment a worker starts with, and what of it the OS scheduler and the UI server keep for
// the workers they start.

// How full, in percent of its auto-compact window, a conversation nod starts (a worker's, nod
// open's) gets before Claude Code (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) compacts it and goes on from a
// summary, while `nod compact` is on: before a worker that takes on more work for hours fills up.
// Claude Code's own default with a 1M window is about 967K tokens, and the variable can only lower
// it. A value the person set stays, on or off: their shell's passes on (PASS_ENV), and `env` in
// their Claude Code settings replaces the environment's. Measured on 2.1.310 with a 1M window, when
// this was 70 (60 is not measured): at 70 it compacted once the conversation was between 654,459
// and 699,430 tokens; at 10, the turn went on after compacting, in the same session.
export const AUTOCOMPACT_PCT = '60'
const AUTOCOMPACT = 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'
// Set beside AUTOCOMPACT to the value nod puts there. A nod command run under a Claude Code nod
// started inherits both, and takes a value equal to the mark for nod's, not the person's: what it
// starts follows `nod compact` as it is now, and what `nod schedule on` or the UI server's install
// saves there leaves it out, so the tick and UI server that run with that follow it too.
// A value an earlier nod put there has no mark, so it is taken for the person's.
// ponytail: a person who sets the very value nod put there, inside such a session, is taken for nod.
const AUTOCOMPACT_MARK = 'NOD_AUTOCOMPACT_PCT'

// `nod compact off` keeps this file in nod's home; none means on.
const compactOffPath = (home: string): string => join(home, 'compact-off')

export const compactOn = (home: string): boolean => !existsSync(compactOffPath(home))

export function setCompact(home: string, on: boolean): void {
  if (on) rmSync(compactOffPath(home), { force: true })
  else writeFileSync(compactOffPath(home), '')
}

// Whether `env`'s AUTOCOMPACT is the one nod put there (AUTOCOMPACT_MARK).
const nodsAutocompact = (env: Record<string, string | undefined>): boolean =>
  env[AUTOCOMPACT] !== undefined && env[AUTOCOMPACT] === env[AUTOCOMPACT_MARK]

// Sets in `env`, for a Claude Code nod starts, how early it compacts: the person's value stays;
// else AUTOCOMPACT_PCT, marked, while `nod compact` is on, and none while it is off. One nod put
// there before goes first, so a Claude Code started again takes the setting as it is now.
export function compactEnv(env: Record<string, string | undefined>, home: string): void {
  if (nodsAutocompact(env)) delete env[AUTOCOMPACT]
  delete env[AUTOCOMPACT_MARK]
  if (!env[AUTOCOMPACT] && compactOn(home)) {
    env[AUTOCOMPACT] = env[AUTOCOMPACT_MARK] = AUTOCOMPACT_PCT
  }
}

// What a worker keeps of the environment it starts from: these names only. A terminal or an agent
// host marks each of its panes with variables of its own, and a worker that kept them would pass
// itself off as that pane to whatever reads them (one that switches accounts restarted a person's
// pane as the worker's conversation). No list of such markers is ever complete, so nod lists what
// a worker needs instead: who it runs as (the login keychain needs USER and HOME), its shell, temp
// folder, locale and time zone, the XDG folders git and gh read config from, the SSH agent, proxies
// and CA certificates, and Anthropic API settings, where nod's own tmux keeps its socket, for its
// hooks, and how early Claude Code compacts (AUTOCOMPACT_PCT). Anything else goes in Claude Code's
// own settings (`env` in settings.json), which it applies itself.
const PASS_ENV =
  /^(HOME|USER|LOGNAME|SHELL|TMPDIR|TZ|LANG|LC_[A-Z]+|XDG_(CONFIG|DATA|CACHE|STATE)_HOME|XDG_RUNTIME_DIR|SSH_AUTH_SOCK|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR)|ANTHROPIC_[A-Z0-9_]+|TMUX_TMPDIR|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)$/
// Bun leaves proxy variables set while it runs out of process.env's keys (1.3.14), and the tick sets
// the saved environment so, so these are looked up by name as well.
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((n) => [
  n,
  n.toLowerCase(),
])
// What a saved environment leaves out: names that hold a secret (a header carries a token), values
// that are a URL with a user in it (a proxy's password), proxies with a user and no scheme, which
// curl and git take too, and the SSH agent's socket, a new path at each boot, so a saved one would
// break the workers' SSH git after a restart.
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|HEADER/
const USER_IN_URL = /:\/\/[^/?#\s]*@/
const UNSAVED_ENV = new Set(['SSH_AUTH_SOCK'])
const hasUser = (key: string, value: string): boolean =>
  USER_IN_URL.test(value) || (/_PROXY$/i.test(key) && value.includes('@'))

// What PASS_ENV keeps of nod's environment, but an AUTOCOMPACT nod put there.
function passedEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  const nods = nodsAutocompact(process.env)
  // Sorted: the order process.env gives differs between processes once TZ comes from the shell
  // (bun test sets its own otherwise), and `nod open` and its test write these out as text.
  for (const key of [...new Set([...Object.keys(process.env), ...PROXY_ENV])].sort()) {
    const value = process.env[key]
    if (value !== undefined && PASS_ENV.test(key) && !(nods && key === AUTOCOMPACT)) {
      env[key] = value
    }
  }
  return env
}

// What the OS scheduler and the UI server keep of the shell that sets them up, for the workers they
// start (`nod schedule on`, desktop/launchd/ui.sh): what a worker gets, but secrets, which would
// sit in a plain file there, and SSH_AUTH_SOCK. A worker gets those from Claude Code's settings
// `env` instead, and the SSH agent from the environment it is started in.
export function savedEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(passedEnv()).filter(
      ([key, value]) => !SECRET_ENV.test(key) && !hasUser(key, value) && !UNSAVED_ENV.has(key),
    ),
  )
}

// The whole environment a worker starts with (Terminals.start passes nothing else): what PASS_ENV
// keeps of nod's, nod's PATH, the account `config`, and how early to compact (compactEnv). NOD_TASK
// names the task, so a todo the worker changes records `worker:<task>` (todos.ts), and NOD_SOCKETS
// tells its tests where they may keep Unix sockets (socketsDir).
export function workerEnv(
  home: string,
  taskId: number | null,
  config: string | null = configDir(home),
): Record<string, string> {
  const env = passedEnv()
  env.NOD_HOME = home
  env.PATH = process.env.PATH ?? ''
  if (taskId !== null) {
    env.NOD_TASK = String(taskId)
    env.NOD_SOCKETS = socketsDir(home, taskId)
  }
  if (config !== null) env.CLAUDE_CONFIG_DIR = config
  compactEnv(env, home)
  return env
}
