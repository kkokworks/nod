import { afterAll, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDirs } from '../test/tmp'
import { HIDES_DRAFT, onAsk, onShown, QUEUED_TURN_MS } from './hooks'
import { openSettings, workerSettings } from './settings'

const tmp = tempDirs()
afterAll(tmp.removeAll)
const cli = resolve(import.meta.dir, 'cli.ts')

const SESSION = 'f3a1c2d4-0000-4000-8000-000000000001'
// The hooks' times, in ms: fixed, so no test reads the clock.
const T = 1_800_000_000_000

// What Claude Code passes the hooks that keep what the session showed (MessageDisplay, docs of
// 2.1.346: the whole lines since the last call, of the message `message_id` in the turn
// `turn_id`), and the others by name.
const shows = (home: string, delta: string, turn = 'turn-1', at = T, message = 'm1') =>
  onShown(
    home,
    {
      hook_event_name: 'MessageDisplay',
      session_id: SESSION,
      turn_id: turn,
      message_id: message,
      delta,
    },
    at,
  )
const comes = (home: string, name: string, at: number, session = SESSION) =>
  onShown(home, { hook_event_name: name, session_id: session }, at)

const DRAFT = '> Hi all, the release moves to Friday.\n> Questions to me.\n'
const CODE = 'The message:\n\n```\nHi all, the release moves to Friday.\n```\n'

// The hook's input, its question's options with these previews.
const asked = (previews: (string | undefined)[] = [undefined, undefined], session = SESSION) => ({
  session_id: session,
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
// The verdict on a dialog in a turn that showed `texts`, one call each.
const judge = (texts: string[], event: Parameters<typeof onAsk>[1] = asked()) => {
  const home = tmp.make('nod-shown-')
  for (const text of texts) shows(home, text)
  return onAsk(home, event, T)
}

test('a question dialog with no preview, in a turn that showed a draft, is denied; with a preview, or with no draft, it gets no answer', () => {
  expect(judge(['Here it is:\n', DRAFT])).toEqual(HIDES_DRAFT)
  expect(judge(CODE.split(/(?<=\n)/))).toEqual(HIDES_DRAFT)
  // An indented quote, as in a list, and a last line with no newline (a message's last call).
  expect(judge(['Draft:\n  > Hi all.\n'])).toEqual(HIDES_DRAFT)
  expect(judge(['Draft:\n', '> Hi all.'])).toEqual(HIDES_DRAFT)
  // A preview on any option of any question shows the draft; a blank one shows nothing.
  expect(judge([DRAFT], asked([undefined, DRAFT]))).toBeNull()
  expect(judge([DRAFT], asked([' \n', '']))).toEqual(HIDES_DRAFT)
  // A multi-select question shows no preview, and a question with no options (a typed answer) none
  // either: neither shows the draft, beside a single-select one with a preview or alone.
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
  expect(judge([DRAFT], mixed(true, [DRAFT, DRAFT]))).toEqual(HIDES_DRAFT)
  expect(judge([DRAFT], mixed(false, [DRAFT, undefined]))).toBeNull()
  expect(judge([DRAFT], mixed(false, [undefined]))).toEqual(HIDES_DRAFT)
  // No draft: a plain question, inline code, a `>` inside a line. A message that ended mid-line
  // (its last call) and the next one's quote is one.
  expect(judge(['Which branch should the fix go on, `main` or `next`? a > b\n'])).toBeNull()
  expect(judge(['It ended here', '> Hi all.\n'])).toEqual(HIDES_DRAFT)
  expect(judge([])).toBeNull()
  // The deny is all the hook answers: never an allow.
  expect(HIDES_DRAFT.hookSpecificOutput.permissionDecision).toBe('deny')
})

test('the turn is what Claude Code showed under its turn_id: a draft before a tool call in it counts, an earlier turn does not', () => {
  const home = tmp.make('nod-shown-')
  // The person asked for a draft, and saw it as that turn ended.
  shows(home, 'Here it is:\n', 'turn-1', T)
  shows(home, DRAFT, 'turn-1', T + 100)
  comes(home, 'Stop', T + 1_000)
  // A turn that starts later and shows no draft, then asks: the earlier draft does not count.
  comes(home, 'UserPromptSubmit', T + 60_000)
  expect(onAsk(home, asked(), T + 61_000)).toBeNull()
  shows(home, 'Which branch?\n', 'turn-2', T + 62_000)
  expect(onAsk(home, asked(), T + 63_000)).toBeNull()
  // A draft it shows, then a tool call, a message that came in, more words: still this turn's.
  shows(home, CODE, 'turn-2', T + 64_000)
  comes(home, 'UserPromptSubmit', T + 65_000)
  shows(home, 'Read it. Shall I post it?\n', 'turn-2', T + 66_000)
  expect(onAsk(home, asked(), T + 67_000)).toEqual(HIDES_DRAFT)
  // A turn a Stop hook kept going goes on under its turn_id, in a new message: what it showed
  // before still counts.
  comes(home, 'Stop', T + 68_000)
  shows(home, 'One more thing.\n', 'turn-2', T + 70_000, 'm2')
  expect(onAsk(home, asked(), T + 80_000)).toEqual(HIDES_DRAFT)
  // The last call of a message that comes after the Stop (empty, or its last line) leaves the turn
  // ended: a turn the person starts minutes later does not count its draft.
  for (const last of ['', '> Questions to me.']) {
    const late = tmp.make('nod-shown-')
    shows(late, DRAFT, 'turn-1', T, 'm1')
    comes(late, 'Stop', T + 1_000)
    shows(late, last, 'turn-1', T + 1_100, 'm1')
    comes(late, 'UserPromptSubmit', T + 300_000)
    expect(onAsk(late, asked(), T + 301_000)).toBeNull()
  }
  // What a subagent or teammate shows or ends is not the main thread's, and does not end its turn.
  const sub = tmp.make('nod-shown-')
  const theirs = { session_id: SESSION, agent_id: 'a1' }
  onShown(sub, { ...theirs, hook_event_name: 'MessageDisplay', turn_id: 'a-turn', delta: DRAFT }, T)
  expect(onAsk(sub, asked(), T)).toBeNull()
  shows(sub, DRAFT, 'turn-1', T + 1_000)
  onShown(
    sub,
    { ...theirs, hook_event_name: 'MessageDisplay', turn_id: 'a-turn', delta: 'ok\n' },
    T,
  )
  onShown(sub, { ...theirs, hook_event_name: 'Stop' }, T + 2_000)
  expect(onAsk(sub, asked(), T + 60_000)).toEqual(HIDES_DRAFT)
  // Another session's draft is not this one's.
  expect(onAsk(home, asked(undefined, 'f3a1c2d4-0000-4000-8000-000000000002'), T)).toBeNull()
})

test("a turn that starts right after the previous one's Stop goes on from it: the person had no time to read the draft", () => {
  const drafted = () => {
    const home = tmp.make('nod-shown-')
    shows(home, DRAFT, 'turn-1', T - 80_000)
    comes(home, 'Stop', T)
    return home
  }
  // The next message starts a turn 0.19 s later, which asks 18 s on with no words of its own:
  // denied, as in the case this was made for. Up to QUEUED_TURN_MS it is the same.
  for (const gap of [190, QUEUED_TURN_MS]) {
    const home = drafted()
    comes(home, 'UserPromptSubmit', T + gap)
    expect(onAsk(home, asked(), T + 18_000)).toEqual(HIDES_DRAFT)
    // What it shows then goes with it, and the draft still counts.
    shows(home, 'Posting it now?\n', 'turn-2', T + 19_000)
    expect(onAsk(home, asked(), T + 20_000)).toEqual(HIDES_DRAFT)
    // Through several such turns.
    comes(home, 'Stop', T + 21_000)
    comes(home, 'UserPromptSubmit', T + 21_500)
    expect(onAsk(home, asked(), T + 40_000)).toEqual(HIDES_DRAFT)
  }
  // Later than that, the person had time to read it, whether the turn shows words or not.
  const later = drafted()
  comes(later, 'UserPromptSubmit', T + QUEUED_TURN_MS + 1)
  expect(onAsk(later, asked(), T + 18_000)).toBeNull()
  shows(later, 'Which branch?\n', 'turn-2', T + 19_000)
  expect(onAsk(later, asked(), T + 20_000)).toBeNull()
  // A turn with no UserPromptSubmit starts no later than its first words or the dialog: within
  // QUEUED_TURN_MS of the Stop it goes on, later not.
  expect(onAsk(drafted(), asked(), T + QUEUED_TURN_MS)).toEqual(HIDES_DRAFT)
  expect(onAsk(drafted(), asked(), T + QUEUED_TURN_MS + 1)).toBeNull()
  const shown = drafted()
  shows(shown, 'Posting it?\n', 'turn-2', T + 1_000)
  expect(onAsk(shown, asked(), T + 30_000)).toEqual(HIDES_DRAFT)
  // A second UserPromptSubmit before the turn shows words does not move its start.
  const twice = drafted()
  comes(twice, 'UserPromptSubmit', T + 190)
  comes(twice, 'UserPromptSubmit', T + 9_000)
  expect(onAsk(twice, asked(), T + 18_000)).toEqual(HIDES_DRAFT)
  // A turn that an API error ended (StopFailure) does not go on.
  const failed = tmp.make('nod-shown-')
  shows(failed, DRAFT, 'turn-1', T - 80_000)
  comes(failed, 'StopFailure', T)
  comes(failed, 'UserPromptSubmit', T + 190)
  expect(onAsk(failed, asked(), T + 1_000)).toBeNull()
  // A turn that started later and ended with no words of its own hands on nothing: the turn after
  // it, though quick, does not go back to the draft the person saw before (with its
  // UserPromptSubmit or with none).
  for (const prompted of [true, false]) {
    const quiet = drafted()
    if (prompted) comes(quiet, 'UserPromptSubmit', T + 60_000)
    comes(quiet, 'Stop', T + 70_000)
    if (prompted) comes(quiet, 'UserPromptSubmit', T + 70_500)
    expect(onAsk(quiet, asked(), T + 75_000)).toBeNull()
    shows(quiet, 'Posting it?\n', 'turn-3', T + 76_000)
    expect(onAsk(quiet, asked(), T + 77_000)).toBeNull()
  }
  // One that went on from it, though quiet, hands the draft on.
  const onward = drafted()
  comes(onward, 'UserPromptSubmit', T + 190)
  comes(onward, 'Stop', T + 10_000)
  comes(onward, 'UserPromptSubmit', T + 10_500)
  expect(onAsk(onward, asked(), T + 30_000)).toEqual(HIDES_DRAFT)
})

test('a session that showed nothing nod kept gets no answer; its end, start and resume remove what was kept, which only the person may read', () => {
  const home = tmp.make('nod-shown-')
  expect(onAsk(home, asked(), T)).toBeNull()
  // A Stop or a prompt with nothing shown yet keeps nothing.
  comes(home, 'Stop', T)
  comes(home, 'UserPromptSubmit', T)
  expect(existsSync(join(home, 'shown'))).toBe(false)
  shows(home, DRAFT)
  expect(readdirSync(join(home, 'shown'))).toEqual([`${SESSION}.json`])
  expect(statSync(join(home, 'shown')).mode & 0o777).toBe(0o700)
  expect(statSync(join(home, 'shown', `${SESSION}.json`)).mode & 0o777).toBe(0o600)
  // It keeps no text: only whether the turn showed a draft.
  expect(readFileSync(join(home, 'shown', `${SESSION}.json`), 'utf8')).not.toContain('Hi all')
  comes(home, 'SessionEnd', T)
  expect(readdirSync(join(home, 'shown'))).toEqual([])
  // A session killed with no SessionEnd: its start or resume removes it.
  shows(home, DRAFT)
  comes(home, 'SessionStart', T)
  expect(readdirSync(join(home, 'shown'))).toEqual([])
  expect(onAsk(home, asked(), T)).toBeNull()
  // A file that does not read as what was kept counts as none.
  writeFileSync(join(home, 'shown', `${SESSION}.json`), '{"turn":')
  expect(onAsk(home, asked(), T)).toBeNull()
  shows(home, 'Hello.\n')
  expect(onAsk(home, asked(), T)).toBeNull()
})

test('nod hook shown keeps what the session shows, printing nothing, and nod hook ask prints the deny for a hidden draft and nothing else, each exiting 0 whatever goes wrong', async () => {
  const home = tmp.make('nod-ask-home-')
  const run = async (event: string, stdin: string) => {
    const proc = Bun.spawn(['bun', cli, 'hook', event], {
      env: { ...process.env, NOD_HOME: home },
      stdin: new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    return new Response(proc.stdout).text()
  }
  const ask = (previews?: (string | undefined)[], session = SESSION) =>
    JSON.stringify({
      ...asked(previews, session),
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu_ask',
    })
  const display = (session: string) =>
    JSON.stringify({
      session_id: session,
      hook_event_name: 'MessageDisplay',
      turn_id: 'turn-1',
      message_id: 'm1',
      index: 0,
      final: false,
      delta: DRAFT,
    })
  expect(await run('shown', display(SESSION))).toBe('')
  expect(JSON.parse(await run('ask', ask()))).toEqual(HIDES_DRAFT)
  expect(await run('ask', ask(['a draft', undefined]))).toBe('')
  // A session ID that is no file name keeps nothing, and gets no answer.
  expect(await run('shown', display('../x'))).toBe('')
  expect(readdirSync(home).sort()).toEqual(['shown'])
  expect(await run('ask', ask(undefined, '../x'))).toBe('')
  expect(await run('ask', '{"tool_input": 3}')).toBe('')
  expect(await run('shown', 'not json')).toBe('')
  // Its other events print nothing either.
  for (const name of ['Stop', 'UserPromptSubmit', 'SessionStart']) {
    expect(await run('shown', JSON.stringify({ session_id: SESSION, hook_event_name: name }))).toBe(
      '',
    )
  }
  // Ten runs of nod, each starting Bun, on a machine busy with other work.
}, 30_000)

test("nod open's sessions get the hooks on AskUserQuestion and on what they show, but a relay's and a worker's do not", () => {
  const hooks = (settings: string) => JSON.parse(settings).hooks
  const shown = [{ hooks: [{ type: 'command', command: expect.stringMatching(/ hook shown$/) }] }]
  expect(hooks(openSettings())).toMatchObject({
    PreToolUse: [
      {
        matcher: 'AskUserQuestion',
        hooks: [{ type: 'command', command: expect.stringMatching(/ hook ask$/) }],
      },
    ],
    MessageDisplay: shown,
    Stop: shown,
    StopFailure: shown,
    UserPromptSubmit: shown,
  })
  expect(hooks(openSettings()).SessionEnd).toEqual([
    ...hooks(openSettings(true)).SessionEnd,
    ...shown,
  ])
  expect(Object.keys(hooks(openSettings(true))).sort()).toEqual(['SessionEnd', 'SessionStart'])
  expect(hooks(openSettings()).SessionStart).toEqual([
    ...hooks(openSettings(true)).SessionStart,
    { matcher: 'startup|resume', hooks: shown[0]?.hooks },
  ])
  expect(workerSettings(null, '/sockets', [])).not.toContain('AskUserQuestion')
  expect(workerSettings(null, '/sockets', [])).not.toContain('MessageDisplay')
})
