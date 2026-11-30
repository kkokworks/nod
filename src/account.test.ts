import { afterAll, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { tempDirs } from '../test/tmp'
import {
  accountChanged,
  accountRule,
  configDir,
  openedIn,
  setAccountRule,
  shutDiffPanel,
} from './account'

const tmp = tempDirs()
afterAll(tmp.removeAll)

test("without a rule a worker gets the environment's config dir; a rule reads a file or a command, and nothing there means none", () => {
  const home = tmp.make('nod-account-')
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = '/from/env'
  try {
    expect(accountRule(home)).toBeNull()
    expect(configDir(home)).toBe('/from/env')
    // Without a rule each worker runs as the shell that started it; none is out of date.
    expect(accountChanged(home, '/elsewhere')).toBe(false)

    const current = join(home, 'current')
    writeFileSync(current, '  /accounts/b\n')
    setAccountRule(home, { file: current })
    expect(configDir(home)).toBe('/accounts/b')
    expect(accountChanged(home, '/accounts/a')).toBe(true)
    expect(accountChanged(home, '/accounts/b')).toBe(false)
    // A terminal that does not record its account cannot be compared.
    expect(accountChanged(home, null)).toBe(false)
    writeFileSync(current, '\n')
    expect(configDir(home)).toBeNull()
    expect(accountChanged(home, '')).toBe(false)

    setAccountRule(home, { command: 'echo /accounts/c' })
    expect(configDir(home)).toBe('/accounts/c')
    setAccountRule(home, { command: 'echo no account >&2; exit 3' })
    expect(() => configDir(home)).toThrow('exited 3: no account')
    setAccountRule(home, { file: join(home, 'missing') })
    expect(() => configDir(home)).toThrow('ENOENT')

    setAccountRule(home, null)
    expect(accountRule(home)).toBeNull()
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
  }
})

test("a session's folder is the one its transcript's folder is named after, not where it stood last", () => {
  const config = tmp.make('nod-opened-')
  const keep = (folder: string, session: string, lines: unknown[]): void => {
    const path = join(config, 'projects', folder)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'))
  }
  expect(openedIn(config, 'none')).toBeNull()
  keep('-work-app', 'moved', [
    { type: 'title' },
    { type: 'user', cwd: '/work/app/src' },
    { type: 'user', cwd: '/work/app' },
    { type: 'user', cwd: '/elsewhere' },
  ])
  expect(openedIn(config, 'moved')).toBe('/work/app')
  // A folder name says only what its characters were: the line says which they are.
  keep('-work-my-app', 'dashed', [{ cwd: '/work/my.app' }])
  expect(openedIn(config, 'dashed')).toBe('/work/my.app')
  // A long path's folder is cut, with a hash after.
  const long = `/${'a'.repeat(300)}`
  keep(`-${'a'.repeat(199)}-1x2y3z`, 'long', [{ cwd: long }])
  expect(openedIn(config, 'long')).toBe(long)
  // A quote inside a path, and a transcript with no line of its folder.
  keep('-a-b', 'quoted', [{ cwd: '/a"b' }])
  expect(openedIn(config, 'quoted')).toBe('/a"b')
  keep('-other', 'unsaid', [{ cwd: '/work/app' }, { type: 'user' }])
  expect(openedIn(config, 'unsaid')).toBeNull()
})

test('before Claude Code starts, nod puts diffSidebarOpen: false in the global config it reads once, leaving the rest byte for byte', () => {
  const config = tmp.make('nod-diff-config-')
  const home = tmp.make('nod-diff-home-')
  const env = { CLAUDE_CONFIG_DIR: config, HOME: home }
  const file = join(config, '.claude.json')
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  const read = () => readFileSync(file, 'utf8')
  // Keys in an order of their own, nested values, a secret, text past ASCII and a last newline.
  const kept = `{
  "numStartups": 3,
  "mcpServers": {
    "x": {
      "env": {
        "TOKEN": "s3cret"
      }
    }
  },
  "zeta": "ü 한",
  "alpha": [1, 2]`
  writeFileSync(file, `${kept}\n}\n`)
  chmodSync(file, 0o640)
  try {
    shutDiffPanel(env)
    expect(read()).toBe(`${kept},\n  "diffSidebarOpen": false\n}\n`)
    expect(Object.keys(JSON.parse(read()))).toEqual([
      'numStartups',
      'mcpServers',
      'zeta',
      'alpha',
      'diffSidebarOpen',
    ])
    expect(statSync(file).mode & 0o7777).toBe(0o640)
    expect(readdirSync(config)).toEqual(['.claude.json'])
    // Once there, false stays, and so does a true the person saved (/diff), as written.
    const shut = read()
    shutDiffPanel(env)
    expect(read()).toBe(shut)
    const open = '{"diffSidebarOpen":true,"a":1}'
    writeFileSync(file, open)
    shutDiffPanel(env)
    expect(read()).toBe(open)
    // An empty object, and one on a single line.
    writeFileSync(file, '{}')
    shutDiffPanel(env)
    expect(read()).toBe('{\n  "diffSidebarOpen": false\n}')
    writeFileSync(file, '{"a":1}')
    shutDiffPanel(env)
    expect(JSON.parse(read())).toEqual({ a: 1, diffSidebarOpen: false })
    // What does not parse, or is no object, Claude Code reports: nod leaves it.
    for (const left of ['{"numStartups": 3,', '', '[1]', 'null']) {
      writeFileSync(file, left)
      shutDiffPanel(env)
      expect(read()).toBe(left)
    }
    // Nor a BOM, nor bytes that are not UTF-8, which would not go back as they were.
    for (const left of [
      Buffer.from('﻿{"a":1}'),
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
    ]) {
      writeFileSync(file, left)
      shutDiffPanel(env)
      expect(readFileSync(file).equals(left)).toBe(true)
    }
    // A relative CLAUDE_CONFIG_DIR is Claude Code's to find from where it opens.
    writeFileSync(file, '{"a":1}')
    shutDiffPanel({ CLAUDE_CONFIG_DIR: relative(process.cwd(), config), HOME: home })
    expect(read()).toBe('{"a":1}')
    // A file that is not there is not made.
    rmSync(file)
    shutDiffPanel(env)
    expect(readdirSync(config)).toEqual([])
    // An old .config.json can stand in for .claude.json: both are left alone.
    writeFileSync(file, '{"a":1}')
    writeFileSync(join(config, '.config.json'), '{"b":2}')
    shutDiffPanel(env)
    expect(read()).toBe('{"a":1}')
    expect(readFileSync(join(config, '.config.json'), 'utf8')).toBe('{"b":2}')
    rmSync(join(config, '.config.json'))

    // Without CLAUDE_CONFIG_DIR it is .claude.json in the home folder.
    const atHome = join(home, '.claude.json')
    writeFileSync(atHome, '{"a":1}')
    shutDiffPanel({ HOME: home })
    expect(JSON.parse(readFileSync(atHome, 'utf8'))).toEqual({ a: 1, diffSidebarOpen: false })
    // A link stays a link, to the file that now has the key.
    rmSync(atHome)
    symlinkSync(file, atHome)
    shutDiffPanel({ HOME: home })
    expect(lstatSync(atHome).isSymbolicLink()).toBe(true)
    expect(JSON.parse(read())).toEqual({ a: 1, diffSidebarOpen: false })
    expect(errors).not.toHaveBeenCalled()
  } finally {
    errors.mockRestore()
  }
})

test('the diff panel setting goes in only if Claude Code has not written its global config since nod read it, and never stops the start', () => {
  const config = tmp.make('nod-diff-race-')
  const env = { CLAUDE_CONFIG_DIR: config }
  const file = join(config, '.claude.json')
  const [then, later] = [new Date(2_000_000_000_000), new Date(2_000_000_100_000)]
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    // Written over in place: the same size, but a new time.
    writeFileSync(file, '{"a":1}')
    utimesSync(file, then, then)
    shutDiffPanel(env, () => {
      writeFileSync(file, '{"a":2}')
      utimesSync(file, later, later)
    })
    expect(readFileSync(file, 'utf8')).toBe('{"a":2}')
    expect(readdirSync(config)).toEqual(['.claude.json'])
    // Renamed over, as Claude Code writes it: the same size and time, but another file.
    utimesSync(file, then, then)
    shutDiffPanel(env, () => {
      const next = join(config, 'next')
      writeFileSync(next, '{"a":3}')
      utimesSync(next, then, then)
      renameSync(next, file)
    })
    expect(readFileSync(file, 'utf8')).toBe('{"a":3}')
    expect(readdirSync(config)).toEqual(['.claude.json'])
    expect(errors).not.toHaveBeenCalled()

    // A folder nod cannot write in: it says where and why, not what the file holds, and goes on.
    writeFileSync(file, '{"TOKEN":"s3cret"}')
    chmodSync(config, 0o500)
    try {
      shutDiffPanel(env)
    } finally {
      chmodSync(config, 0o700)
    }
    expect(readFileSync(file, 'utf8')).toBe('{"TOKEN":"s3cret"}')
    expect(errors).toHaveBeenCalledTimes(1)
    const said = String(errors.mock.calls[0]?.[0])
    expect(said).toContain(`nod: left the diff panel setting in ${file} as it was: `)
    expect(said).not.toContain('s3cret')
    expect(readdirSync(config)).toEqual(['.claude.json'])
  } finally {
    errors.mockRestore()
  }
})
