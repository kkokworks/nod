import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { savedEnv } from './env'
import { nodHome } from './ledger'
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
// (sharedGitDenies in branch.ts); a deny there wins over any allow.
export function workerSettings(
  started: string | null,
  sockets: string,
  denyWrite: string[],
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
// And, but for a relay's (`relays`), which asks the person nothing, one that denies a question dialog
// that would hide a draft written before it (onAsk), and those that keep what the turn showed for it
// (onShown).
export function openSettings(relays = false): string {
  const inbox = [{ hooks: [{ type: 'command', command: hook('inbox'), timeout: INBOX_HOOK_SECS }] }]
  if (relays) return JSON.stringify({ hooks: { SessionStart: inbox, SessionEnd: inbox } })
  const ask = [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: hook('ask') }] }]
  const keeps = [{ type: 'command', command: hook('shown') }]
  const shown = [{ hooks: keeps }]
  // Not as it compacts, which a turn may do midway.
  const starts = [{ matcher: 'startup|resume', hooks: keeps }]
  return JSON.stringify({
    hooks: {
      SessionStart: [...inbox, ...starts],
      SessionEnd: [...inbox, ...shown],
      PreToolUse: ask,
      MessageDisplay: shown,
      Stop: shown,
      StopFailure: shown,
      UserPromptSubmit: shown,
    },
  })
}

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
  vars.NOD_HOME = env.NOD_HOME ?? nodHome()
  if (env.CLAUDE_CONFIG_DIR) vars.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR
  const nod = { command: process.execPath, args: [CLI, 'mcp', '--session', session], env: vars }
  const config = JSON.stringify({ mcpServers: { nod: { type: 'stdio', ...nod } } })
  return ['--mcp-config', config, '--allowedTools', DECIDE_TOOL]
}

// The Claude Code mod that shows the ledger in a pane beside the chat (mods/nod-board), in the
// folder this nod runs from.
export const BOARD = join(import.meta.dirname, '..', 'mods', 'nod-board')
// What `nod open` gives an orchestrator session besides: that mod, when `dir` is there.
export const openBoard = (dir = BOARD): string[] => (existsSync(dir) ? ['--plugin-dir', dir] : [])
