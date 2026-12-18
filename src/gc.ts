import { existsSync, readdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createdFrom, NO_LAZY_FETCH, onRemote, worktreeStatus } from './branch'
import { removeTmp, tmpRoot } from './claude-tmp'
import { FINISHED, type Ledger, type Task } from './ledger'
import { branchOf, sessionName, settling } from './place'
import { message, readAtOnce, spawn } from './proc'
import { forgetStuck } from './sending'
import type { Terminals } from './tmux'
import { OPEN, Todos } from './todos'
import { endTurnWithoutStop } from './turns'

// `clean`: tasks that had nothing left to remove, because gc or something else already removed it.
// One whose temp folders stay is in `skipped` too, collected as it is (dropTemp): those gc could not
// remove, and, of a task the human named, those something names.
export type GcReport = {
  removed: number[]
  clean: number[]
  skipped: { id: number; reason: string }[]
}

// Which tasks to collect: those finished before a cutoff, the ones the human named, or the ones a
// signal said are done with, as the signal read them (sweep in done.ts).
export type GcPick = { before: Date } | { ids: number[] } | { seen: Task[] }

// Removes what the picked finished tasks left behind: the worker's tmux session, the workspace or
// worktree, the temp folders of its Claude Code sessions (dropTemp), and the task's branch once the
// default branch has its work (dropBranch). Ledger rows stay, so stats survive, and so do Claude
// Code's transcripts, so resume can bring the task back (restore in worker.ts). A plain workspace's
// files are the task's output, hence the age cutoff unless the human names the task. Every task gc
// gets through is marked collected, so ls stops listing it: gc is how the human says they have dealt
// with the task's result.
export async function collect(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  pick: GcPick,
): Promise<GcReport> {
  const report: GcReport = { removed: [], clean: [], skipped: [] }
  const workRoot = `${join(home, 'work')}/`
  const seen = (id: number): Task | undefined =>
    'seen' in pick ? pick.seen.find((t) => t.id === id) : undefined
  const picked = (task: Task): boolean => {
    if ('ids' in pick) return pick.ids.includes(task.id)
    if ('seen' in pick) return seen(task.id) !== undefined
    return (
      task.collectedAt === null &&
      task.finishedAt !== null &&
      Date.parse(task.finishedAt) <= pick.before.getTime() &&
      // As sweep: a queued task starts from this one's branch.
      ledger.waiting(task.id).length === 0
    )
  }
  for (const { id } of ledger.list()) {
    // Read again as gc gets to it, since gc waits on each task before: one told to go on meanwhile
    // is running again.
    const task = ledger.get(id)
    if (!picked(task)) continue
    const skip = (reason: string): void => {
      report.skipped.push({ id, reason })
    }
    // As gc read the task, or, for sweep, as its signal read it, so one that ran again and
    // finished since is judged again.
    const judged = seen(id) ?? task
    // `nod tell` sets a task running (deliver in worker.ts), after taking a collected one back
    // (restore).
    const unchanged = (now: Task): boolean =>
      now.status === judged.status &&
      now.finishedAt === judged.finishedAt &&
      now.collectedAt === judged.collectedAt
    // What gc does once the task is marked; if it fails, the task is listed again as gc found it,
    // so a later gc tries again.
    const afterMark = async (finish: () => Promise<void>): Promise<void> => {
      try {
        await finish()
      } catch (error) {
        if (judged.collectedAt === null) ledger.uncollected(id)
        throw error
      }
    }
    // The last of it, and no reason to list the task again: a temp folder gc may not delete would
    // keep it in ls for good. A `nod gc` tries again (dropTemps), and one that names the task for the
    // numbered ones.
    const temp = (): boolean => {
      try {
        return dropTemp(ledger, home, id, true, 'ids' in pick ? skip : undefined)
      } catch (error) {
        skip(tempStays(error))
        return false
      }
    }
    // One task gc cannot get through, a file it may not delete say, must not stop the rest.
    try {
      if (!FINISHED.has(task.status)) {
        skip(`still ${task.status}`)
        continue
      }
      // A turn the person types in keeps the status succeeded until it ends.
      if (terminals.attached(sessionName(id))) {
        skip('a person is attached to its terminal')
        continue
      }
      // Left as closeFinished leaves it: the task just ended, and its hook may still tell of that.
      const name = sessionName(id)
      if (terminals.alive(name) && settling(terminals, name)) {
        skip('its Stop hook is still running')
        continue
      }
      // As closeFinished: a person typed a turn in and left while it runs (onPrompt opened it; the
      // status changes only at its Stop). One that ended without a Stop is closed first, so it does
      // not hold gc back for good. Only in a live terminal, as closeFinished looks at no other: a
      // turn whose Claude Code went with its terminal never ends, and has nothing left to cut off.
      endTurnWithoutStop(ledger, home, id)
      if (terminals.alive(name) && ledger.openAttempt(id) !== null) {
        skip('a turn is open in its terminal')
        continue
      }
      if (!unchanged(task)) {
        skip('changed while gc ran')
        continue
      }
      if (task.workspace === null || !existsSync(task.workspace)) {
        // Its Claude Code may still be up, in a terminal opened before the folder went.
        await terminals.close(sessionName(task.id))
        const head = headOf(task)
        if (!ledger.collectedAsRead(judged, head)) {
          skip('told to go on while gc ran')
          continue
        }
        await afterMark(() => dropBranch(ledger, task))
        const left = temp() ? report.removed : report.clean
        left.push(task.id)
        continue
      }
      if (!task.workspace.startsWith(workRoot)) {
        skip(`workspace outside ${workRoot}`)
        continue
      }
      await terminals.close(sessionName(task.id))
      const head = headOf(task)

      if (task.repo !== null) {
        // Submodules too, even one the repo tells status to ignore: their changes go with --force.
        const status = await worktreeStatus(task.workspace, '--ignore-submodules=none')
        if (status.code !== 0 || status.stdout.trim()) {
          skip('uncommitted changes in worktree')
          continue
        }
        const only = onlyCopy(task.repo, task.workspace, branchOf(task))
        if (only !== null) {
          skip(only)
          continue
        }
      }
      // Looked at last before anything goes, as the session closing and the checks take a while.
      // ponytail: a tell during the removal itself still finds its folder going; closing that needs
      // restore to wait for gc.
      if (!unchanged(ledger.get(id))) {
        skip('told to go on while gc ran')
        continue
      }
      if (task.repo !== null) {
        // --force only because git refuses any worktree with submodules; the checks above already
        // made sure nothing uncommitted or committed only here is lost.
        const removed = await spawn(
          ['git', '-C', task.repo, 'worktree', 'remove', '--force', task.workspace],
          undefined,
        )
        if (removed.code !== 0) {
          skip(removed.output.trim())
          continue
        }
      } else {
        rmSync(task.workspace, { recursive: true })
      }
      // Marked only now, so a gc that stops midway leaves the task listed. One taken back while its
      // folder went stays listed, and keeps its branch.
      if (!ledger.collectedAsRead(judged, head)) {
        skip('told to go on while gc ran')
        continue
      }
      forgetStuck(home, task.id)
      const { workspace } = task
      await afterMark(async () => {
        await dropBranch(ledger, task)
        // A worktree sits in folders named after its repo and branch; drop the ones it leaves
        // empty.
        for (
          let dir = dirname(workspace);
          dir.startsWith(workRoot) && readdirSync(dir).length === 0;
          dir = dirname(dir)
        ) {
          rmdirSync(dir)
        }
      })
      temp()
      report.removed.push(task.id)
    } catch (error) {
      skip(message(error))
    }
  }
  return report
}

// Removes the temp folders Claude Code keeps of a collected task's sessions (claude-tmp.ts): those
// opened in its workspace, and those their transcripts name, whose last turn the ledger has as this
// task's, and that it does not have as a person's (nod open, nod session claim). A task taken back
// since (restore) keeps them all, and one of a session that something names (namedBy) stays, which
// `kept` hears of. Returns whether it removed any. Only with `transcripts` does it read those, for the
// numbered folders.
function dropTemp(
  ledger: Ledger,
  home: string,
  id: number,
  transcripts: boolean,
  kept: (reason: string) => void = () => {},
): boolean {
  const work = join(home, 'work')
  const { workspace, account, collectedAt } = ledger.get(id)
  if (!workspace?.startsWith(`${work}/`) || !existsSync(work)) return false
  const todos = new Todos(ledger)
  // '' is Claude Code's default folder, null an account nod never recorded: this shell's, without an
  // account rule, whose command would run for each such task.
  const config = (account ?? process.env.CLAUDE_CONFIG_DIR) || null
  const root = tmpRoot(config)
  // Once each: a session may have several.
  const told = new Set<string>()
  return removeTmp(
    root,
    // The workspace's real path, which Claude Code names the folder after; the workspace is gone.
    join(realpathSync(work), relative(work, workspace)),
    // Asked of each right before it goes, since the one before may take a while.
    (session, folder) => {
      if (
        ledger.get(id).collectedAt === null ||
        ledger.taskOfSession(session) !== id ||
        todos.session(session) !== null
      ) {
        return false
      }
      // By the folder past the root too, as no session ID is in that of a numbered one.
      const names = namedBy(ledger, todos, [session, folder.slice(root.length)])
      if (names.length === 0) return true
      const reason = `collected, but the temp folder of its session ${session} stays, named in ${names.join(', ')}`
      if (!told.has(reason)) kept(reason)
      told.add(reason)
      return false
    },
    // None of a task not collected, so the transcripts of one that runs are not read.
    {
      config,
      ids:
        !transcripts || collectedAt === null
          ? []
          : [...new Set(ledger.attempts(id).map((a) => a.sessionId))],
    },
  )
}

// The tasks gc has not collected and the todos not closed that name any of `names`, as they may go by
// what a session left in its temp folder: a task's brief or what it was told, a todo's title, notes
// or links.
function namedBy(ledger: Ledger, todos: Todos, names: string[]): string[] {
  const named = (text: string | null | undefined): boolean =>
    names.some((name) => text?.includes(name))
  const tasks = ledger
    .list()
    .filter(
      ({ id, brief, collectedAt }) =>
        collectedAt === null &&
        [
          brief,
          ...ledger.attempts(id).map((a) => a.prompt),
          ...ledger.messages(id).map((m) => m.text),
          ...ledger.pendingTells(id).map((m) => m.text),
        ].some(named),
    )
  const open = todos
    .list({
      statuses: [...OPEN, 'someday'],
      projectId: null,
      hideSomedayProjects: false,
      day: null,
    })
    .filter(({ id, title, notes }) =>
      [title, notes, ...todos.links(id).flatMap((l) => [l.url, l.title])].some(named),
    )
  return [...tasks.map((t) => `n${t.id}`), ...open.map((t) => `t${t.id}`)]
}

const tempStays = (error: unknown): string =>
  `collected, but gc could not remove its temp folders: ${message(error)}`

// Removes the temp folders that tasks gc collected before still have (dropTemp): gc left them before
// it removed them, could not remove them, kept them as something named their session, or was cut off
// before it did. Only `nod gc` does: the tick would take all that had piled up by itself, minutes
// after a nod that does this comes in. Not the numbered ones, which only their transcripts name: it
// would read the transcripts of every task gc collected, GBs, each time, and a session's look at the
// results runs it. `nod gc <task>` removes those of the task.
// ponytail: a numbered folder gc kept as named, could not remove or was cut off from stays until the
// task is named; record in the ledger which tasks have some left if that bites.
export function dropTemps(ledger: Ledger, home: string): Pick<GcReport, 'removed' | 'skipped'> {
  const report: Pick<GcReport, 'removed' | 'skipped'> = { removed: [], skipped: [] }
  for (const { id } of ledger.list()) {
    try {
      if (dropTemp(ledger, home, id, false)) report.removed.push(id)
    } catch (error) {
      report.skipped.push({ id, reason: tempStays(error) })
    }
  }
  return report
}

// Why removing the worktree would lose commits, or null: worktree remove takes with it the
// worktree's own git folder of each submodule (.git/worktrees/<worktree>/modules), with its HEAD,
// branches, tags and stash, even for a submodule since removed from the worktree; and the
// worktree's HEAD may hold commits no branch has, made on a detached HEAD say. A submodule commit is
// safe on a remote branch, or in the repo's own checkout of the submodule, which initSubmodules
// (worker.ts) cloned it from.
// ponytail: a submodule's checkout is looked for at its name, which is its path unless it moved,
// and a moved one stays; a commit only a reflog reaches goes.
export function onlyCopy(repo: string, workspace: string, branch: string): string | null {
  const git = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', '-C', cwd, ...args])
  if (
    git(workspace, 'merge-base', '--is-ancestor', 'HEAD', `refs/heads/${branch}`).exitCode !== 0
  ) {
    return `HEAD has commits ${branch} does not`
  }
  const modules = git(workspace, 'rev-parse', '--git-path', 'modules')
  if (modules.exitCode !== 0) throw new Error(`git rev-parse in ${workspace}: ${modules.stderr}`)
  const root = resolve(workspace, modules.stdout.toString().trim())
  for (const name of submoduleNames(root)) {
    const sub = join(root, name)
    // The git folder stands in for the work tree it names, which is gone for a submodule since
    // removed; this only reads.
    // The commits HEAD and every ref reach (branches, tags, stash) that no remote branch does. Its
    // config is the worker's to write (NO_LAZY_FETCH).
    const lone = Bun.spawnSync(
      ['git', `--git-dir=${sub}`, `--work-tree=${sub}`, 'rev-list', '--all', '--not', '--remotes'],
      { env: { ...process.env, ...NO_LAZY_FETCH } },
    )
    if (lone.exitCode !== 0) throw new Error(`git rev-list in ${sub}: ${lone.stderr}`)
    const commits = lone.stdout.toString().trim()
    if (commits === '') continue
    // In the repo's own checkout of the submodule, whose git folder is in the shared one, which the
    // worker writes too; a commit it lacks stays missing, so the worktree stays.
    const there = Bun.spawnSync(['git', '-C', join(repo, name), 'cat-file', '--batch-check'], {
      stdin: Buffer.from(`${commits}\n`),
      env: { ...process.env, ...NO_LAZY_FETCH },
    })
    const missing = there.stdout
      .toString()
      .split('\n')
      .some((line) => line.endsWith(' missing'))
    if (there.exitCode !== 0 || missing) return `submodule ${name} has commits no remote has`
  }
  return null
}

// The submodule git folders under `dir`, by name; a name may hold `/`.
function submoduleNames(dir: string, name = ''): string[] {
  if (!existsSync(dir)) return []
  if (name !== '' && existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'))) {
    return [name]
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => submoduleNames(join(dir, entry.name), join(name, entry.name)))
}

// Deletes a finished task's branch once the remote's default branch already has what it changed.
// Otherwise the branch stays, even when a remote branch holds its commits: that branch may be
// deleted unmerged, a fetch --prune (land.ts) then takes the last ref to them, and git gc the
// commits, so resume would rebuild the branch without its work. So does a branch still checked out
// somewhere, which git refuses to delete, and one a task that has not started yet starts from.
// A task that never started keeps no branch of its own, since a start that fails after making one
// takes it back (prepareWorkspace in worker.ts): one by its name is someone else's. A branch made at
// a commit --from named that holds no commit past it has nothing of the task's either, though the
// default branch may never get the changes it holds, such as those of a pull request it reviewed.
async function dropBranch(ledger: Ledger, task: Task): Promise<void> {
  const { repo, branch } = task
  if (repo === null || branch === null || task.workspace === null) return
  const ref = `refs/heads/${branch}`
  // The repo or the branch is gone: nothing to delete.
  if (!hasRef(repo, ref)) return
  if (ledger.notStartedAfter(task.id).length > 0) return
  const past = (from: string): string =>
    Bun.spawnSync(['git', '-C', repo, 'rev-list', '--count', `${from}..${ref}`]).stdout.toString()
  const none = task.fromCommit !== null && past(task.fromCommit).trim() === '0'
  if (none || landed(repo, ref)) Bun.spawnSync(['git', '-C', repo, 'branch', '-D', branch])
}

// Looks again at the branches dropBranch kept of the tasks gc collected, so one merged since goes
// and a new task can take its name: pushed and merged later, or kept as the repo's last fetch was
// old or left it no origin/HEAD. Each such repo is fetched first, which also makes origin/HEAD
// where it is missing (git 2.48 and later). Only a branch still at the commit gc recorded: one that
// moved since is someone's work, or a later task's by the same name. One a task brought back works
// on stays, which git refuses to delete as checked out, and so does one a task not started yet
// starts from (dropBranch).
// ponytail: fetches such a repo on every pass, for as long as a branch in it stays unmerged.
export async function dropMerged(ledger: Ledger): Promise<void> {
  const left = (t: Task, tip: (t: Task) => string | null): boolean =>
    t.collectedAt !== null &&
    t.workspace !== null &&
    t.head !== null &&
    tip(t) === t.head &&
    ledger.notStartedAfter(t.id).length === 0
  // Each repo's branches read at once, as the ledger keeps every task gc ever collected.
  const tips = new Map<string, Map<string, string>>()
  const tipOf = ({ repo, branch }: Task): string | null => {
    if (repo === null || branch === null) return null
    let refs = tips.get(repo)
    if (refs === undefined) {
      const out = Bun.spawnSync([
        'git',
        '-C',
        repo,
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        'refs/heads',
      ])
      const lines = out.exitCode === 0 ? out.stdout.toString().split('\n').filter(Boolean) : []
      refs = new Map(lines.map((l) => l.split(' ') as [string, string]))
      tips.set(repo, refs)
    }
    return refs.get(`refs/heads/${branch}`) ?? null
  }
  const kept = ledger.list().filter((t) => left(t, tipOf))
  // A repo with no origin has nothing to fetch, nor a default branch to compare with.
  const repos = [...new Set(kept.map((t) => t.repo))].filter(
    (r): r is string => r !== null && hasOrigin(r),
  )
  // Several at once, so remotes that do not answer hold the tick for one wait, not one for each
  // repo; one that fails holds back no other. Cut off as landing's fetch is, not sooner: a fetch cut
  // off leaves the pack it was taking (tmp_pack_*, for git to delete two weeks on) and starts over
  // at the next pass.
  await readAtOnce(repos, async (repo) => {
    try {
      const { code, output } = await onRemote(repo, ['fetch', '-q', 'origin'])
      if (code !== 0) console.error(`nod: could not fetch ${repo}: ${output.trim()}`)
    } catch (error) {
      console.error(`nod: could not fetch ${repo}: ${message(error)}`)
    }
  })
  for (const { id } of kept) {
    try {
      // Read again, as fetching takes a while: one brought back meanwhile is not collected.
      const task = ledger.get(id)
      if (left(task, headOf)) await dropBranch(ledger, task)
    } catch (error) {
      console.error(`nod: could not look at task n${id}'s branch again: ${message(error)}`)
    }
  }
}

const hasOrigin = (repo: string): boolean =>
  Bun.spawnSync(['git', '-C', repo, 'remote', 'get-url', 'origin']).exitCode === 0

// Whether ref names something in repo; false once the repo is gone too.
export const hasRef = (repo: string, ref: string): boolean =>
  Bun.spawnSync(['git', '-C', repo, 'rev-parse', '--verify', '-q', ref]).exitCode === 0

// The commit a repo task's branch points at, or null without a repo or once the branch is gone.
function headOf({ repo, branch }: Task): string | null {
  if (repo === null || branch === null) return null
  const ref = `refs/heads/${branch}`
  const head = Bun.spawnSync(['git', '-C', repo, 'rev-parse', '--verify', '-q', ref])
  return head.exitCode === 0 ? head.stdout.toString().trim() : null
}

// Whether the remote's default branch has every file the branch changed, as the branch has it.
// ponytail: compares files, not commits; a file changed again on the default branch after the
// merge makes the branch look unmerged, which only keeps it.
export function landed(repo: string, ref: string): boolean {
  const git = (...args: string[]) => Bun.spawnSync(['git', '-C', repo, ...args])
  const main = 'refs/remotes/origin/HEAD'
  const base = git('merge-base', main, ref)
  if (base.exitCode !== 0) return false // no default branch to compare with
  // -z: otherwise git quotes a name that is not ASCII, and the quoted name matches no file.
  const changed = git(
    'diff',
    '-z',
    '--no-renames',
    '--name-only',
    base.stdout.toString().trim(),
    ref,
  )
  if (changed.exitCode !== 0) throw new Error(`git diff in ${repo}: ${changed.stderr}`)
  const files = changed.stdout.toString().split('\0').filter(Boolean)
  // Literal, so a name is the file and not a pattern that matches others or none. A submodule as its
  // commit: diff.submodule=diff would diff in it with its config and the textconv it names.
  const same = () =>
    git('--literal-pathspecs', 'diff', '--quiet', '--submodule=short', ref, main, '--', ...files)
  return files.length === 0 || same().exitCode === 0
}

// What a repo task's branch holds of its own, past where its commits start (where landing recorded
// them to start, else where the branch was created, else the remote's default branch): `none`, or
// the remote branches holding its tip (`pushed`, empty while its last commits are on no remote).
// Null without a repo, or once the repo or the branch is gone. ls (unlinkedPushes in cli.ts) and
// the tick's nudges (nudge.ts) read it alike.
// ponytail: a branch with no commits of its own moved onto a later default branch (a rebase onto
// it) shows the remote branches holding that. ownStart would tell those apart, but it counts the
// task's commits merged into the default branch as the default branch's, hiding where it went.
export async function ownCommits(
  ledger: Ledger,
  t: Task,
): Promise<'none' | { pushed: string[] } | null> {
  const { repo } = t
  if (repo === null) return null
  const branch = branchOf(t)
  const ref = `refs/heads/${branch}`
  const git = (...args: string[]) => spawn(['git', '-C', repo, ...args])
  // The repo or the branch is gone: nothing left to look in.
  if ((await git('rev-parse', '--verify', '-q', ref)).code !== 0) return null
  // With the branch's reflog gone, the default branch stands in for where its commits start.
  const start =
    ledger.landing(t.id)?.base ?? (await createdFrom(repo, branch)) ?? 'refs/remotes/origin/HEAD'
  if ((await git('merge-base', '--is-ancestor', ref, start)).code === 0) return 'none'
  return { pushed: await remotesHolding(repo, ref) }
}

// The remote branches holding `ref`'s commits. Only as fresh as the repo's last fetch; nod fetches
// only as it lands a repo's tasks (land.ts) and as gc looks again at the branches it kept
// (dropMerged). Async, so ls can ask for each of its tasks at once.
export async function remotesHolding(repo: string, ref: string): Promise<string[]> {
  const refs = await spawn([
    'git',
    '-C',
    repo,
    'for-each-ref',
    '--contains',
    ref,
    '--format=%(refname:lstrip=2)',
    'refs/remotes',
  ])
  if (refs.code !== 0) throw new Error(`git for-each-ref in ${repo}: ${refs.output}`)
  return refs.stdout.split('\n').filter((r) => r !== '' && !r.endsWith('/HEAD'))
}
