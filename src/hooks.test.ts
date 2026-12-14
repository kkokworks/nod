import { afterAll, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempDirs } from '../test/tmp'
import { HIDES_DRAFT, onAsk } from './hooks'
import { openSettings, workerSettings } from './settings'

const tmp = tempDirs()
afterAll(tmp.removeAll)
const cli = resolve(import.meta.dir, 'cli.ts')

const SESSION = 'f3a1c2d4-0000-4000-8000-000000000001'
const OTHER = 'f3a1c2d4-0000-4000-8000-000000000002'

// The hook's input as an interactive Claude Code 2.1.346 sends it, but for what onAsk does not
// read: its question's options with these previews, in the prompt `prompt`.
const asked = (
  previews: (string | undefined)[] = [undefined, undefined],
  prompt: string | undefined = 'prompt-1',
  session = SESSION,
) => ({
  session_id: session,
  ...(prompt === undefined ? {} : { prompt_id: prompt }),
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

test('a question dialog with no preview on a single-select question is sent back once; asked again the same in the same prompt, it shows', () => {
  const home = tmp.make('nod-ask-')
  expect(onAsk(home, asked())).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked())).toBeNull()
  expect(onAsk(home, asked())).toBeNull()
  // The deny is all the hook answers, never an allow, and it says how to have the dialog shown.
  expect(HIDES_DRAFT.hookSpecificOutput.permissionDecision).toBe('deny')
  expect(HIDES_DRAFT.hookSpecificOutput.permissionDecisionReason).toContain(
    'call AskUserQuestion again with the same questions, unchanged',
  )

  // A preview on any option of any single-select question shows what the person needs: no answer,
  // and nothing kept, so a dialog with none after it is still sent back.
  const shown = tmp.make('nod-ask-')
  expect(onAsk(shown, asked([undefined, DRAFT]))).toBeNull()
  expect(readdirSync(shown)).toEqual([])
  // A blank preview shows nothing.
  expect(onAsk(shown, asked([' \n', '']))).toEqual(HIDES_DRAFT)
  // A multi-select question shows no preview, and a question with no options (a typed answer) none
  // either: neither shows anything, beside a single-select one with a preview or alone.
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
  expect(onAsk(tmp.make('nod-ask-'), mixed(true, [DRAFT, DRAFT]))).toEqual(HIDES_DRAFT)
  expect(onAsk(tmp.make('nod-ask-'), mixed(false, [DRAFT, undefined]))).toBeNull()
  expect(onAsk(tmp.make('nod-ask-'), mixed(false, [undefined]))).toEqual(HIDES_DRAFT)
})

test('the same questions in another prompt, other questions, or another session are sent back once again; what is kept holds no words of them', () => {
  const home = tmp.make('nod-ask-')
  expect(onAsk(home, asked())).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked())).toBeNull()
  // The next prompt asks the same: once more.
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toBeNull()
  // Questions changed in anything, an option's words say: sent back, as is the earlier one after it.
  const changed = asked(undefined, 'prompt-2')
  const [question] = changed.tool_input.questions
  if (question === undefined) throw new Error('no question')
  question.options = [{ label: 'Post it', description: 'd' }]
  expect(onAsk(home, changed)).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toEqual(HIDES_DRAFT)
  // Another session's are its own.
  expect(onAsk(home, asked(undefined, 'prompt-2', OTHER))).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked(undefined, 'prompt-2'))).toBeNull()
  // With no prompt_id (none before the first prompt), the same questions again show.
  expect(onAsk(home, asked(undefined, undefined))).toEqual(HIDES_DRAFT)
  expect(onAsk(home, asked(undefined, undefined))).toBeNull()
  // One file a session, holding a digest only.
  expect(readdirSync(join(home, 'asked')).sort()).toEqual([SESSION, OTHER].sort())
  expect(readFileSync(join(home, 'asked', SESSION), 'utf8')).toMatch(/^[0-9a-f]{64}$/)
})

test('nod hook ask prints the deny once and nothing else, exiting 0 whatever goes wrong', async () => {
  const home = tmp.make('nod-ask-home-')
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
  const event = (previews?: (string | undefined)[], session = SESSION) =>
    JSON.stringify({
      ...asked(previews, 'prompt-1', session),
      transcript_path: '/transcript.jsonl',
      cwd: '/work',
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu_ask',
    })
  expect(JSON.parse(await run(event()))).toEqual(HIDES_DRAFT)
  expect(await run(event())).toBe('')
  expect(await run(event(['a draft', undefined]))).toBe('')
  // A session ID that is no file name gets no answer, and keeps nothing.
  expect(await run(event(undefined, '../x'))).toBe('')
  expect(readdirSync(home).sort()).toEqual(['asked'])
  expect(await run('{"tool_input": 3}')).toBe('')
  expect(await run('not json')).toBe('')
  // Six runs of nod, each starting Bun, on a machine busy with other work.
}, 20_000)

test("nod open's sessions get the hook on AskUserQuestion, but a relay's and a worker's do not", () => {
  const preToolUse = (settings: string) => JSON.parse(settings).hooks.PreToolUse
  expect(preToolUse(openSettings())).toEqual([
    {
      matcher: 'AskUserQuestion',
      hooks: [{ type: 'command', command: expect.stringMatching(/ hook ask$/) }],
    },
  ])
  expect(preToolUse(openSettings(true))).toBeUndefined()
  expect(JSON.parse(openSettings(true)).hooks.SessionStart).toEqual(
    JSON.parse(openSettings()).hooks.SessionStart,
  )
  expect(workerSettings(null, '/sockets', [])).not.toContain('AskUserQuestion')
})
