import { afterAll, expect, test } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirs } from '../test/tmp'
import { testTmux } from '../test/tmux'
import { tmuxTest } from '../test/tmux-server'
import { readScreen, TMUX_SCREEN, typeInto } from './screens'
import { homeId, Tmux } from './tmux'

// What nod reads of tmux itself. What nod does with its workers' terminals is tested without tmux
// (worker.test.ts, on test/fake-terminals.ts).
const tmp = tempDirs()
testTmux(tmp)
const home = tmp.make('nod-tmux-home-')
const tmux = Tmux.of(home)
// Also when a test fails before it ends its server.
afterAll(() => {
  tmux.killServer()
  tmp.removeAll()
})

test('a tmux that hangs fails a start before those it keeps from the ledger give up', () => {
  const bin = tmp.make('nod-hung-tmux-')
  writeFileSync(join(bin, 'tmux'), '#!/bin/sh\nexec sleep 60\n')
  chmodSync(join(bin, 'tmux'), 0o755)
  const { PATH } = process.env
  process.env.PATH = `${bin}:${PATH}`
  const began = Date.now()
  try {
    expect(() => tmux.start('hung', home, ['/bin/sleep', '30'], {})).toThrow(
      'tmux new-session failed: no answer in 4000ms',
    )
  } finally {
    process.env.PATH = PATH
  }
  expect(Date.now() - began).toBeLessThan(5000)
}, 15_000)

tmuxTest(
  'the sessions come in one call with the values nod keeps on each, unset ones empty and the last one whole',
  () => {
    tmux.start('kept', home, ['/bin/sleep', '30'], {})
    tmux.start('bare', home, ['/bin/sleep', '30'], {})
    tmux.setOption('kept', 'nod_restarting', '1')
    tmux.setOption('kept', 'nod_restart', 'the account is now /a b')

    expect(tmux.sessionOptions('nod_restarting', 'nod_restart')).toEqual(
      new Map([
        ['bare', ['', '']],
        ['kept', ['1', 'the account is now /a b']],
      ]),
    )
    expect(tmux.sessionOptions('nod_restart').get('kept')).toEqual(['the account is now /a b'])
    tmux.killServer()
    expect(tmux.sessionOptions('nod_restart')).toEqual(new Map())
  },
)

// A tmux command to the tests' server. With this process's environment as the test set it
// (TMUX_TMPDIR, testTmux): Bun.spawnSync without `env` gives the environment the process started with.
const ours = (...args: string[]) =>
  Bun.spawnSync(['tmux', '-L', `nod-${homeId(home)}`, ...args], {
    env: process.env,
    timeout: 10_000,
  })

// As a session's hook records where it shows: the pane of the session `name`, and its server.
function shownAt(name: string) {
  const path = ours('display-message', '-p', '-t', `=${name}:`, '#{socket_path}')
  const server = path.stdout.toString().trim()
  if (path.exitCode !== 0 || server === '') {
    throw new Error(`no server path for ${name}: ${path.stderr.toString().trim()}`)
  }
  return { plugin: 'tmux', value: tmux.pane(name) ?? '', env: { TMUX: `${server},1,0` } }
}

tmuxTest(
  "the tmux screen plugin types a text into the session's pane as it is, its lines and a last `;` too, then Enter, and reads it there",
  async () => {
    const out = join(home, 'typed')
    // Two lines typed into the pane end `head`, and the pane then wakes the test.
    const command = 'head -n 2 > "$0"; tmux wait-for -S nod-typed; sleep 30'
    tmux.start('typed', home, ['/bin/sh', '-c', command, out], { PATH: process.env.PATH ?? '' })
    const at = shownAt('typed')
    // tmux would end a command at a word that ends in `;`, and drop the `;`.
    const text = `first $(x) \`x\` 'y' "z" {} {text};\nsecond;`
    await typeInto([TMUX_SCREEN], at, text)
    expect(ours('wait-for', 'nod-typed').exitCode).toBe(0)
    expect(readFileSync(out, 'utf8')).toBe(`${text}\n`)
    // The terminal echoed what was typed, before `head` had it.
    expect(await readScreen([TMUX_SCREEN], at)).toContain('second;')
    // The buffer went with the paste.
    expect(ours('show-buffer', '-b', `nod-send-${at.value}`).stderr.toString()).toContain(
      `no buffer nod-send-${at.value}`,
    )
  },
  20_000,
)

tmuxTest(
  'the tmux screen plugin types into no pane there is not, leaves no text in the server, and says which of its commands failed',
  async () => {
    tmux.start('other', home, ['/bin/sleep', '30'], {})
    const at = { ...shownAt('other'), value: '%999' }
    const typed = typeInto([TMUX_SCREEN], at, 'lost')
    await expect(typed).rejects.toThrow(
      `the screen plugin tmux's send command ["tmux","list-panes","-t","%999","-F",""] (1 of 4) exited 1:`,
    )
    // The session's server said so, not one it could not reach.
    await expect(typed).rejects.not.toThrow('error connecting')
    const buffers = ours('list-buffers', '-F', '#{buffer_name}')
    expect(buffers.exitCode).toBe(0)
    expect(buffers.stdout.toString()).not.toContain('nod-send-')
  },
)
