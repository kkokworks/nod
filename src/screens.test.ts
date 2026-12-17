import { afterAll, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dialog } from '../test/dialog'
import { tempDirs } from '../test/tmp'
import { Ledger } from './ledger'
import {
  cannotSend,
  closedHelpers,
  DEFAULT_SCREENS,
  inTurn,
  openLine,
  PROCESS_STATE,
  readScreen,
  running,
  type ScreenPlugin,
  screenOf,
  screenPlugins,
  sendSession,
  sessionState,
  splitPane,
  splitTarget,
  TMUX_SCREEN,
  typeInto,
} from './screens'
import { promptOn } from './sending'
import { type Session, Todos } from './todos'
import { fileTail, lastTurnOver, turnOver } from './transcript'

const tmp = tempDirs()
afterAll(tmp.removeAll)

// What tells a stopped Claude Code (stopped in screens.ts) says each one here runs, as no test but
// the one of ps runs one: ps may not run where the tests do (a sandbox).
const PS = [...PROCESS_STATE.command]
PROCESS_STATE.command = ['echo', 'S']

const cli = resolve(import.meta.dir, 'cli.ts')

// Transcript rows as Claude Code writes them (2.1.332), only what nod reads.
const row = (r: object): string => JSON.stringify(r)
const PROMPT = row({ type: 'user', message: { role: 'user', content: 'Ship it' } })
const CALL = row({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
})
const RESULT = row({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
})
const REPLY = row({ type: 'assistant', message: { content: [{ type: 'text', text: 'Shipped' }] } })
const STOP_HOOKS = row({ type: 'system', subtype: 'stop_hook_summary' })
const END = row({ type: 'system', subtype: 'turn_duration' })
const STOPPED = row({
  type: 'user',
  message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] },
})
const BOUNDARY = row({ type: 'system', subtype: 'compact_boundary' })
const SUMMARY = row({ type: 'user', isCompactSummary: true, message: { content: 'Continued' } })
const SAID_IDLE = row({ type: 'system', subtype: 'informational', content: 'Compacted while idle' })
const API_ERROR = row({
  type: 'assistant',
  isApiErrorMessage: true,
  error: 'overloaded',
  message: { content: [{ type: 'text', text: 'API Error: 529 Overloaded' }] },
})
const BASH_IN = row({ type: 'user', message: { content: '<bash-input>git status</bash-input>' } })
const BASH_OUT = row({
  type: 'user',
  message: { content: '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>' },
})
// What a turn leaves past its end that is no turn: Claude Code's own records, /exit, a subagent's.
const AFTER = [
  row({ type: 'last-prompt' }),
  row({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>' } }),
  row({ type: 'user', message: { content: '<command-name>/exit</command-name>' } }),
  row({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text' }] } }),
]

// Claude Code's screen at its prompt, between two rules as wide as the terminal (2.1.33x, as
// dialog.test.ts draws it).
const RULE = '─'.repeat(60)
const IDLE = `● Done.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts\n`
// The rule above the prompt of a session with a name, or tags: the label at its end, then one ─
// (2.1.331-334's binaries).
const labeled = (label: string, width = 60): string =>
  `${'─'.repeat(width - label.length - 3)} ${label} ─`
// A named session's prompt, as nod peek showed one that nod open opened (Orca, 318 columns).
const NAMED = `● Done.\n\n${labeled('demo', 318)}\n❯\n${'─'.repeat(318)}\n  ⏵⏵ auto mode on\n  ctx 12%\n\n`

test('a turn is over once Claude Code wrote its end, the person stopped it or a compaction came last, and goes on at any other row', () => {
  const over = (...lines: string[]) => turnOver([...lines, ''])
  expect(over()).toBeNull()
  expect(over(...AFTER)).toBeNull()
  expect(over(PROMPT)).toBe(false)
  expect(over(PROMPT, CALL)).toBe(false)
  expect(over(PROMPT, CALL, RESULT)).toBe(false)
  // Its Stop hooks run.
  expect(over(PROMPT, CALL, RESULT, REPLY)).toBe(false)
  expect(over(PROMPT, REPLY, STOP_HOOKS)).toBe(false)
  expect(over(PROMPT, REPLY, STOP_HOOKS, END)).toBe(true)
  expect(over(PROMPT, REPLY, STOP_HOOKS, END, ...AFTER)).toBe(true)
  expect(over(PROMPT, REPLY, END, PROMPT)).toBe(false)
  expect(over(PROMPT, CALL, STOPPED)).toBe(true)
  // An API error ends it, with or without its end written after it.
  expect(over(PROMPT, CALL, RESULT, API_ERROR)).toBe(true)
  expect(over(PROMPT, API_ERROR, END)).toBe(true)
  // What bash mode leaves, after a turn or before one, is no turn.
  expect(over(PROMPT, REPLY, END, BASH_IN, BASH_OUT)).toBe(true)
  expect(over(PROMPT, BASH_IN, BASH_OUT)).toBe(false)
  // Compacted while idle, or by /compact; one in a turn has the turn's rows after it.
  expect(over(PROMPT, CALL, BOUNDARY, SUMMARY, SAID_IDLE)).toBe(true)
  expect(over(PROMPT, CALL, BOUNDARY, SUMMARY, CALL)).toBe(false)
  // A line cut where the tail starts, or that is no JSON, says nothing.
  expect(over(PROMPT, REPLY, END, '{"type":"user","mess', 'not json')).toBe(true)
})

test('the end of a long transcript is read back until a turn row says, past what a /compact attached after it', () => {
  const dir = tmp.make('nod-turn-tail-')
  const file = join(dir, 'key.jsonl')
  const attached = row({
    type: 'attachment',
    attachment: { type: 'file', content: 'x'.repeat(1000) },
  })
  writeFileSync(file, `${[PROMPT, REPLY, END, ...Array(400).fill(attached)].join('\n')}\n`)
  // 400 KB of rows past the turn's end: the last 256 KB alone hold no turn row.
  expect(turnOver(fileTail(file))).toBeNull()
  expect(lastTurnOver(file)).toBe(true)
  writeFileSync(file, `${[PROMPT, CALL, ...Array(400).fill(attached)].join('\n')}\n`)
  expect(lastTurnOver(file)).toBe(false)
  writeFileSync(file, `${Array(400).fill(attached).join('\n')}\n`)
  expect(lastTurnOver(file)).toBeNull()
})

test('the screen plugins are tmux, the others of screens.json in its order, then Orca, WezTerm and kitty, each default as the file has it if it names it; a file that cannot be read is refused with its path', () => {
  const home = tmp.make('nod-screens-')
  const file = join(home, 'screens.json')
  expect(screenPlugins(home)).toEqual(DEFAULT_SCREENS)
  expect(DEFAULT_SCREENS.map((p) => [p.name, p.env, p.pass ?? []])).toEqual([
    ['tmux', 'TMUX_PANE', ['TMUX']],
    ['orca', 'ORCA_TERMINAL_HANDLE', []],
    ['wezterm', 'WEZTERM_PANE', ['WEZTERM_UNIX_SOCKET']],
    ['kitty', 'KITTY_WINDOW_ID', ['KITTY_LISTEN_ON']],
  ])
  const orca = { name: 'orca', env: 'ORCA_TERMINAL_HANDLE', command: ['orca', '{}'] }
  const foot = { name: 'foot', env: 'FOOT_PANE', pass: ['FOOT_SERVER'], command: ['f', '{}'] }
  const zed = { name: 'zed', env: 'ZED_PANE', command: ['z', '{}'] }
  writeFileSync(file, JSON.stringify([zed, orca, foot]))
  expect(screenPlugins(home)).toEqual([TMUX_SCREEN, zed, foot, orca, ...DEFAULT_SCREENS.slice(2)])
  // Another multiplexer, run in a terminal nod knows, is the inner one, as tmux is.
  expect(screenOf(screenPlugins(home), { WEZTERM_PANE: '4', ZED_PANE: 'z1' })).toMatchObject({
    plugin: 'zed',
  })
  // Its own tmux, too, stands first, inner to any other terminal's.
  const tmux = { name: 'tmux', env: 'TMUX_PANE', command: ['tmux', 'capture-pane', '-pt', '{}'] }
  writeFileSync(file, JSON.stringify([orca, tmux]))
  expect(screenPlugins(home)).toEqual([tmux, orca, ...DEFAULT_SCREENS.slice(2)])
  // Orca's line as README listed it before Orca's came with nod changes nothing.
  writeFileSync(
    file,
    '[\n  { "name": "orca", "env": "ORCA_TERMINAL_HANDLE", "command": ["orca", "terminal", "read", "--terminal", "{}", "--screen"] }\n]\n',
  )
  expect(screenPlugins(home)).toEqual(DEFAULT_SCREENS)

  const refused = (text: string, why: string): void => {
    writeFileSync(file, text)
    expect(() => screenPlugins(home)).toThrow(why)
  }
  refused('{', file)
  refused(JSON.stringify([orca, orca]), `${file} names the screen plugin orca twice`)
  for (const bad of [
    { ...orca, command: [] },
    { ...orca, env: 'ORCA TERMINAL' },
    { ...orca, pass: ['A=b'] },
    { ...orca, shell: true },
    { name: 'orca', env: 'ORCA_TERMINAL_HANDLE' },
  ]) {
    refused(JSON.stringify([bad]), file)
  }
})

test('a session shows where the first plugin whose variable its environment has says, with the variables that plugin passes on; else nod keeps which it looked for', () => {
  const orca: ScreenPlugin = { name: 'orca', env: 'ORCA_TERMINAL_HANDLE', command: ['orca'] }
  const plugins = [TMUX_SCREEN, orca]
  const tmuxEnv = { TMUX: '/tmp/tmux-1/default,2,0', TMUX_PANE: '%3' }
  // tmux run in an Orca terminal's pane: the inner one.
  expect(screenOf(plugins, { ...tmuxEnv, ORCA_TERMINAL_HANDLE: 'term_1' })).toEqual({
    plugin: 'tmux',
    value: '%3',
    env: { TMUX: '/tmp/tmux-1/default,2,0' },
  })
  expect(screenOf(plugins, { ORCA_TERMINAL_HANDLE: 'term_1', TMUX_PANE: '' })).toEqual({
    plugin: 'orca',
    value: 'term_1',
    env: {},
  })
  expect(screenOf(plugins, { TMUX_PANE: '%3' })).toEqual({ plugin: 'tmux', value: '%3', env: {} })
  expect(screenOf(plugins, { PATH: '/bin' })).toEqual({
    looked: ['TMUX_PANE', 'ORCA_TERMINAL_HANDLE'],
  })
})

test('a plugin’s command gets the value inside its own words, with no shell, and the variables passed on; one that fails, hangs or cannot start says why', async () => {
  const dir = tmp.make('nod-screen-run-')
  const marker = join(dir, 'ran')
  // What a shell or a replacement pattern would read: none of it is read.
  const value = `pane 1; touch ${marker} $(touch ${marker}) \`touch ${marker}\` '" $& $$ $' $\``
  const at = { plugin: 'p', value, env: { PANE_SERVER: 'server 2' } }
  const shows = (command: string[]): ScreenPlugin[] => [
    { name: 'p', env: 'PANE', pass: ['PANE_SERVER'], command },
  ]
  const script = join(dir, 'print')
  writeFileSync(
    script,
    '#!/bin/sh\necho "server=$PANE_SERVER other=$PANE_OTHER"\nfor a in "$@"; do echo "[$a]"; done\n',
    { mode: 0o755 },
  )
  expect(await readScreen(shows([script, '--pane={}', '{}{}', 'kept']), at)).toBe(
    `server=server 2 other=\n[--pane=${value}]\n[${value}${value}]\n[kept]\n`,
  )
  expect(existsSync(marker)).toBe(false)
  // A variable it passes on that the session had not stays unset, whatever this process has; one
  // it passes nothing of is this process's; and the row gives nothing it does not pass on.
  process.env.PANE_SERVER = 'this shell'
  try {
    expect(await readScreen(shows([script]), { ...at, env: {} })).toBe('server= other=\n')
    const passesNone: ScreenPlugin[] = [{ name: 'p', env: 'PANE', command: [script] }]
    expect(await readScreen(passesNone, { ...at, env: { PANE_OTHER: 'x' } })).toBe(
      'server=this shell other=\n',
    )
  } finally {
    delete process.env.PANE_SERVER
  }

  await expect(readScreen(shows(['sh', '-c', 'echo boom >&2; exit 3']), at)).rejects.toThrow(
    `the screen plugin p's command ["sh","-c","echo boom >&2; exit 3"] exited 3: boom`,
  )
  await expect(readScreen(shows(['sh', '-c', 'exit 4']), at)).rejects.toThrow(
    'exited 4: nothing on stderr',
  )
  const started = Date.now()
  // One that ignores the signal a timeout sends by default is killed all the same.
  await expect(readScreen(shows(['sh', '-c', 'trap "" TERM; sleep 10']), at, 200)).rejects.toThrow(
    'did not end in 200 ms',
  )
  expect(Date.now() - started).toBeLessThan(5000)
  await expect(readScreen(shows([join(dir, 'none')]), at)).rejects.toThrow('could not start')
  await expect(readScreen(shows(['true']), { ...at, plugin: 'gone' })).rejects.toThrow(
    'the screen plugin gone it opened with is not set now (only p)',
  )
})

test('a plugin’s command runs in a process group of its own, while this process goes on, and ends as this process does', async () => {
  const dir = tmp.make('nod-screen-group-')
  const at = { plugin: 'p', value: '', env: {} }
  const shows = (command: string[]): ScreenPlugin[] => [{ name: 'p', env: 'PANE', command }]
  // The group the limit kills whole.
  const own = 'print getpgrp() == $$ ? "own group" : "shared"'
  expect(await readScreen(shows(['perl', '-e', own]), at)).toBe('own group')
  // A timer set after the read starts runs before the command can end, which waits for it.
  const gate = join(dir, 'gate')
  const read = readScreen(
    shows(['sh', '-c', 'while [ ! -e "$0" ]; do sleep 0.01; done; echo read', gate]),
    at,
    2000,
  )
  await new Promise((done) => setTimeout(done, 0))
  writeFileSync(gate, '')
  expect(await read).toBe('read\n')
  // A process that exits mid-read takes the command with it: its write end of `hold` closes, and
  // the reader of it ends. `ready` says the command is past opening it and starting what it started,
  // which the kill ends too: a child forked as the group's SIGKILL comes can miss it (macOS; how
  // often went with the load) and hold `hold` for its 30 seconds.
  const [hold, ready] = [join(dir, 'hold'), join(dir, 'ready')]
  for (const fifo of [hold, ready]) expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0)
  const reader = Bun.spawn(['cat', hold], { stdout: 'ignore' })
  const script = join(dir, 'exits.ts')
  const command = ['sh', '-c', 'exec 3>"$0"; sleep 30 & echo ready > "$1"; wait', hold, ready]
  writeFileSync(
    script,
    `import { readScreen } from ${JSON.stringify(resolve(import.meta.dir, 'screens.ts'))}
void readScreen([{ name: 'p', env: 'PANE', command: ${JSON.stringify(command)} }], { plugin: 'p', value: '', env: {} }, 60000)
Bun.spawnSync(['cat', ${JSON.stringify(ready)}])
process.exit(0)
`,
  )
  expect(await Bun.spawn(['bun', script]).exited).toBe(0)
  expect(await reader.exited).toBe(0)
})

test('a plugin’s command that ignores SIGTERM ends as a SIGTERM ends this process, which has a handler of its own as the web page’s server does', async () => {
  const dir = tmp.make('nod-screen-term-')
  const [hold, ready] = [join(dir, 'hold'), join(dir, 'ready')]
  for (const fifo of [hold, ready]) expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0)
  const reader = Bun.spawn(['cat', hold], { stdout: 'ignore' })
  const script = join(dir, 'server.ts')
  const command = [
    'sh',
    '-c',
    // sleep keeps SIGTERM ignored, and starts before `ready` as above.
    'trap "" TERM; exec 3>"$0"; sleep 30 & echo ready > "$1"; wait',
    hold,
    ready,
  ]
  // Vite's is a `once` handler (8.x), gone as the signal comes, and the server exits later.
  writeFileSync(
    script,
    `import { readScreen } from ${JSON.stringify(resolve(import.meta.dir, 'screens.ts'))}
process.once('SIGTERM', () => setTimeout(() => process.exit(0), 1000))
void readScreen([{ name: 'p', env: 'PANE', command: ${JSON.stringify(command)} }], { plugin: 'p', value: '', env: {} }, 60000)
Bun.spawnSync(['cat', ${JSON.stringify(ready)}])
console.log('reading')
`,
  )
  const server = Bun.spawn(['bun', script], { stdout: 'pipe' })
  const said = await server.stdout.getReader().read()
  expect(new TextDecoder().decode(said.value)).toBe('reading\n')
  server.kill('SIGTERM')
  await server.exited
  expect(await reader.exited).toBe(0)
})

// A session as nod open records it, with a socket named as Claude Code names its own.
const session = (socket: string | null, screen: object | null = null): Session => ({
  id: 1,
  sessionKey: 'key-a',
  role: 'project',
  name: 'Release',
  cwd: '/work',
  socket,
  createdAt: 'at',
  screen: screen === null ? null : JSON.stringify(screen),
})

test('a session runs while its socket is there and the Claude Code it is named after has not ended', () => {
  const dir = tmp.make('nod-screen-socks-')
  const at = (name: string): string => {
    const path = join(dir, name)
    writeFileSync(path, '')
    return path
  }
  const ended = Bun.spawnSync(['true']).pid
  expect(running(null)).toBe(false)
  expect(running(session(null))).toBe(false)
  expect(running(session(join(dir, `${process.pid}-gone.sock`)))).toBe(false)
  expect(running(session(at(`${process.pid}.sock`)))).toBe(true)
  // A crash leaves the socket behind.
  expect(running(session(at(`${ended}.sock`)))).toBe(false)
  // A name with no pid in it counts while it is there.
  expect(running(session(at('inbox.sock')))).toBe(true)
  // pid 1 is the system's, which nod may not signal: it runs.
  expect(running(session(at('1.sock')))).toBe(true)
})

test('a running session is busy or idle by the end of its transcript in the account, or on alone without one; then its screen plugin', () => {
  const dir = tmp.make('nod-screen-state-')
  const account = join(dir, 'account')
  const socket = join(dir, `${process.pid}.sock`)
  writeFileSync(socket, '')
  const screen = { plugin: 'orca', value: 'term_1', env: {} }
  expect(sessionState(session(join(dir, 'gone.sock'), screen), account)).toBe('off')
  expect(sessionState(session(socket), account)).toBe('on')
  expect(sessionState(session(socket, screen), account)).toBe('on · screen orca')
  expect(sessionState(session(socket, { looked: ['TMUX_PANE'] }), account)).toBe('on')
  const folder = join(account, 'projects', '-work')
  mkdirSync(folder, { recursive: true })
  const said = (...lines: string[]): void =>
    writeFileSync(join(folder, 'key-a.jsonl'), `${lines.join('\n')}\n`)
  said(PROMPT, CALL)
  expect(sessionState(session(socket, screen), account)).toBe('on, busy · screen orca')
  said(PROMPT, REPLY, STOP_HOOKS, END, ...AFTER)
  expect(sessionState(session(socket), account)).toBe('on, idle')
  // In the folder named after where it opened, found without going through the others: an account
  // whose folders cannot be listed has it too. Not there, the others are gone through.
  const projects = join(account, 'projects')
  chmodSync(projects, 0o311)
  try {
    expect(sessionState(session(socket), account)).toBe('on, idle')
  } finally {
    chmodSync(projects, 0o755)
  }
  expect(sessionState({ ...session(socket), cwd: '/elsewhere' }, account)).toBe('on, idle')
  said(...AFTER)
  expect(sessionState(session(socket), account)).toBe('on')
})

test('nod open sessions record where they show as they start, nod peek p<n> and nod peek <helper> read it there, and nod project shows how each stands', async () => {
  const home = tmp.make('nod-peek-')
  const account = join(home, 'account')
  const bin = tmp.make('nod-peek-bin-')
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const {
    CLAUDECODE: _,
    CLAUDE_CODE_SESSION_ID: __,
    NOD_TASK: ___,
    NOD_ACTOR: ____,
    CLAUDE_CODE_MESSAGING_SOCKET: _____,
    ...shell
  } = process.env
  // In no terminal a default plugin knows.
  for (const key of DEFAULT_SCREENS.flatMap((d) => [d.env, ...(d.pass ?? [])])) delete shell[key]
  const env = { ...shell, NOD_HOME: home, CLAUDE_CONFIG_DIR: account }
  const nod = (...args: string[]) => {
    const r = Bun.spawnSync(['bun', cli, ...args], { env })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const refused = (why: string, ...args: string[]): void => {
    const r = nod(...args)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(why)
  }
  const hook = async (
    key: string,
    socket: string,
    vars: Record<string, string>,
    event = 'SessionStart',
  ) => {
    const proc = Bun.spawn(['bun', cli, 'hook', 'inbox'], {
      env: { ...env, ...vars, CLAUDE_CODE_MESSAGING_SOCKET: socket },
      stdin: new Blob([JSON.stringify({ session_id: key, hook_event_name: event })]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stdout).text()).toBe('')
    return new Response(proc.stderr).text()
  }
  // A terminal of its own: what it prints is the screen, a blank line in it as a terminal has one.
  const printer = join(bin, 'fake-term')
  writeFileSync(
    printer,
    '#!/bin/sh\necho "server=$FAKE_SERVER"\necho\necho\nfor a in "$@"; do echo "[$a]"; done\n',
    { mode: 0o755 },
  )
  const fake = { name: 'fake', env: 'FAKE_PANE', pass: ['FAKE_SERVER'], command: [printer, '{}'] }
  const plugins = join(home, 'screens.json')
  writeFileSync(plugins, JSON.stringify([fake]))
  const socket = join(home, `${process.pid}.sock`)
  const marker = join(home, 'ran')

  refused('p1 has no session: nod open p1 opens one', 'peek', 'p1')
  todos.addSession(p.id, 'key-a', home)
  refused(
    "nod knows of no Claude Code running p1's session: nod open p1 opens it, or any nod command run in it says where it takes messages if it runs",
    'peek',
    'p1',
  )
  writeFileSync(socket, '')
  todos.setSocket('key-a', socket)
  refused(
    `nod recorded no screen of p1's session: it opened before nod recorded screens, or with no hook that says where it shows (claude --resume, nod session claim) and no nod command run in it since found a screen plugin's variable; any nod command run in it records where it shows, as /exit and nod open p1 in its terminal again do (add the plugin of its terminal to ${plugins} if it is not there, README)`,
    'peek',
    'p1',
  )

  // Opened where none of the plugins' variables is set.
  expect(await hook('key-a', socket, {})).toBe('')
  expect(todos.latestSession(p.id)?.socket).toBe(socket)
  refused(
    `none of the variables the screen plugins looked for as p1's session opened (TMUX_PANE, FAKE_PANE, ORCA_TERMINAL_HANDLE, WEZTERM_PANE, KITTY_WINDOW_ID) was set there: add the plugin of that terminal to ${plugins} if it is not there (README); then any nod command run in it records where it shows, as /exit and nod open p1 in its terminal again do`,
    'peek',
    'p1',
  )

  // The value goes in as one word, whatever it holds; what it passes on as it was.
  const pane = `pane 1; touch ${marker} $(touch ${marker})`
  await hook('key-a', socket, { FAKE_PANE: pane, FAKE_SERVER: 'srv 2', OTHER: 'x' })
  expect(JSON.parse(todos.latestSession(p.id)?.screen ?? '')).toEqual({
    plugin: 'fake',
    value: pane,
    env: { FAKE_SERVER: 'srv 2' },
  })
  expect(nod('peek', 'p1')).toEqual({ code: 0, out: `server=srv 2\n[${pane}]\n`, err: '' })
  expect(existsSync(marker)).toBe(false)

  // A helper, by its name.
  todos.addSession({ role: 'helper', name: 'docs', project: p.id }, 'key-h', home)
  const helperSocket = join(home, 'docs', `${process.pid}.sock`)
  mkdirSync(join(home, 'docs'))
  writeFileSync(helperSocket, '')
  await hook('key-h', helperSocket, { FAKE_PANE: 'pane 2' })
  expect(nod('peek', 'docs').out).toBe('server=\n[pane 2]\n')
  expect(nod('peek', 'docs', '--role', 'helper', '--project', 'p1').out).toBe('server=\n[pane 2]\n')
  refused('no task or helper named nobody: nod peek takes', 'peek', 'nobody')
  refused('no project p9', 'peek', 'p9')

  // How each stands: on, by their transcripts in the account, and the plugin peek reads them by.
  const shown = (): string[] =>
    nod('project', 'p1')
      .out.split('\n')
      .filter((l) => /^ {2}(session|helper)/.test(l))
  expect(shown()).toEqual([
    '  session on · screen fake',
    '  helper docs on · screen fake · 0 unfinished tasks · no description',
  ])
  const folder = join(account, 'projects', 'somewhere')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'key-a.jsonl'), `${[PROMPT, CALL].join('\n')}\n`)
  writeFileSync(join(folder, 'key-h.jsonl'), `${[PROMPT, REPLY, END].join('\n')}\n`)
  expect(shown()).toEqual([
    '  session on, busy · screen fake',
    '  helper docs on, idle · screen fake · 0 unfinished tasks · no description',
  ])

  // The plugin's command fails, or is gone from the file since.
  writeFileSync(
    plugins,
    JSON.stringify([{ ...fake, command: ['sh', '-c', 'echo no pane >&2; exit 3'] }]),
  )
  refused(
    `could not read the screen of p1's session: the screen plugin fake's command ["sh","-c","echo no pane >&2; exit 3"] exited 3: no pane`,
    'peek',
    'p1',
  )
  writeFileSync(plugins, '[]')
  refused(
    'the screen plugin fake it opened with is not set now (only tmux, orca, wezterm, kitty)',
    'peek',
    'p1',
  )

  // A file that cannot be read keeps no session from starting: its socket is recorded, and the
  // default plugins' screens looked for alone.
  writeFileSync(plugins, '{')
  todos.setSocket('key-a', null)
  expect(await hook('key-a', socket, { FAKE_PANE: 'pane 3' })).toContain(
    `nod: ${plugins}: JSON Parse error`,
  )
  expect(todos.latestSession(p.id)).toMatchObject({
    socket,
    screen: JSON.stringify({ looked: DEFAULT_SCREENS.map((d) => d.env) }),
  })
  // nod peek says what is wrong with the file, not that a plugin is missing from it.
  refused(`${plugins}: JSON Parse error`, 'peek', 'p1')

  // Once it ended, there is nothing to read, and the end says nothing of a file it does not read.
  writeFileSync(plugins, JSON.stringify([fake]))
  await hook('key-a', socket, { FAKE_PANE: 'pane 1' })
  writeFileSync(plugins, '{')
  expect(await hook('key-a', socket, {}, 'SessionEnd')).toBe('')
  writeFileSync(plugins, JSON.stringify([fake]))
  expect(todos.latestSession(p.id)).toMatchObject({ socket: null, screen: null })
  refused(
    "nod knows of no Claude Code running p1's session: nod open p1 opens it, or any nod command run in it says where it takes messages if it runs",
    'peek',
    'p1',
  )
  expect(shown()[0]).toBe('  session off')
  // One that crashed leaves its socket recorded, whose file is gone.
  todos.setSocket('key-a', join(home, 'crashed', `${process.pid}.sock`))
  refused("no Claude Code runs p1's session now; nod open p1 opens it", 'peek', 'p1')
  todos.setSocket('key-a', null)

  // The same session again in a Claude Code with no hooks (claude --resume), in another terminal:
  // its first nod command says where it takes messages and where that terminal shows it, not the
  // terminal it showed in before; one where none of the plugins' variables is set, nowhere.
  const resume = (folder: string, vars: Record<string, string>): string => {
    mkdirSync(join(home, folder))
    const at = join(home, folder, `${process.pid}.sock`)
    writeFileSync(at, '')
    const inSession = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'key-a' }
    const r = Bun.spawnSync(['bun', cli, 'project', 'p1'], {
      env: { ...env, ...inSession, CLAUDE_CODE_MESSAGING_SOCKET: at, ...vars },
    })
    expect(r.exitCode).toBe(0)
    return at
  }
  const resumed = resume('again', { FAKE_PANE: 'pane 4' })
  expect(todos.latestSession(p.id)).toMatchObject({
    socket: resumed,
    screen: JSON.stringify({ plugin: 'fake', value: 'pane 4', env: {} }),
  })
  expect(nod('peek', 'p1').out).toBe('server=\n[pane 4]\n')
  const bare = resume('bare', {})
  expect(todos.latestSession(p.id)).toMatchObject({ socket: bare, screen: null })
  refused("nod recorded no screen of p1's session", 'peek', 'p1')
}, 60_000)

test('each default plugin has send commands; a line of a default’s name takes them only when it reads as the default does and gives none; ones of the wrong shape are refused', () => {
  const home = tmp.make('nod-screens-send-')
  const file = join(home, 'screens.json')
  for (const d of DEFAULT_SCREENS) expect(d.send?.length).toBeGreaterThan(0)
  // Orca's text is one word with its option, so one that starts with -- is no option of Orca's.
  expect(DEFAULT_SCREENS.find((d) => d.name === 'orca')?.send).toEqual([
    ['orca', 'terminal', 'send', '--terminal', '{}', '--text={text}', '--enter'],
  ])
  // The others read the text from stdin and put it in no word.
  for (const d of DEFAULT_SCREENS.filter((d) => d.name !== 'orca')) {
    expect(d.send?.flat().some((w) => w.includes('{text}'))).toBe(false)
  }
  const [tmux, orca] = DEFAULT_SCREENS
  if (tmux === undefined || orca === undefined) throw new Error('no defaults')
  const { send: _, ...readOnly } = orca
  // As README listed Orca's line before nod came with it: the default, send commands and all.
  writeFileSync(file, JSON.stringify([readOnly]))
  expect(screenPlugins(home)).toEqual(DEFAULT_SCREENS)
  // Another command or variable may reach another pane: none of the default's send commands.
  const otherServer = {
    ...tmux,
    command: ['tmux', '-L', 'other', 'capture-pane', '-p', '-t', '{}'],
  }
  const { send: __, ...otherRead } = otherServer
  const otherVariable = { ...readOnly, env: 'ORCA_PANE' }
  writeFileSync(file, JSON.stringify([otherRead, otherVariable]))
  const [ownTmux, ownOrca] = screenPlugins(home)
  expect(ownTmux).toEqual(otherRead)
  expect(ownOrca).toEqual(otherVariable)
  // Its own send commands, as it has them.
  const ownSend = { ...otherRead, send: [['tmux', '-L', 'other', 'send-keys', '-t', '{}', 'x']] }
  writeFileSync(file, JSON.stringify([ownSend]))
  expect(screenPlugins(home)[0]).toEqual(ownSend)
  // None, given: a default's terminal nod reads but does not type into.
  writeFileSync(file, JSON.stringify([{ ...readOnly, send: [] }]))
  expect(screenPlugins(home).find((p) => p.name === 'orca')?.send).toEqual([])
  for (const send of [[[]], ['tmux'], 'tmux', [['tmux', 1]]]) {
    writeFileSync(file, JSON.stringify([{ ...readOnly, send }]))
    expect(() => screenPlugins(home)).toThrow(file)
  }
})

test('a plugin’s send commands run in order, each with the text inside its words and on its stdin, with no shell; the first that fails says so, without the text, and stops the rest', async () => {
  const dir = tmp.make('nod-screen-send-')
  const marker = join(dir, 'ran')
  // Writes each of its words and then its stdin, as it got them.
  const script = join(dir, 'record')
  writeFileSync(
    script,
    '#!/bin/sh\n{ for a in "$@"; do printf "[%s]" "$a"; done; printf " stdin="; cat; printf "\\n"; } >> "$0.log"\n',
    { mode: 0o755 },
  )
  // What a shell, a replacement pattern or a mark of nod's would read: none of it is read.
  const text = `say "hi"; touch ${marker} $(touch ${marker}) \`touch ${marker}\` '$& $$ {} {text}\nline two\t`
  const value = 'pane {text} $&'
  const at = { plugin: 'p', value, env: {} }
  const sends = (send: string[][]): ScreenPlugin[] => [
    { name: 'p', env: 'PANE', command: ['true'], send },
  ]
  await typeInto(
    sends([
      [script, 'one', '{}', '--text={text}'],
      [script, 'two', '{text}{}'],
    ]),
    at,
    text,
  )
  expect(readFileSync(`${script}.log`, 'utf8')).toBe(
    `[one][${value}][--text=${text}] stdin=${text}\n[two][${text}${value}] stdin=${text}\n`,
  )
  expect(existsSync(marker)).toBe(false)
  rmSync(`${script}.log`)

  // The second fails: the third does not run, and the error names it with `{text}` as it is.
  const failing = sends([
    [script, 'one'],
    ['sh', '-c', 'echo boom >&2; exit 3', '{text}'],
    [script, 'three'],
  ])
  const failed = typeInto(failing, at, text)
  await expect(failed).rejects.toThrow(
    `the screen plugin p's send command ["sh","-c","echo boom >&2; exit 3","{text}"] (2 of 3, after those before it ran) exited 3: boom; the text may be in its prompt: look at its screen before sending again`,
  )
  expect(await failed.catch((e: Error) => e.message.includes('say "hi"'))).toBe(false)
  expect(readFileSync(`${script}.log`, 'utf8')).toBe(`[one] stdin=${text}\n`)
  // The first that fails typed nothing, unless it ran out of time with its work done.
  const first = typeInto(sends([['sh', '-c', 'exit 4']]), at, text)
  await expect(first).rejects.toThrow(
    `the screen plugin p's send command ["sh","-c","exit 4"] exited 4: nothing on stderr`,
  )
  await expect(first).rejects.not.toThrow('may be in its prompt')
  await expect(typeInto(sends([['sleep', '10']]), at, text, 200)).rejects.toThrow(
    `the screen plugin p's send command ["sleep","10"] did not end in 200 ms; the text may be in its prompt: look at its screen before sending again`,
  )
  await expect(typeInto([{ name: 'p', env: 'PANE', command: ['true'] }], at, text)).rejects.toThrow(
    'the screen plugin p has no send commands',
  )
  await expect(typeInto(failing, { ...at, plugin: 'gone' }, text)).rejects.toThrow(
    'the screen plugin gone it opened with is not set now (only p)',
  )
})

test('the session page types into the terminal of a session that runs, once its screen shows no dialog the keys could answer; else, and when it cannot, it says why and sends nothing', async () => {
  const home = tmp.make('nod-send-session-')
  const todos = new Todos(new Ledger(home))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  // A terminal whose pane shows what the file `screen` holds now, and whose send commands write
  // what they got to the file `sent`.
  const [screen, sent] = [join(home, 'screen'), join(home, 'sent')]
  const record = join(home, 'record')
  writeFileSync(
    record,
    `#!/bin/sh\n{ printf "[%s]" "$@"; printf " stdin="; cat; printf "\\n"; } >> "${sent}"\n`,
    { mode: 0o755 },
  )
  const fake = {
    name: 'fake',
    env: 'FAKE_PANE',
    command: ['cat', screen],
    send: [
      [record, '{}', '{text}'],
      [record, '{}', 'Enter'],
    ],
  }
  const plugins = join(home, 'screens.json')
  writeFileSync(plugins, JSON.stringify([fake]))
  writeFileSync(screen, IDLE)
  const socket = join(home, `${process.pid}.sock`)
  writeFileSync(socket, '')
  todos.addSession(p.id, 'key-a', home)
  todos.setSocket(
    'key-a',
    socket,
    undefined,
    JSON.stringify({ plugin: 'fake', value: 'pane-1', env: {} }),
  )
  const send = (text: string) => sendSession(home, todos, p.id, null, text)
  const took = () => (existsSync(sent) ? readFileSync(sent, 'utf8') : null)

  // Control characters go, but newline and tab, and the blank at the ends; lines stay one message.
  await send('\n  fix it;\x1b[201~ now\r\n\tand test\n\n')
  expect(took()).toBe(
    '[pane-1][fix it;[201~ now\n\tand test] stdin=fix it;[201~ now\n\tand test\n[pane-1][Enter] stdin=fix it;[201~ now\n\tand test\n',
  )
  rmSync(sent)
  for (const nothing of ['', '  \n ', '\x1b\x07']) {
    await expect(send(nothing)).rejects.toThrow('nothing to send')
  }
  // A session nod open opened has a name, at the end of the rule above its prompt.
  writeFileSync(screen, NAMED)
  await send('go on')
  expect(took()).toBe('[pane-1][go on] stdin=go on\n[pane-1][Enter] stdin=go on\n')
  rmSync(sent)

  // A dialog the keys and the Enter could answer: a permission prompt, or one nod closes for its
  // workers. In a named session its rule shows above it, or under it.
  const refused =
    "p1's session shows a dialog, which the keys and the Enter could answer, so nod sent nothing: answer it in its terminal, then send again"
  for (const shown of [
    dialog('rm -rf build'),
    `${labeled('demo')}\n${dialog('rm -rf build')}`,
    `${dialog('rm -rf build')}\n${labeled('demo')}\n`,
    // One whose only rule is the named one.
    `${labeled('demo')}\n${dialog('rm -rf build').split('\n').slice(3).join('\n')}`,
  ]) {
    writeFileSync(screen, shown)
    await expect(send('yes')).rejects.toThrow(refused)
  }
  const compacting =
    ' We recommend compacting earlier\n ❯ Keep\n ↑/↓ choose · ←/→ change size · enter confirm · esc not now\n'
  for (const shown of [
    `text\n${compacting}\n`,
    `text\n${labeled('demo')}\n${compacting}\n`,
    `text\n${compacting}${labeled('demo')}\n`,
  ]) {
    writeFileSync(screen, shown)
    await expect(send('yes')).rejects.toThrow(refused)
  }
  expect(took()).toBeNull()
  // A screen it cannot read is no screen without a dialog.
  rmSync(screen)
  await expect(send('yes')).rejects.toThrow(
    `could not read the screen of p1's session to see that Claude Code's prompt takes the keys there, so nod sent nothing: the screen plugin fake's command ["cat","${screen}"] exited 1:`,
  )
  // No Claude Code prompt at its foot: the keys would go to whatever has them.
  const noPrompt = `nod sees no Claude Code prompt at the foot of p1's screen (another program in its terminal, bash or memory mode, or a screen nod does not know), where the keys would go as they are, so nod sent nothing: type there`
  for (const other of ['❯ \n', IDLE.replace('❯ ', '! ')]) {
    writeFileSync(screen, other)
    await expect(send('yes')).rejects.toThrow(noPrompt)
  }
  expect(took()).toBeNull()
  writeFileSync(screen, IDLE)
  // A send command that fails.
  writeFileSync(
    plugins,
    JSON.stringify([{ ...fake, send: [['sh', '-c', 'echo no pane >&2; exit 2', '{}']] }]),
  )
  await expect(send('yes')).rejects.toThrow(
    `could not send to p1's session: the screen plugin fake's send command ["sh","-c","echo no pane >&2; exit 2","pane-1"] exited 2: no pane`,
  )
  // It typed nothing, so it does not say the text may be there.
  await expect(send('yes')).rejects.not.toThrow('may be in its prompt')
  // A plugin with no send commands: the page knows before it sends.
  const { send: _, ...readOnly } = fake
  writeFileSync(plugins, JSON.stringify([readOnly]))
  const noSend = `the screen plugin fake has no send commands, so nod cannot type into its terminal: add them to ${plugins} (README), or type there`
  await expect(send('yes')).rejects.toThrow(noSend)
  expect(cannotSend(home, 'fake')).toBe(noSend)
  expect(cannotSend(home, 'orca')).toBeNull()
  expect(cannotSend(home, 'gone')).toBeNull()
  writeFileSync(plugins, '{')
  expect(cannotSend(home, 'fake')).toBeNull()
  await expect(send('yes')).rejects.toThrow(`${plugins}: JSON Parse error`)
  writeFileSync(plugins, JSON.stringify([fake]))
  expect(cannotSend(home, 'fake')).toBeNull()

  // A Claude Code stopped by Ctrl+Z, or one nod cannot tell is not: its last screen, prompt and all,
  // may be above its shell's.
  writeFileSync(plugins, JSON.stringify([fake]))
  const tell = (command: string[]) => {
    PROCESS_STATE.command = command
  }
  try {
    tell(['echo', 'T'])
    await expect(send('yes')).rejects.toThrow(
      "the Claude Code of p1's session is stopped (Ctrl+Z), so its terminal's keys go to the shell: nod sent nothing. fg there brings it back",
    )
    tell(['sh', '-c', 'echo no such process >&2; exit 1', 'ps'])
    await expect(send('yes')).rejects.toThrow(
      `nod could not tell whether the Claude Code of p1's session is stopped (Ctrl+Z), when its terminal's keys go to the shell, so nod sent nothing: sh -c echo no such process >&2; exit 1 ps ${process.pid} exited 1: no such process`,
    )
    tell([join(home, 'no-ps')])
    await expect(send('yes')).rejects.toThrow('could not start')
    tell(['echo', 'S'])
    // A socket whose name holds no pid, of no Claude Code nod knows.
    const named = join(home, 'named.sock')
    writeFileSync(named, '')
    todos.setSocket(
      'key-a',
      named,
      undefined,
      JSON.stringify({ plugin: 'fake', value: 'pane-1', env: {} }),
    )
    await expect(send('yes')).rejects.toThrow('its socket names no process')
    todos.setSocket(
      'key-a',
      socket,
      undefined,
      JSON.stringify({ plugin: 'fake', value: 'pane-1', env: {} }),
    )
  } finally {
    tell(['echo', 'S'])
  }
  expect(took()).toBeNull()

  // Where nod cannot tell its terminal, or no Claude Code runs it: as nod peek says.
  todos.setSocket('key-a', socket, undefined, null)
  await expect(send('yes')).rejects.toThrow("nod recorded no screen of p1's session")
  rmSync(socket)
  await expect(send('yes')).rejects.toThrow("no Claude Code runs p1's session now")
  await expect(sendSession(home, todos, p.id, 'docs', 'yes')).rejects.toThrow(
    'no helper named docs',
  )
  expect(took()).toBeNull()
})

test('Claude Code’s prompt shows when its first line is right under the last rule but one, which may end in the session’s name, with the last under it; a shell, its modes, a dialog and other programs do not', () => {
  const box = (line: string) => `╭${'─'.repeat(40)}╮\n│ ${line.padEnd(39)}│\n╰${'─'.repeat(40)}╯`
  for (const shown of [
    IDLE,
    // A draft of several lines, a turn going on above it, and the prompt as it was drawn before.
    `✻ Thinking… (esc to interrupt)\n\n${RULE}\n❯ first line\n  second line\n${RULE}\n  ⏵⏵ auto mode on\n  ctx 12%\n\n\n`,
    // A session with a name at the end of the rule above: any letters, a helper's, with tags.
    NAMED,
    IDLE.replace(RULE, labeled('릴리스 준비')),
    IDLE.replace(RULE, labeled('Release · docs')),
    IDLE.replace(RULE, labeled('a ─ b')),
    IDLE.replace(RULE, labeled('fast mode  demo')),
    IDLE.replace(RULE, labeled('fast mode')),
    // A name too long for the line, cut short with no ─ before it, and Claude Code's suggestion in
    // the prompt (dim on the terminal, plain in what nod reads), as a worker's copy of its session
    // showed them (2.1.340).
    IDLE.replace(RULE, ' 릴리스를 준비하고 문서를 고치는 긴 이름의 세션… ─').replace(
      '❯ ',
      '❯ run the tests again',
    ),
  ]) {
    expect([shown, promptOn(shown)]).toEqual([shown, true])
  }
  for (const shown of [
    '',
    '❯ ',
    'user@host ~ % ',
    // A shell under the last screen of a Claude Code that ended or stopped there.
    `${IDLE}user@host ~ % `,
    `${IDLE}~/work\n❯ `,
    `${IDLE}zsh: suspended  claude\nuser@host ~ % `,
    // A quote between rules (a pager), a shell's next line, and the prompt drawn long before.
    `${RULE}\n> quoted line\n${RULE}\n`,
    `${RULE}\n> \n${RULE}\n`,
    `${box('> ')}\n  ? for shortcuts`,
    // A shell's prompt of two lines, with a rule of its own above it.
    `╭─ ~/work ${'─'.repeat(30)} 12:00 ─╮\n╰─ ❯ `,
    // Bash and memory mode.
    IDLE.replace('❯ ', '! ls'),
    IDLE.replace('❯ ', '# note'),
    // A dialog, under which no prompt is drawn.
    dialog('rm -rf build'),
    `${IDLE}${dialog('rm -rf build')}`,
    // A named session's last screen with a shell under it, and above a dialog it draws its rule.
    `${NAMED}user@host ~ % `,
    `${NAMED}~/work\n❯ `,
    `${labeled('demo')}\n${dialog('rm -rf build')}`,
    `${NAMED}${labeled('demo')}\n${dialog('rm -rf build')}`,
    // Under a dialog, even one with a name that knownDialog reads as a prompt there.
    `${IDLE} We recommend compacting earlier\n ❯ Keep\n ↑/↓ choose · ←/→ change size · enter confirm · esc not now\n${labeled('❯ demo')}`,
    // Labels Claude Code does not draw so, or that nod does not take: one on the rule under the
    // prompt, one at the start of the rule (a draft taller than the prompt, History), one that
    // leaves too short a rule.
    `${RULE}\n❯ \n${labeled('demo')}\n  ? for shortcuts\n`,
    IDLE.replace(RULE, `─── ↑ 3 more ${'─'.repeat(40)} demo ─`),
    IDLE.replace(RULE, `─── History 2/5 ${'─'.repeat(44)}`),
    IDLE.replace(RULE, `${'─'.repeat(9)} demo ─`),
    IDLE.replace(RULE, `${'─'.repeat(20)} demo`),
    // No ─ before a label that is not cut short, or one at the start of its line.
    IDLE.replace(RULE, ' demo ─'),
    IDLE.replace(RULE, 'demo… ─'),
  ]) {
    expect([shown, promptOn(shown)]).toEqual([shown, false])
  }
})

test('sends to one pane go one at a time, in the order they came, whatever came of the one before', async () => {
  const order: string[] = []
  const gates: (() => void)[] = []
  // A send that says it began, and ends once let go: the test lets each go, so the order is its own.
  const send =
    (name: string, fails = false) =>
    () =>
      new Promise<string>((done, fail) => {
        order.push(`${name} began`)
        gates.push(() => {
          order.push(`${name} ended`)
          if (fails) fail(new Error(`${name} failed`))
          else done(name)
        })
      })
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  const a = inTurn('pane-1', send('a', true))
  const b = inTurn('pane-1', send('b'))
  const other = inTurn('pane-2', send('other'))
  await flush()
  // b waits for a; another pane's does not.
  expect(order).toEqual(['a began', 'other began'])
  gates.shift()?.()
  await expect(a).rejects.toThrow('a failed')
  await flush()
  expect(order).toEqual(['a began', 'other began', 'a ended', 'b began'])
  gates.shift()?.()
  gates.shift()?.()
  expect(await b).toBe('b')
  expect(await other).toBe('other')
  // None left waiting: the next goes at once.
  const c = inTurn('pane-1', send('c'))
  await flush()
  expect(order.at(-1)).toBe('c began')
  gates.shift()?.()
  expect(await c).toBe('c')
})

// Whether ps runs here: a sandbox may keep it from starting (macOS's is setuid: «Operation not
// permitted» in a nod worker's), and then nod cannot tell a stopped Claude Code (stopped).
function psRuns(): boolean {
  try {
    return Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(process.pid)]).exitCode === 0
  } catch {
    return false
  }
}
if (!psRuns()) console.warn('skipping the test of a stopped Claude Code: ps cannot run here')

test.skipIf(!psRuns())(
  'the session page sends nothing to a Claude Code stopped by Ctrl+Z, whose last screen, prompt and all, stays above its shell’s',
  async () => {
    const home = tmp.make('nod-send-stopped-')
    const todos = new Todos(new Ledger(home))
    const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
    const [screen, sent] = [join(home, 'screen'), join(home, 'sent')]
    writeFileSync(screen, IDLE)
    const fake = {
      name: 'fake',
      env: 'FAKE_PANE',
      command: ['cat', screen],
      send: [['sh', '-c', 'cat > "$0"', sent]],
    }
    writeFileSync(join(home, 'screens.json'), JSON.stringify([fake]))
    // The Claude Code: a process of the test's, its socket named after it.
    const claude = Bun.spawn(['sleep', '30'])
    const socket = join(home, `${claude.pid}.sock`)
    writeFileSync(socket, '')
    todos.addSession(p.id, 'key-a', home)
    const at = JSON.stringify({ plugin: 'fake', value: 'pane-1', env: {} })
    todos.setSocket('key-a', socket, undefined, at)
    const send = () => sendSession(home, todos, p.id, null, 'yes')
    PROCESS_STATE.command = PS
    try {
      process.kill(claude.pid, 'SIGSTOP')
      await expect(send()).rejects.toThrow(
        "the Claude Code of p1's session is stopped (Ctrl+Z), so its terminal's keys go to the shell: nod sent nothing. fg there brings it back",
      )
      expect(existsSync(sent)).toBe(false)
      process.kill(claude.pid, 'SIGCONT')
      await send()
      expect(readFileSync(sent, 'utf8')).toBe('yes')
    } finally {
      PROCESS_STATE.command = ['echo', 'S']
      claude.kill('SIGKILL')
    }
  },
)

test('each default plugin splits its pane, the new one on the right; a line of a default’s name takes the default’s split as it takes its send commands, and none of another read', () => {
  const home = tmp.make('nod-screens-split-')
  const file = join(home, 'screens.json')
  expect(Object.fromEntries(DEFAULT_SCREENS.map((d) => [d.name, d.split]))).toEqual({
    tmux: ['tmux', 'split-window', '-d', '-h', '-t', '{}', 'sh', '-c', '{command}'],
    orca: [
      'orca',
      'terminal',
      'split',
      '--terminal',
      '{}',
      '--direction',
      'vertical',
      '--command={command}',
    ],
    wezterm: [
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
    kitty: [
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
  })
  const [tmux, orca] = DEFAULT_SCREENS
  if (tmux === undefined || orca === undefined) throw new Error('no defaults')
  const { send: _, split: __, ...readOnly } = orca
  const orcaOf = (): ScreenPlugin | undefined => screenPlugins(home).find((p) => p.name === 'orca')
  // A line that reads as the default and gives neither: the default, split and all.
  writeFileSync(file, JSON.stringify([readOnly]))
  expect(orcaOf()).toEqual(orca)
  // Its own send commands, and the default's split.
  const ownSend = [['orca', 'terminal', 'send', '--terminal', '{}', '--text={text}']]
  writeFileSync(file, JSON.stringify([{ ...readOnly, send: ownSend }]))
  expect(orcaOf()).toEqual({ ...orca, send: ownSend })
  // Its own split, and none, given.
  const ownSplit = ['orca', 'terminal', 'split', '--terminal', '{}', '--command={command}']
  writeFileSync(file, JSON.stringify([{ ...readOnly, split: ownSplit }]))
  expect(orcaOf()).toEqual({ ...orca, split: ownSplit })
  writeFileSync(file, JSON.stringify([{ ...readOnly, split: [] }]))
  expect(orcaOf()?.split).toEqual([])
  // Another variable may reach another pane: none of the default's.
  writeFileSync(file, JSON.stringify([{ ...readOnly, env: 'ORCA_PANE' }]))
  expect(orcaOf()).toEqual({ ...readOnly, env: 'ORCA_PANE' })
  for (const split of ['tmux', [['tmux']], [1]]) {
    writeFileSync(file, JSON.stringify([{ ...readOnly, split }]))
    expect(() => screenPlugins(home)).toThrow(file)
  }
})

test('nod splits the pane a session shows in by its plugin’s split command; else it says why', () => {
  const home = '/nod-home'
  const file = join(home, 'screens.json')
  const splits: ScreenPlugin = {
    name: 'a',
    env: 'A_PANE',
    command: ['a'],
    split: ['a', '{}', '--run={command}'],
  }
  const none: ScreenPlugin = { name: 'b', env: 'B_PANE', command: ['b'], split: [] }
  const blind: ScreenPlugin = { name: 'd', env: 'D_PANE', command: ['d'], split: ['d', '{}'] }
  const plugins = [splits, none, { name: 'c', env: 'C_PANE', command: ['c'] }, blind]
  const at = (plugin: string) => ({ plugin, value: 'p1', env: { X: 'y' } })
  expect(splitTarget(home, plugins, at('a'))).toEqual(at('a'))
  expect(splitTarget(home, plugins, null)).toBe('nod recorded no screen of it')
  expect(splitTarget(home, plugins, { looked: ['A_PANE', 'B_PANE'] })).toBe(
    `none of the screen plugins' variables (A_PANE, B_PANE) was set where it shows: add its terminal's plugin to ${file} (README)`,
  )
  expect(splitTarget(home, plugins, at('gone'))).toBe(
    'the screen plugin gone it shows by is not set now',
  )
  for (const name of ['b', 'c']) {
    expect(splitTarget(home, plugins, at(name))).toBe(
      `the screen plugin ${name} has no split command: add one to ${file} (README)`,
    )
  }
  // A split whose new pane would not run the line.
  expect(splitTarget(home, plugins, at('d'))).toBe(
    `the screen plugin d's split command has no {command}, where the new pane's line goes: add it in ${file} (README)`,
  )
})

test('the line a split pane runs is nod’s words by this nod, in the folder, with the PATH, home and account; each word whole in sh', () => {
  const dir = tmp.make('nod-open-line-')
  const cwd = join(dir, "it's here")
  mkdirSync(cwd)
  const env = { PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: '/acct one', HOME: '/h' }
  const name = `o'k $(touch ${join(dir, 'ran')}) \`x\` "y"`
  const args = ['open', name, '--role', 'helper', '--orchestrator', 'lead']
  expect(openLine(['/bin/bun', '/nod/cli.ts'], args, '/w', 'rel/home', env)).toBe(
    `cd '/w' && PATH='/usr/bin:/bin' NOD_HOME='${resolve('rel/home')}' CLAUDE_CONFIG_DIR='/acct one' '/bin/bun' '/nod/cli.ts' 'open' 'o'\\''k $(touch ${join(dir, 'ran')}) \`x\` "y"' '--role' 'helper' '--orchestrator' 'lead'`,
  )
  // No account given: the one the pane's shell has.
  expect(openLine(['nod'], ['open', 'x'], '/w', '/home', { PATH: '/bin' })).toBe(
    `cd '/w' && PATH='/bin' NOD_HOME='/home' 'nod' 'open' 'x'`,
  )
  // Run by sh, a nod that prints where it runs, with what, and its words.
  const nod = ['sh', '-c', 'pwd; echo "$NOD_HOME|$CLAUDE_CONFIG_DIR"; printf "[%s]\\n" "$@"', 'sh']
  const ran = Bun.spawnSync(['sh', '-c', openLine(nod, args, cwd, dir, env)], { env: {} })
  expect(ran.stdout.toString()).toBe(
    `${cwd}\n${dir}|/acct one\n${args.map((a) => `[${a}]`).join('\n')}\n`,
  )
  expect(existsSync(join(dir, 'ran'))).toBe(false)
})

test('a split runs the plugin’s split command with the line in its words, with no shell; one Orca says may still open is waited for, not split again; one that fails says why, and that its pane may still open when it ran out of time or the wait failed', async () => {
  const dir = tmp.make('nod-split-')
  const calls = join(dir, 'calls')
  // A terminal that splits once it is asked to wait for the pane it said may still open.
  const term = join(dir, 'term')
  writeFileSync(
    term,
    `#!/bin/sh
printf '%s|' "$@" >> ${calls}; echo "$SERVER" >> ${calls}
case "$*" in
  *lost*--retry-split*) echo 'Nothing was split' >&2; exit 3 ;;
  *--retry-split*) exit 0 ;;
  *slow*) sleep 5 ;;
  *late*|*lost*) echo 'Timed out waiting for split pane handle: pane leaf-7 in tab t1 may still open and run its command.' >&2
    echo 'Next: Do not split again. With an orca CLI that has --retry-split, re-run the same command with --retry-split leaf-7 to wait for this pane and get its handle.' >&2
    exit 1 ;;
  *bad*) echo 'no such pane' >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  )
  const plugin: ScreenPlugin = {
    name: 'term',
    env: 'TERM_PANE',
    pass: ['SERVER'],
    command: ['true'],
    // A mark of no text of nod's, as an object's own key, stays as it is.
    split: [term, '--pane={}', '{constructor}', '{command}'],
  }
  const at = (value: string) => ({ plugin: 'term', value, env: { SERVER: 's1' } })
  const line = "cd '/w' && 'nod' 'open' 'x; y'"
  await splitPane([plugin], at('p1'), line)
  expect(readFileSync(calls, 'utf8')).toBe(`--pane=p1|{constructor}|${line}|s1\n`)
  rmSync(calls)
  await splitPane([plugin], at('late'), line)
  expect(readFileSync(calls, 'utf8')).toBe(
    `--pane=late|{constructor}|${line}|s1\n--pane=late|{constructor}|${line}|--retry-split|leaf-7|s1\n`,
  )
  await expect(splitPane([plugin], at('bad'), line)).rejects.toThrow(
    `the screen plugin term's split command ["${term}","--pane=bad","{constructor}","{command}"] exited 2: no such pane`,
  )
  const mayOpen = '; its pane may still open and run the line: look for it first'
  await expect(splitPane([plugin], at('bad'), line)).rejects.not.toThrow(mayOpen)
  await expect(splitPane([plugin], at('lost'), line)).rejects.toThrow(
    `the screen plugin term's split command ["${term}","--pane=lost","{constructor}","{command}"] with --retry-split leaf-7 exited 3: Nothing was split${mayOpen}`,
  )
  await expect(splitPane([plugin], at('slow'), line, 200)).rejects.toThrow(
    `the screen plugin term's split command ["${term}","--pane=slow","{constructor}","{command}"] did not end in 200 ms${mayOpen}`,
  )
  await expect(splitPane([{ ...plugin, split: [] }], at('p1'), line)).rejects.toThrow(
    'the screen plugin term has no split command',
  )
  await expect(splitPane([plugin], { ...at('p1'), plugin: 'gone' }, line)).rejects.toThrow(
    'the screen plugin gone it opened with is not set now (only term)',
  )
})

test('nod open opens those of an orchestrator’s helpers no Claude Code runs', () => {
  const helper = (name: string): Session => ({ ...session(null), role: 'helper', name })
  const helpers = [helper('docs'), helper('notes'), helper('logs')]
  expect(closedHelpers(helpers, (s) => s.name === 'notes').map((s) => s.name)).toEqual([
    'docs',
    'logs',
  ])
  expect(closedHelpers([], () => false)).toEqual([])
})
