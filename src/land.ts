import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Subprocess } from 'bun'
import {
  conflictBrief,
  createdFrom,
  NOD_GIT,
  onRemote,
  ownStart,
  rebaseEnv,
  rebasing,
  worktreeStatus,
} from './branch'
import { askToLand } from './decisions'
import { lands } from './done'
import { hasRef, landed } from './gc'
import type { Landing, Ledger, Repo, Task } from './ledger'
import { notify, taskRef } from './notify'
import { sessionName, settling } from './place'
import { message, OUTPUT_LIMIT, spawn } from './proc'
import { type GitService, type OwnPr, serviceOf } from './prs'
import { PR_TEXT, TEXT_ONLY } from './report'
import { CLI } from './settings'
import { running, type Terminals } from './tmux'
import { missingFiles, noDocker, runCheck, unreviewed } from './verify'
import { baseOf, handOff, restore, type Send } from './worker'

// Lands what the person lets nod land (`nod repo`): a repo task that succeeded goes onto the repo's
// default branch. nod does the fixed steps outside the worker's sandbox, which has no network and
// may not write some files a rebase touches: fetch, rebase onto the default branch, the check,
// the person's gate, push, the pull request, and at `merge` its squash merge. The worker, in its
// own conversation, does what needs judgment: a conflict, a check that fails after the rebase, the
// pull request's text (handOff in worker.ts, a `land` turn). What only the person can clear is a
// decision (askToLand). A worker's Stop hook starts it once its task succeeds or its landing turn
// ends (landSoon), the tick runs it every fifth minute, and `nod land` now, but not from inside a
// sandbox (landCommand in cli.ts).

// The tick lands last but for its sweep, and the scheduler starts no tick while one runs, so a long
// check holds back the sweep and the next ticks' watches.
// ponytail: one cap per step; land in a process of its own if checks run longer than ticks may wait.
const CHECK_TIMEOUT_MS = 30 * 60_000
const GATE_TIMEOUT_MS = 5 * 60_000
const GIT = NOD_GIT

// What a pass did with a task, or what it waits on, for `nod land` to print.
export type Moved = { id: number; did: string }

// `only`: these tasks, whenever they were added (nod land <task>); every task due otherwise.
// `repo`: that repo's alone (nod land --repo).
// `send`: how a landing turn reaches the worker, `deliver` but in tests.
// `sayBusy`: a task due in a repo another pass holds gets a row, for `nod land`, whose caller would
// otherwise read nothing done as nothing to land. The tick has no one to tell and comes round again.
export async function land(
  ledger: Ledger,
  home: string,
  terminals: Terminals,
  opts: { only?: number[]; repo?: string; send?: Send; sayBusy?: boolean } = {},
): Promise<Moved[]> {
  const moved: Moved[] = []
  const { only } = opts
  for (const repo of landingRepos(ledger, only, opts.repo)) {
    // Two passes at once would rebase and push the same branches; the other one lands these.
    if (!ledger.claimRepo(repo.path, process.pid, running)) {
      if (opts.sayBusy) {
        // The call that got here: a bare nod land leaves out a task only naming lands (`lands`), and
        // naming one lands it even if its landing has been stopped since (landCommand).
        for (const t of due(ledger, terminals, repo, only)) {
          const call = only === undefined ? 'nod land' : `nod land n${t.id}`
          const did = `another landing is running in its repo: run ${call} again once it ends`
          moved.push({ id: t.id, did })
        }
      }
      continue
    }
    try {
      await landRepo({ ledger, home, terminals, repo, send: opts.send, moved }, only)
    } finally {
      ledger.releaseRepo(repo.path, process.pid)
    }
  }
  return moved
}

// The tasks a pass would look at now (`only` and `repo` as for land), landing none: what `nod land`
// leaves to the tick from inside a sandbox (cli.ts).
export function dueTasks(
  ledger: Ledger,
  terminals: Terminals,
  only?: number[],
  repo?: string,
): Task[] {
  return landingRepos(ledger, only, repo).flatMap((r) => due(ledger, terminals, r, only))
}

// The repos that let nod land, of the tasks `only` names if it names any, and `path` if given.
function landingRepos(ledger: Ledger, only: number[] | undefined, path?: string): Repo[] {
  const paths = only === undefined ? null : new Set(only.map((id) => ledger.get(id).repo))
  return ledger
    .repos()
    .filter(
      (r) =>
        r.land !== 'off' &&
        (paths === null || paths.has(r.path)) &&
        (path === undefined || r.path === path),
    )
}

// Lands the repo's tasks due now, as the tick would, in a process of its own (`nod land --repo`):
// the Stop hook of a worker whose task just succeeded, or whose landing turn just ended, starts it
// (onStop), so the landing goes on without waiting for the tick's next fifth minute or a person's
// nod land, and the hook waits out no rebase or check. Its own process group and session (Bun's
// `detached` calls setsid), so the end of the hook or of the worker's terminal does not end it. A
// tick's or another landSoon's pass holding the repo lands the task before it lets go (landRepo); a
// pass that names its tasks (nod land <task>) does not, and one that does not start leaves it to the
// tick.
// ponytail: what it prints goes nowhere; what it did is in the ledger (nod show) and was notified.
export function landSoon(home: string, repo: string): Subprocess {
  const proc = Bun.spawn([process.execPath, CLI, 'land', '--repo', repo], {
    cwd: home,
    env: { ...process.env, NOD_HOME: home },
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  })
  proc.unref()
  return proc
}

type Pass = {
  ledger: Ledger
  home: string
  terminals: Terminals
  repo: Repo
  send?: Send
  moved: Moved[]
}
type Tip = { branch: string; commit: string }

// The repo's tasks due to land, in the order they were added, so one that comes after another
// (`--after`, on its branch) is looked at once that one has had its turn.
function due(ledger: Ledger, terminals: Terminals, repo: Repo, only: number[] | undefined): Task[] {
  return ledger.list().filter((t) => {
    if (t.repo !== repo.path || t.status !== 'succeeded' || t.workspace === null) return false
    if (!lands(ledger, t, only)) return false
    // A turn the person types in keeps the status succeeded until it ends.
    return !terminals.attached(sessionName(t.id))
  })
}

// Again once those are looked at, for the tasks due since: a turn of their worker ended meanwhile
// (its first done, or the landing work this pass handed it), and its own pass (landSoon) found this
// one holding the repo, so it lands here rather than at the tick's next fifth minute. Told apart by
// their last turn, so a task that waits (on a review, say) is looked at once. A pass that names its
// tasks (`only`) looks again at those alone.
// ponytail: one whose turn ends between the last look and the release waits for the tick; and a
// tick's pass holds its watches and sweep for as long as turns keep ending in the repo, work the
// next tick would do anyway.
async function landRepo(pass: Pass, only: number[] | undefined): Promise<void> {
  const looked = new Set<string>()
  const turn = (t: Task): string => `${t.id} ${pass.ledger.lastAttempt(t.id)?.id}`
  for (;;) {
    const tasks = due(pass.ledger, pass.terminals, pass.repo, only).filter(
      (t) => !looked.has(turn(t)),
    )
    if (tasks.length === 0) return
    for (const t of tasks) looked.add(turn(t))
    if (!(await landTasks(pass, tasks))) return
  }
}

// False when it could not fetch.
async function landTasks(pass: Pass, tasks: Task[]): Promise<boolean> {
  const { ledger, repo } = pass
  let tip: Tip
  try {
    tip = await fetchTip(repo.path)
  } catch (error) {
    // Most often the network, on a laptop: the next pass fetches again.
    for (const t of tasks) await noteFor(pass, t, `could not fetch: ${message(error)}`)
    return false
  }
  let service: GitService | null = null
  const serviceNow = (): GitService => {
    service ??= serviceOf(repo.path)
    // Missing, it would fail at every pass; the person installs it or lands by hand.
    // The PATH as it is now: Bun.which alone reads the one this process started with.
    if (Bun.which(service.name, { PATH: process.env.PATH ?? '' }) === null) {
      throw new MissingCli(service.name)
    }
    return service
  }
  for (const t of tasks) {
    try {
      const did = await landTask(pass, ledger.get(t.id), tip, serviceNow)
      pass.moved.push({ id: t.id, did })
      // A merge moved the default branch, which the next task lands on.
      if (did.startsWith('merged')) tip = await fetchTip(repo.path)
    } catch (error) {
      ledger.setLanding(t.id, { busy: null })
      const did =
        error instanceof MissingCli
          ? await askFor(pass, t, `${error.message}, which is not on PATH where nod lands.`)
          : await noteFor(pass, t, message(error))
      pass.moved.push({ id: t.id, did })
    }
  }
  return true
}

async function landTask(
  pass: Pass,
  task: Task,
  tip: Tip,
  service: () => GitService,
): Promise<string> {
  const { ledger, home, repo } = pass
  const branch = task.branch
  if (branch === null || task.repo === null) throw new Error(`task n${task.id} has no branch`)
  const ask = (question: string): Promise<string> => askFor(pass, task, question)
  // On the branch of the task it comes after, it holds that task's commits: those land first.
  const before = baseOf(ledger, task)
  if (before !== null && !hasLanded(ledger, before)) {
    return noteFor(pass, task, `lands after n${before.id}`)
  }
  if (branch === tip.branch) {
    return ask(`Its branch ${branch} is the default branch, which nod never pushes to.`)
  }
  if (task.collectedAt !== null) await restore(ledger, home, task.id)
  const ws = task.workspace
  if (ws === null) throw new Error(`task n${task.id} has no workspace`)
  let l = ledger.landing(task.id) ?? ledger.setLanding(task.id, {})
  // Before its start is read from HEAD: mid-rebase, HEAD is not where the branch is.
  if (rebasing(ws)) return noteFor(pass, task, 'a rebase is in progress in its worktree')
  let head = await git(ws, 'rev-parse', 'HEAD')
  // What a stopped landing left unreviewed goes back to its worker, whose done runs the check and the
  // review (verifyLanding), rather than being checked here and going out.
  const left = unreviewed(l, head, ledger.lastAttempt(task.id))
  if (!left && l.reviewedHead !== head) l = ledger.setLanding(task.id, { reviewedHead: head })
  // As its review reads it, so what the worker brought in of the default branch is not moved again,
  // in a landing turn too.
  // ponytail: a branch gc deleted and resume made again starts at its last head, so its commits
  // read as none of its own; landings record the start before gc can get to them.
  const base = await ownStart(ws, branch, head, tip.commit, l.base)
  if (base === null) {
    return ask(
      `Where its own commits start is unknown: its branch's reflog is gone. Rebase ${branch} onto origin/${tip.branch} by hand and answer yes, or answer no to land it yourself.`,
    )
  }
  if (l.base !== base) l = ledger.setLanding(task.id, { base })
  if (l.pr === null && (await git(ws, 'rev-list', '--count', `${base}..${head}`)) === '0') {
    ledger.setLanding(task.id, { stopped: 'nothing to land: its branch has no commits of its own' })
    return 'nothing to land'
  }
  // Started at a commit (--from) the default branch has not got, a pull request's say: what lands
  // is its own commits, and that commit's would stay behind.
  if (task.fromCommit !== null && !landed(task.repo, task.fromCommit)) {
    return ask(
      `Its branch starts at ${task.fromCommit} (nod add --from), which origin/${tip.branch} has not got: landing it would move only its own commits there, without that commit's. Land it yourself, where that commit came from say, and answer no; answer yes once origin/${tip.branch} has it.`,
    )
  }
  const status = await worktreeStatus(ws)
  if (status.code !== 0) {
    throw new Error(`git status failed: ${status.output.trim().slice(-OUTPUT_LIMIT)}`)
  }
  if (status.stdout.trim() !== '') {
    return noteFor(pass, task, 'its worktree has uncommitted changes')
  }

  // What became of its pull request, before anything moves it.
  let pr: OwnPr | null = l.pr === null ? null : await service().view(l.pr)
  if (pr?.state === 'merged') return merged(pass, task, l)
  if (pr?.state === 'closed') {
    return ask(
      `Its pull request was closed without being merged: ${l.pr}. Answer yes to land it again (reopen it first), or no to leave it.`,
    )
  }

  // Its worker is still at it, or its Stop hook checks that turn: the done decides, and a turn handed
  // over now would have the hook throw it away (settle).
  const name = sessionName(task.id)
  const checking = (): boolean => pass.terminals.alive(name) && settling(pass.terminals, name)
  if (left && (ledger.openAttempt(task.id) !== null || checking())) {
    return noteFor(pass, task, 'its worker is busy')
  }

  // Onto the default branch: before the pull request opens; at `merge`, before each merge, so what
  // is merged was checked as it lands; at `pr`, only once the service says it no longer merges, so
  // a pull request under review is not rewritten each time the default branch moves.
  const stale =
    pr === null || repo.land === 'merge' || pr.merge === 'conflict' || pr.merge === 'behind'
  let conflict: string | null = null
  if (base !== tip.commit && stale) {
    if (!claim(ledger, task.id)) return noteFor(pass, task, 'its worker is busy')
    const r = await spawn(
      [...GIT, 'rebase', '--merge', '--no-update-refs', '--onto', tip.commit, base],
      ws,
      { env: rebaseEnv(ws) },
    )
    if (r.code === 0) {
      const moved = await git(ws, 'rev-parse', 'HEAD')
      // A rebase with no conflict moves the same changes, so the text written on them goes along;
      // not when it dropped what the default branch has already (a commit it took in, say). Counts
      // only, as a file the default branch renamed keeps its changes.
      const changes = (from: string, to: string) => git(ws, 'diff', '--shortstat', from, to)
      const same =
        l.textHead === head && (await changes(base, head)) === (await changes(tip.commit, moved))
      const textHead = same ? moved : l.textHead
      l = ledger.setLanding(task.id, {
        base: tip.commit,
        ready: null,
        busy: null,
        textHead,
        ...(left ? {} : { reviewedHead: moved }),
      })
      head = moved
    } else if (rebasing(ws)) {
      conflict = await conflictBrief(ws)
    } else {
      ledger.setLanding(task.id, { busy: null })
      return ask(
        `nod could not rebase ${branch} onto origin/${tip.branch}:\n${r.output.trim().slice(-OUTPUT_LIMIT)}`,
      )
    }
  }

  // The check, on the head as it now lands; once per head.
  let failed: string | null = null
  const check = repo.checkCmd ?? task.checkCmd
  if (conflict === null && !left && l.ready !== head) {
    if (check !== null) {
      if (!claim(ledger, task.id)) return noteFor(pass, task, 'its worker is busy')
      // In a group of its own, as the remote's git calls, so the timeout ends what it started.
      const run = await runCheck(check, ws, CHECK_TIMEOUT_MS)
      ledger.setLanding(task.id, { busy: null })
      // Files the check names that are not there: no worker brings them back, so the person.
      const gone = run.passed ? [] : missingFiles(check, run.output, ws)
      if (gone.length > 0) {
        return ask(
          `The check \`${check}\` names files that are not there, which its worker cannot bring back: ${gone.join(', ')}\n${run.output}\nPut them back or change the check, then answer yes; anything else stops landing it.`,
        )
      }
      if (!run.passed && noDocker(check, run.output)) {
        return ask(
          `The check \`${check}\` could not reach the Docker daemon (it is off, say), which its worker cannot start.\n${run.output}\nStart Docker, then answer yes: nod runs the check again; anything else stops landing it.`,
        )
      }
      if (!run.passed) failed = run.output
    }
    if (failed === null) {
      // Not when nod check changed the task's check as this one ran (setCheck): the head goes out
      // only once the new one passed it, at the next pass.
      const same = ledger.db
        .transaction(() => {
          if ((repo.checkCmd ?? ledger.get(task.id).checkCmd) !== check) return false
          l = ledger.setLanding(task.id, { ready: head })
          return true
        })
        .immediate()
      if (!same) return noteFor(pass, task, 'its check changed as it ran')
    }
  }

  // A text written on another head is about another branch: a turn since (a follow-up, an answer, a
  // fix, a conflict's resolution) changed it, so the worker writes it again for what goes out.
  if (l.pr === null && l.title !== null && l.textHead !== head) {
    l = ledger.setLanding(task.id, { title: null, body: null, textHead: null })
  }
  // What needs the worker goes to it in one turn, but the pull request's text in a turn of its own:
  // written under a conflict's or a fix's report, that report's first line became its title. Once
  // that work is done, its Stop asks for the text (verifyLanding).
  const text = conflict === null && failed === null && !left && l.pr === null && l.title === null
  if (conflict !== null || failed !== null || left || text) {
    const said = landingMessage({ tip, base: l.base ?? base, conflict, failed, check, left, text })
    try {
      await handOff(ledger, home, pass.terminals, task.id, said, pass.send)
    } catch (error) {
      // No worker is on the conflict, so the branch goes back as it was: yes starts over.
      if (conflict !== null) await spawn([...GIT, 'rebase', '--abort'], ws)
      return ask(`nod could not hand its worker the landing: ${message(error)}`)
    }
    const did =
      conflict !== null
        ? 'its worker resolves a conflict'
        : failed !== null
          ? 'its worker fixes the check'
          : left
            ? 'its worker finishes landing work not reviewed yet'
            : 'its worker writes the pull request'
    ledger.setLanding(task.id, { note: did })
    return did
  }
  const title = l.title ?? ''
  const body = l.body ?? ''

  // Out: what nod checks itself and the person's gate, then the push, before anyone else sees it.
  // The branch as origin has it now, not origin/<branch>: a clone that fetches only the default
  // branch has none, and the remote may have deleted the branch since nod pushed it. Where the push
  // goes, which remote.origin.pushurl may set apart from where origin fetches from; by its name
  // otherwise, as a bare URL leaves out remote.origin.* (its uploadpack, say).
  const ref = `refs/heads/${branch}`
  const pushUrl = await git(ws, 'remote', 'get-url', '--push', 'origin')
  const to = pushUrl === (await git(ws, 'remote', 'get-url', 'origin')) ? 'origin' : pushUrl
  const listed = await reach(ws, ['ls-remote', to, ref])
  const remote =
    listed
      .split('\n')
      .find((line) => line.endsWith(`\t${ref}`))
      ?.split('\t')[0] ?? null
  if (remote !== head) {
    const merges = await git(ws, 'rev-list', '--merges', `${l.base ?? base}..${head}`)
    if (merges !== '') {
      return ask(`Its branch has merge commits, which nod does not land:\n${merges}`)
    }
    if (repo.gateCmd !== null) {
      const gate = await runGate(home, task, repo.gateCmd, l.base ?? base, head, title, body)
      if (gate !== null) return gateFailed(pass, task, repo.gateCmd, gate)
    }
    // Over nothing while origin has no such branch; else over what nod pushed last, or the first
    // time over the task's own commits someone pushed before (the way results went out before nod
    // landed them).
    const expected =
      remote === null ? '' : (l.pushed ?? ((await ownPush(ws, branch, remote)) ? remote : null))
    if (expected === null) {
      return ask(
        `origin/${branch} has commits nod did not push. Fold them in or remove them, then answer yes; answer no to stop landing it.`,
      )
    }
    // Its CLI before anything goes out: missing, it would stop the landing once pushed.
    service()
    const push = await onRemote(ws, [
      'push',
      '--porcelain',
      `--force-with-lease=${ref}:${expected}`,
      'origin',
      `${head}:${ref}`,
    ])
    if (push.code !== 0) {
      return ask(`The push of ${branch} was refused:\n${push.output.trim().slice(-OUTPUT_LIMIT)}`)
    }
    l = ledger.setLanding(task.id, { pushed: head })
  }

  if (l.pr === null) {
    let url: string
    try {
      url =
        (await service().find(branch)) ??
        (await service().open({ base: tip.branch, head: branch, title, body }))
    } catch (error) {
      return ask(`nod could not open its pull request: ${message(error)}`)
    }
    l = ledger.setLanding(task.id, { pr: url })
    ledger.link(task.id, [url])
    await notify(home, { event: 'pr_opened', task: taskRef(task), url })
    pr = null
  }
  const url = l.pr ?? ''
  if (repo.land !== 'merge')
    return noteFor(pass, task, `pull request open, waiting for its merge: ${url}`)

  pr = await service().view(url)
  if (pr.state === 'merged') return merged(pass, task, l)
  if (pr.head !== head) return noteFor(pass, task, `waits for ${url} to show ${head.slice(0, 12)}`)
  if (pr.merge !== 'clean') return noteFor(pass, task, `waits for ${url}: ${pr.why}`)
  try {
    await service().merge(url, { head, title, body })
  } catch (error) {
    return ask(`The merge of ${url} was refused: ${message(error)}`)
  }
  // tea may exit 0 on a refusal; the pull request says what happened.
  if ((await service().view(url)).state !== 'merged') {
    return ask(`nod asked to merge ${url}, but it is not merged.`)
  }
  return merged(pass, task, l)
}

async function merged(pass: Pass, task: Task, l: Landing): Promise<string> {
  pass.ledger.setLanding(task.id, { mergedAt: new Date().toISOString(), note: null })
  await notify(pass.home, { event: 'merged', task: taskRef(task), url: l.pr ?? '' })
  return `merged: ${l.pr}`
}

// What the person hears once each time it changes: a landing waiting on the same thing at every
// pass says so once.
async function noteFor(pass: Pass, task: Task, note: string): Promise<string> {
  const before = pass.ledger.landing(task.id)
  pass.ledger.setLanding(task.id, { note })
  if (before?.note !== note)
    await notify(pass.home, { event: 'landing', task: taskRef(task), note })
  return note
}

async function askFor(pass: Pass, task: Task, question: string): Promise<string> {
  pass.ledger.setLanding(task.id, { note: question.split('\n')[0] ?? question, busy: null })
  await askToLand(pass.ledger, pass.home, task.id, 'land', question)
  return `asked: ${question.split('\n')[0]}`
}

// A gate failure is about what must not go out, so the person sees it, and the answer goes to the
// worker as landing work.
async function gateFailed(pass: Pass, task: Task, gate: string, output: string): Promise<string> {
  // The text goes back to the worker with the rest: it writes it again (verifyLanding).
  pass.ledger.setLanding(task.id, {
    note: `the gate failed: ${gate}`,
    handedAt: new Date().toISOString(),
    title: null,
    body: null,
  })
  await askToLand(
    pass.ledger,
    pass.home,
    task.id,
    'check_failed',
    `Before pushing, the repo's gate \`${gate}\` failed:\n${output}\nAnswer with how its worker should fix it (it goes to the worker's conversation, as the pull request's text, commit messages and the diff are its work, and it writes the pull request's text again); nod drop stops landing it.`,
  )
  return 'asked: the gate failed'
}

// Whether the task it comes after landed: nod merged it, or its changes are in the default branch
// (merged some other way). Its branch, or the head gc recorded once it deleted the branch.
function hasLanded(ledger: Ledger, task: Task): boolean {
  if (ledger.landing(task.id)?.mergedAt) return true
  if (task.repo === null) return true
  const ref =
    task.branch !== null && hasRef(task.repo, `refs/heads/${task.branch}`)
      ? `refs/heads/${task.branch}`
      : task.head
  return ref !== null && landed(task.repo, ref)
}

// Takes the task's worktree for this pass, while its worker is between turns: a message from now on
// waits (deliver refuses it).
function claim(ledger: Ledger, taskId: number): boolean {
  return ledger.db
    .transaction(() => {
      const busy = ledger.landing(taskId)?.busy ?? null
      if (ledger.get(taskId).status !== 'succeeded' || ledger.openAttempt(taskId) !== null)
        return false
      if (busy !== null && busy !== process.pid && running(busy)) return false
      ledger.setLanding(taskId, { busy: process.pid })
      return true
    })
    .immediate()
}

async function fetchTip(repo: string): Promise<Tip> {
  // Before the fetch, so nothing after its --prune can fail on the network and leave origin/HEAD
  // pointing at nothing until the next pass (below).
  const head = await reach(repo, ['ls-remote', '--symref', 'origin', 'HEAD'])
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head)?.[1]
  if (branch === undefined) throw new Error('origin names no default branch')
  // --prune: a branch the remote deleted would otherwise stay as origin/<branch>, which gc reads as
  // a copy of the task's commits on the remote (remotesHolding) and deletes the local branch.
  await reach(repo, ['fetch', '-q', '--prune', 'origin'])
  const commit = await git(repo, 'rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`)
  // Once the remote renames its default branch, --prune deletes the old one and leaves origin/HEAD
  // pointing at nothing, which done.ts and gc.ts would read as tasks with no commits.
  const tracked = await maybe(git(repo, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'))
  if (tracked !== null && !hasRef(repo, tracked)) {
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`)
  }
  return { branch, commit }
}

function landingMessage(m: {
  tip: Tip
  base: string
  conflict: string | null
  failed: string | null
  check: string | null
  left: boolean
  text: boolean
}): string {
  const on = `origin/${m.tip.branch} (${m.tip.commit.slice(0, 12)})`
  const parts = [`nod is landing this task's branch on ${on}.`]
  if (m.conflict !== null) {
    parts.push(`It rebased your commits onto it. ${m.conflict}`)
    parts.push(`Once the rebase is done, your branch starts at commit ${m.tip.commit}.`)
  } else if (m.failed !== null) {
    parts.push(
      `Your branch now starts at commit ${m.base}, and the check \`${m.check}\` fails there:\n${m.failed}\nFix it and commit on this branch.`,
    )
  } else {
    parts.push(`Your branch now starts at commit ${m.base}.`)
  }
  if (m.left && m.conflict === null) {
    parts.push(
      'It holds changes nod has not reviewed, as your last turn on it ended before a done of yours passed. Finish and commit what is left of that work, if anything, then report done: nod checks and reviews the branch before it goes out.',
    )
  }
  if (m.text) parts.push(PR_TEXT, TEXT_ONLY)
  return parts.join('\n\n')
}

// The person's gate, on the commits and the pull request's text as they would go out. Null when it
// passes, else what it printed.
async function runGate(
  home: string,
  task: Task,
  gate: string,
  base: string,
  head: string,
  title: string,
  body: string,
): Promise<string | null> {
  const ws = task.workspace ?? ''
  const file = join(home, 'work', `.pr-${task.id}`)
  mkdirSync(join(home, 'work'), { recursive: true })
  writeFileSync(file, `${title}\n\n${body}\n`)
  const { code, output } = await spawn(['sh', '-c', gate], ws, {
    env: {
      NOD_BASE: base,
      NOD_HEAD: head,
      NOD_PR: file,
      NOD_TASK: String(task.id),
    },
    timeoutMs: GATE_TIMEOUT_MS,
  })
  rmSync(file, { force: true })
  return code === 0 ? null : output.trim().slice(-OUTPUT_LIMIT) || `exited ${code}`
}

// Whether `remote`, the branch as origin has it, holds only the task's own commits: past where the
// branch was created, and in the branch as it was at some point (its reflog), so a push from before
// its worker rebased it counts too. The start itself, or what it was made from, is someone else's.
async function ownPush(ws: string, branch: string, remote: string): Promise<boolean> {
  const start = await createdFrom(ws, branch)
  if (start === null || remote === start) return false
  const past = await spawn(['git', 'merge-base', '--is-ancestor', start, remote], ws)
  if (past.code !== 0) return false
  const tips = (await maybe(git(ws, 'reflog', 'show', '--format=%H', `refs/heads/${branch}`))) ?? ''
  for (const tip of tips.split('\n').filter(Boolean)) {
    const r = await spawn(['git', 'merge-base', '--is-ancestor', remote, tip], ws)
    if (r.code === 0) return true
  }
  return false
}

// onRemote that throws when git fails; what it printed otherwise.
async function reach(cwd: string, args: string[]): Promise<string> {
  const r = await onRemote(cwd, args)
  if (r.code !== 0)
    throw new Error(`git ${args[0]} failed: ${r.output.trim().slice(-OUTPUT_LIMIT)}`)
  return r.output
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { code, stdout, output } = await spawn([...GIT, ...args], cwd)
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${output.trim().slice(-OUTPUT_LIMIT)}`)
  return stdout.trim()
}

const maybe = (p: Promise<string>): Promise<string | null> => p.catch(() => null)

class MissingCli extends Error {
  constructor(name: string) {
    super(`landing this repo needs ${name}`)
  }
}
