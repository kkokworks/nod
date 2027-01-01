import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDirs } from '../test/tmp'
import { askedBack, asksBack, onAsk, SENT_BACK } from './hooks'
import { Ledger } from './ledger'
import { openSettings, workerSettings } from './settings'
import { quote } from './tmux'
import { Todos } from './todos'

// A test here starts nod as a process, some many times over, which takes seconds more where other work
// runs too, as nod's checks do.
setDefaultTimeout(30_000)

const tmp = tempDirs()
afterAll(tmp.removeAll)
const cli = resolve(import.meta.dir, 'cli.ts')

const SESSION = 'f3a1c2d4-0000-4000-8000-000000000001'
const OTHER = 'f3a1c2d4-0000-4000-8000-000000000002'

// The hook's input as an interactive Claude Code 2.1.346 sends it, but for what onAsk does not
// read: its question's options with these previews, in the prompt `prompt`.
const asked = (
  previews: (string | undefined)[] = [undefined, undefined],
  prompt: string | null = 'prompt-1',
  session = SESSION,
) => ({
  session_id: session,
  ...(prompt === null ? {} : { prompt_id: prompt }),
  tool_input: {
    questions: [
      {
        question: 'Post this?',
        header: 'Post',
        multiSelect: false,
        options: previews.map((preview, i) => ({
          label: `option ${i}`,
          description: 'd',
          ...(preview === undefined ? {} : { preview }),
        })),
      },
    ],
  },
})
const DRAFT = '> Hi all, the release moves to Friday.'

test('a question dialog with no preview on a single-select question is sent back once; asked again the same in the same prompt, it shows, and asked once more later, it is sent back once more', () => {
  const home = tmp.make('nod-ask-')
  expect(onAsk(home, asked())).toEqual(SENT_BACK)
  expect(onAsk(home, asked())).toBeNull()
  // Shown and answered, then asked again later in the turn (a draft may be written by then).
  expect(onAsk(home, asked())).toEqual(SENT_BACK)
  expect(onAsk(home, asked())).toBeNull()
  // The deny is all the hook answers, never an allow, and it says how to have the dialog shown.
  expect(SENT_BACK.hookSpecificOutput.permissionDecision).toBe('deny')
  expect(SENT_BACK.hookSpecificOutput.permissionDecisionReason).toContain(
    'call AskUserQuestion again with the same questions, unchanged',
  )
  // Not to put a draft in a preview: an interactive session refuses a call with one (2.1.346).
  expect(SENT_BACK.hookSpecificOutput.permissionDecisionReason).not.toContain('preview')

  // A call with a preview on any option of any single-select question, which an interactive session
  // refuses itself: no answer, and nothing kept, so a dialog with none after it is still sent back.
  const shown = tmp.make('nod-ask-')
  expect(onAsk(shown, asked([undefined, DRAFT]))).toBeNull()
  expect(readdirSync(shown)).toEqual([])
  // A blank preview shows nothing.
  expect(onAsk(shown, asked([' \n', '']))).toEqual(SENT_BACK)
  // A multi-select question's preview does not count, nor does a question with no options (a typed
  // answer) make one, beside a single-select one with a preview or alone.
  const mixed = (multiSelect: boolean, previews: (string | undefined)[]) => {
    const event = asked(previews)
    const [question] = event.tool_input.questions
    if (question === undefined) throw new Error('no question')
    return {
      ...event,
      tool_input: {
        questions: [
          { ...question, multiSelect },
          { question: 'Why?', multiSelect: false },
        ],
      },
    }
  }
  expect(onAsk(tmp.make('nod-ask-'), mixed(true, [DRAFT, DRAFT]))).toEqual(SENT_BACK)
  expect(onAsk(tmp.make('nod-ask-'), mixed(false, [DRAFT, undefined]))).toBeNull()
  expect(onAsk(tmp.make('nod-ask-'), mixed(false, [undefined]))).toEqual(SENT_BACK)
})

test('the same questions in another prompt, other questions, or another session are sent back once again; what is kept holds no words of them', () => {
  const home = tmp.make('nod-ask-')
  expect(onAsk(home, asked())).toEqual(SENT_BACK)
  expect(onAsk(home, asked())).toBeNull()
  // The next prompt asks the same: once more.
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(SENT_BACK)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toBeNull()
  // Questions changed in the words the dialog shows, an option's say, are another dialog; two
  // asked by turns, or in one message, each show when called again.
  const changed = asked(undefined, 'prompt-2')
  const [question] = changed.tool_input.questions
  if (question === undefined) throw new Error('no question')
  question.options = [{ label: 'Post it', description: 'd' }]
  expect(onAsk(home, changed)).toEqual(SENT_BACK)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(SENT_BACK)
  expect(onAsk(home, changed)).toBeNull()
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toBeNull()
  // The same words in another key order, or with multiSelect left at its default, are the same.
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(SENT_BACK)
  const [shown] = asked(undefined, 'prompt-2').tool_input.questions
  if (shown === undefined) throw new Error('no question')
  const { multiSelect: _, ...unset } = shown
  const reordered = Object.fromEntries(Object.entries(unset).reverse())
  const again = { ...asked(undefined, 'prompt-2'), tool_input: { questions: [reordered] } }
  expect(onAsk(home, again)).toBeNull()
  // Another session's are its own.
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(SENT_BACK)
  expect(onAsk(home, asked(undefined, 'prompt-2', OTHER))).toEqual(SENT_BACK)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toBeNull()
  // With no prompt_id (none before the first prompt), the same questions again show.
  expect(onAsk(home, asked(undefined, null))).toEqual(SENT_BACK)
  expect(onAsk(home, asked(undefined, null))).toBeNull()
  // One file a session, holding the latest prompt's ID and a digest a call sent back, no words.
  expect(readdirSync(join(home, 'asked')).sort()).toEqual([SESSION, OTHER].sort())
  // What was shown again is forgotten.
  expect(readFileSync(join(home, 'asked', SESSION), 'utf8')).toBe('')
  const [prompt, ...digests] = readFileSync(join(home, 'asked', OTHER), 'utf8').split('\n')
  expect(prompt).toBe('prompt-2')
  expect(digests).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])
  // Back in an earlier prompt, the same questions are sent back once again.
  expect(onAsk(home, asked(undefined, 'prompt-1'))).toEqual(SENT_BACK)
})

test('the same call twice, as the hook set by nod open and by the account under two commands runs, gets one answer and changes nothing', () => {
  // askedBack alone: what a file holds, then the answer to a call and what it holds after.
  let kept = ''
  const ask = (call: string | undefined, prompt = 'p1', digest = 'd1'): boolean => {
    const { back, keep } = askedBack(kept, prompt, call, digest)
    kept = keep
    return back
  }
  expect([ask('c1'), kept]).toEqual([true, 'p1 c1 back\nd1'])
  expect([ask('c1'), kept]).toEqual([true, 'p1 c1 back\nd1'])
  expect([ask('c2'), kept]).toEqual([false, 'p1 c2 shown'])
  expect([ask('c2'), kept]).toEqual([false, 'p1 c2 shown'])
  expect([ask('c3'), ask('c4', 'p1', 'd2'), kept]).toEqual([true, true, 'p1 c4 back\nd1\nd2'])
  // Another prompt keeps only its own.
  expect([ask('c5', 'p2'), kept]).toEqual([true, 'p2 c5 back\nd1'])
  // With no call ID, as before: the same questions again show.
  expect([ask(undefined, 'p3'), ask(undefined, 'p3'), kept]).toEqual([true, false, 'p3'])
  // A file of an earlier nod, its first line the prompt alone.
  kept = 'p4\nd1'
  expect([ask('c6', 'p4'), kept]).toEqual([false, 'p4 c6 shown'])

  // And through onAsk's file.
  const home = tmp.make('nod-ask-')
  const call = (id: string, prompt = 'prompt-1') => ({
    ...asked(undefined, prompt),
    tool_use_id: id,
  })
  expect(onAsk(home, call('toolu_1'))).toEqual(SENT_BACK)
  expect(onAsk(home, call('toolu_1'))).toEqual(SENT_BACK)
  expect(onAsk(home, call('toolu_2'))).toBeNull()
  expect(onAsk(home, call('toolu_2'))).toBeNull()
  expect(readFileSync(join(home, 'asked', SESSION), 'utf8')).toBe('prompt-1 toolu_2 shown')
  expect(onAsk(home, call('toolu_3'))).toEqual(SENT_BACK)
  // In another prompt the same questions are sent back once again, and one call ID matters there.
  expect(onAsk(home, call('toolu_4', 'prompt-2'))).toEqual(SENT_BACK)
  expect(onAsk(home, call('toolu_4', 'prompt-2'))).toEqual(SENT_BACK)
  expect(onAsk(home, call('toolu_5', 'prompt-2'))).toBeNull()
  // A file kept by an earlier nod, with no call ID, reads as it did.
  expect(onAsk(home, asked(undefined, 'prompt-3'))).toEqual(SENT_BACK)
  expect(onAsk(home, call('toolu_6', 'prompt-3'))).toBeNull()
})

test("the question dialog hook acts in a session nod knows but a relay's, and in none it does not, a worker's among them", () => {
  const todos = new Todos(new Ledger(tmp.make('nod-ask-')))
  const p = todos.addProject({ title: 'Release', outcome: null }, 'human')
  const id = (n: number) => `f3a1c2d4-0000-4000-8000-00000000001${n}`
  expect(asksBack(todos.addSession(p.id, id(1), '/w'))).toBe(true)
  expect(
    asksBack(todos.addSession({ role: 'helper', name: 'review', project: p.id }, id(2), '/w')),
  ).toBe(true)
  expect(asksBack(todos.addSession({ role: 'orchestrator', name: 'north' }, id(3), '/w'))).toBe(
    true,
  )
  expect(asksBack(todos.addSession({ role: 'relay', name: 'mail' }, id(4), '/w'))).toBe(false)
  expect(asksBack(todos.session(id(5)))).toBe(false)
})

test("nod hook ask prints the deny once and nothing else, in a session nod knows but a relay's alone, exiting 0 whatever goes wrong", async () => {
  const home = tmp.make('nod-ask-home-')
  // Set for the whole account (nod setup claude), the hook runs in sessions nod does not know too.
  const todos = new Todos(new Ledger(home))
  todos.addSession(todos.addProject({ title: 'Release', outcome: null }, 'human').id, SESSION, '/w')
  todos.addSession({ role: 'relay', name: 'mail' }, OTHER, '/w')
  const run = async (stdin: string) => {
    const proc = Bun.spawn(['bun', cli, 'hook', 'ask'], {
      env: { ...process.env, NOD_HOME: home },
      stdin: new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    return new Response(proc.stdout).text()
  }
  const event = (previews?: (string | undefined)[], session = SESSION, call = 'toolu_1') =>
    JSON.stringify({
      ...asked(previews, 'prompt-1', session),
      transcript_path: '/transcript.jsonl',
      cwd: '/work',
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: call,
    })
  expect(JSON.parse(await run(event()))).toEqual(SENT_BACK)
  expect(await run(event(undefined, SESSION, 'toolu_2'))).toBe('')
  expect(await run(event(['a draft', undefined], SESSION, 'toolu_3'))).toBe('')
  // A relay's, and a session nod does not know, keep nothing.
  expect(await run(event(undefined, OTHER))).toBe('')
  expect(await run(event(undefined, 'f3a1c2d4-0000-4000-8000-000000000009'))).toBe('')
  // A session ID that is no file name, or a prompt ID that is no line, gets no answer, and keeps
  // nothing.
  expect(await run(event(undefined, '../x'))).toBe('')
  expect(await run(JSON.stringify({ ...JSON.parse(event()), prompt_id: 'a\nb' }))).toBe('')
  expect(readdirSync(join(home, 'asked'))).toEqual([SESSION])
  expect(readFileSync(join(home, 'asked', SESSION), 'utf8')).toBe('prompt-1 toolu_2 shown')
  expect(await run('{"tool_input": 3}')).toBe('')
  expect(await run('not json')).toBe('')
  // Nine runs of nod, each starting Bun, on a machine busy with other work.
}, 30_000)

test("nod open's sessions get the hook on AskUserQuestion, but a relay's and a worker's do not; every one gets the outbox guard, named the same", () => {
  const preToolUse = (settings: string) => JSON.parse(settings).hooks.PreToolUse
  const guard = (matcher: string) => ({
    matcher,
    hooks: [
      {
        type: 'command',
        command: `NOD_HOME='/h' ${quote(process.execPath)} ${quote(cli)} hook guard`,
      },
    ],
  })
  const guards = [guard('Bash'), guard('mcp__.*')]
  expect(preToolUse(openSettings(false, '/h'))).toEqual([
    {
      matcher: 'AskUserQuestion',
      hooks: [{ type: 'command', command: expect.stringMatching(/ hook ask$/) }],
    },
    ...guards,
  ])
  expect(preToolUse(openSettings(true, '/h'))).toEqual(guards)
  expect(JSON.parse(openSettings(true)).hooks.SessionStart).toEqual(
    JSON.parse(openSettings()).hooks.SessionStart,
  )
  const worker = workerSettings(null, '/sockets', [], '/h')
  expect(worker).not.toContain('AskUserQuestion')
  // The same commands as the account's (nod setup claude), so a worker runs each once.
  expect(preToolUse(worker)).toEqual(guards)
})

test("nod open's hooks name nod's home, so the account's copy of them (nod setup claude) reaches the same ledger from a Claude Code started again with no NOD_HOME", async () => {
  const home = tmp.make("nod-open-hook-'home-")
  const todos = new Todos(new Ledger(home))
  todos.addSession(todos.addProject({ title: 'Release', outcome: null }, 'human').id, SESSION, '/w')
  const [start] = JSON.parse(openSettings(false, home)).hooks.SessionStart
  const { NOD_HOME: _, ...env } = process.env
  // Claude Code runs a command hook in a shell (sh -c). A HOME of its own, so the default home
  // (~/.nod) is no real one if the command lost its NOD_HOME.
  const run = async (more: Record<string, string>): Promise<void> => {
    const proc = Bun.spawn(['sh', '-c', start.hooks[0].command], {
      env: { ...env, HOME: tmp.make('nod-open-hook-home-'), ...more },
      stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: 'SessionStart' })]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toBe('')
  }
  await run({ CLAUDE_CODE_MESSAGING_SOCKET: '/socks/1.sock' })
  expect(todos.session(SESSION)?.socket).toBe('/socks/1.sock')
})
