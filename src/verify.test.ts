import { afterAll, expect, test } from 'bun:test'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { marking, workerSubmodules } from '../test/git-commands'
import { bunTest, NOISY_FAILURE } from '../test/noisy-failure'
import { git } from '../test/remote'
import { tempDirs } from '../test/tmp'
import { sharedGitDenies } from './branch'
import { Ledger, type Task } from './ledger'
import { OUTPUT_LIMIT } from './proc'
import {
  missingFiles,
  noDocker,
  reviewSettings,
  SANDBOX,
  scriptsIn,
  skipRefusal,
  skipsReview,
  tempFiles,
  verify,
} from './verify'

const tmp = tempDirs()
afterAll(tmp.removeAll)
const ledger = new Ledger(tmp.make('nod-verify-home-'))

// A task in `dir` with no repo: once its check fails, verify checks nothing more.
function taskIn(dir: string): Task {
  const id = ledger.add({
    brief: 'check it',
    repo: null,
    branch: null,
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  ledger.setRunning(id, dir)
  return ledger.get(id)
}

test('only a task added with --skip-review that passed its present check goes without a review, and none once its landing began', () => {
  const low = { skipReview: 1, checkCmd: 'bun test' } as const
  expect(skipsReview(low, 'bun test', false)).toBe(true)
  expect(skipsReview({ ...low, skipReview: 0 }, 'bun test', false)).toBe(false)
  expect(skipsReview({ ...low, checkCmd: null }, null, false)).toBe(false)
  expect(skipsReview({ ...low, checkCmd: ' ' }, ' ', false)).toBe(false)
  expect(skipsReview(low, 'bun test', true)).toBe(false)
  // nod check took it away, changed it or set the first one as this done was checked.
  expect(skipsReview({ ...low, checkCmd: null }, 'bun test', false)).toBe(false)
  expect(skipsReview(low, 'true', false)).toBe(false)
  expect(skipsReview(low, null, false)).toBe(false)
})

test('--skip-review is refused with no check, and from a worker', () => {
  expect(skipRefusal('bun test', false)).toBeNull()
  expect(skipRefusal(undefined, false)).toContain('--skip-review needs --check')
  expect(skipRefusal(' ', false)).toContain('--skip-review needs --check')
  expect(skipRefusal('bun test', true)).toContain('a worker cannot skip')
})

const said = (cmd: string): string => `The acceptance check \`${cmd}\` failed:\n`

// A folder with `files`, for a check to run in.
function folderOf(files: Record<string, string>): string {
  const dir = tmp.make('nod-verify-')
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text)
  return dir
}

test("what bun's test runner said failed stays in a failed check's output, past the warnings that fill its end", async () => {
  const dir = folderOf(NOISY_FAILURE.files)
  const check = await verify(ledger, taskIn(dir), 'NOD: done | did it', NOISY_FAILURE.check)
  expect(check?.passed).toBe(false)
  const output = check?.output ?? ''
  expect(output).toContain("\nerror: Cannot find module './gone'")
  expect(output).toContain("\nSyntaxError: Export named 'gone' not found in module")
  // Each failed test, with what failed it.
  expect(output).toMatch(
    /\nerror: expect\(received\)\.toBe\(expected\)\n\(fail\) the one that fails \[[\d.]+ms\]\n/,
  )
  expect(output).toMatch(/\nTypeError: the cause of it\n\(fail\) the one that throws \[/)
  expect(output).toMatch(
    /\n\(fail\) the one that times out \[[\d.]+ms\]\n {2}\^ this test timed out after 1ms\.\n/,
  )
  // Not the Error a passing test logged, which reads as one bun's test runner says failed.
  expect(output).not.toContain('caught and logged')
  // Its end as before, and no longer than it was.
  expect(output).toContain('Warning: a noisy render 300\n')
  expect(output).toContain('Ran 5 tests across 1 file.')
  expect(output).toHaveLength(said(NOISY_FAILURE.check).length + OUTPUT_LIMIT)
})

test("what bun's test runner said failed stays there in color too, and the output comes without it", async () => {
  const dir = folderOf(NOISY_FAILURE.files)
  const cmd = `FORCE_COLOR=1 ${JSON.stringify(process.execPath)} test ./noisy.test.ts`
  const output = (await verify(ledger, taskIn(dir), 'NOD: done | did it', cmd))?.output ?? ''
  expect(output).toMatch(/\nTypeError: the cause of it\n✗ the one that throws \[/)
  expect(output).not.toContain('caught and logged')
  expect(output).not.toContain('\u001b')
  expect(output).toHaveLength(said(cmd).length + OUTPUT_LIMIT)
})

test("bun's test runner repeats a failure at the end only with no agent around, and what failed it stays either way", async () => {
  const dir = folderOf({
    'repeats.test.ts': `import { test } from 'bun:test'
for (let i = 1; i <= 21; i++) test(\`passing \${i}\`, () => {})
test('the one that throws', () => {
  throw new Error('the cause of it')
})
test('a noisy one', () => {
  for (let i = 1; i <= 300; i++) console.error(\`Warning: a noisy render \${i}\`)
})
`,
  })
  // AGENT decides over CLAUDECODE, so this holds whatever runs these tests.
  const run = async (agent: string): Promise<string> => {
    const cmd = `export AGENT=${agent}; ${bunTest('./repeats.test.ts')}`
    const output = (await verify(ledger, taskIn(dir), 'NOD: done | did it', cmd))?.output ?? ''
    expect(output).toHaveLength(said(cmd).length + OUTPUT_LIMIT)
    return output
  }
  const cause = /\nerror: the cause of it\n\(fail\) the one that throws \[/
  const inAgent = await run('1')
  expect(inAgent).toMatch(cause)
  expect(inAgent).not.toContain('tests failed:')
  const alone = await run('0')
  expect(alone).toMatch(cause)
  expect(alone).toMatch(
    /\n1 tests failed:\n\(fail\) the one that throws \[[\d.]+ms\]\n\n 22 pass\n/,
  )
})

test("however many failures bun's test runner reports, the output keeps to its limit and its end", async () => {
  const dir = folderOf({
    'many.test.ts': `import { expect, test } from 'bun:test'
for (let i = 1; i <= 300; i++) test(\`failure number \${i} of many\`, () => expect(i).toBe(0))
`,
  })
  const cmd = bunTest('./many.test.ts')
  const output = (await verify(ledger, taskIn(dir), 'NOD: done | did it', cmd))?.output ?? ''
  expect(output).toContain('\n(fail) failure number 1 of many')
  expect(output).toContain(' 300 fail\n')
  expect(output).toHaveLength(said(cmd).length + OUTPUT_LIMIT)
})

test("bun's test runner's output whose end shows its failure keeps the end alone", async () => {
  const dir = folderOf({
    'late.test.ts': `import { expect, test } from 'bun:test'
test('a noisy one', () => {
  for (let i = 1; i <= 300; i++) console.error(\`Warning: a noisy render \${i}\`)
})
test('the one that fails last', () => {
  expect(1).toBe(2)
})
`,
  })
  const cmd = bunTest('./late.test.ts')
  const check = await verify(ledger, taskIn(dir), 'NOD: done | did it', cmd)
  const output = check?.output ?? ''
  expect(output).toMatch(/\n\(fail\) the one that fails last \[[\d.]+ms\]\n/)
  expect(output).not.toContain('bun test reported these failures')
  expect(output).toHaveLength(said(cmd).length + OUTPUT_LIMIT)
})

test("a check that is not bun's test runner keeps the end of its output alone, whatever lines it has", async () => {
  const cmd = `echo '(fail) the one that fails' >&2; echo 'error: it failed' >&2; seq 300 | sed 's/^/Warning: a noisy render /' >&2; exit 1`
  const check = await verify(ledger, taskIn(tmp.make('nod-verify-')), 'NOD: done | did it', cmd)
  const lines = Array.from({ length: 300 }, (_, i) => `Warning: a noisy render ${i + 1}\n`)
  const all = `(fail) the one that fails\nerror: it failed\n${lines.join('')}`
  expect(check).toEqual({
    passed: false,
    output: said(cmd) + all.slice(-OUTPUT_LIMIT),
    missing: [],
    noDocker: false,
  })
})

test('a check runs the scripts a shell surely passes on as written, and needs no other file it names', () => {
  const cmd = `sh -e /a/check.sh && bun '/b/c.ts' && "/d/e" > /out; /usr/bin/python3 /f.py | x /g; . /h`
  expect(scriptsIn(cmd)).toEqual(['/a/check.sh', '/b/c.ts', '/d/e', '/f.py', '/h'])
  // A file it reads, writes or makes, a lock, a comment, an echo, a here-doc.
  const others = `bun test --reporter-outfile /o && grep -q x /o; flock /l bun test; rm -f /s; cat << /e; bun test # see /c; echo /p; bun test | tee /t`
  expect(scriptsIn(others)).toEqual([])
  // A variable, a home, a glob, an escape, a space, a quote left open, a word of a quoted phrase.
  for (const unsure of [
    'sh $TMPDIR/x.sh',
    'sh ~/x.sh',
    'sh /x/*.sh',
    'sh /a\\ b',
    "sh '/c d'",
    "sh '/j",
    "sh -c 'bash /k.sh'",
  ]) {
    expect([unsure, scriptsIn(unsure)]).toEqual([unsure, []])
  }
})

test('a check runs scripts in a temp dir only when they are there now, as files', () => {
  const dir = tmp.make('nod-verify-scratch-')
  const script = join(dir, 'check.sh')
  writeFileSync(script, 'exit 0\n')
  const gone = join(dir, 'gone.sh')
  expect(tempFiles(`sh ${script} && test -x /bin/sh && sh ${dir} && sh ${gone}`)).toEqual([script])
  // Not a file there that it names otherwise: one it writes, then reads, a lock.
  const log = join(dir, 'test.log')
  writeFileSync(log, '')
  expect(
    tempFiles(`bun test --reporter-outfile ${log} && grep -q ok ${log}; flock ${log} bun test`),
  ).toEqual([])
})

test('a failed check names the scripts it runs that are not there, as the shell or interpreter says, outside its workspace', async () => {
  const ws = tmp.make('nod-verify-ws-')
  const gone = join(tmp.make('nod-verify-gone-'), 'check.sh')
  // What sh and bun themselves say, through verify.
  for (const cmd of [`sh ${gone}`, gone, `true && bun ${gone}`]) {
    const check = await verify(ledger, taskIn(ws), 'NOD: done | did it', cmd)
    expect([cmd, check]).toMatchObject([cmd, { passed: false, missing: [gone] }])
  }
  // What others say.
  for (const said of [
    `zsh: no such file or directory: ${gone}`,
    `Error: Cannot find module '${gone}'`,
    `python3: can't open file '${gone}': [Errno 2] No such file or directory`,
    // bun with FORCE_COLOR set.
    `error: Module not found "\x1b[1m${gone}\x1b[0m"`,
  ]) {
    expect(missingFiles(`python3 -I ${gone}`, said, ws)).toEqual([gone])
  }
  // Not a script whose output only names it (a stack trace of one the check made, then removed), nor
  // a file the check reads, which the worker's code may have failed to make, nor a word like a path
  // it echoes, nor one that is there, nor one in the workspace, which the worker can make.
  expect(missingFiles(`bun ${gone}`, `error: boom\n    at ${gone}:3:9`, ws)).toEqual([])
  expect(missingFiles(`bun ${gone}`, `Cannot find module './util' from '${gone}'`, ws)).toEqual([])
  expect(missingFiles(`cat ${gone}`, `cat: ${gone}: No such file or directory`, ws)).toEqual([])
  expect(missingFiles(`test -f ${gone}`, '', ws)).toEqual([])
  expect(missingFiles('bun x.ts /api/users', 'route /api/users not found', ws)).toEqual([])
  expect(missingFiles(`sh ${gone}`, `sh: ${gone}-v2: No such file or directory`, ws)).toEqual([])
  expect(missingFiles('sh /bin/sh', 'sh: /bin/sh: No such file or directory', ws)).toEqual([])
  const own = join(ws, 'check.sh')
  expect(missingFiles(`sh ${own}`, `sh: ${own}: No such file or directory`, ws)).toEqual([])
})

test('a failed check that names docker could not reach its daemon when the Docker CLI says so, not when its output quotes that', () => {
  const now =
    'failed to connect to the docker API at unix:///x/docker.sock; check if the path is correct and if the daemon is running: dial unix /x/docker.sock: connect: no such file or directory'
  const refused =
    'Cannot connect to the Docker daemon at unix:///x/docker.sock. Is the docker daemon running?'
  for (const [cmd, output] of [
    // As docker 29.2.1 printed them with no socket there.
    ['docker build -t app .', `ERROR: ${now}\n`],
    ['docker pull alpine', `Using default tag: latest\n${now}\n`],
    ['docker compose up', `unable to get image 'app': ${now}\n`],
    // As moby's client says it in 28 and before, and in 29 where the socket refuses.
    ['bun test && docker ps', ` 3 pass\n${refused}\n`],
    ['docker build .', `ERROR: ${refused}\n`],
    // As docker run puts it in 28 and before.
    ['docker run --rm app', `docker: ${refused}\n\nRun 'docker run --help' for more information\n`],
    [
      'docker ps',
      'Cannot connect to the Docker daemon. Is the docker daemon running on this host?',
    ],
  ] as const) {
    expect([cmd, noDocker(cmd, output)]).toEqual([cmd, true])
  }
  for (const [cmd, output] of [
    // A build that failed with the daemon there, and a file the worker can fix.
    ['docker build .', 'ERROR: failed to solve: process "/bin/sh -c bun test" exit code: 1\n'],
    ['docker build .', 'ERROR: failed to read dockerfile: open Dockerfile: no such file\n'],
    // What a test runner prints of a test about the words, in a check that names docker too: one that
    // throws them, a diff, a quote, the source, the test's name.
    ['bun test && docker build .', `error: ${refused}\n      at up (/w/up.ts:1:9)\n`],
    ['bun test && docker build .', `- up\n+ ERROR: ${refused}\n+ ${now}\n`],
    ['bun test && docker build .', `Expected: "${refused}"\nReceived: "${now}"\n`],
    ['bun test && docker build .', `12 |   expect(said).toBe('${now}')\n`],
    ['bun test src/docker.test.ts', `(fail) says ${refused} [0.10ms]\n`],
    // A check that does not name docker: its output's words are its worker's, as they are.
    ['bun test', `error: ${now}\n`],
  ] as const) {
    expect([cmd, output, noDocker(cmd, output)]).toEqual([cmd, output, false])
  }
})

test('verify runs none of the commands named in the config of a submodule its worker made', async () => {
  const dir = tmp.make('nod-verify-repo-')
  const { command, ran } = marking(tmp.make('nod-verify-marks-'))
  git(dir, 'init', '-q')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  workerSubmodules(dir, command)
  const id = ledger.add({
    brief: 'check it',
    repo: dir,
    branch: 'main',
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  ledger.setRunning(id, dir)

  await expect(verify(ledger, ledger.get(id), 'NOD: done | did it')).rejects.toThrow(
    'git status failed',
  )
  expect(ran()).toEqual([])
}, 30_000)

// The reviewer runs commands in the task's worktree after reading what the worker wrote there.
test("the independent reviewer's sandbox keeps it out of the shared git folder as its worker's does", () => {
  const repo = tmp.make('nod-verify-')
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  const id = ledger.add({
    brief: 'review it',
    repo,
    branch: 'fix/it',
    checkCmd: null,
    model: null,
    after: [],
    issue: null,
  })
  const { sandbox } = JSON.parse(reviewSettings(ledger.get(id)))
  expect(sandbox.filesystem.denyWrite).toEqual(sharedGitDenies(repo, 'fix/it'))
  const common = realpathSync(join(repo, '.git'))
  expect(sandbox.filesystem.denyWrite).toEqual(
    expect.arrayContaining(
      ['HEAD', 'index', 'packed-refs', 'refs/heads/main'].map((p) => join(common, p)),
    ),
  )
  expect(sandbox).toMatchObject(SANDBOX)
  const none = JSON.parse(reviewSettings(taskIn(tmp.make('nod-verify-'))))
  expect(none.sandbox.filesystem.denyWrite).toEqual([])
})
