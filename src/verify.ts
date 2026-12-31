import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  conflictBrief,
  gitPath,
  headOf,
  NOD_GIT,
  ownStart,
  rebaseEnv,
  rebasing,
  sharedGitDenies,
  unmergedFiles,
  worktreeStatus,
} from './branch'
import { removeTmp, tmpRoot } from './claude-tmp'
import type { Attempt, Landing, Ledger, Task } from './ledger'
import { branchOf } from './place'
import { message, OUTPUT_LIMIT, spawn } from './proc'
import { nodLines, PR_TEXT, parseReport, prText, TEXT_ONLY } from './report'
import { type Changes, reviewBrief } from './review'

// How nod checks a worker's done before it counts (settle in worker.ts): the task's acceptance
// check, that a repo task's work is committed, then an independent review (none for low-risk work
// that passed its check: skipsReview); for landing work
// (land.ts), first the rebase going on and the pull request's text. What the reviewer is told is
// in review.ts.

// The OS sandbox is the boundary, not a command allowlist: once a worker may run tests it can run
// anything, so limit where it can write and what it can reach instead. Measured on 2.1.289:
// writes outside the workspace and network to unlisted domains fail; worktree commits still work.
// A worker's settings add its sockets folder (workerSettings in settings.ts). Both keep it out of
// parts of the repo's shared git folder (sharedGitDenies in branch.ts).
export const SANDBOX = {
  enabled: true,
  autoAllowBashIfSandboxed: true,
  allowUnsandboxedCommands: false,
  network: { allowedDomains: ['registry.npmjs.org'] },
}

// The reviewer's settings: it runs commands in the task's worktree, after reading what the worker
// wrote, so the sandbox keeps it out of the shared git folder as it does the worker.
export const reviewSettings = (task: Task): string =>
  JSON.stringify({
    sandbox: {
      ...SANDBOX,
      filesystem: {
        denyWrite: task.repo === null ? [] : sharedGitDenies(task.repo, branchOf(task)),
      },
    },
  })

// The check and the review both run inside the Stop hook, so the hook outlasts them
// (STOP_HOOK_TIMEOUT_SECS in settings.ts). In the open so a test can shorten it.
export const REVIEW = { timeoutMs: 600_000 }
// How the error of a review past that limit starts, which is how its notice knows it (inbox.ts).
export const REVIEW_TIMED_OUT = 'the review hit its time limit'
// What `claude -p` prints first when a hook blocks the message it was given (2.1.310).
const BLOCKED = 'UserPromptSubmit operation blocked by hook:'

// Whether a review that exited nonzero still passed the work: it exited 1, Claude Code's own error
// exit, and what it printed ends with its `NOD: done` line, which it is told to end with. Claude
// Code prints all of the final text, then exits 1, when auto mode could not check some tool calls
// and refused them (`[auto_mode_unchecked]` on stderr, 2.1.340): a user's PreToolUse hook that
// rewrites a Bash command after the check does that. A usage limit, a sign-in or network error
// prints that error in place of the text, and output cut short ends before its verdict line, so
// those still fail. A kill (137) and a pass verdict quoted higher up do not count.
const passedAnyway = (code: number, stdout: string): boolean =>
  code === 1 && parseReport(stdout.trimEnd().split('\n').at(-1) ?? '')?.status === 'done'

// What nod checks itself before a "done" counts: the task's check command, then, in a repo, that
// the work is committed, since later tasks start from the branch and gc keeps only commits, then
// an independent review. Null for a retrospective, whose rule the human decides on instead.
// What a check of a done came to. `next`: the landing goes on with more work for the worker, not a
// failure (verifyLanding): a rebase nod went on with stopped at another conflict, or the pull
// request's text is due; `head`: the head that passed; `missing`: the files a failed check names
// that are not there (missingFiles), which no retry brings back, so the person decides at once
// (settle in worker.ts); `noDocker`: it could not reach the Docker daemon (noDocker), and the person
// decides at once too; `review`: what the independent review of passed work said, or that it was
// skipped, which nod show shows.
export type Check = {
  passed: boolean
  output: string
  next?: boolean
  head?: string
  missing?: string[]
  noDocker?: boolean
  review?: string
}

// Whether a done passes with no independent review: its task was added as low risk (nod add
// --skip-review) and its check, as it is now, is the one that passed (`ran`; null for none). One whose
// check nod check took away is reviewed again, as nothing else would judge it, and so is one whose
// check changed as the old one ran. So is all work once its landing has begun (`landing`), a dropped
// one too: how its worker resolved a conflict with the default branch stays on the branch, and is not
// what was judged low risk.
export const skipsReview = (
  task: Pick<Task, 'skipReview' | 'checkCmd'>,
  ran: string | null,
  landing: boolean,
): boolean =>
  task.skipReview === 1 && !landing && (ran ?? '').trim() !== '' && ran === task.checkCmd

// Whether the branch, at `head`, may hold work of its worker (a resolved conflict, a fix) that no
// done passed since its landing began: its last turn (`last`) did not pass, and the head is not one
// known as reviewed. Stopping a landing, or answering a decision on it, leaves the task succeeded with
// such work on its branch, and landing it must not send that out (landTask). One no pass has looked at
// yet (neither head nor base recorded) lands what succeeded.
export const unreviewed = (
  l: Pick<Landing, 'base' | 'reviewedHead' | 'ready'>,
  head: string,
  last: Pick<Attempt, 'checkResult'> | null,
): boolean =>
  (l.reviewedHead ?? l.base) !== null &&
  last?.checkResult !== 'passed' &&
  l.reviewedHead !== head &&
  l.ready !== head

// Why nod add refuses --skip-review; null when it takes it. A worker cannot have work go without a
// review, as it cannot change a check (nod check).
export function skipRefusal(check: string | undefined, byWorker: boolean): string | null {
  if (byWorker) return "a worker cannot skip a task's independent review"
  if ((check ?? '').trim() === '') {
    return '--skip-review needs --check: with no check, nothing but the review judges the work'
  }
  return null
}

// What nod show and nod check say of a task added with --skip-review; null for any other.
export function skipNote(task: Pick<Task, 'skipReview' | 'checkCmd'>): string | null {
  if (task.skipReview !== 1) return null
  return skipsReview(task, task.checkCmd, false)
    ? 'skipped once the check passes (--skip-review), until its landing begins'
    : 'on, despite --skip-review: the task has no check'
}

// The absolute path one word of a check command is, where sh -c surely passes it on as written: bare
// or in one pair of quotes, with nothing a shell expands.
const pathOf = (word: string): string | null =>
  /^(['"]?)(\/[^'"`$\\*?[{~<>]*)\1$/.exec(word)?.[2] ?? null

// The scripts a check command runs (pathOf), the files it surely cannot do without: the first word of
// each of its commands, or the first past an interpreter's options (sh -e /tmp/x.sh, bun '/tmp/x.ts').
// Not other files it names, which it may read, write or make (a log, a lock, a fixture), and not the
// words of a quoted phrase with a space in it (sh -c 'bash /tmp/x.sh'), which no path of pathOf's is.
// ponytail: one past a subcommand (bun run /tmp/x.ts), an option's value, VAR=…, env, exec or timeout
// goes unseen, and so does a path with a space or a variable in it ($TMPDIR/x.sh); parse sh's words
// if checks lean on those.
const RUNS = /^(?:\S*\/)?(?:sh|bash|zsh|dash|bun|node|python3?|ruby|perl|source|\.)$/
export function scriptsIn(cmd: string): string[] {
  const paths = cmd.split(/[;&|()\n]+/).flatMap((part) => {
    const words = part
      .trim()
      .replace(/'[^']*'|"[^"]*"/g, (q) => (/\s/.test(q) ? '_' : q))
      .split(/\s+/)
    const at = RUNS.test(words[0] ?? '')
      ? words.findIndex((w, i) => i > 0 && !w.startsWith('-'))
      : 0
    const path = pathOf(words[at] ?? '')
    return path === null ? [] : [path]
  })
  return [...new Set(paths)]
}

// What a shell or an interpreter says of a script it cannot find, around its path: `<path>: No such
// file` (sh, bash, cat), `<path>: not found` (dash), `cannot open <path>` (dash), `no such file or
// directory: <path>` (zsh), `Module not found "<path>"` (bun), `Cannot find module '<path>'` (node),
// `can't open file '<path>'` (python).
function saysMissing(output: string, path: string): boolean {
  const p = `['"]?${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?(?![\\w./-])`
  const before =
    "(?:not found|cannot find module|can't open(?: file)?|cannot open|no such file or directory:)"
  // Without color, which one with FORCE_COLOR set puts around the path.
  const plain = Bun.stripANSI(output)
  return new RegExp(`${p}:? (?:no such file|not found)|${before} ${p}`, 'i').test(plain)
}

// The temp dirs a reboot or a cleanup empties, Claude Code's scratchpads among them.
const TEMP = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
const inTemp = (path: string): boolean =>
  [...TEMP, tmpdir()].some((dir) => path.startsWith(`${dir.replace(/\/+$/, '')}/`))

// The scripts in temp dirs a check command runs (scriptsIn) that are there now: gone after a reboot or
// a cleanup, the check fails whatever the work, so nod refuses such a check as it is set (cli.ts).
export function tempFiles(cmd: string): string[] {
  return scriptsIn(cmd).filter((p) => {
    try {
      return statSync(p).isFile() && (inTemp(p) || inTemp(realpathSync(p)))
    } catch {
      return false
    }
  })
}

// The scripts a failed check runs (scriptsIn) that are not there, outside the workspace, which its
// output says it could not find (saysMissing): what failed is the check, and its worker cannot bring
// them back. Not any other file it names (cat /tmp/out.json), which the worker's code may have been
// what failed to make.
export const missingFiles = (cmd: string, output: string, workspace: string): string[] =>
  scriptsIn(cmd).filter(
    (p) => !p.startsWith(`${workspace}/`) && !existsSync(p) && saysMissing(output, p),
  )

// What the Docker CLI says when it cannot reach its daemon: the first in 29 with no socket there, the
// second in 28 and before, and in 29 where the socket refuses (moby's client/request.go and
// errors.go at v20.10.27, v28.5.2 and docker-v29.2.1). At the start of a line or after what a command
// puts before it there: `ERROR: ` of docker build and `unable to get image 'x': ` of docker compose
// (run on 29.2.1 with no socket), `docker: ` of docker run in 28 and before (docker/cli's run.go).
// Nothing else before it, so not most of what bun's test runner prints of a test that has the words
// (`error: Cannot connect …`, `+ ERROR: Cannot connect …`); a line of their own, which a test logs or
// a longer error has, still counts.
const NO_DOCKER =
  /^(?:ERROR: |docker: |unable to get image '[^'\n]*': )?(?:failed to connect to the docker API at |Cannot connect to the Docker daemon)/m

// Whether a failed check failed as the Docker daemon could not be reached (off, say), which its
// worker, in its sandbox, cannot start. Only of a check that names docker: the output of any other (a
// test runner's) may be the text of what it tests, and its worker's to fix.
// ponytail: a script that runs docker under another name goes to the worker, as before, and so does a
// check whose words runCheck cut off (OUTPUT_LIMIT) or that follow stdout with no newline at its end;
// have runCheck look at the whole stderr if those bite.
export const noDocker = (cmd: string, output: string): boolean =>
  /docker/i.test(cmd) && NO_DOCKER.test(output)

// `checkCmd`: the task's, or as it lands the repo's (verifyLanding).
export async function verify(
  ledger: Ledger,
  task: Task,
  report: string,
  checkCmd: string | null = task.checkCmd,
): Promise<Check | null> {
  if (task.retroId !== null) return null
  const ws = task.workspace
  if (ws === null) throw new Error(`task n${task.id} has no workspace`)
  // ponytail: the check runs unsandboxed because a human wrote it; sandbox it once the planner
  // starts generating checks.
  const check = checkCmd === null ? null : await runCheck(checkCmd, ws)
  if (checkCmd !== null && check !== null && !check.passed) {
    return {
      passed: false,
      output: `The acceptance check \`${checkCmd}\` failed:\n${check.output}`,
      missing: missingFiles(checkCmd, check.output, ws),
      noDocker: noDocker(checkCmd, check.output),
    }
  }
  const uncommitted = task.repo === null ? '' : await uncommittedChanges(ws)
  if (uncommitted) {
    return {
      passed: false,
      output: `These changes are not committed:\n${uncommitted}\nCommit them on this branch.`,
    }
  }
  // Read again: nod check may have changed the check as it ran.
  if (skipsReview(ledger.get(task.id), checkCmd, ledger.landing(task.id) !== null)) {
    const skipped = 'skipped (--skip-review): the check passed'
    return {
      passed: true,
      output: `${check?.output ?? ''}\nReview: ${skipped}`.trim(),
      review: skipped,
    }
  }
  const verdict = await review(ledger, task, ws, report)
  if (!verdict.passed) {
    return {
      passed: false,
      output: `An independent review of your work failed:\n${verdict.output}`,
    }
  }
  return {
    passed: true,
    output: `${check?.output ?? ''}\nReview: ${verdict.output}`.trim(),
    review: verdict.output,
  }
}

// A reviewer that has none of the worker's context reads the work against what the human asked, so
// a worker cannot pass by weakening its tests or claiming more than it did. It runs headless: it
// only gives a verdict, which reaches the worker like a failed check, so it has no context to keep.
// It fails loudly rather than passing work it could not judge.
async function review(
  ledger: Ledger,
  task: Task,
  cwd: string,
  report: string,
): Promise<{ passed: boolean; output: string }> {
  // Since the branch now starts, once nod rebased it as it lands it (land.ts).
  const base = ledger.landing(task.id)?.base ?? null
  // A folder of the review's own for the diff it reads (changesOf), which it is let read. Through no
  // link (macOS keeps temp folders behind one), so the folder it is let read and the file in it are
  // one path however Claude Code compares them.
  const dir = task.repo === null ? null : realpathSync(mkdtempSync(join(tmpdir(), 'nod-review-')))
  // The reviewer's session, named here so its temp folder can go with the review: the ledger does
  // not have it, so gc would leave it.
  // ponytail: a Stop hook cut off leaves both, as no one knows the session then.
  const session = crypto.randomUUID()
  try {
    const changes = dir === null ? null : await changesOf(cwd, branchOf(task), base, dir)
    const { code, timedOut, stdout, output } = await spawn(
      [
        'claude',
        '-p',
        '--session-id',
        session,
        '--settings',
        reviewSettings(task),
        ...(task.model === null ? [] : ['--model', task.model]),
        ...(dir === null ? [] : ['--add-dir', dir]),
        '--disallowedTools',
        'Edit',
        'Write',
        'NotebookEdit',
      ],
      cwd,
      { stdin: reviewBrief(ledger, task, report, changes), timeoutMs: REVIEW.timeoutMs },
    )
    // Past the limit, why comes on a line of its own, the one a notice shows: what the review
    // printed by then is rarely why.
    if (code !== 0 && timedOut) {
      const last = output.slice(-OUTPUT_LIMIT) || '(none)'
      throw new Error(
        `${REVIEW_TIMED_OUT} of ${REVIEW.timeoutMs / 60_000} minutes and nod killed it, so it gave no verdict\nIts last output: ${last}`,
      )
    }
    if (code !== 0 && !passedAnyway(code, stdout)) {
      throw new Error(`the review exited with ${code}: ${output.slice(-OUTPUT_LIMIT)}`)
    }
    // A hook that blocks the first message (a user's UserPromptSubmit hook): no model runs, and
    // Claude Code exits 0 with why, then the whole message (2.1.310), which only brings back the
    // brief and the report, so the error has why alone. Why ends it, after the hook's command.
    if (stdout.startsWith(BLOCKED)) {
      const why = stdout.slice(BLOCKED.length).split('\nOriginal prompt: ')[0]?.trim() ?? ''
      throw new Error(
        `the reviewer's first message was blocked by a hook, so no review ran: ${why.slice(-OUTPUT_LIMIT)}`,
      )
    }
    // ponytail: a repo's reviewer is told not to touch the worktree and checked afterwards; give it
    // a worktree of its own if it needs to run things.
    if (
      changes !== null &&
      ((await headOf(cwd)) !== changes.head || (await uncommittedChanges(cwd)))
    ) {
      throw new Error(`the reviewer of task n${task.id} changed its worktree`)
    }
    const verdict = parseReport(stdout)
    if (verdict === null || verdict.status === 'question') {
      throw new Error(`the review gave no verdict: ${stdout.slice(-OUTPUT_LIMIT)}`)
    }
    if (verdict.status === 'done') {
      // The exit and why, in the turn's check in the ledger: nod took the verdict despite it.
      const why = output.slice(stdout.length).trim().slice(-OUTPUT_LIMIT) || '(nothing on stderr)'
      const exit = code === 0 ? '' : `\n(The review exited with ${code} after its verdict: ${why})`
      // What it found too small to fail the work over (reviewBrief).
      const notes = nodLines(stdout, 'note')
        .map((l) => `\nnote: ${l.replace(/^NOD:\s*note\s*\|?\s*/i, '')}`)
        .join('')
        .slice(0, OUTPUT_LIMIT)
      return { passed: true, output: verdict.text + notes + exit }
    }
    return { passed: false, output: stdout.trim().slice(-OUTPUT_LIMIT) }
  } finally {
    if (dir !== null) rmSync(dir, { recursive: true, force: true })
    // It must not change what the review came to.
    try {
      const config = process.env.CLAUDE_CONFIG_DIR || null
      removeTmp(tmpRoot(config), realpathSync(cwd), (id) => id === session, {
        config,
        ids: [session],
      })
    } catch (error) {
      console.error(`nod: could not remove a review's temp folder: ${message(error)}`)
    }
  }
}

// What the branch changed since its own commits start (ownStart, from `base`, where nod rebased it
// to as it lands it, once there is one), with the diff saved in `dir`. The reviewer reads that file
// with its Read tool rather than running git: a user's hook may rewrite the shell commands it runs,
// and one that shortens their output cut lines out of the diff. No color, no external diff tool and
// a submodule as the commits it moved between, whatever the human's git config says, so the diff is
// plain: diff.submodule=diff would diff in each submodule with its config, the worker's to write,
// and the textconv it names.
async function changesOf(
  worktree: string,
  branch: string,
  base: string | null,
  dir: string,
): Promise<Changes> {
  const git = async (...args: string[]): Promise<string> => {
    const { code, stdout, output } = await spawn(['git', ...args], worktree)
    if (code !== 0) throw new Error(`git ${args.join(' ')} failed: ${output.trim()}`)
    return stdout
  }
  const head = (await git('rev-parse', 'HEAD')).trim()
  const start = await ownStart(worktree, branch, head, 'refs/remotes/origin/HEAD', base)
  if (start === null) throw new Error(`${branch}'s reflog no longer says where it was created`)
  const range = `${start}..${head}`
  const saved = join(dir, 'changes.diff')
  const diff = ['diff', '--no-color', '--submodule=short']
  writeFileSync(saved, await git(...diff, '--no-ext-diff', range))
  return { start, head, stat: await git(...diff, '--stat', range), saved }
}

// A done of landing work (land.ts), checked as the branch now lands. A rebase whose conflict the
// worker resolved goes on, and stops again at the next one. What the worker changed since the head
// nod last checked passes the check (the repo's full one, else the task's) and the independent
// review, both on the commits since the branch now starts. Until nod opens the pull request, the
// done brings its text: from a done with its report line (one that follows a blocked stop often
// leaves the line out, and the text with it), in a turn nod asked for the text (`prompt`), which
// asks for nothing else. Other words that end landing work (a resolved conflict, an answer, a tell,
// a fixed check) report on that work; their first line would be no title.
export async function verifyLanding(
  ledger: Ledger,
  task: Task,
  report: string,
  reported: boolean,
  prompt: string,
): Promise<Check | null> {
  const ws = task.workspace
  if (ws === null) throw new Error(`task n${task.id} has no workspace`)
  if (task.repo === null) return verify(ledger, task, report)
  // Only while there is none: a later done of the same landing (a second conflict, a fixed check)
  // reports on that work, not on the pull request. A gate that fails clears it, and so does a change
  // of the branch since it was written (land.ts).
  const pr = reported && prompt.includes(PR_TEXT) ? prText(report) : null
  const had = ledger.landing(task.id)
  // With the head it was written on, which landing compares with the head that goes out (land.ts).
  if (pr !== null && had?.pr === null && had.title === null)
    ledger.setLanding(task.id, { ...pr, textHead: await headOf(ws) })
  if (rebasing(ws)) {
    const unmerged = await unmergedFiles(ws)
    if (unmerged !== '') {
      return {
        passed: false,
        output: `These files are still unmerged:\n${unmerged}\nResolve each and stage it with \`git add <file>\`; nod goes on with the rebase once none is left.`,
      }
    }
    const onto = readFileSync(gitPath(ws, 'rebase-merge/onto'), 'utf8').trim()
    const r = await spawn([...NOD_GIT, 'rebase', '--continue'], ws, { env: rebaseEnv(ws) })
    if (r.code !== 0) {
      // Stopped at the next commit's conflict: the landing goes on. Anything else (an unstaged
      // change left beside the resolution, say) is the worker's to fix, as a failed check is, so
      // it counts toward the retries and git says why.
      const next = await unmergedFiles(ws)
      if (rebasing(ws) && next !== '') {
        return { passed: false, next: true, output: await conflictBrief(ws) }
      }
      return {
        passed: false,
        output: `git rebase --continue failed:\n${r.output.slice(-OUTPUT_LIMIT)}`,
      }
    }
    ledger.setLanding(task.id, { base: onto, ready: null })
  }
  const landing = ledger.landing(task.id)
  // Asked now, once the work nod asked for is done: the landing going on. Asked again, a turn that
  // was to bring it and did not, as a failure to fix.
  if (landing?.pr === null && landing.title === null) {
    return { passed: false, output: `${PR_TEXT}\n\n${TEXT_ONLY}`, next: !prompt.includes(PR_TEXT) }
  }
  const head = await headOf(ws)
  if (head === landing?.ready && (await uncommittedChanges(ws)) === '') {
    return { passed: true, output: 'nothing changed since nod checked it', head }
  }
  const check = ledger.repo(task.repo)?.checkCmd ?? task.checkCmd
  const verdict = await verify(ledger, task, report, check)
  return verdict === null ? null : { ...verdict, head }
}

// A check nod runs: the task's acceptance check (verify), the check as the branch lands (land.ts),
// and a command a worker asked for (runs.ts), as its words with no shell. Without `timeoutMs`, it is
// not killed.
export async function runCheck(
  cmd: string | string[],
  cwd: string,
  timeoutMs?: number,
): Promise<{ passed: boolean; output: string; code: number; timedOut: boolean }> {
  const argv = typeof cmd === 'string' ? ['sh', '-c', cmd] : cmd
  const { code, timedOut, output } = await spawn(argv, cwd, { timeoutMs })
  return {
    passed: code === 0,
    output: code === 0 ? output.slice(-OUTPUT_LIMIT) : failedOutput(output),
    code,
    timedOut,
  }
}

// bun's test runner prints this alone on stdout, so first in the output (spawn).
const BUN_TEST = /^bun test v\d/m
// How it marks a failed test, and an error's own line: `error: …` for an Error, else its name.
const FAILED = String.raw`(?:\(fail\)|✗) ` // ✗ in color
const ERROR = String.raw`(?:error|\w*Error): `
// What it prints of a failure, as a single line each, past the source it quotes. Not every error
// line: it prints one for each Error a passing test logs too, as a UI's tests do of those they
// catch. What tells them apart: a failed test's error has its stack right above the test's line,
// and a logged one's has an empty line after it.
const BUN_FAILURE = new RegExp(
  `^(?:${[
    `${FAILED}.*`,
    String.raw`[ \t]+\^ this test timed out.*`,
    String.raw`${ERROR}.*(?=\n(?:(?!${FAILED}|${ERROR}).*\n)*? +at .*\n${FAILED})`,
    // An error out of any test (in loading a file, say), which no failed test's line follows.
    String.raw`# Unhandled error between tests\n-+\n(?:(?: *\d+ \|.*| *\^.*)?\n)*((?! *\d+ \|)(?! *\^)(?!-+$).+)`,
  ].join('|')})$`,
  'gm',
)

// Of a failed check's output, its end, as of any command; but what bun's test runner said failed
// goes first. It prints a failure where the test ran, and repeats the test's name at the end only
// with over 20 tests passed and no agent's variable around (measured on 1.3.14). A check in a Stop
// hook inherits Claude Code's CLAUDECODE, so its end has only the counts, and what ran after a
// failure (another file's warnings) pushed it out, and the worker could not tell which test failed.
// A tick's landing check has no such variable: the failure's name then comes twice, the first time
// with its cause. Other checks' output is cut as ever, and so is one whose end still shows every
// failure.
function failedOutput(output: string): string {
  const tail = output.slice(-OUTPUT_LIMIT)
  if (output.length <= OUTPUT_LIMIT) return tail
  const plain = Bun.stripANSI(output)
  if (!BUN_TEST.test(plain)) return tail
  const found = Array.from(plain.matchAll(BUN_FAILURE))
  const cut = plain.length - Bun.stripANSI(tail).length
  if (!found.some((m) => m.index < cut)) return tail
  const failures = found
    .map((m) => m[1] ?? m[0])
    .join('\n')
    .slice(0, OUTPUT_LIMIT / 2)
  const head = `bun test reported these failures, which the end of its output below may not show:\n${failures}\n…\n`
  return head + plain.slice(-(OUTPUT_LIMIT - head.length))
}

async function uncommittedChanges(worktree: string): Promise<string> {
  const { code, stdout, output } = await worktreeStatus(worktree)
  if (code !== 0) throw new Error(`git status failed: ${output.trim()}`)
  return stdout.trim().slice(-OUTPUT_LIMIT)
}
