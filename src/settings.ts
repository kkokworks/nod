import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { savedEnv } from './env'
import { nodHome } from './ledger'
import { jsonOrNull } from './report'
import { quote } from './tmux'
import { SANDBOX } from './verify'

// The Claude Code settings (`--settings`) of a worker's session, its sandbox and hooks
// (workerSettings), and of a session nod open starts, its hooks (openSettings), with the
// `nod hook` command each hook runs. What nod does as each hook comes is in hooks.ts. worker.ts
// and todo-cli.ts both start sessions with these, so they are here rather than in either.

// The check and the review both run inside the Stop hook, so the hook outlasts them
// (REVIEW in verify.ts).
export const STOP_HOOK_TIMEOUT_SECS = 1800
// Opening the ledger (its busy_timeout, 5 s) and a send (inbox.ts, 5 s), with room to spare.
const INBOX_HOOK_SECS = 15
// The permission hook sends what it allowed, or opens a decision, which also runs <home>/notify
// (10 s). The dialog shows while it runs, so its time holds up no one.
const PERMISSION_HOOK_SECS = 30
// The standard `dirname`, not Bun's `dir`: the UI server loads this module through Vite, which
// gives only the standard names. Its build bundles this module elsewhere, and keeps this folder for
// it (ownFolders in ui/vite.config.ts).
export const CLI = join(import.meta.dirname, 'cli.ts')

// `started`: a file the SessionStart hook creates, so nod knows the session got past the trust
// dialog. Claude Code runs SessionStart hooks again once it has compacted the conversation, with
// the matcher `compact` (2.1.310), for onCompact. `sockets`: the worker's socketsDir. `denyWrite`:
// what its sandbox may not write although Claude Code opens it, a repo's shared git folder
// (sharedGitDenies in branch.ts); a deny there wins over any allow. And the outbox guard, as every
// session has it (guardHooks): a worker's MCP tools reach outside its sandbox.
export function workerSettings(
  started: string | null,
  sockets: string,
  denyWrite: string[],
  home = nodHome(),
): string {
  const touch = (file: string) => [
    { hooks: [{ type: 'command', command: `touch ${quote(file)}` }] },
  ]
  return JSON.stringify({
    sandbox: {
      ...SANDBOX,
      filesystem: { allowWrite: [sockets], denyWrite },
      network: { ...SANDBOX.network, allowUnixSockets: [sockets] },
    },
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: hook('stop'), timeout: STOP_HOOK_TIMEOUT_SECS }] },
      ],
      Notification: [{ hooks: [{ type: 'command', command: hook('notification') }] }],
      // Every tool's prompts: nod answers only Bash commands' (allow.ts), and any prompt it does not
      // becomes a decision here (onPermissionAsk). Claude Code shows the prompt while the hook runs,
      // and the Notification for it comes only after it has waited about 6 s (docs).
      PermissionRequest: [
        {
          hooks: [{ type: 'command', command: hook('permission'), timeout: PERMISSION_HOOK_SECS }],
        },
      ],
      // A tool that ran, as it did or failing: its dialog, if it had one, was answered (onToolRan).
      PostToolUse: [{ hooks: [{ type: 'command', command: hook('tool') }] }],
      PostToolUseFailure: [{ hooks: [{ type: 'command', command: hook('tool') }] }],
      StopFailure: [{ hooks: [{ type: 'command', command: hook('stop-failure') }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: hook('prompt') }] }],
      PreToolUse: guardHooks(home),
      SessionStart: [
        { matcher: 'compact', hooks: [{ type: 'command', command: hook('compact') }] },
        ...(started === null ? [] : touch(started)),
      ],
    },
  })
}

// The command a Claude Code hook runs: `nod hook <event>`, by this nod.
const hook = (event: string): string => `${quote(process.execPath)} ${quote(CLI)} hook ${event}`

// What `nod open` gives a session: hooks that tell nod where the session takes messages as
// it starts (startup, resume, compact: Claude Code exports the socket to hooks before any runs), and
// that it takes none once it ends (onInbox in inbox.ts). SessionEnd hooks share a
// budget of 1.5 s unless one sets a longer timeout (docs), less than a busy ledger may wait for.
// And, but for a relay's (`relays`), which asks the person nothing, one that sends a question dialog
// back once, as it would hide what was written before it (onAsk). Each names nod's home, as a
// Claude Code started again without nod open's environment runs the same hooks from the person's
// settings (setupClaude), and Claude Code runs a hook it finds in both once only if its command is
// the same (measured on 2.1.351). A home given relative is named whole: each session runs its hooks
// in its own folder. And, for every session, a relay's too, the outbox guard (guardHooks).
export function openSettings(relays = false, home = nodHome()): string {
  const inbox = [
    { hooks: [{ type: 'command', command: homeHook(home, 'inbox'), timeout: INBOX_HOOK_SECS }] },
  ]
  const ask = [
    { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: homeHook(home, 'ask') }] },
  ]
  const PreToolUse = [...(relays ? [] : ask), ...guardHooks(home)]
  return JSON.stringify({ hooks: { SessionStart: inbox, SessionEnd: inbox, PreToolUse } })
}

// A hook's command naming nod's home whole, so the same in nod open's flags, a worker's and the
// account's settings (setupClaude), which Claude Code then runs once.
const homeHook = (home: string, event: string): string =>
  `NOD_HOME=${quote(resolve(home))} ${hook(event)}`

// The outbox guard (guardHook in cli.ts, guardMatch in outbox.ts): before each Bash command (and
// Monitor's, which a Bash matcher gets as Bash calls, 2.1.314 docs) and each MCP tool, so a call
// the person registered as a send stops in any session but an orchestrator's or its helper's
// (sendsOutside in outbox.ts). Two matchers, as docs say only `Bash`-like ones get Monitor's; a
// call matches one of them, so the hook runs once.
const guardHooks = (home: string) =>
  ['Bash', 'mcp__.*'].map((matcher) => ({
    matcher,
    hooks: [{ type: 'command', command: homeHook(home, 'guard') }],
  }))

// The tool of nod's MCP server (mcp.ts) as the model calls it, allowed so no prompt asks for it:
// all it does is show the person a dialog.
export const DECIDE_TOOL = 'mcp__nod__decide'
// What `nod open` gives a project, orchestrator or helper session besides: nod's MCP server, run
// for that session, as flags of its own (--mcp-config), so no settings file of the person's changes.
// Its environment is given whole, as a client may pass a server only some of its own: what the UI
// server keeps for the workers it starts (savedEnv: no secret, as the flags show in ps), nod's home,
// PATH (tmux, claude) and account. `env`: nod open's.
export function openMcp(
  session: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const vars: Record<string, string> = { ...savedEnv(), PATH: env.PATH ?? '' }
  vars.NOD_HOME = resolve(env.NOD_HOME ?? nodHome())
  if (env.CLAUDE_CONFIG_DIR) vars.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR
  const nod = { command: process.execPath, args: [CLI, 'mcp', '--session', session], env: vars }
  const config = JSON.stringify({ mcpServers: { nod: { type: 'stdio', ...nod } } })
  return ['--mcp-config', config, '--allowedTools', DECIDE_TOOL]
}

// `nod setup claude`: what a person adds once to the Claude account `config` (null: ~/.claude) so
// each of its sessions has nod's hooks and server, one that another tool starts again with
// `claude --resume <id>` too, which keeps none of nod open's flags. nod prints it and changes no
// file of the person's. A session nod open opens has both: Claude Code runs a hook found in its
// flags and in the settings once, as the commands are the same, and of two servers named nod the
// one of its flags alone (measured on 2.1.351). This server is told no session and finds it itself
// (sessionFromEnv); it gets the whole environment of the Claude Code that starts it but NOD_HOME
// (measured), which it is given. The board (openBoard) is left out: a plugin of the account would
// show in every session, not an orchestrator's alone.
export function setupClaude(given: string | null, home = nodHome()): string {
  // Whole, as each session of the account runs these in a folder of its own.
  const config = given === null ? null : resolve(given)
  const server = accountServer(home)
  const settings = {
    ...JSON.parse(openSettings(false, home)),
    permissions: { allow: [DECIDE_TOOL] },
  }
  const account = config === null ? '' : `CLAUDE_CONFIG_DIR=${quote(config)} `
  return [
    `nod changes no file of yours. Add these once to the Claude account ${config ?? '~/.claude'}, so its sessions keep nod's hooks and decide tool when started again without nod open (claude --resume <id>), and again once nod or bun moves.`,
    '',
    `nod's MCP server, for each session of the account (after ${account}claude mcp remove --scope user nod, if one is there):`,
    '',
    `${account}claude mcp add-json --scope user nod ${quote(JSON.stringify(server))}`,
    '',
    `Its hooks, and decide allowed without a prompt, merged into what ${config === null ? '~/.claude/settings.json' : join(config, 'settings.json')} has:`,
    '',
    JSON.stringify(settings, null, 2),
  ].join('\n')
}

// The nod server setupClaude gives an account: this nod's, told no session, and nod's home.
const accountServer = (home: string) => ({
  type: 'stdio',
  command: process.execPath,
  args: [CLI, 'mcp'],
  env: { NOD_HOME: resolve(home) },
})

const Hooked = z.object({
  hooks: z.record(
    z.string(),
    z.array(
      z.object({
        matcher: z.unknown().optional(),
        hooks: z.array(z.object({ command: z.unknown() })),
      }),
    ),
  ),
})
const Served = z.object({
  mcpServers: z.object({
    nod: z.object({
      command: z.unknown(),
      args: z.unknown(),
      env: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
})

// How what nod setup claude printed, as the Claude account has it (`settings`: its settings.json,
// `account`: its .claude.json, as text, null for none), differs from what this nod prints, so nod
// open says to add it anew. `moved`: it runs another nod, bun or home than this one, a hook of nod
// hook inbox, ask or guard in other words than openSettings', or a server named nod with another
// command; those fail once that nod or bun is gone (a bun's path may hold its version), and
// meanwhile run beside nod open's own hooks. `missing`: the account has nod's hooks, but not all of
// openSettings', each under its event and matcher (one this nod added since, as the outbox guard,
// or its MCP half left out). Null when the account has none of them, or they match. A file that
// does not parse is Claude Code's to report.
export function setupDrift(
  settings: string | null,
  account: string | null,
  home = nodHome(),
): 'moved' | 'missing' | null {
  // Each hook as its event, matcher and command.
  const hooks = (text: string | null) =>
    Object.entries(Hooked.safeParse(jsonOrNull(text ?? '')).data?.hooks ?? {}).flatMap(
      ([event, matchers]) =>
        matchers.flatMap((m) =>
          m.hooks.map((h) => ({ command: h.command, at: JSON.stringify([event, m.matcher]) })),
        ),
    )
  const ours = hooks(openSettings(false, home))
  const nods = hooks(settings).filter(
    (h) => typeof h.command === 'string' && /cli\.ts'? hook (inbox|ask|guard)$/.test(h.command),
  )
  if (nods.some((n) => !ours.some((o) => o.command === n.command))) return 'moved'
  const nod = Served.safeParse(jsonOrNull(account ?? '')).data?.mcpServers.nod
  const want = accountServer(home)
  if (
    nod !== undefined &&
    (nod.command !== want.command ||
      JSON.stringify(nod.args) !== JSON.stringify(want.args) ||
      nod.env?.NOD_HOME !== want.env.NOD_HOME)
  ) {
    return 'moved'
  }
  const has = (o: (typeof ours)[number]) =>
    nods.some((n) => n.command === o.command && n.at === o.at)
  return nods.length > 0 && !ours.every(has) ? 'missing' : null
}

// The Claude Code mod that shows the ledger in a pane beside the chat (mods/nod-board), in the
// folder this nod runs from.
export const BOARD = join(import.meta.dirname, '..', 'mods', 'nod-board')
// What `nod open` gives every session besides: that mod, when `dir` is there. Each shows its pane
// only in the session the person picked to show the board (nod board).
export const openBoard = (dir = BOARD): string[] => (existsSync(dir) ? ['--plugin-dir', dir] : [])
