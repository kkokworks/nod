import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { namedAfter, transcriptPath } from './account'
import { jsonOrNull } from './report'
import { subagentsOf } from './transcript'

// The temp folder Claude Code keeps of each session (2.1.330): its scratchpad, the output of its
// background tasks. It is `<base>/claude-<uid>/<folder>/<session ID>`, with the folder named after
// the one the session was opened in (namedAfter), and Claude Code leaves it. gc removes a task's
// (gc.ts), and a review its own (verify.ts).
// By 2.1.351 the scratchpad is `<base>/claude-<uid>/s/<number>/scratchpad` instead, and the number
// says nothing of the session. Its transcript, and each of its subagents', has it in the snapshot
// of its `environment` attachments, a new one each time the session starts again (scratchpadsIn).

// The base where CLAUDE_CODE_TMPDIR names none. In the open so a test never looks in the real one.
export const TMP = { base: '/tmp' }

const Settings = z.object({ env: z.object({ CLAUDE_CODE_TMPDIR: z.string().min(1) }) })

// The folder Claude Code keeps the sessions' temp folders in, for those of the config dir `config`.
// Not by nod's own CLAUDE_CODE_TMPDIR: a worker does not get that (PASS_ENV in env.ts), but the one
// its account's settings set in `env`, which wins over its environment's (2.1.330, measured).
// ponytail: one set elsewhere (a repo's own settings, managed ones) is not read, and what is kept
// there stays; have the worker's hooks record theirs if that bites.
export function tmpRoot(config: string | null): string {
  const file = join(config ?? join(homedir(), '.claude'), 'settings.json')
  const json = existsSync(file) ? jsonOrNull(readFileSync(file, 'utf8')) : null
  const base = Settings.safeParse(json).data?.env.CLAUDE_CODE_TMPDIR ?? TMP.base
  // Through the base's own links (macOS has /tmp behind one).
  return join(existsSync(base) ? realpathSync(base) : base, `claude-${process.getuid?.()}`)
}

// Removes from `root` (tmpRoot) the temp folders of the sessions opened in `cwd`, a real path, that
// are `mine`, and the folder of `cwd` once that leaves it empty; and the folders of the later layout
// that the transcripts of the sessions `ids`, in the config dir `config`, name (scratchpadsIn).
// `mine` is asked of each folder, as it would be named, right before it goes. Every other session's
// stays: the folder's name is the same for paths that differ only in `/`, `.` and the like, and a
// person may have opened a session in `cwd` too. Returns whether there was one; one it cannot remove
// or a transcript it cannot read does not keep the rest, and then it throws why. It goes through and
// removes folders only, never links: the root is the TMPDIR of every worker's sandbox, and a link
// one left there would lead nod, which has no sandbox, to what it points to. rmSync removes a link it
// finds inside, not what that points to: the output Claude Code keeps of a background agent is a
// link to its transcript. Each goes to a name of its own first (GONE), at once, as removing it may
// take seconds: what the worker of a task told to go on meanwhile writes is in a folder made anew.
// One a removal left under such a name goes too.
// ponytail: a link put in between the look and the rename is followed; only one to a folder that has
// a folder by that session's ID or number loses anything. The transcripts are read in full each time,
// for as long as Claude Code keeps them, so dropTemps reads those of every task gc collected; record
// in the ledger that a task's temp folders are gone if that gets slow.
export function removeTmp(
  root: string,
  cwd: string,
  mine: (sessionId: string, folder: string) => boolean,
  { config, ids }: { config: string | null; ids: string[] } = { config: null, ids: [] },
): boolean {
  if (!isFolder(root)) return false
  let removed = false
  const failed: unknown[] = []
  const drop = (at: string): void => {
    const gone = GONE.test(at) ? at : `${at}.gone-${crypto.randomUUID()}`
    try {
      if (gone !== at) renameSync(at, gone)
      rmSync(gone, { recursive: true })
      removed = true
    } catch (error) {
      // Gone otherwise: another gc took it.
      if (existsSync(at) || existsSync(gone)) failed.push(error)
    }
  }
  for (const folder of readdirSync(root).filter((f) => namedAfter(f, cwd))) {
    const dir = join(root, folder)
    if (!isFolder(dir)) continue
    for (const name of readdirSync(dir)) {
      const at = join(dir, name)
      const session = name.replace(GONE, '')
      if (isFolder(at) && mine(session, join(dir, session))) drop(at)
    }
    if (!removed) continue
    try {
      rmdirSync(dir)
    } catch {
      // Not empty: another session's, or one it could not remove.
    }
  }
  const numbered = join(root, 's')
  // What removals left there under a name of its own (GONE), read once.
  let left: string[] | undefined
  for (const session of isFolder(numbered) ? ids : []) {
    let folders: string[]
    try {
      // In the folder of `cwd` only, as the temp folders above: one gone sends no look through all.
      const file = transcriptPath(config, session, cwd, false)
      const lines = (file === null ? [] : [file, ...subagentsOf(file)]).flatMap((f) =>
        readFileSync(f, 'utf8').split('\n'),
      )
      folders = scratchpadsIn(lines, root)
    } catch (error) {
      failed.push(error)
      continue
    }
    for (const folder of folders) {
      left ??= readdirSync(numbered).filter((n) => GONE.test(n))
      const name = `${basename(folder)}.gone-`
      const leftovers = left.filter((n) => n.startsWith(name)).map((n) => join(numbered, n))
      // Asked only of one that is there, as above: `mine` may tell that it stays.
      const there = [folder, ...leftovers].filter(isFolder)
      if (there.length > 0 && mine(session, folder)) for (const at of there) drop(at)
    }
  }
  if (failed.length > 0) throw failed[0]
  return removed
}

const GONE = /\.gone-[0-9a-f-]{36}$/

const Environment = z.object({
  attachment: z.object({
    type: z.literal('environment'),
    snapshot: z.object({ scratchpadDirectory: z.string() }),
  }),
})

// The folders to remove that transcript lines name: `<root>/s/<number>`, of each `environment`
// attachment whose scratchpad is `<root>/s/<number>/scratchpad` and nothing else, so a value of
// another shape, or outside the root, names none. Each once, in the order they come.
export function scratchpadsIn(lines: string[], root: string): string[] {
  const folders = new Set<string>()
  const under = `${root}/s/`
  for (const line of lines) {
    if (!line.includes('"scratchpadDirectory"')) continue
    const dir = Environment.safeParse(jsonOrNull(line)).data?.attachment.snapshot
      .scratchpadDirectory
    const rest = dir?.startsWith(under) ? dir.slice(under.length) : ''
    const number = /^(\d+)\/scratchpad$/.exec(rest)?.[1]
    if (number !== undefined) folders.add(join(root, 's', number))
  }
  return [...folders]
}

const isFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
