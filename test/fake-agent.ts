// Stands in for interactive `claude` in tests. Each message is a turn: words in its first line pick
// the reply, so context nod adds below cannot, and the hooks from --settings run as in Claude
// Code, UserPromptSubmit before it and Stop after, and a hook that blocks the stop starts a
// continuation. Between turns it reads what is typed
// into its terminal. Started with no message, it waits for one. Like Claude Code, it keeps a
// transcript in $CLAUDE_CONFIG_DIR (only when that is set, so a test never writes to the real one),
// refuses a new session the ID of one it has a transcript of, and an option it does not know. Like
// Claude Code (2.1.310), it queues each message typed, in the transcript too, and takes it out as a
// turn takes it in (`slow`) or runs it as a turn of its own.
// nod gives a worker a fixed environment, so the fake takes its switches from files in $NOD_HOME:
// with `fake-untrusted`, a new session first shows the trust dialog, and with `fake-untrusted-again`
// a resumed one does, as Claude Code asks about a repo once per account; with `fake-exit`, it exits
// as it starts, as Claude Code does without a login; while `fake-slow-start` is there, it gets no
// further than its start, as Claude Code waiting on a first-run screen; with `fake-offer`, it shows
// a dialog that takes the keys the next time it has nothing to do (offerDialog), once. Like Claude
// Code, it runs a SessionStart hook only for a start its matcher names (startup, resume, compact),
// and a turn whose first line starts with `compact` compacts the conversation first, as Claude Code
// does once it fills up. With `fake-temp`, a session, a review's too, keeps a temp folder where the
// settings in $CLAUDE_CONFIG_DIR say, as Claude Code does.
// Every launch, with its account, the names in its environment and how early it compacts, every
// turn, what a turn takes in while it runs, and what SessionStart hooks print is logged to
// $NOD_HOME/agent.log.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { projectFolder, tempFolder } from './projects'
import { GIT } from './remote'

type Hooks = Record<string, { matcher?: string; hooks: { command: string }[] }[]>

// A reset with its year, so a test knows it whenever it runs.
const LIMITED = "You've hit your weekly limit · resets Jan 3, 2099 at 7pm (Asia/Seoul)"
// What Claude Code prints on stderr once auto mode could not check some tool calls (2.1.340).
const UNCHECKED =
  'Error: Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, try again or use another permission mode. [auto_mode_unchecked]'
const ENTER = '\r'
const ESCAPE = '\x1b'
const DOWN = '\x1b[B'
// The options of claude nod passes a value with.
const VALUED = new Set([
  '--resume',
  '--session-id',
  '--settings',
  '--append-system-prompt',
  '--model',
  '--permission-mode',
])

const args = process.argv.slice(2)
// Like Claude Code (commander): before `--`, an argument that starts with `-` is an option; after
// it, the prompt.
const dashes = args.indexOf('--')
const options = dashes === -1 ? args : args.slice(0, dashes)
const flag = (name: string): string | null => {
  const i = options.indexOf(name)
  return i === -1 ? null : (options[i + 1] ?? null)
}
const resumed = flag('--resume')
const sessionId = resumed ?? flag('--session-id') ?? 'missing'
const hooks: Hooks = JSON.parse(flag('--settings') ?? '{}').hooks ?? {}
const home = process.env.NOD_HOME
if (!home) throw new Error('NOD_HOME is not set')
const log = (entry: object): void =>
  appendFileSync(join(home, 'agent.log'), `${JSON.stringify(entry)}\n`)
const prompt =
  dashes === -1
    ? (options.find((a, i) => !a.startsWith('-') && !VALUED.has(options[i - 1] ?? '')) ?? null)
    : (args[dashes + 1] ?? null)

// What a session keeps in its temp folder: the reviewer (headless) no scratchpad (2.1.330).
function keepTemp(name: string): void {
  if (!existsSync(join(home ?? '', 'fake-temp'))) return
  const settings = join(process.env.CLAUDE_CONFIG_DIR ?? '', 'settings.json')
  const { env } = JSON.parse(readFileSync(settings, 'utf8'))
  const dir = join(tempFolder(env.CLAUDE_CODE_TMPDIR, process.cwd(), sessionId), name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'kept.txt'), name)
}

// Like `claude -p`, which nod runs as the reviewer: the prompt comes on stdin and the reply is
// printed once. A brief with `review-strict` fails until ok.txt exists; `review-mute` gives no
// verdict; `review-notes` passes with two notes; `review-slow` takes a while; `review-hang` runs on until killed, unless ok.txt exists;
// `review-killed` is killed outright; `review-limited` exits 1 on a weekly usage limit, as Claude
// Code prints it, until a file `lifted` is in its folder; `review-unchecked` prints its reply, then
// exits 1 with why on stderr, as Claude Code does once auto mode could not check some tool calls.
// Like Claude Code under a user's UserPromptSubmit hook that
// screens for personal data, a brief with a value shaped like a national ID number is blocked
// before any model runs: it prints why, then the whole brief, and exits 0 (2.1.310). It logs the
// diff file its brief names as it reads it then, the folder it may read (--add-dir), as given
// and with its links resolved, and its settings.
if (args.includes('-p')) {
  const stdin = await Bun.stdin.text()
  keepTemp('tasks')
  const saved = /`([^`]+\.diff)`/.exec(stdin)?.[1]
  log({
    event: 'review',
    sessionId,
    message: stdin,
    diff: saved !== undefined && existsSync(saved) ? readFileSync(saved, 'utf8') : null,
    addDir: flag('--add-dir'),
    addDirReal: existsSync(flag('--add-dir') ?? '') ? realpathSync(flag('--add-dir') ?? '') : null,
    settings: flag('--settings'),
  })
  if (/\d{6}-\d{7}/.test(stdin)) {
    // Claude Code names the hook by its command, which may be a long inline script.
    const hook = `node -e '${'x'.repeat(5000)}' screen-pii`
    console.log(
      `UserPromptSubmit operation blocked by hook:\n[${hook}]: looks like a national ID number\n\n\nOriginal prompt: ${stdin}`,
    )
    process.exit(0)
  }
  if (stdin.includes('review-slow')) await Bun.sleep(3000)
  // A sleep, not a promise that never settles: with nothing else to wait on, Bun would just exit.
  if (stdin.includes('review-hang') && !existsSync('ok.txt')) await Bun.sleep(60_000)
  if (stdin.includes('review-killed')) process.kill(process.pid, 'SIGKILL')
  if (stdin.includes('review-limited') && !existsSync('lifted')) {
    console.log(LIMITED)
    process.exit(1)
  }
  let reply = 'NOD: done | looks right'
  if (stdin.includes('review-strict') && !existsSync('ok.txt')) {
    reply = 'ok.txt is missing.\nNOD: failed | ok.txt is missing'
  } else if (stdin.includes('review-mute')) {
    reply = 'Looks fine.'
  } else if (stdin.includes('review-notes')) {
    reply = `NOD: note | the report says two files, loosely\n**NOD: note | a typo**\n${reply}`
  }
  console.log(reply)
  if (stdin.includes('review-unchecked')) {
    console.error(UNCHECKED)
    process.exit(1)
  }
  process.exit(0)
}

// Raw mode, so Escape arrives on its own and Enter ends a message. A fake terminal
// (test/fake-terminals.ts) has no pseudo-terminal to put in it, and sends the keys as raw mode
// passes them.
const inputs: string[] = []
let typed = ''
let wake: () => void = () => {}
// While a turn is `deaf`, what is typed goes nowhere, as into a dialog that takes the keys.
let deaf = false
let lost = 0
// A dialog on the screen, which takes every key. `refusing`: keys it still refuses.
let dialog: { known: boolean; refusing: number } | null = null
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (chunk: Buffer) => {
  // An arrow key arrives as an escape sequence; read it as one key, not Escape and text.
  for (const ch of chunk.toString().replaceAll(DOWN, '\0')) {
    if (dialog !== null) {
      dialogKey(dialog, ch)
    } else if (ch === '\0') {
      inputs.push(DOWN)
    } else if (ch === ENTER && deaf) {
      lost++
      typed = ''
    } else if (ch === ENTER) {
      if (typed !== '') queue('enqueue', typed)
      inputs.push(typed === '' ? ENTER : typed)
      typed = ''
    } else if (ch === ESCAPE) {
      inputs.push(ESCAPE)
    } else {
      typed += ch
    }
  }
  wake()
})

// With `fake-offer`, between turns and with nothing queued, it shows a dialog: the one Claude Code
// shows to offer compacting earlier (2.1.319, its words), or with `unknown` in the file one nod does
// not know, as `fake-offer` says.
function offerDialog(): void {
  const file = join(home ?? '', 'fake-offer')
  if (inputs.length > 0 || !existsSync(file)) return
  const known = readFileSync(file, 'utf8') !== 'unknown'
  rmSync(file)
  dialog = { known, refusing: 0 }
  const lines = known
    ? [
        ' We recommend compacting earlier',
        '   Autocompact at ‹ 500k › tokens',
        ' ❯ Keep 1M tokens',
        ' ↑/↓ choose · ←/→ change size · enter confirm · esc not now',
      ]
    : [' A notice nod has not seen', ' ❯ Go on', ' enter to go on']
  process.stdout.write(`\x1b[2J\x1b[H${lines.join('\r\n')}\r\n`)
}

// As Claude Code's dialog takes a key (2.1.319's binary): what is pasted into it goes nowhere, and it
// refuses the two keys after that, here Enter and an Escape, a stray paste's guard. Past that Enter
// or an arrow picks, which changes the person's settings in the one nod knows, and Escape picks
// nothing. Nothing but a person's pick closes the one it does not know.
function dialogKey(shown: { known: boolean; refusing: number }, key: string): void {
  if (key !== ENTER && key !== ESCAPE && key !== '\0') {
    shown.refusing = 2
  } else if (shown.refusing > 0) {
    shown.refusing--
  } else if (key === ESCAPE && !shown.known) {
    return
  } else {
    if (key !== ESCAPE && shown.known) log({ event: 'picked', sessionId, message: key })
    dialog = null
    process.stdout.write('\x1b[2J\x1b[H')
  }
}

async function nextInput(): Promise<string> {
  while (true) {
    const input = inputs.shift()
    if (input !== undefined) return input
    await new Promise<void>((resolve) => {
      wake = resolve
    })
  }
}

// `on`: what a matcher picks hooks by (SessionStart's source, a tool's name); a group without a
// matcher always runs.
async function runHooks(event: string, payload: object, on?: string): Promise<string> {
  let out = ''
  for (const group of hooks[event] ?? []) {
    if (on !== undefined && group.matcher !== undefined && !group.matcher.split('|').includes(on)) {
      continue
    }
    for (const hook of group.hooks) {
      const proc = Bun.spawn(['sh', '-c', hook.command], {
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: 'pipe',
        env: process.env,
      })
      out += await new Response(proc.stdout).text()
      await proc.exited
    }
  }
  return out
}

// Where Claude Code keeps this session's transcript; null without a config dir.
function transcript(): string | null {
  const config = process.env.CLAUDE_CONFIG_DIR
  return config ? join(projectFolder(config, process.cwd()), `${sessionId}.jsonl`) : null
}

function keepTranscript(entry: object = {}): void {
  const file = transcript()
  if (file === null) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(entry)}\n`)
}

// A change to the queue of typed messages, kept as Claude Code keeps it.
const queue = (operation: string, content: string): void =>
  keepTranscript({ type: 'queue-operation', operation, content })

// Runs the SessionStart hooks for `source` and logs what they print, which Claude Code adds to the
// conversation.
async function sessionStart(source: string): Promise<void> {
  const context = await runHooks('SessionStart', { session_id: sessionId, source }, source)
  log({ event: 'session-start', sessionId, source, context })
}

async function turn(message: string, continuing: boolean): Promise<void> {
  // Like Claude Code, for each message it takes in, before the turn; not for a blocked stop's
  // continuation. What the hook prints would go into the conversation.
  if (!continuing) {
    const said = await runHooks('UserPromptSubmit', { session_id: sessionId, prompt: message })
    if (said !== '') log({ event: 'prompt-hook-said', sessionId, message: said })
  }
  // In this order: a test that ends it on seeing the turn expects a conversation to go on in. Without
  // the transcript the turn never began, and nod starts anew with nothing to decide (nextRun).
  keepTranscript({ type: 'user', message: { role: 'user', content: message } })
  log({ event: 'turn', sessionId, message })
  const head = message.split('\n')[0] ?? ''
  let reply = 'NOD: done | did it'
  // Background work still running as the turn stops, as Claude Code's Stop hook input lists it.
  let running: object[] = []
  if (head.startsWith('compact')) await sessionStart('compact')
  if (head.startsWith('hang')) {
    // A turn that goes on until something ends Claude Code.
    await new Promise(() => {})
  } else if (head.startsWith('stall')) {
    // Like Claude Code as an API error ends the turn: StopFailure in place of Stop. `stall on
    // <error>` names the error; a usage limit's by default. `… once ended`: only once the test
    // makes end.txt, so something can come while the turn runs.
    const error = /^stall on (\S+)/.exec(head)?.[1] ?? 'rate_limit'
    if (head.includes('once ended')) while (!existsSync('end.txt')) await Bun.sleep(50)
    await runHooks('StopFailure', {
      session_id: sessionId,
      error,
      last_assistant_message: `API Error: ${error}`,
    })
    return
  } else if (['slow', 'late', 'deaf'].some((w) => head.startsWith(w))) {
    // A turn that goes on until something is typed and the test makes end.txt. A `slow` one then
    // takes in what was typed, as Claude Code does at the turn's next tool call. A `late` one,
    // writing its last answer, ends with it still queued, as Claude Code gives the worker nothing
    // typed before that call. A `deaf` one loses it, as a dialog that takes the keys.
    deaf = head.startsWith('deaf')
    while (inputs.length + lost === 0 || !existsSync('end.txt')) await Bun.sleep(50)
    deaf = false
    lost = 0
    for (const input of head.startsWith('slow') ? inputs.splice(0) : []) {
      log({ event: 'heard', sessionId, message: input })
      queue('remove', input)
      keepTranscript({ type: 'attachment', attachment: { type: 'queued_command', prompt: input } })
    }
  } else if (head.includes('need-permission') && (await allowedByHook(head))) {
    reply = 'NOD: done | allowed by a hook'
  } else if (head.includes('need-permission')) {
    // Like Claude Code, only for a dialog still shown: one answered already notifies no one.
    if (inputs.length === 0) {
      await runHooks('Notification', {
        session_id: sessionId,
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission',
      })
    }
    // Like Claude Code: Escape denies and ends the turn on the spot, with no Stop hook.
    if ((await nextInput()) !== ENTER) {
      console.log('Interrupted · What should Claude do instead?')
      return
    }
    reply = 'NOD: done | allowed'
  } else if (head.startsWith('wait-background')) {
    // Stops to wait on a background agent it started, which never reports.
    reply = 'NOD: question | Waiting for the review'
    running = [{ type: 'subagent', description: 'review', status: 'running' }]
  } else if (head.includes('give-up')) {
    reply = 'NOD: failed | cannot do it'
  } else if (head.startsWith('NOD: run |')) {
    // Asks nod to run what its first line says, as it says it.
    reply = head
  } else if (head.includes('silent')) {
    reply = 'Stopped without a report.'
  } else if (head.includes('ask-first')) {
    reply = 'Should I go ahead?\n**NOD: question | May I proceed?**'
  } else if (/^tell n\d/.test(head)) {
    // Tells the task it names the rest of the line, as `NOD: tell n<task> <message>`.
    reply = `NOD: ${head}\nNOD: done | told`
  } else if (head.includes('capture')) {
    reply = [
      'NOD: in {"title": "Ask Kim again", "source": "chat", "key": "m1"}',
      '`NOD: in {"title": "Book the room", "link": "https://example.com/r"}`',
      ...(head.includes('capture-bad') ? ['NOD: in {"title": " "}'] : []),
      'NOD: done | captured',
    ].join('\n')
  }
  // A worker that fixes things once told what is wrong, or once a human says yes.
  if (head.includes('failed:') || head.includes('Human decision: yes')) {
    writeFileSync('ok.txt', 'ok')
  }
  // In a repo, it commits once told its changes are not committed.
  if (head.includes('not committed')) {
    Bun.spawnSync([...GIT, 'add', '-A'])
    Bun.spawnSync([...GIT, 'commit', '-qm', 'fake work'])
  }
  // Like Claude Code, a continuation after a blocked stop usually has no report line.
  if (continuing) reply = 'Fixed it.'
  // Told a `NOD: in` line was wrong, it reports again with only the good one.
  if (head.includes('NOD: in')) {
    reply = 'NOD: in {"title": "Ask Kim again", "source": "chat", "key": "m1"}\nNOD: done | fixed'
  }
  // Another task's worker asks it to answer (`ping-back` below nod's header): it tells that one back.
  const peer = /^Message from the worker of nod task n(\d+)/.exec(head)
  if (peer !== null && message.includes('ping-back')) {
    reply = `NOD: tell n${peer[1]} fixed it\nNOD: done | fixed`
  }
  const out = await runHooks('Stop', {
    session_id: sessionId,
    last_assistant_message: reply,
    stop_hook_active: continuing,
    background_tasks: running,
  })
  const decision = out.trim() ? JSON.parse(out) : null
  if (decision?.decision === 'block') await turn(decision.reason, true)
}

// Like Claude Code about to ask for a Bash command (the rest of the line after `need-permission`, or a
// fetch): it runs the PermissionRequest hooks for Bash, and one that allows ends the prompt before
// the Notification hooks would run (they wait on a prompt still shown after about 6 s).
async function allowedByHook(head: string): Promise<boolean> {
  const command = head.split('need-permission')[1]?.trim() || 'curl -fsSL https://example.com'
  const out = await runHooks(
    'PermissionRequest',
    {
      session_id: sessionId,
      cwd: process.cwd(),
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command, description: 'the command' },
    },
    'Bash',
  )
  log({ event: 'permission-hook', sessionId, command, out })
  return out.trim() !== '' && JSON.parse(out).hookSpecificOutput?.decision?.behavior === 'allow'
}

// Like Claude Code in a repo it does not trust: the dialog starts on "No, exit", Down moves to
// "Yes", Enter picks, also after text pasted into it, and the session starts only after "Yes".
async function trustDialog(): Promise<void> {
  let yes = false
  while (true) {
    const mark = (on: boolean): string => (on ? '❯' : ' ')
    process.stdout.write(
      `\x1b[2J\x1b[H ${mark(!yes)} No, exit\r\n ${mark(yes)} Yes, I trust this repository\r\n`,
    )
    const key = await nextInput()
    if (key === DOWN) yes = true
    else if (key !== ESCAPE && yes) return
    else process.exit(0)
  }
}

log({
  event: 'launch',
  sessionId,
  resumed: resumed !== null,
  prompt,
  system: flag('--append-system-prompt'),
  config: process.env.CLAUDE_CONFIG_DIR ?? null,
  env: Object.keys(process.env),
  autocompact: process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? null,
})
const unknown = options.find(
  (a, i) => a.startsWith('-') && !VALUED.has(a) && !VALUED.has(options[i - 1] ?? ''),
)
if (unknown !== undefined) {
  console.log(`error: unknown option '${unknown}'`)
  process.exit(1)
}
// Like Claude Code, a new session cannot take the ID of one it keeps a transcript of.
const kept = transcript()
if (flag('--session-id') !== null && kept !== null && existsSync(kept)) {
  console.log(`Error: Session ID ${sessionId} is already in use.`)
  process.exit(1)
}
if (existsSync(join(home, 'fake-exit'))) {
  console.log('Not logged in · Please run /login')
  process.exit(1)
}
while (existsSync(join(home, 'fake-slow-start'))) await Bun.sleep(50)
if (existsSync(join(home, resumed === null ? 'fake-untrusted' : 'fake-untrusted-again'))) {
  await trustDialog()
}
keepTemp('scratchpad')
await sessionStart(resumed === null ? 'startup' : 'resume')
if (prompt !== null) await turn(prompt, false)
while (true) {
  offerDialog()
  const input = await nextInput()
  queue('dequeue', input)
  await turn(input, false)
}
