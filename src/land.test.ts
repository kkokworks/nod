import { afterAll, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { marking, textconvSubmodule, workerSubmodules } from '../test/git-commands'
import { NOISY_FAILURE } from '../test/noisy-failure'
import { projectFolder } from '../test/projects'
import { calls, clonedRepo, fakeService, git } from '../test/remote'
import { tempDirs } from '../test/tmp'
import { testTmux } from '../test/tmux'
import { doneTasks, type PullRequest } from './done'
import { onStop } from './hooks'
import { land, landSoon } from './land'
import { type Decision, type LandLevel, Ledger } from './ledger'
import { workspaceOf } from './place'
import { running, Tmux } from './tmux'
import { tick } from './triggers'
import { unreviewed } from './verify'
import { answer, checkNow, drop, type Send, tell, workerPrompt } from './worker'

// Landing runs without a terminal here: what nod hands the worker (`send`) starts its turn as
// deliver does, and each test ends that turn itself through the Stop hook, as the worker would.
const tmp = tempDirs()
testTmux(tmp)
const bin = tmp.make('nod-land-bin-')
// The independent reviewer is `claude -p`: the fake, never the real one.
const fake = resolve(import.meta.dir, '../test/fake-agent.ts')
writeFileSync(
  join(bin, 'claude'),
  `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`,
)
chmodSync(join(bin, 'claude'), 0o755)
const state = tmp.make('nod-land-service-')
fakeService(bin, state)
if (Bun.which('claude', { PATH: process.env.PATH }) !== join(bin, 'claude')) {
  throw new Error('fake claude is not first on PATH')
}
process.env.CLAUDE_CONFIG_DIR = tmp.make('nod-land-claude-')
const homes: string[] = []
afterAll(() => {
  for (const h of homes) Tmux.of(h).killServer()
  tmp.removeAll()
})

let home: string
let ledger: Ledger
let repo: string
let origin: string
let service: string
let handed: { id: number; text: string }[]
// The repos a Stop hook would land at once (landSoon): recorded, as a real one would land them in a
// process of its own while the test does.
let soon: string[]
let n = 0

// As deliver does with no terminal: the landing turn starts, and the worker's stop comes later.
const send: Send = async (id, text) => {
  handed.push({ id, text })
  const task = ledger.get(id)
  ledger.setRunning(id, task.workspace ?? '')
  ledger.startAttempt({
    taskId: id,
    kind: 'land',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: text,
  })
}

beforeEach(() => {
  home = tmp.make('nod-land-')
  homes.push(home)
  process.env.NOD_HOME = home
  ledger = new Ledger(home)
  service = join(state, String(n++))
  process.env.FAKE_SERVICE = service
  ;({ repo, origin } = clonedRepo(tmp.make, service, 'https://github.com/o/r'))
  handed = []
  soon = []
})

const setRepo = (land: LandLevel, more: { checkCmd?: string; gateCmd?: string } = {}) =>
  ledger.setRepo(repo, { land, ...more }, 'human')

// A repo task that succeeded with a commit of `files` on `branch`, after `after` if given, on whose
// branch it then starts.
// `start`: what its branch starts from without an earlier task (the repo's HEAD otherwise).
// `fromCommit`: the commit nod add --from recorded, which it then starts at.
function finished(
  branch: string,
  files: Record<string, string>,
  after?: number,
  start?: string,
  fromCommit?: string,
): number {
  const id = working(branch, files, after, start, fromCommit)
  const a = ledger.lastAttempt(id)?.id ?? 0
  ledger.endAttempt(a, { outcome: 'succeeded', summary: 'did it', report: 'NOD: done | did it' })
  ledger.recordCheck(a, true, 'Review: ok', 'ok')
  ledger.succeed(id)
  return id
}

// The same task while its worker's first turn, which made that commit, still runs.
function working(
  branch: string,
  files: Record<string, string>,
  after?: number,
  start?: string,
  fromCommit?: string,
): number {
  const id = ledger.add({
    brief: `work on ${branch}`,
    repo,
    branch,
    fromCommit: fromCommit ?? null,
    checkCmd: null,
    model: null,
    after: after === undefined ? [] : [after],
    issue: null,
  })
  const ws = workspaceOf(home, ledger.get(id))
  const begin = start ?? fromCommit
  const from =
    after === undefined ? (begin === undefined ? [] : [begin]) : [ledger.get(after).branch ?? '']
  git(repo, 'worktree', 'add', '-q', '-b', branch, ws, ...from)
  for (const [file, text] of Object.entries(files)) writeFileSync(join(ws, file), text)
  git(ws, 'add', '-A')
  git(ws, 'commit', '-qm', `change ${Object.keys(files).join(' ')}`)
  ledger.setRunning(id, ws)
  ledger.startAttempt({
    taskId: id,
    kind: 'start',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: `work on ${branch}`,
  })
  return id
}

// Someone else's commit on the remote's default branch.
function mainMoves(file: string, text: string): string {
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  writeFileSync(join(other, file), text)
  git(other, 'add', '-A')
  git(other, 'commit', '-qm', `main changes ${file}`)
  git(other, 'push', '-q', 'origin', 'main')
  return git(other, 'rev-parse', 'HEAD')
}

// The worker's turn ends with `reply`.
const stops = (id: number, reply: string, continuing = false) =>
  onStop(
    ledger,
    home,
    Tmux.of(home),
    { session_id: `s${id}`, last_assistant_message: reply, stop_hook_active: continuing },
    (_, path) => soon.push(path),
  )
const ws = (id: number): string => ledger.get(id).workspace ?? ''
const head = (id: number): string => git(ws(id), 'rev-parse', 'HEAD')
const reviews = (): string[] => {
  const log = join(home, 'agent.log')
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((e) => e.event === 'review')
    .map((e) => e.message)
}

test('at pr, nod rebases onto the moved default branch, has the worker write the pull request, then pushes and opens it, and merges nothing', async () => {
  setRepo('pr', { checkCmd: 'test -f a.txt && test -f m.txt' })
  const id = finished('feat/a', { 'a.txt': 'a\n' })
  const tip = mainMoves('m.txt', 'm\n')

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  // Its own commit, on the default branch as it is now; checked there before the worker is asked.
  expect(git(ws(id), 'log', '--format=%s', `${tip}..HEAD`)).toBe('change a.txt')
  expect(ledger.landing(id)).toMatchObject({ base: tip, ready: head(id) })
  expect(handed[0]?.text).toContain("write it for the repo's readers")
  expect(handed[0]?.text).not.toContain('conflicts in')
  expect(ledger.get(id).status).toBe('running')

  expect(await stops(id, 'Add a\n\nAdds a.txt.\nNOD: done | wrote the pull request')).toBeNull()
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.landing(id)).toMatchObject({ title: 'Add a', body: 'Adds a.txt.', handedAt: null })
  // Nothing changed since nod checked it, so nothing to review again.
  expect(reviews()).toEqual([])

  const [opened] = await land(ledger, home, Tmux.of(home), { send })
  expect(opened?.did).toBe(
    'pull request open, waiting for its merge: https://github.com/o/r/pull/1',
  )
  expect(git(origin, 'rev-parse', 'refs/heads/feat/a')).toBe(head(id))
  expect(ledger.links(id)).toEqual(['https://github.com/o/r/pull/1'])
  const create = calls(service).find((c) => c.args[1] === 'create')
  expect(create?.args).toEqual(
    expect.arrayContaining(['--base', 'main', '--head', 'feat/a', '--title', 'Add a']),
  )
  expect(create?.stdin).toBe('Adds a.txt.')

  // The default branch moves again: the pull request still merges, so it is left as reviewed.
  mainMoves('n.txt', 'n\n')
  const pushed = head(id)
  await land(ledger, home, Tmux.of(home), { send })
  expect(git(origin, 'rev-parse', 'refs/heads/feat/a')).toBe(pushed)
  // Until the service says it no longer merges.
  writeFileSync(join(service, 'merge-state'), 'DIRTY')
  await land(ledger, home, Tmux.of(home), { send })
  expect(git(origin, 'rev-parse', 'refs/heads/feat/a')).not.toBe(pushed)
  expect(git(origin, 'show', 'feat/a:n.txt')).toBe('n')
  expect(handed).toHaveLength(1)
  expect(calls(service).some((c) => c.args[1] === 'merge')).toBe(false)
}, 30_000)

test('at merge, a task on an earlier task’s branch lands after it, with only its own commits on top of the squash', async () => {
  setRepo('merge')
  const a = finished('feat/a', { 'a.txt': 'a\n' })
  const b = finished('feat/b', { 'b.txt': 'b\n' }, a)

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id: a, did: 'its worker writes the pull request' },
    { id: b, did: 'lands after n1' },
  ])
  await stops(a, 'Add a\n\nNOD: done | wrote it')

  const second = await land(ledger, home, Tmux.of(home), { send })
  expect(second[0]).toEqual({ id: a, did: 'merged: https://github.com/o/r/pull/1' })
  expect(second[1]).toEqual({ id: b, did: 'its worker writes the pull request' })
  const squash = git(origin, 'rev-parse', 'main')
  // b's branch held a's commit too; only b's own moved onto the squash.
  expect(git(ws(b), 'log', '--format=%s', `${squash}..HEAD`)).toBe('change b.txt')
  expect(git(ws(b), 'show', 'HEAD:a.txt')).toBe('a')
  expect(ledger.landing(b)?.base).toBe(squash)
  const merge = calls(service).find((c) => c.args[1] === 'merge')
  expect(merge?.args).toEqual(
    expect.arrayContaining(['--squash', '--match-head-commit', ledger.landing(a)?.pushed ?? '']),
  )

  await stops(b, 'Add b\n\nNOD: done | wrote it')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
    'merged: https://github.com/o/r/pull/2',
  )
  expect(git(origin, 'log', '--format=%s', 'main').split('\n')).toEqual(['Add b', 'Add a', 'init'])
  expect(git(origin, 'rev-list', '--merges', 'main')).toBe('')
}, 30_000)

test('a branch its worker rebased onto the default branch itself lands only its own commits', async () => {
  setRepo('pr')
  const id = finished('feat/v', { 'v.txt': 'v\n' })
  mainMoves('m.txt', 'm\n')
  git(ws(id), 'fetch', '-q', 'origin')
  git(ws(id), 'rebase', '-q', 'origin/main')
  // Moving the default branch's commit it brought in again would conflict with this one.
  const tip = mainMoves('m.txt', 'm2\n')

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  expect(git(ws(id), 'log', '--format=%s', `${tip}..HEAD`)).toBe('change v.txt')
  expect(ledger.landing(id)?.base).toBe(tip)
}, 30_000)

test('a branch its worker rebased onto the default branch during its landing turn lands only its own commits', async () => {
  setRepo('pr')
  const id = finished('feat/w', { 'w.txt': 'w\n' })
  mainMoves('n.txt', 'n\n')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  // In that turn the worker brings in the default branch as it moved since.
  mainMoves('m.txt', 'm\n')
  git(ws(id), 'fetch', '-q', 'origin')
  git(ws(id), 'rebase', '-q', 'origin/main')
  await stops(id, 'Add w\n\nNOD: done | wrote it')
  // Its reviewer reads its own commit, not the default branch's it brought in.
  expect(reviews()).toHaveLength(1)
  const read = readFileSync(join(home, 'agent.log'), 'utf8').trim().split('\n').at(-1) ?? '{}'
  const diff = JSON.parse(read).diff
  expect(diff).toContain('w.txt')
  expect(diff).not.toContain('m.txt')
  // Moving that commit again would conflict with this one.
  const tip = mainMoves('m.txt', 'm2\n')

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
  ])
  expect(git(ws(id), 'log', '--format=%s', `${tip}..HEAD`)).toBe('change w.txt')
  expect(ledger.landing(id)?.base).toBe(tip)
}, 30_000)

test('a conflict goes to the worker, which stages its resolution; nod goes on with the rebase, sends the next one, then checks and reviews the result', async () => {
  setRepo('pr')
  writeFileSync(join(repo, 'f.txt'), 'start\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add f')
  git(repo, 'push', '-q', 'origin', 'main')
  const id = finished('feat/f', { 'f.txt': 'one\n' })
  writeFileSync(join(ws(id), 'f.txt'), 'two\n')
  git(ws(id), 'commit', '-qam', 'f two')
  mainMoves('f.txt', 'main\n')

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
    'its worker resolves a conflict',
  )
  expect(handed[0]?.text).toContain('with conflicts in:\n- f.txt')
  expect(handed[0]?.text).toContain('dropping neither side silently')
  expect(handed[0]?.text).not.toContain("write it for the repo's readers")

  // Unstaged, it goes back as a failure to fix.
  const unstaged = await stops(id, 'Change f\n\nNOD: done | resolved')
  expect(JSON.parse(unstaged ?? '{}').reason).toContain('These files are still unmerged:\nf.txt')
  // Kept both sides, so the next commit conflicts too: that goes on as landing, not as a retry.
  writeFileSync(join(ws(id), 'f.txt'), 'main\none\n')
  git(ws(id), 'add', 'f.txt')
  const next = await stops(id, 'Fixed it.', true)
  expect(JSON.parse(next ?? '{}').reason).toContain('f two')
  expect(ledger.attempts(id).at(-1)?.kind).toBe('land')

  writeFileSync(join(ws(id), 'f.txt'), 'main\ntwo\n')
  git(ws(id), 'add', 'f.txt')
  // The rebase done, the pull request's text goes on the landing too.
  const text = await stops(id, 'Fixed it.', true)
  expect(JSON.parse(text ?? '{}').reason).toContain("write it for the repo's readers")
  expect(ledger.attempts(id).at(-1)?.kind).toBe('land')
  expect(await stops(id, 'Change f\n\nNOD: done | wrote it', true)).toBeNull()
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.landing(id)).toMatchObject({ title: 'Change f', handedAt: null, ready: head(id) })
  expect(git(ws(id), 'show', 'HEAD:f.txt')).toBe('main\ntwo')
  expect(git(ws(id), 'log', '--format=%s', 'origin/main..HEAD').split('\n')).toEqual([
    'f two',
    'change f.txt',
  ])
  const [review] = reviews()
  expect(review).toContain('What nod asked as it landed the branch')
  expect(review).toContain(`since ${ledger.landing(id)?.base}`)
}, 30_000)

test('landing runs none of the commands named in the config of a submodule its worker made', async () => {
  setRepo('pr')
  const id = finished('feat/sub', { 's.txt': 's\n' })
  const { command, ran } = marking(tmp.make('nod-land-marks-'))
  workerSubmodules(ws(id), command)

  const [landed] = await land(ledger, home, Tmux.of(home), { send })
  expect(landed?.did).toContain('git status failed')
  expect(ran()).toEqual([])
}, 30_000)

test('the landing rebase fetches nothing for a submodule both sides moved, whose config its worker can write', async () => {
  setRepo('pr')
  const { command, ran } = marking(tmp.make('nod-land-marks-'))
  const files = ['-c', 'protocol.file.allow=always']
  const lib = tmp.make('nod-land-lib-')
  git(lib, 'init', '-q')
  git(lib, 'commit', '-q', '--allow-empty', '-m', 'one')
  // The default branch gets the submodule, and the repo its checkout of it.
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, ...files, 'submodule', 'add', '-q', lib, 'lib')
  git(other, 'commit', '-q', '-m', 'add lib')
  git(other, 'push', '-q', 'origin', 'main')
  git(repo, 'pull', '-q')
  git(repo, ...files, 'submodule', 'update', '-q', '--init')
  const id = finished('feat/lib', { 'w.txt': 'w\n' })
  // Filled as initSubmodules fills it.
  const url = `submodule.lib.url=${join(repo, 'lib')}`
  git(ws(id), ...files, '-c', url, 'submodule', 'update', '-q', '--init', 'lib')
  // The default branch moves it to a commit the worktree's lacks, and the worker to another.
  git(lib, 'commit', '-q', '--allow-empty', '-m', 'two')
  git(join(other, 'lib'), 'pull', '-q')
  git(other, 'commit', '-q', '-am', 'move lib')
  git(other, 'push', '-q', 'origin', 'main')
  git(join(ws(id), 'lib'), 'commit', '-q', '--allow-empty', '-m', 'mine')
  git(ws(id), 'commit', '-q', '-am', 'move lib too')
  // In its git folder in the worktree's: a partial clone whose fetch runs the upload-pack.
  const config = {
    'core.repositoryformatversion': '1',
    'extensions.partialClone': 'origin',
    'remote.origin.promisor': 'true',
    'remote.origin.uploadpack': command('upload-pack'),
  }
  for (const [key, value] of Object.entries(config)) git(join(ws(id), 'lib'), 'config', key, value)

  const [landed] = await land(ledger, home, Tmux.of(home), { send })
  expect(ran()).toEqual([])
  expect(landed?.did).toBe('its worker resolves a conflict')
}, 30_000)

test('the review reads a submodule as the commits it moved between, whatever diff.submodule the person set', async () => {
  const id = working('feat/t', { 't.txt': 't\n' })
  const { command, ran } = marking(tmp.make('nod-land-marks-'))
  textconvSubmodule(ws(id), command)
  git(repo, 'config', 'diff.submodule', 'diff')

  await stops(id, 'NOD: done | did it')
  expect(reviews()).toHaveLength(1)
  expect(ran()).toEqual([])
}, 30_000)

test('a gate that fails asks the person, and dropping it stops landing while the task stays succeeded', async () => {
  setRepo('pr', { gateCmd: '! grep -q Secret "$NOD_PR"' })
  const id = finished('feat/g', { 'g.txt': 'g\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Secret plan\n\nNOD: done | wrote it')

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe('asked: the gate failed')
  const [asked] = ledger.decisions(id).filter((d) => d.answer === null)
  expect(asked?.reason).toBe('check_failed')
  expect(asked?.question).toContain('the repo\'s gate `! grep -q Secret "$NOD_PR"` failed')
  expect(ledger.get(id).status).toBe('needs_decision')
  // Nothing went out.
  expect(
    Bun.spawnSync(['git', '-C', origin, 'rev-parse', '-q', '--verify', 'feat/g']).exitCode,
  ).toBe(1)

  expect(await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')).toBe('landing stopped')
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.landing(id)?.stopped).toBe('dropped')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([])
}, 30_000)

test('a remote branch with commits nod did not push asks the person: no stops landing, yes tries again', async () => {
  setRepo('pr')
  const id = finished('feat/x', { 'x.txt': 'x\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add x\n\nNOD: done | wrote it')
  // Someone pushed a branch of that name with work of their own.
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'checkout', '-qb', 'feat/x')
  git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs')
  git(other, 'push', '-q', 'origin', 'feat/x')
  const theirs = git(other, 'rev-parse', 'HEAD')

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'asked: origin/feat/x has commits',
  )
  expect(git(origin, 'rev-parse', 'feat/x')).toBe(theirs)
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(asked?.reason).toBe('land')
  expect(await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')).toBe(true)
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.landing(id)?.stopped).toBeNull()
  // Still theirs, so asked again; no this time.
  await land(ledger, home, Tmux.of(home), { send })
  const again = ledger.decisions(id).find((d) => d.answer === null)
  await answer(ledger, home, Tmux.of(home), again?.id ?? 0, 'no, I will', 'human')
  expect(ledger.landing(id)?.stopped).toBe('stopped by the person: no, I will')
  expect(ledger.get(id).status).toBe('succeeded')
  expect(git(origin, 'rev-parse', 'feat/x')).toBe(theirs)
}, 30_000)

test('a branch started at a commit (--from) the default branch has not got asks the person rather than land without it; once that merged, yes lands its own commits', async () => {
  setRepo('pr')
  // A pull request's commit, fetched into the repo, as the root does before nod add --from.
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  writeFileSync(join(other, 'p.txt'), 'p\n')
  git(other, 'add', '-A')
  git(other, 'commit', '-qm', 'the pull request')
  const pr = git(other, 'rev-parse', 'HEAD')
  git(other, 'push', '-q', 'origin', 'HEAD:refs/pull/1/head')
  git(repo, 'fetch', '-q', 'origin', 'refs/pull/1/head')
  const id = finished('fix/pr', { 'f.txt': 'f\n' }, undefined, undefined, pr)

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    `asked: Its branch starts at ${pr} (nod add --from), which origin/main has not got`,
  )
  expect(handed).toEqual([])
  expect(git(origin, 'branch', '--list', 'fix/pr')).toBe('')

  // The pull request merges: now only the task's own commit is left to land.
  git(other, 'push', '-q', 'origin', 'HEAD:main')
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(asked?.reason).toBe('land')
  expect(await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')).toBe(true)
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  expect(git(ws(id), 'log', '--format=%s', `${pr}..HEAD`)).toBe('change f.txt')
}, 30_000)

test('a remote branch the person removed as asked is not asked about again: yes pushes and opens the pull request', async () => {
  setRepo('pr')
  // Off, as git leaves it: a fetch alone then keeps origin/feat/y once the remote deletes it.
  git(repo, 'config', 'fetch.prune', 'false')
  git(repo, 'config', 'remote.origin.prune', 'false')
  const id = finished('feat/y', { 'y.txt': 'y\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add y\n\nNOD: done | wrote it')
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'checkout', '-qb', 'feat/y')
  git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs')
  git(other, 'push', '-q', 'origin', 'feat/y')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'asked: origin/feat/y has commits',
  )

  // The person removes it, as the question says, then answers yes.
  git(other, 'push', '-q', 'origin', '--delete', 'feat/y')
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')).toBe(true)
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
  ])
  expect(ledger.decisions(id).filter((d) => d.answer === null)).toEqual([])
  expect(git(origin, 'rev-parse', 'refs/heads/feat/y')).toBe(head(id))
}, 30_000)

test('a branch nod pushed that the remote deleted since is pushed again, and its pull request opens', async () => {
  setRepo('pr')
  const id = finished('feat/r', { 'r.txt': 'r\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add r\n\nNOD: done | wrote it')
  // Pushed, but the service will not open the pull request.
  writeFileSync(join(service, 'refuse'), 'not now')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'asked: nod could not open its pull request',
  )
  expect(git(origin, 'rev-parse', 'refs/heads/feat/r')).toBe(head(id))

  // The remote deletes the branch before the person answers yes.
  git(origin, 'branch', '-D', 'feat/r')
  rmSync(join(service, 'refuse'))
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')).toBe(true)
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
  ])
  expect(ledger.decisions(id).filter((d) => d.answer === null)).toEqual([])
  expect(git(origin, 'rev-parse', 'refs/heads/feat/r')).toBe(head(id))
}, 30_000)

test('a clone that fetches only the default branch pushes its branch again over what nod pushed', async () => {
  setRepo('pr')
  // As `git clone --single-branch` (and a shallow clone) leaves it: no origin/<branch> ever.
  git(repo, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
  const id = finished('feat/s', { 's.txt': 's\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add s\n\nNOD: done | wrote it')
  const open = {
    id,
    did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1',
  }
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([open])
  expect(
    Bun.spawnSync(['git', '-C', repo, 'rev-parse', '-q', '--verify', 'refs/remotes/origin/feat/s'])
      .exitCode,
  ).toBe(1)
  // Landing again, as is, and once the pull request falls behind, rebased.
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([open])
  const first = head(id)
  mainMoves('n.txt', 'n\n')
  writeFileSync(join(service, 'merge-state'), 'BEHIND')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([open])
  expect(head(id)).not.toBe(first)
  expect(git(origin, 'rev-parse', 'refs/heads/feat/s')).toBe(head(id))
  expect(ledger.decisions(id).filter((d) => d.answer === null)).toEqual([])
}, 30_000)

test('a remote that pushes elsewhere than it fetches from is asked where the push goes', async () => {
  setRepo('pr')
  const mirror = tmp.make('nod-push-')
  git(mirror, 'init', '-q', '--bare', '-b', 'main')
  git(repo, 'config', 'remote.origin.pushurl', mirror)
  const id = finished('feat/p', { 'p.txt': 'p\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add p\n\nNOD: done | wrote it')
  const open = {
    id,
    did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1',
  }
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([open])
  // Rebased once the pull request falls behind, and pushed over what nod pushed there.
  mainMoves('n.txt', 'n\n')
  writeFileSync(join(service, 'merge-state'), 'BEHIND')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([open])
  expect(git(mirror, 'rev-parse', 'refs/heads/feat/p')).toBe(head(id))
}, 30_000)

test('once the remote renames its default branch, origin/HEAD follows it rather than the pruned one', async () => {
  setRepo('pr')
  git(repo, 'config', 'fetch.prune', 'false')
  git(repo, 'config', 'remote.origin.prune', 'false')
  const id = finished('feat/t', { 't.txt': 't\n' })
  git(origin, 'branch', '-m', 'main', 'trunk')
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk')
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'commit', '-q', '--allow-empty', '-m', 'on trunk')
  git(other, 'push', '-q', 'origin', 'trunk')

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  // What done.ts and gc.ts compare a task's branch with: the default branch as the remote has it.
  expect(git(repo, 'rev-parse', 'refs/remotes/origin/HEAD')).toBe(git(other, 'rev-parse', 'HEAD'))
}, 30_000)

test('only tasks added after the repo went up land on their own; nod land names older ones, and a task someone linked is left alone', async () => {
  const older = finished('feat/old', { 'o.txt': 'o\n' })
  setRepo('pr')
  const linked = finished('feat/linked', { 'l.txt': 'l\n' })
  ledger.link(linked, ['https://github.com/o/r/pull/9'])
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([])
  expect(await land(ledger, home, Tmux.of(home), { send, only: [older] })).toEqual([
    { id: older, did: 'its worker writes the pull request' },
  ])
  // Off again: nothing lands, named or not.
  setRepo('off')
  expect(await land(ledger, home, Tmux.of(home), { send, only: [older] })).toEqual([])
}, 30_000)

test('nod land inside a sandbox runs no check and leaves the landing to the tick, which lands a task added before its repo went up too', async () => {
  const id = finished('feat/sandboxed', { 's.txt': 's\n' })
  const ran = join(tmp.make('nod-land-check-'), 'ran')
  setRepo('pr', { checkCmd: `touch ${JSON.stringify(ran)}` })
  const head = git(ws(id), 'rev-parse', 'HEAD')
  const inSandbox = (): string[] => {
    const r = Bun.spawnSync(['bun', resolve(import.meta.dir, 'cli.ts'), 'land', String(id)], {
      env: { ...process.env, SANDBOX_RUNTIME: '1' },
    })
    expect(r.stderr.toString()).toBe('')
    expect(r.exitCode).toBe(0)
    return r.stdout.toString().trimEnd().split('\n')
  }
  const why =
    'nod land lands nothing inside a sandbox (SANDBOX_RUNTIME=1): the check would run in it, where the tests it blocks skip, and could pass all the same.'
  expect(inSandbox()).toEqual([
    `${why} The schedule is off, so no tick lands them: run nod land in a shell outside the sandbox, or turn the schedule on there (nod schedule on).`,
    `n${id} waits for nod land outside the sandbox`,
  ])
  // What says the schedule is on (scheduleEnv).
  writeFileSync(join(home, 'schedule.json'), '{}\n')
  expect(inSandbox()).toEqual([
    `${why} The tick lands these outside it at its next fifth minute; nod show <task> has where each stands.`,
    `n${id} waits for the tick`,
  ])
  // Nothing ran, moved or went to the worker.
  expect(existsSync(ran)).toBe(false)
  expect(git(ws(id), 'rev-parse', 'HEAD')).toBe(head)
  expect(handed).toEqual([])
  // The tick's pass, which names no task, lands it now.
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  expect(existsSync(ran)).toBe(true)
}, 30_000)

test('nod land says another landing holds the repo when that kept it from a task, and nothing to land when nothing is due; the tick stays quiet', async () => {
  setRepo('pr')
  const nodLand = (...ids: string[]): string[] => {
    const r = Bun.spawnSync(['bun', resolve(import.meta.dir, 'cli.ts'), 'land', ...ids], {
      env: { ...process.env, SANDBOX_RUNTIME: '' },
    })
    expect(r.stderr.toString()).toBe('')
    expect(r.exitCode).toBe(0)
    return r.stdout.toString().trimEnd().split('\n')
  }
  // The parent of this test process, alive and neither this process nor the CLI: another pass.
  const hold = () => expect(ledger.claimRepo(repo, process.ppid, () => false)).toBe(true)

  expect(nodLand()).toEqual(['nothing to land'])
  const id = finished('feat/held', { 'h.txt': 'h\n' })
  hold()
  const busy = (call: string) =>
    `n${id} another landing is running in its repo: run ${call} again once it ends`
  expect(nodLand(`n${id}`)).toEqual([busy(`nod land n${id}`)])
  expect(nodLand()).toEqual([busy('nod land')])
  expect(nodLand('--repo', repo)).toEqual([busy('nod land')])
  expect((await tick(ledger, home, Tmux.of(home), new Date(), true)).landed).toEqual([])

  // Once that pass ends the same task lands, and with none left a held repo is nothing to land.
  ledger.releaseRepo(repo, process.ppid)
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  hold()
  expect(nodLand()).toEqual(['nothing to land'])
  // A repo nod does not land, as a task in one is refused.
  setRepo('off')
  // With this test's NOD_HOME: Bun.spawnSync passes the env it started with unless given one.
  const refused = Bun.spawnSync(
    ['bun', resolve(import.meta.dir, 'cli.ts'), 'land', '--repo', repo],
    {
      env: { ...process.env },
    },
  )
  expect(refused.exitCode).toBe(1)
  expect(refused.stderr.toString()).toContain(`${repo} does not let nod land its tasks`)
}, 30_000)

test('a message while nod works in the worktree waits, so the worker does not edit files that move under it', async () => {
  setRepo('pr')
  const id = finished('feat/busy', { 'b.txt': 'b\n' })
  // The parent of this test process, alive and not this process: another pass, mid-rebase.
  ledger.setLanding(id, { busy: process.ppid })
  await expect(tell(ledger, home, Tmux.of(home), id, 'one more thing')).rejects.toThrow(
    `nod is landing task n${id} right now`,
  )
  expect(ledger.attempts(id)).toHaveLength(1)
})

test('a worker whose task nod lands hears that nod pushes and opens the pull request (at merge, merges it), and to only commit; others hear nothing of it', () => {
  const said = (id: number): string => workerPrompt(ledger, ledger.get(id)).replaceAll('\n', ' ')
  const only =
    'So commit on the current branch and leave the rest to nod: do not push, set an upstream or open a pull request, and do not ask anyone to do any of it.'
  const older = finished('feat/older', { 'o.txt': 'o\n' })
  expect(said(older)).not.toContain('lands this branch')
  setRepo('pr')
  // Added before the repo went up, it lands only once named: the person pushes it until then.
  expect(said(older)).not.toContain('lands this branch')
  const id = finished('feat/told', { 't.txt': 't\n' })
  expect(said(id)).toContain(
    `Once nod accepts your done, it lands this branch itself: it rebases it onto the default branch, checks it, pushes it and opens a pull request. ${only}`,
  )
  setRepo('merge')
  expect(said(id)).toContain(`opens a pull request, then squash merges it. ${only}`)
  // Its landing stopped (a decision dropped): as in a repo nod does not land.
  ledger.setLanding(id, { stopped: 'dropped' })
  expect(said(id)).not.toContain('lands this branch')
})

test('a task lands as its first done succeeds, and goes on as its landing work ends: no tick, no nod land; a turn that leaves it succeeded, or a repo nod does not land, starts none', async () => {
  const off = working('feat/off', { 'f.txt': 'f\n' })
  await stops(off, 'NOD: done | did it')
  expect(ledger.get(off).status).toBe('succeeded')
  expect(soon).toEqual([])

  setRepo('pr')
  const id = working('feat/soon', { 's.txt': 's\n' })
  await stops(id, 'NOD: done | did it')
  expect(ledger.get(id).status).toBe('succeeded')
  expect(soon).toEqual([repo])
  // What that landing does (landSoon): a pass of this repo alone.
  expect(await land(ledger, home, Tmux.of(home), { repo, send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  await stops(id, '# Add s\n\nWhy.\n\nNOD: done | wrote it')
  expect(soon).toEqual([repo, repo])
  expect(await land(ledger, home, Tmux.of(home), { repo, send })).toEqual([
    { id, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
  ])
  // A turn typed into its terminal opens with the task succeeded (onPrompt), and leaves it so.
  ledger.startAttempt({
    taskId: id,
    kind: 'followup',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: 'what did you change?',
  })
  await stops(id, 'Added s.\n\nNOD: done | answered')
  expect(ledger.get(id).status).toBe('succeeded')
  expect(soon).toEqual([repo, repo])
}, 30_000)

test('a landing that starts while another pass holds the repo lands nothing; the pass holding it lands the tasks whose turns ended meanwhile before it lets go', async () => {
  setRepo('pr')
  const x = finished('feat/x', { 'x.txt': 'x\n' })
  const y = working('feat/y', { 'y.txt': 'y\n' })
  // The parent of this test process, alive and not this process: another pass.
  expect(ledger.claimRepo(repo, process.ppid, () => false)).toBe(true)
  expect(await land(ledger, home, Tmux.of(home), { repo, send })).toEqual([])
  expect(handed).toEqual([])
  expect(ledger.landing(x)).toBeNull()
  // Still that pass's.
  expect(ledger.claimRepo(repo, process.pid, running)).toBe(false)
  ledger.releaseRepo(repo, process.ppid)

  // As this pass hands x the pull request's text, x's worker writes it and y's worker reports done.
  // The landings their Stop hooks start find this pass holding the repo.
  const meanwhile: Send = async (id, text) => {
    await send(id, text)
    if (id !== x) return
    await stops(x, '# Add x\n\nWhy.\n\nNOD: done | wrote it')
    await stops(y, 'NOD: done | did it')
  }
  expect(await land(ledger, home, Tmux.of(home), { repo, send: meanwhile })).toEqual([
    { id: x, did: 'its worker writes the pull request' },
    { id: x, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
    { id: y, did: 'its worker writes the pull request' },
  ])
  expect(soon).toEqual([repo, repo])
  expect(handed.map((h) => h.id)).toEqual([x, y])
}, 30_000)

test('landSoon lands in a process of its own, as nod land --repo does', async () => {
  setRepo('pr')
  const id = finished('feat/own', { 'o.txt': 'o\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, '# Add o\n\nWhy.\n\nNOD: done | wrote it')
  expect(soon).toEqual([repo])
  // Outside a sandbox, as a worker's Stop hook runs: inside one, nod land leaves it to the tick.
  const sandbox = process.env.SANDBOX_RUNTIME
  process.env.SANDBOX_RUNTIME = ''
  try {
    expect(await landSoon(home, repo).exited).toBe(0)
  } finally {
    process.env.SANDBOX_RUNTIME = sandbox
    if (sandbox === undefined) delete process.env.SANDBOX_RUNTIME
  }
  expect(ledger.landing(id)?.pr).toBe('https://github.com/o/r/pull/1')
  expect(calls(service).filter((c) => c.args[1] === 'create')).toHaveLength(1)
}, 30_000)

test('the tick lands on its fifth minutes, before it sweeps', async () => {
  setRepo('pr')
  const id = finished('feat/t', { 't.txt': 't\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add t\n\nNOD: done | wrote it')
  const quiet = await tick(ledger, home, Tmux.of(home), new Date(), false)
  expect(quiet.landed).toEqual([])
  const { landed } = await tick(ledger, home, Tmux.of(home), new Date(), true)
  expect(landed).toEqual([
    { id, did: 'pull request open, waiting for its merge: https://github.com/o/r/pull/1' },
  ])
})

test('a task nod lands is not collected while its pull request is open, however old or approved, or closed, as the next pass would bring it back; once that merged, it is', async () => {
  setRepo('pr')
  const id = finished('feat/g', { 'g.txt': 'g\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add g\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const url = 'https://github.com/o/r/pull/1'
  expect(ledger.landing(id)?.pr).toBe(url)
  // What a pass needs to bring back a task gc collected.
  const transcripts = projectFolder(process.env.CLAUDE_CONFIG_DIR ?? '', ws(id))
  mkdirSync(transcripts, { recursive: true })
  writeFileSync(join(transcripts, `s${id}.jsonl`), '{}\n')
  const signals = async (pr: Partial<PullRequest>) => {
    const open: PullRequest = {
      state: 'open',
      head: 'feat/g',
      headRepo: 'https://github.com/o/r',
      mergedAt: null,
      approvedAt: null,
    }
    const { done } = await doneTasks(
      ledger,
      Tmux.of(home),
      async () => ({ ...open, ...pr }),
      new Date(),
    )
    return done
  }
  expect(await signals({ approvedAt: '2099-01-01T00:00:00Z' })).toEqual([])
  expect(await signals({ state: 'closed' })).toEqual([])
  // nod gc before a pass recorded the merge: nothing is left to land.
  expect(await signals({ state: 'merged', mergedAt: '2099-01-01T00:00:00Z' })).toEqual([
    { id, reason: `merged: ${url}` },
  ])

  const age = (id: number): void => {
    const at = new Date(Date.now() - 8 * 86_400_000).toISOString()
    ledger.db.query('update tasks set finished_at = $at where id = $id').run({ id, at })
  }
  age(id)
  const ticks = async () => {
    const { landed, collected } = await tick(ledger, home, Tmux.of(home), new Date(), true)
    return { did: landed.map((l) => l.did), collected }
  }
  const open = { did: [`pull request open, waiting for its merge: ${url}`], collected: [] }
  expect([await ticks(), await ticks()]).toEqual([open, open])
  expect(existsSync(ws(id))).toBe(true)

  const prs = JSON.parse(readFileSync(join(service, 'prs.json'), 'utf8'))
  Object.assign(prs[0], { state: 'merged', mergedAt: new Date().toISOString() })
  writeFileSync(join(service, 'prs.json'), JSON.stringify(prs))
  expect(await ticks()).toEqual({ did: [`merged: ${url}`], collected: [id] })

  // One pushed by hand that waits on a task the person stopped landing: no pass brings it back.
  const stopped = finished('feat/h', { 'h.txt': 'h\n' })
  ledger.setLanding(stopped, { stopped: 'dropped' })
  const after = finished('feat/i', { 'i.txt': 'i\n' }, stopped)
  git(ws(after), 'push', '-q', 'origin', 'feat/i')
  age(after)
  const waits = `lands after n${stopped}`
  expect(await ticks()).toEqual({ did: [waits], collected: [after] })
  expect(await ticks()).toEqual({ did: [waits], collected: [] })
}, 30_000)

// Someone else's commit on a branch of the remote, `from` main.
function theirBranch(name: string): string {
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'checkout', '-qb', name)
  git(other, 'commit', '-q', '--allow-empty', '-m', `theirs on ${name}`)
  git(other, 'push', '-q', 'origin', name)
  git(repo, 'fetch', '-q', 'origin')
  return git(other, 'rev-parse', 'HEAD')
}

const rebasing = (id: number): boolean =>
  Bun.spawnSync(['git', 'rev-parse', '-q', '--verify', 'REBASE_HEAD'], { cwd: ws(id) }).exitCode ===
  0

// A task whose rebase onto the moved default branch stops on f.txt.
function conflicting(branch: string): number {
  writeFileSync(join(repo, 'f.txt'), 'start\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add f')
  git(repo, 'push', '-q', 'origin', 'main')
  const id = finished(branch, { 'f.txt': 'mine\n' })
  mainMoves('f.txt', 'main\n')
  return id
}

test('a later done of the same landing does not write over the pull request text the worker gave', async () => {
  setRepo('pr', { checkCmd: 'test -f ok.txt' })
  const id = finished('feat/c', { 'c.txt': 'c\n' })
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
    'its worker fixes the check',
  )
  expect(handed[0]?.text).not.toContain("write it for the repo's readers")
  // The text first, but the check still fails; then the fix, reported in words of its own.
  await stops(id, 'I looked at it.\nNOD: done | looked')
  const again = await stops(id, 'Add c\n\nAdds c.\nNOD: done | wrote it', true)
  expect(JSON.parse(again ?? '{}').reason).toContain('test -f ok.txt')
  writeFileSync(join(ws(id), 'ok.txt'), 'ok\n')
  git(ws(id), 'add', '-A')
  git(ws(id), 'commit', '-qm', 'add ok')
  expect(await stops(id, 'I added ok.txt and committed it.\nNOD: done | fixed', true)).toBeNull()
  expect(ledger.landing(id)).toMatchObject({ title: 'Add c', body: 'Adds c.' })
}, 30_000)

test("what bun's test runner said failed as the branch lands reaches its worker, past the warnings that fill the check's end", async () => {
  setRepo('pr', { checkCmd: NOISY_FAILURE.check })
  finished('feat/n', NOISY_FAILURE.files)
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
    'its worker fixes the check',
  )
  expect(handed[0]?.text).toContain("\nerror: Cannot find module './gone'")
  expect(handed[0]?.text).toContain("\nSyntaxError: Export named 'gone' not found in module")
  expect(handed[0]?.text).toContain('\n(fail) the one that fails')
  expect(handed[0]?.text).toContain('Warning: a noisy render 300\n')
})

test('a conflict report above the pull request text is no title: the text is asked once the rebase is done', async () => {
  setRepo('pr')
  const id = conflicting('feat/t')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  // As a worker asked for both writes them: what it did with the conflict, then the text.
  const resolved = [
    'The rebase conflict in `f.txt` is resolved and staged; both lines are kept.',
    '',
    '| f.txt | main | mine | both, main first |',
    '',
    'Change f',
    '',
    'Keeps both lines.',
    'NOD: done | resolved',
  ].join('\n')
  const asked = await stops(id, resolved)
  expect(JSON.parse(asked ?? '{}').reason).toContain("write it for the repo's readers")
  expect(ledger.landing(id)?.title).toBeNull()
  expect(await stops(id, 'Change f\n\nKeeps both lines.\nNOD: done | wrote it', true)).toBeNull()
  expect(ledger.landing(id)).toMatchObject({ title: 'Change f', body: 'Keeps both lines.' })
  expect(ledger.get(id).status).toBe('succeeded')
}, 30_000)

test('a resolved conflict is reviewed on a task added with --skip-review too', async () => {
  setRepo('pr')
  const id = conflicting('feat/low')
  ledger.db.query("update tasks set check_cmd = 'true', skip_review = 1 where id = ?").run(id)
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  await stops(id, 'Fixed it.\nNOD: done | resolved')
  expect(await stops(id, 'Change f\n\nNOD: done | wrote it', true)).toBeNull()
  expect(ledger.get(id).status).toBe('succeeded')
  expect(reviews()).toHaveLength(1)
  expect(ledger.lastAttempt(id)?.review).toBe('looks right')
}, 30_000)

test('a conflict resolved before its landing was dropped is still reviewed at the next done, on a task added with --skip-review too', async () => {
  setRepo('pr')
  const id = conflicting('feat/dropped')
  ledger.db.query("update tasks set check_cmd = 'true', skip_review = 1 where id = ?").run(id)
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'mine\n')
  git(ws(id), 'add', 'f.txt')
  // The rebase is done, so dropping the question leaves the resolution on the branch.
  await stops(id, 'Fixed it.\nNOD: done | resolved')
  await stops(id, 'NOD: question | Which title?', true)
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')).toBe('landing stopped')
  expect(reviews()).toEqual([])

  ledger.startAttempt({
    taskId: id,
    kind: 'followup',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: 'go on',
  })
  expect(await stops(id, 'NOD: done | went on')).toBeNull()
  expect(reviews()).toHaveLength(1)
}, 30_000)

// Drops the question its worker asked in its landing turn, and lands it again as nod land does.
async function dropAndLand(id: number): Promise<string | undefined> {
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')).toBe('landing stopped')
  return landAgain(id)
}
async function landAgain(id: number): Promise<string | undefined> {
  ledger.setLanding(id, { stopped: null, note: null })
  return (await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did
}
const pushed = (branch: string): boolean =>
  Bun.spawnSync(['git', '-C', origin, 'rev-parse', '-q', '--verify', branch]).exitCode === 0
const FINISHES = 'its worker finishes landing work not reviewed yet'

test('a conflict resolved before its landing was dropped is reviewed before it goes out, landed again with no turn between', async () => {
  setRepo('pr')
  const id = conflicting('feat/again')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  await stops(id, 'Fixed it.\nNOD: done | resolved')
  await stops(id, 'NOD: question | Which title?', true)
  expect(await dropAndLand(id)).toBe(FINISHES)
  expect(handed.at(-1)?.text).toContain('has not reviewed')
  // Stopped again, over a default branch that moved: a rebase of nod's makes it no more reviewed.
  await stops(id, 'NOD: question | Which title?')
  mainMoves('m.txt', 'm\n')
  expect(await dropAndLand(id)).toBe(FINISHES)
  expect(reviews()).toEqual([])
  expect(pushed('feat/again')).toBe(false)

  const text = await stops(id, 'Nothing was left.\nNOD: done | finished')
  expect(JSON.parse(text ?? '{}').reason).toContain("write it for the repo's readers")
  expect(await stops(id, 'Change f\n\nNOD: done | wrote it', true)).toBeNull()
  expect(reviews()).toHaveLength(1)
  // Reviewed now, so stopping it once more asks for no other review.
  ledger.setLanding(id, { stopped: 'dropped' })
  expect(await landAgain(id)).toStartWith('pull request open')
  expect(reviews()).toHaveLength(1)
}, 30_000)

test('a resolution its review failed does not go out once its landing is dropped, though its text was written', async () => {
  setRepo('pr')
  // The fake reviewer fails a brief that says review-strict.
  const id = conflicting('feat/review-strict')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  await stops(id, 'Fixed it.\nNOD: done | resolved')
  for (const _ of [1, 2, 3]) await stops(id, 'Change f\n\nNOD: done | wrote it', true)
  expect(ledger.decisions(id).find((d) => d.answer === null)?.reason).toBe('check_failed')
  expect(await dropAndLand(id)).toBe(FINISHES)
  expect(pushed('feat/review-strict')).toBe(false)
}, 30_000)

test('a conflict resolved on an open pull request is not pushed unreviewed once its landing was dropped', async () => {
  setRepo('pr')
  const id = finished('feat/open', { 'f.txt': 'mine\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add f\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const out = head(id)
  mainMoves('f.txt', 'main\n')
  writeFileSync(join(service, 'merge-state'), 'DIRTY')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
    'its worker resolves a conflict',
  )
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  git(ws(id), '-c', 'core.editor=true', 'rebase', '--continue')
  await stops(id, 'NOD: question | Is that right?')
  expect(await dropAndLand(id)).toBe(FINISHES)
  expect(git(origin, 'rev-parse', 'feat/open')).toBe(out)
}, 30_000)

test('a landing dropped with the branch as nod handed it is not reviewed again, nor once nod rebased it with no conflict', async () => {
  setRepo('pr')
  const id = conflicting('feat/same')
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'NOD: question | Which one?')
  // The rebase is undone, and the default branch takes its change back: no conflict this time.
  mainMoves('f.txt', 'start\n')
  expect(await dropAndLand(id)).toBe('its worker writes the pull request')
  await stops(id, 'NOD: question | Which title?')
  mainMoves('m.txt', 'm\n')
  expect(await dropAndLand(id)).toBe('its worker writes the pull request')
  await stops(id, 'Change f\n\nNOD: done | wrote it')
  expect(await landAgain(id)).toStartWith('pull request open')
  expect(reviews()).toEqual([])
}, 30_000)

test('what a worker changed over a gate that failed is reviewed before it goes out, once that landing was dropped', async () => {
  setRepo('pr', { gateCmd: 'test -f ok.txt' })
  const id = finished('feat/gate', { 'g.txt': 'g\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add g\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  ledger.answer(asked?.id ?? 0, 'add ok.txt', 'human')
  await send(id, 'Human decision: add ok.txt')
  writeFileSync(join(ws(id), 'ok.txt'), 'ok\n')
  git(ws(id), 'add', '-A')
  git(ws(id), 'commit', '-qm', 'add ok')
  await stops(id, 'NOD: question | Like this?')
  expect(await dropAndLand(id)).toBe(FINISHES)
}, 30_000)

test('a done reviewed after its landing was dropped leaves nothing to review as it lands again', async () => {
  setRepo('pr')
  const id = conflicting('feat/told')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  await stops(id, 'Fixed it.\nNOD: done | resolved')
  await stops(id, 'NOD: question | Which title?', true)
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')
  await followUp(id, () => {})
  expect(reviews()).toHaveLength(1)
  expect(await landAgain(id)).toBe('its worker writes the pull request')
}, 30_000)

for (const how of ['drop', 'yes']) {
  test(`a conflict resolved in a turn the person told is reviewed before it goes out, once ${how} closes the decision on its landing`, async () => {
    setRepo('pr')
    const id = conflicting(`feat/told-${how}`)
    const failing: Send = async () => {
      throw new Error('a permission dialog is open')
    }
    await land(ledger, home, Tmux.of(home), { send: failing })
    const asked = ledger.decisions(id).find((d) => d.answer === null)
    expect(asked?.reason).toBe('land')
    // The turn a tell starts, which leaves that decision open.
    await send(id, 'rebase it yourself')
    git(ws(id), 'fetch', '-q', 'origin')
    Bun.spawnSync(['git', '-C', ws(id), 'rebase', 'origin/main'])
    writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
    git(ws(id), 'add', 'f.txt')
    git(ws(id), '-c', 'core.editor=true', 'rebase', '--continue')
    await stops(id, 'NOD: question | Is that right?')
    if (how === 'drop') await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')
    else await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')
    expect(await landAgain(id)).toBe(FINISHES)
    expect(reviews()).toEqual([])
  }, 30_000)
}

test('a commit a person adds to a branch that passed is not sent to its worker for a review', async () => {
  setRepo('pr')
  const id = finished('feat/person', { 'p.txt': 'p\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add p\n\nNOD: done | wrote it')
  git(ws(id), 'commit', '-q', '--allow-empty', '-m', 'by hand')
  expect(await landAgain(id)).toBe('its worker writes the pull request')
  expect(reviews()).toEqual([])
}, 30_000)

// A turn the person types into the worker's terminal, which leaves the task succeeded.
const typed = (id: number): number =>
  ledger.startAttempt({
    taskId: id,
    kind: 'followup',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: 'what does this do?',
  })

test('a task added with --skip-review whose last turn the person stopped lands with no review the first time', async () => {
  const id = finished('feat/first', { 'p.txt': 'p\n' })
  ledger.db.query("update tasks set check_cmd = 'true', skip_review = 1 where id = ?").run(id)
  ledger.failAttempt(typed(id), 'the person stopped it')
  setRepo('pr')
  expect(await landAgain(id)).toBe('its worker writes the pull request')
  await stops(id, 'Add p\n\nNOD: done | wrote it')
  expect(await landAgain(id)).toStartWith('pull request open')
  expect(reviews()).toEqual([])
}, 30_000)

test('a question answered while a landing waits on the person before its base is known sends an unchanged head to no review', async () => {
  setRepo('pr')
  // With a change of its own, as an empty commit reads as landed.
  git(repo, 'checkout', '-qb', 'theirs')
  writeFileSync(join(repo, 't.txt'), 't\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'theirs')
  const from = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', 'main')
  const id = finished('feat/from', { 'p.txt': 'p\n' }, undefined, undefined, from)
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith('asked: ')
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  await send(id, 'what does this do?')
  await stops(id, 'It adds p.\nNOD: question | Anything else?')
  git(repo, 'push', '-q', 'origin', `${from}:refs/heads/main`)
  await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')
  expect(await landAgain(id)).toBe('its worker writes the pull request')
}, 30_000)

test('a typed turn that moved the head of an open pull request is left alone while it runs and while its Stop hook checks it, and a merge is recorded all the same', async () => {
  setRepo('pr')
  const id = finished('feat/typed', { 'p.txt': 'p\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add p\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const out = head(id)
  const turn = typed(id)
  git(ws(id), 'commit', '-q', '--allow-empty', '-m', 'more')
  expect(await landAgain(id)).toBe('its worker is busy')
  // Closed, with its hook (this process) still to say what the check came to.
  ledger.endAttempt(turn, { outcome: 'succeeded', summary: 'more', report: 'NOD: done | more' })
  const checking = Object.create(Tmux.of(home), {
    alive: { value: () => true },
    option: { value: () => `${process.pid} ${turn}` },
  }) as Tmux
  const pass = async () => (await land(ledger, home, checking, { send, only: [id] }))[0]?.did
  expect(await pass()).toBe('its worker is busy')
  expect(handed).toHaveLength(1)
  expect(git(origin, 'rev-parse', 'feat/typed')).toBe(out)
  const prs = JSON.parse(readFileSync(join(service, 'prs.json'), 'utf8'))
  prs[0].state = 'merged'
  writeFileSync(join(service, 'prs.json'), JSON.stringify(prs))
  expect(await pass()).toStartWith('merged: ')
}, 30_000)

test('a head is unreviewed when the last turn did not pass and no pass took that head as reviewed', () => {
  const passed = { checkResult: 'passed' } as const
  const failed = { checkResult: 'failed' } as const
  const asked = { checkResult: null }
  const base = 'base'
  expect(unreviewed({ base, reviewedHead: 'a', ready: 'a' }, 'b', passed)).toBe(false)
  expect(unreviewed({ base, reviewedHead: 'a', ready: null }, 'a', asked)).toBe(false)
  expect(unreviewed({ base, reviewedHead: 'a', ready: 'b' }, 'b', asked)).toBe(false)
  expect(unreviewed({ base, reviewedHead: 'a', ready: 'a' }, 'b', asked)).toBe(true)
  expect(unreviewed({ base, reviewedHead: 'a', ready: null }, 'b', failed)).toBe(true)
  // Asked about before its base was known.
  expect(unreviewed({ base: null, reviewedHead: 'a', ready: null }, 'b', asked)).toBe(true)
  // Begun before nod kept that head, and not begun at all.
  expect(unreviewed({ base, reviewedHead: null, ready: null }, 'b', asked)).toBe(true)
  expect(unreviewed({ base: null, reviewedHead: null, ready: null }, 'b', asked)).toBe(false)
})

test('a conflict nod cannot hand to the worker goes back as it was, so yes starts over', async () => {
  const id = conflicting('feat/h')
  setRepo('pr')
  const before = head(id)
  const failing: Send = async () => {
    throw new Error('a permission dialog is open')
  }
  expect((await land(ledger, home, Tmux.of(home), { send: failing, only: [id] }))[0]?.did).toBe(
    'asked: nod could not hand its worker the landing: a permission dialog is open',
  )
  expect(rebasing(id)).toBe(false)
  expect(head(id)).toBe(before)
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker resolves a conflict',
  )
}, 30_000)

test('a rebase that will not go on for anything but a conflict counts as a failure to fix, and asks the person once retries run out', async () => {
  setRepo('pr')
  const id = conflicting('feat/u')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\nmine\n')
  git(ws(id), 'add', 'f.txt')
  // A change left unstaged beside the resolution: git keeps the rebase where it is.
  writeFileSync(join(ws(id), 'README'), 'changed\n')
  for (const _ of [1, 2]) {
    const back = JSON.parse((await stops(id, 'Change f\n\nNOD: done | resolved', true)) ?? '{}')
    expect(back.reason).toContain('git rebase --continue failed')
    expect(ledger.attempts(id).at(-1)?.kind).toBe('retry')
  }
  expect(await stops(id, 'Change f\n\nNOD: done | resolved', true)).toBeNull()
  expect(ledger.decisions(id).find((d) => d.answer === null)?.reason).toBe('check_failed')
}, 30_000)

test("a check that keeps failing as the branch lands names nod check only when it is the task's own, not the repo's, and so does the answer", async () => {
  // Asked for the pull request's text first, then two retries, then the person.
  const keepsFailing = async (id: number): Promise<Decision> => {
    expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
      'its worker fixes the check',
    )
    await stops(id, 'I looked at it.\nNOD: done | looked')
    for (const _ of [1, 2]) {
      expect(await stops(id, 'Add it\n\nAdds it.\nNOD: done | tried', true)).not.toBeNull()
    }
    expect(await stops(id, 'Add it\n\nAdds it.\nNOD: done | tried', true)).toBeNull()
    const asked = ledger.decisions(id).find((d) => d.answer === null)
    expect(asked?.reason).toBe('check_failed')
    return asked as Decision
  }
  setRepo('pr', { checkCmd: 'test -f ok.txt' })
  const repoChecked = finished('feat/rc', { 'r.txt': 'r\n' })
  const repos = await keepsFailing(repoChecked)
  expect(repos.question).toContain('The acceptance check `test -f ok.txt` failed')
  expect(repos.question).toContain('An answer does not change the check.')
  expect(repos.question).not.toContain('nod check')
  // The repo's check runs at the next stop still, so the answer names no check of the task's.
  ledger.setCheck(repoChecked, 'true', 'human')
  expect(checkNow(ledger, repos)).toBe('')

  ledger.setRepo(repo, { checkCmd: null }, 'human')
  const own = finished('feat/tc', { 't.txt': 't\n' })
  ledger.setCheck(own, 'test -f ok.txt', 'human')
  const owns = await keepsFailing(own)
  expect(owns.question).toContain(
    `An answer does not change the check. To judge the work by another, run nod check n${own} '<command>' before you answer`,
  )
  expect(checkNow(ledger, owns)).toBe('')
  ledger.setCheck(own, 'true', 'human')
  expect(checkNow(ledger, owns)).toBe(
    '\n\nnod check changed the acceptance check: when you stop, nod runs `true`.',
  )
}, 30_000)

test('a check that names a file that is not there as the branch lands asks the person, not its worker, and yes once it is back checks again', async () => {
  // As a check in a scratchpad a reboot emptied.
  const gone = join(home, 'scratchpad', 'check.sh')
  setRepo('pr', { checkCmd: `sh ${gone}` })
  const id = finished('feat/gone', { 'g.txt': 'g\n' })
  const said = `The check \`sh ${gone}\` names files that are not there, which its worker cannot bring back: ${gone}`
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([{ id, did: `asked: ${said}` }])
  expect(handed).toEqual([])
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(asked?.reason).toBe('land')
  expect(asked?.question).toStartWith(`${said}\n`)
  expect(asked?.question).toEndWith(
    '\nPut them back or change the check, then answer yes; anything else stops landing it.',
  )

  mkdirSync(dirname(gone))
  writeFileSync(gone, 'exit 0\n')
  await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
})

test('a check that cannot reach the Docker daemon as the branch lands asks the person, not its worker, and yes checks again', async () => {
  // Fails with the Docker CLI's words until the file, the daemon here, is there.
  const daemon = join(home, 'docker.sock')
  const cli = `ERROR: failed to connect to the docker API at unix://${daemon}; check if the path is correct and if the daemon is running`
  const check = `test -f ${daemon} || { echo '${cli}' >&2; exit 1; }`
  setRepo('pr', { checkCmd: check })
  const id = finished('feat/docker', { 'd.txt': 'd\n' })
  const said = `The check \`${check}\` could not reach the Docker daemon (it is off, say), which its worker cannot start.`
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([{ id, did: `asked: ${said}` }])
  expect(handed).toEqual([])
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(asked?.reason).toBe('land')
  expect(asked?.question).toBe(
    `${said}\n${cli}\n\nStart Docker, then answer yes: nod runs the check again; anything else stops landing it.`,
  )

  writeFileSync(daemon, '')
  await answer(ledger, home, Tmux.of(home), asked?.id ?? 0, 'yes', 'human')
  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
})

test("a question in landing work names the check its done runs: the repo's, which nod check does not change", async () => {
  setRepo('pr', { checkCmd: 'test -f ok.txt' })
  const id = finished('feat/rq', { 'r.txt': 'r\n' })
  ledger.setCheck(id, 'true', 'human')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker fixes the check',
  )
  await stops(id, 'The check fails before my change too.\nNOD: question | Take it as it is?')
  expect(ledger.decisions(id).find((d) => d.answer === null)?.question).toEndWith(
    'NOD: question | Take it as it is?\n\nAn answer does not change the acceptance check `test -f ok.txt`.',
  )
})

test('a head the landing checked while nod check changed its check does not go out: the next pass checks it with the new one', async () => {
  setRepo('pr')
  const id = finished('feat/cr', { 'r.txt': 'r\n' })
  // The old check changes the task's as it runs, with the nod check a person would run, then passes.
  const cli = resolve(import.meta.dir, 'cli.ts')
  ledger.setCheck(
    id,
    `env -u NOD_TASK -u NOD_ACTOR -u CLAUDECODE NOD_HOME=${JSON.stringify(home)} ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} check n${id} 'test -f ok.txt'`,
    'human',
  )
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its check changed as it ran',
  )
  expect(ledger.landing(id)?.ready).toBeNull()
  expect(handed).toEqual([])
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker fixes the check',
  )
}, 30_000)

test('a landing turn whose check nod check changed as it ran leaves no head ready: the next pass checks it with the new one', async () => {
  setRepo('pr')
  const id = finished('feat/ct', { 't.txt': 't\n' })
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker writes the pull request',
  )
  // The check the worker's stop runs changes the task's as it runs, then passes.
  const cli = resolve(import.meta.dir, 'cli.ts')
  ledger.setCheck(
    id,
    `env -u NOD_TASK -u NOD_ACTOR -u CLAUDECODE NOD_HOME=${JSON.stringify(home)} ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} check n${id} 'test -f ok.txt'`,
    'human',
  )
  expect(await stops(id, 'Add t\n\nAdds t.\nNOD: done | wrote it')).toBeNull()
  expect(ledger.get(id)).toMatchObject({ status: 'succeeded', checkCmd: 'test -f ok.txt' })
  expect(ledger.landing(id)?.ready).toBeNull()
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker fixes the check',
  )
}, 30_000)

test('a check nod check changes as the branch lands runs on the head the old one passed', async () => {
  setRepo('pr')
  const id = finished('feat/cc', { 'c.txt': 'c\n' })
  ledger.setCheck(id, 'true', 'human')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [id] }))[0]?.did).toBe(
    'its worker writes the pull request',
  )
  expect(ledger.landing(id)?.ready).toBe(head(id))
  ledger.setCheck(id, 'test -f ok.txt', 'human')
  const back = await stops(id, 'Add c\n\nAdds c.\nNOD: done | wrote it')
  expect(JSON.parse(back ?? '{}').reason).toStartWith(
    'The acceptance check `test -f ok.txt` failed',
  )
}, 30_000)

test("a remote branch at the task's start is someone else's, not the task's own push", async () => {
  setRepo('pr')
  const theirs = theirBranch('feat/s')
  // The task starts from that branch, under its name.
  const id = finished('feat/s', { 's.txt': 's\n' }, undefined, 'origin/feat/s')
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add s\n\nNOD: done | wrote it')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'asked: origin/feat/s has commits nod did not push',
  )
  expect(git(origin, 'rev-parse', 'feat/s')).toBe(theirs)
}, 30_000)

test('nod pushes no branch that is the default one, no merge commit, and over nothing it did not push', async () => {
  setRepo('pr')
  // The remote's default branch is named as the task's branch.
  const named = finished('feat/d', { 'd.txt': 'd\n' })
  git(origin, 'branch', 'feat/d', 'main')
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/feat/d')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [named] }))[0]?.did).toBe(
    'asked: Its branch feat/d is the default branch, which nod never pushes to.',
  )
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')

  const merging = finished('feat/m', { 'm.txt': 'm\n' })
  git(ws(merging), 'checkout', '-qb', 'side', 'main')
  git(ws(merging), 'commit', '-q', '--allow-empty', '-m', 'side')
  git(ws(merging), 'checkout', '-q', 'feat/m')
  git(ws(merging), 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  await land(ledger, home, Tmux.of(home), { send, only: [merging] })
  await stops(merging, 'Add m\n\nNOD: done | wrote it')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [merging] }))[0]?.did).toStartWith(
    'asked: Its branch has merge commits',
  )
  expect(
    Bun.spawnSync(['git', '-C', origin, 'rev-parse', '-q', '--verify', 'feat/m']).exitCode,
  ).toBe(1)

  // Someone pushed over the pull request's branch after nod did: the lease keeps theirs.
  const leased = finished('feat/l', { 'l.txt': 'l\n' })
  await land(ledger, home, Tmux.of(home), { send, only: [leased] })
  await stops(leased, 'Add l\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send, only: [leased] })
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'checkout', '-q', 'feat/l')
  git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs on top')
  git(other, 'push', '-q', '-f', 'origin', 'feat/l')
  const theirs = git(other, 'rev-parse', 'HEAD')
  mainMoves('n.txt', 'n\n')
  writeFileSync(join(service, 'merge-state'), 'BEHIND')
  expect((await land(ledger, home, Tmux.of(home), { send, only: [leased] }))[0]?.did).toStartWith(
    'asked: The push of feat/l was refused',
  )
  expect(git(origin, 'rev-parse', 'feat/l')).toBe(theirs)
}, 30_000)

test('nod leaves a worktree alone while a turn runs in it', async () => {
  setRepo('pr')
  const id = finished('feat/o', { 'o.txt': 'o\n' })
  mainMoves('m.txt', 'm\n')
  const before = head(id)
  // A turn typed into the worker's terminal, which leaves the status succeeded.
  ledger.startAttempt({
    taskId: id,
    kind: 'followup',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: 'x',
  })
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe('its worker is busy')
  expect(head(id)).toBe(before)
})

test('dropping a question asked on a conflict undoes the rebase and stops landing; the task stays succeeded', async () => {
  setRepo('pr')
  const id = conflicting('feat/q')
  const before = head(id)
  await land(ledger, home, Tmux.of(home), { send })
  expect(rebasing(id)).toBe(true)
  await stops(id, 'Main says main, mine says mine.\nNOD: question | which one?')
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  expect(asked?.reason).toBe('question')
  expect(await drop(ledger, home, Tmux.of(home), asked?.id ?? 0, 'human')).toBe('landing stopped')
  expect(rebasing(id)).toBe(false)
  expect(head(id)).toBe(before)
  expect(ledger.get(id).status).toBe('succeeded')
  expect(ledger.landing(id)).toMatchObject({ stopped: 'dropped', handedAt: null })
}, 30_000)

test('a pull request closed without its merge asks the person', async () => {
  setRepo('pr')
  const id = finished('feat/z', { 'z.txt': 'z\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add z\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const prs = JSON.parse(readFileSync(join(service, 'prs.json'), 'utf8'))
  prs[0].state = 'closed'
  writeFileSync(join(service, 'prs.json'), JSON.stringify(prs))
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'asked: Its pull request was closed without being merged',
  )
  expect(ledger.decisions(id).find((d) => d.answer === null)?.reason).toBe('land')
}, 30_000)

test('after a gate that failed, the words that answer it are no pull request text; nod asks for the text again', async () => {
  setRepo('pr', { gateCmd: '! grep -q Secret "$NOD_PR"' })
  const id = finished('feat/w', { 'w.txt': 'w\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Secret plan\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const asked = ledger.decisions(id).find((d) => d.answer === null)
  if (asked === undefined) throw new Error('no decision')
  expect(ledger.landing(id)?.title).toBeNull()
  // The person's answer starts a turn, as deliver records it, or a tell would.
  ledger.answer(asked.id, 'take Secret out', 'human')
  ledger.startAttempt({
    taskId: id,
    kind: 'answer',
    decisionId: asked.id,
    sessionId: `s${id}`,
    prompt: 'Human decision: take Secret out',
  })
  const back = await stops(id, 'Done: I took the word out.\nNOD: done | fixed')
  expect(JSON.parse(back ?? '{}').reason).toContain("write it for the repo's readers")
  expect(ledger.landing(id)?.title).toBeNull()
  expect(await stops(id, 'Plan\n\nAdds w.\nNOD: done | wrote it again', true)).toBeNull()
  expect(ledger.landing(id)).toMatchObject({ title: 'Plan', body: 'Adds w.' })
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'pull request open',
  )
}, 30_000)

// A turn the person starts once the task succeeded (`nod tell`), in which the worker does `work`.
async function followUp(id: number, work: () => void): Promise<void> {
  ledger.setRunning(id, ws(id))
  ledger.startAttempt({
    taskId: id,
    kind: 'followup',
    decisionId: null,
    sessionId: `s${id}`,
    prompt: 'one more thing',
  })
  work()
  expect(await stops(id, 'Did the one more thing.\nNOD: done | did it')).toBeNull()
  expect(ledger.get(id).status).toBe('succeeded')
}

const openedTitle = (): string | undefined => {
  const args = calls(service).find((c) => c.args[1] === 'create')?.args ?? []
  return args[args.indexOf('--title') + 1]
}

test('a commit after the pull request text was written asks for the text again before the pull request opens', async () => {
  setRepo('pr')
  const id = finished('feat/e', { 'e.txt': 'e\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add e\n\nAdds e.txt.\nNOD: done | wrote it')
  // Before the pull request opens, a follow-up changes the branch the text was written on.
  await followUp(id, () => {
    writeFileSync(join(ws(id), 'f.txt'), 'f\n')
    git(ws(id), 'add', '-A')
    git(ws(id), 'commit', '-qm', 'add f')
  })

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  expect(handed).toHaveLength(2)
  expect(handed[1]?.text).toContain("write it for the repo's readers")
  expect(ledger.landing(id)?.title).toBeNull()
  expect(calls(service).some((c) => c.args[1] === 'create')).toBe(false)
  await stops(id, 'Add e and f\n\nAdds e.txt and f.txt.\nNOD: done | wrote it again')
  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'pull request open',
  )
  expect(openedTitle()).toBe('Add e and f')
}, 30_000)

test('a turn after the pull request text that leaves the branch as it was does not ask for it again', async () => {
  setRepo('pr')
  const id = finished('feat/k', { 'k.txt': 'k\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add k\n\nNOD: done | wrote it')
  await followUp(id, () => {})

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'pull request open',
  )
  expect(handed).toHaveLength(1)
  expect(openedTitle()).toBe('Add k')
}, 30_000)

test('a rebase alone after the pull request text keeps the text', async () => {
  setRepo('pr')
  const id = finished('feat/j', { 'j.txt': 'j\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add j\n\nNOD: done | wrote it')
  const written = head(id)
  const tip = mainMoves('m.txt', 'm\n')

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'pull request open',
  )
  // Rebased onto the moved default branch, so a head other than the one the text was written on.
  expect(git(ws(id), 'log', '--format=%s', `${tip}..HEAD`)).toBe('change j.txt')
  expect(head(id)).not.toBe(written)
  expect(handed).toHaveLength(1)
  expect(openedTitle()).toBe('Add j')
}, 30_000)

test('a rebase over a file the default branch renamed keeps the text', async () => {
  setRepo('pr')
  writeFileSync(join(repo, 'f.txt'), 'one\ntwo\nthree\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add f')
  git(repo, 'push', '-q', 'origin', 'main')
  const id = finished('feat/rn', { 'f.txt': 'one\nTWO\nthree\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Change f\n\nNOD: done | wrote it')
  const other = tmp.make('nod-other-')
  git(other, 'clone', '-q', origin, '.')
  git(other, 'mv', 'f.txt', 'g.txt')
  git(other, 'commit', '-qm', 'rename f')
  git(other, 'push', '-q', 'origin', 'main')

  expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toStartWith(
    'pull request open',
  )
  expect(git(ws(id), 'show', 'HEAD:g.txt')).toBe('one\nTWO\nthree')
  expect(handed).toHaveLength(1)
  expect(openedTitle()).toBe('Change f')
}, 30_000)

test('a rebase that drops a change the default branch already has asks for the text again', async () => {
  setRepo('pr')
  const id = finished('feat/i', { 'i.txt': 'i\n' })
  writeFileSync(join(ws(id), 'm.txt'), 'm\n')
  git(ws(id), 'add', '-A')
  git(ws(id), 'commit', '-qm', 'add m')
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add i and m\n\nNOD: done | wrote it')
  // The same change goes into the default branch another way, so the rebase leaves it out.
  const tip = mainMoves('m.txt', 'm\n')

  expect(await land(ledger, home, Tmux.of(home), { send })).toEqual([
    { id, did: 'its worker writes the pull request' },
  ])
  expect(git(ws(id), 'log', '--format=%s', `${tip}..HEAD`)).toBe('change i.txt')
  expect(handed).toHaveLength(2)
  expect(ledger.landing(id)?.title).toBeNull()
}, 30_000)

test('without its service on PATH, nod asks before anything goes out', async () => {
  setRepo('pr')
  const id = finished('feat/p', { 'p.txt': 'p\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add p\n\nNOD: done | wrote it')
  // Only what landing runs besides the service: git, tmux and the shell, wherever gh may live.
  const tools = tmp.make('nod-only-git-')
  for (const tool of ['git', 'tmux', 'sh']) symlinkSync(Bun.which(tool) ?? tool, join(tools, tool))
  const path = process.env.PATH
  process.env.PATH = tools
  try {
    expect((await land(ledger, home, Tmux.of(home), { send }))[0]?.did).toBe(
      'asked: landing this repo needs gh, which is not on PATH where nod lands.',
    )
  } finally {
    process.env.PATH = path
  }
  expect(
    Bun.spawnSync(['git', '-C', origin, 'rev-parse', '-q', '--verify', 'feat/p']).exitCode,
  ).toBe(1)
  expect(ledger.decisions(id).find((d) => d.answer === null)?.reason).toBe('land')
}, 30_000)

test('the next conflict goes on however many retries the last one took', async () => {
  setRepo('pr')
  writeFileSync(join(repo, 'f.txt'), 'start\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'add f')
  git(repo, 'push', '-q', 'origin', 'main')
  const id = finished('feat/r', { 'f.txt': 'one\n' })
  writeFileSync(join(ws(id), 'f.txt'), 'two\n')
  git(ws(id), 'commit', '-qam', 'f two')
  mainMoves('f.txt', 'main\n')
  await land(ledger, home, Tmux.of(home), { send })
  writeFileSync(join(ws(id), 'f.txt'), 'main\none\n')
  git(ws(id), 'add', 'f.txt')
  writeFileSync(join(ws(id), 'README'), 'changed\n')
  await stops(id, 'Change f\n\nNOD: done | resolved')
  await stops(id, 'Fixed it.', true)
  expect(ledger.attempts(id).filter((a) => a.kind === 'retry')).toHaveLength(2)
  // Put right, the rebase stops at the second commit: that conflict goes to the worker too.
  git(ws(id), 'checkout', '--', 'README')
  const next = await stops(id, 'Fixed it.', true)
  expect(JSON.parse(next ?? '{}').reason).toContain('f two')
  expect(ledger.decisions(id).filter((d) => d.answer === null)).toEqual([])
}, 30_000)

test('landing work done tells the person nothing; the pull request does', async () => {
  const events = tmp.make('nod-events-')
  writeFileSync(join(home, 'notify'), `#!/bin/sh\ncat > ${JSON.stringify(events)}/$$.json\n`)
  chmodSync(join(home, 'notify'), 0o755)
  setRepo('pr')
  const id = finished('feat/n', { 'n.txt': 'n\n' })
  await land(ledger, home, Tmux.of(home), { send })
  await stops(id, 'Add n\n\nNOD: done | wrote it')
  await land(ledger, home, Tmux.of(home), { send })
  const heard = readdirSync(events).map(
    (f) => JSON.parse(readFileSync(join(events, f), 'utf8')).event,
  )
  expect(heard).not.toContain('succeeded')
  expect(heard).toContain('pr_opened')
}, 30_000)
