import { expect, test } from 'bun:test'
import { doneSearch, doneShown, SHOWN_MAX, sessionMessage, sessionRef } from './input'

const BAD = [-100, 0, 1.5, '100', null, SHOWN_MAX + 1]

test('the server takes counts from 1 to the most, and refuses the rest', () => {
  expect(doneShown({ done: 200, dropped: 100, collected: SHOWN_MAX })).toEqual({
    done: 200,
    dropped: 100,
    collected: SHOWN_MAX,
  })
  for (const bad of BAD) {
    expect(() => doneShown({ done: bad, dropped: 100, collected: 100 })).toThrow('done')
  }
  expect(() => doneShown({ done: 100, dropped: 100 })).toThrow('collected')
})

test('the address keeps the good counts and drops the bad ones', () => {
  expect(doneSearch({ done: 200, collected: SHOWN_MAX, other: 1 })).toEqual({
    done: 200,
    collected: SHOWN_MAX,
  })
  for (const bad of BAD) expect(doneSearch({ done: bad, dropped: 300 })).toEqual({ dropped: 300 })
})

test('a session’s screen is asked for by a project number and a helper’s name or null, and nothing else', () => {
  expect(sessionRef({ project: 3, helper: null })).toEqual({ project: 3, helper: null })
  expect(sessionRef({ project: 3, helper: 'docs' })).toEqual({ project: 3, helper: 'docs' })
  expect(() => sessionRef({ project: '3', helper: null })).toThrow('project must be an integer')
  expect(() => sessionRef({ project: 3 })).toThrow('helper must be text')
  expect(() => sessionRef({ project: 3, helper: ['docs'] })).toThrow('helper must be text')
  expect(() => sessionRef({ project: 3, helper: null, command: ['sh'] })).toThrow(
    'a session is named by no command',
  )
  expect(() => sessionRef('p3')).toThrow('session must be an object')
})

test('what is typed into a session is its project number, a helper’s name or null and the text, and nothing else', () => {
  expect(sessionMessage({ project: 3, helper: null, text: 'go on;\n$(x)' })).toEqual({
    project: 3,
    helper: null,
    text: 'go on;\n$(x)',
  })
  expect(sessionMessage({ project: 3, helper: 'docs', text: '' })).toEqual({
    project: 3,
    helper: 'docs',
    text: '',
  })
  expect(() => sessionMessage({ project: 3, helper: null })).toThrow('text must be text')
  expect(() => sessionMessage({ project: 3, helper: null, text: ['go'] })).toThrow(
    'text must be text',
  )
  expect(() => sessionMessage({ project: 3, helper: null, text: 'go', command: ['sh'] })).toThrow(
    'a session is named by no command',
  )
  expect(() => sessionMessage({ project: '3', helper: null, text: 'go' })).toThrow(
    'project must be an integer',
  )
  expect(() => sessionMessage('go')).toThrow('message must be an object')
})
