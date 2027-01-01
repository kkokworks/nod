import { afterAll, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '../test/tmp'
import { fileTail, lastTurnLines, oldestOpenCall, toolRuns } from './transcript'

const tmp = tempDirs()
afterAll(tmp.removeAll)

// Transcript rows as Claude Code writes them (2.1.332), only what nod reads.
const row = (r: object): string => JSON.stringify(r)
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 18, 3, minute)).toISOString()
const PROMPT = row({ type: 'user', message: { content: 'Ship it' } })
const END = row({ type: 'system', subtype: 'turn_duration' })
const use = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })
const call = (id: string, name: string, minute: number): string =>
  row({ type: 'assistant', timestamp: at(minute), message: { content: [use(id, name)] } })
const result = (id: string): string =>
  row({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  })

test('the oldest call of the last turn with no result is found, by its tool and time', () => {
  const open = (...lines: string[]) => oldestOpenCall([...lines, ''])
  expect(open()).toBeNull()
  expect(open(PROMPT)).toBeNull()
  // At a dialog: the call, and nothing after it but rows that are no turn.
  const bash = { tool: 'Bash', at: at(1) }
  expect(open(PROMPT, call('a', 'Bash', 1))).toEqual(bash)
  expect(open(PROMPT, call('a', 'Bash', 1), row({ type: 'queue-operation' }))).toEqual(bash)
  expect(open(PROMPT, call('a', 'Bash', 1), result('a'))).toBeNull()
  // Of several made at once, in rows of their own or in one.
  const three = [call('a', 'Read', 1), call('b', 'Bash', 2), call('c', 'Edit', 3)]
  expect(open(PROMPT, ...three, result('a'), result('c'))).toEqual({ tool: 'Bash', at: at(2) })
  expect(open(PROMPT, ...three, result('a'))).toEqual({ tool: 'Bash', at: at(2) })
  const both = row({
    type: 'assistant',
    timestamp: at(1),
    message: { content: [use('a', 'Read'), use('b', 'Bash')] },
  })
  expect(open(PROMPT, both)).toEqual({ tool: 'Read', at: at(1) })
  // One left by a turn that ended, or before the person's next message, is none.
  expect(open(PROMPT, call('a', 'Bash', 1), END)).toBeNull()
  expect(open(PROMPT, call('a', 'Bash', 1), PROMPT)).toBeNull()
  expect(open(PROMPT, call('a', 'Bash', 1), END, PROMPT, call('b', 'Edit', 9))).toEqual({
    tool: 'Edit',
    at: at(9),
  })
  // A subagent's is its own.
  const side = row({ type: 'assistant', isSidechain: true, message: { content: [use('a', 'X')] } })
  expect(open(PROMPT, side)).toBeNull()
})

test('a tool left out is passed over, while toolRuns still says it runs, as it does of a row with no time', () => {
  const yields = [PROMPT, call('a', 'Yield', 1)]
  expect(oldestOpenCall(yields, ['Yield'])).toBeNull()
  expect(toolRuns(yields)).toBe(true)
  const also = [...yields, call('b', 'Bash', 2)]
  expect(oldestOpenCall(also, ['Yield'])).toEqual({ tool: 'Bash', at: at(2) })
  expect(oldestOpenCall(also)).toEqual({ tool: 'Yield', at: at(1) })
  const untimed = row({ type: 'assistant', message: { content: [use('a', 'Bash')] } })
  expect(toolRuns([PROMPT, untimed])).toBe(true)
  expect(toolRuns([PROMPT, untimed, result('a')])).toBe(false)
  expect(toolRuns([PROMPT, untimed, END])).toBe(false)
})

test('the end of a transcript is read back to where its last turn began', () => {
  const file = join(tmp.make('nod-turn-lines-'), 'key.jsonl')
  const long = row({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'x'.repeat(400_000) }] },
  })
  const turn = [PROMPT, call('a', 'Bash', 1), call('b', 'Read', 1), long]
  writeFileSync(file, `${[PROMPT, END, ...turn].join('\n')}\n`)
  // The last 256 KB alone hold neither the call nor the turn's start.
  expect(oldestOpenCall(fileTail(file))).toBeNull()
  expect(oldestOpenCall(lastTurnLines(file))).toEqual({ tool: 'Bash', at: at(1) })
})
