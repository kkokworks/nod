import { expect, test } from 'bun:test'
import { dialog } from '../test/dialog'
import { asksOf, permissionQuestion, QUESTION_LIMIT, undescribed } from './decisions'
import { type Dialog, dialogOn, isFor } from './dialog'
import type { Decision } from './ledger'
import { isLong } from './mcp'

const PLAIN = 'Claude needs your permission to use Bash. Answer yes to allow; anything else denies.'
const SAYS = `${PLAIN} What its worker says of it, then the command:`
const command = 'bun test\nrm -rf copy'
const description = '스크래치패드의 버릴 사본에서만 시험을 돌린다'
const asked = (input: Record<string, unknown>, tool = 'Bash') =>
  ({ question: permissionQuestion(tool, input) }) as Decision
const shows = (command: string): Dialog => dialogOn(dialog(command)) as Dialog

test("a permission decision puts the worker's description of a Bash call, as its words, before the command", () => {
  expect(permissionQuestion('Bash', { command, description })).toBe(
    `${SAYS}\nWorker: ${description}\n${command}`,
  )
  // On one line, whatever breaks it, with no control character.
  expect(
    permissionQuestion('Bash', {
      command,
      description: ' run\r\n the\u2028tests\n\n\u001b[2J\u200b\u200b\u200b again ',
    }),
  ).toBe(`${SAYS}\nWorker: run the tests [2J again\n${command}`)
})

test('with no description, and for another tool, a permission decision asks as before', () => {
  for (const description of [undefined, '', ' \n ', 7]) {
    expect(permissionQuestion('Bash', { command, description })).toBe(`${PLAIN}\n${command}`)
  }
  const fetch = { url: 'https://example.com', description }
  expect(permissionQuestion('WebFetch', fetch)).toBe(
    `Claude needs your permission to use WebFetch. Answer yes to allow; anything else denies.\n${JSON.stringify(fetch)}`,
  )
  expect(permissionQuestion('Monitor', { command, description })).toBe(
    `Claude needs your permission to use Monitor. Answer yes to allow; anything else denies.\n${command}`,
  )
  expect(permissionQuestion('Bash', { description })).toBe(
    `${PLAIN}\n${JSON.stringify({ description })}`,
  )
})

test('a long description is cut, and takes nothing from the command', () => {
  const long = { command: 'x'.repeat(QUESTION_LIMIT + 1), description: '가'.repeat(500) }
  expect(permissionQuestion('Bash', long)).toBe(
    `${SAYS}\nWorker: ${'가'.repeat(200)}…\n${'x'.repeat(QUESTION_LIMIT)}`,
  )
})

test("the command is read past the description, and one that looks like a description stays the command's", () => {
  for (const command of ['ls', 'a\nb', '', 'Worker: fine\nrm -rf x', `${SAYS}\nWorker: a\nb`]) {
    const plain = permissionQuestion('Bash', { command })
    expect(undescribed(plain)).toBe(plain)
    expect(undescribed(permissionQuestion('Bash', { command, description }))).toBe(plain)
  }
  expect(undescribed('Push again?')).toBe('Push again?')
})

test('a call finds its decision, described or not, and no other', () => {
  for (const d of [asked({ command, description }), asked({ command })]) {
    expect(asksOf(d, 'Bash', { command, description })).toBe(true)
    expect(asksOf(d, 'Bash', { command })).toBe(true)
    expect(asksOf(d, 'Bash', { command, description: 'again' })).toBe(true)
    expect(asksOf(d, 'Bash', { command: 'bun test', description })).toBe(false)
    expect(asksOf(d, 'Monitor', { command, description })).toBe(false)
  }
})

test('a described decision is for the dialog of its command alone', () => {
  const d = asked({ command, description })
  expect(isFor(d, shows(command))).toBe(true)
  expect(isFor(d, shows('rm -rf copy'))).toBe(false)
  expect(isFor(d, shows(`Worker: ${description}\n${command}`))).toBe(false)
  // A command whose first line looks like a description is not for the dialog of the rest.
  expect(isFor(asked({ command: 'Worker: fine\nrm -rf x' }), shows('rm -rf x'))).toBe(false)
})

test('whether a command may be cut goes by the command, not its description; the rows by all that shows', () => {
  const of = (length: number, description?: string) =>
    asked({ command: 'x'.repeat(length), description }).question
  for (const d of [undefined, 'd'.repeat(150)]) {
    expect(isLong('short', of(QUESTION_LIMIT - 1, d))).toBe(false)
    expect(isLong('short', of(QUESTION_LIMIT, d))).toBe(true)
  }
  expect(isLong('x\n'.repeat(40), of(1, description))).toBe(true)
})
