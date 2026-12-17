import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { message } from './proc'

// Which Claude account a worker runs as: the Claude Code config dir it gets in CLAUDE_CONFIG_DIR.
// Without a rule, the one in the environment of whoever starts the worker, as before rules existed.
// A tool that switches accounts keeps the current one somewhere; a rule reads it from there, so
// every worker nod starts or starts again (worker.ts) gets the account that is current at that
// moment, and nod can tell a worker that runs as another one.

const TIMEOUT_MS = 10_000

const Rule = z.union([
  z.object({ file: z.string().min(1) }).strict(),
  z.object({ command: z.string().min(1) }).strict(),
])
// null: the environment's CLAUDE_CONFIG_DIR.
export type AccountRule = z.infer<typeof Rule> | null

const rulePath = (home: string): string => join(home, 'account.json')

export function accountRule(home: string): AccountRule {
  const path = rulePath(home)
  if (!existsSync(path)) return null
  return Rule.parse(JSON.parse(readFileSync(path, 'utf8')))
}

export function setAccountRule(home: string, rule: AccountRule): void {
  if (rule === null) rmSync(rulePath(home), { force: true })
  else writeFileSync(rulePath(home), `${JSON.stringify(rule, null, 2)}\n`)
}

// The CLAUDE_CONFIG_DIR a worker starting now gets; null for none. A file or command that gives
// nothing means none too, so Claude Code uses its default folder. One that cannot be read throws:
// starting a worker as some other account is worse than not starting it.
export function configDir(home: string): string | null {
  const rule = accountRule(home)
  if (rule === null) return process.env.CLAUDE_CONFIG_DIR || null
  if ('file' in rule) return readFileSync(rule.file, 'utf8').trim() || null
  const run = Bun.spawnSync(['sh', '-c', rule.command], {
    cwd: home,
    env: process.env,
    stdin: 'ignore',
    timeout: TIMEOUT_MS,
  })
  if (run.exitCode !== 0) {
    throw new Error(
      `the account command \`${rule.command}\` exited ${run.exitCode}: ${run.stderr.toString().trim()}`,
    )
  }
  return run.stdout.toString().trim() || null
}

// Whether `account`, what a worker started with ('' for none), is no longer the current one. Only a
// rule says what is current for every worker; without one each started from its own shell.
export function accountChanged(home: string, account: string | null): boolean {
  if (account === null || accountRule(home) === null) return false
  return (configDir(home) ?? '') !== account
}

export function describeRule(rule: AccountRule): string {
  if (rule === null) return 'env: CLAUDE_CONFIG_DIR of the shell that starts each worker'
  return 'file' in rule ? `file ${rule.file}` : `command ${rule.command}`
}

// Where Claude Code keeps the transcript of session `sessionId` in the config dir `config`; null for
// nowhere. It keeps one folder per working directory in projects/, named by a rule of its own
// (2.1.309: each character but a letter or digit turned into `-`, and a hash past 200 characters),
// so nod looks for the session's ID, which is in no other folder, in all of them. Given `cwd`, where
// the session was opened, it looks in the folder of that name first: the web page looks for each
// session that runs every few seconds, and going through every folder took 0.5 to 0.7 ms (655
// folders, docs/design.md). Not `elsewhere`, it looks in no other unless a hash may follow the name.
export function transcriptPath(
  config: string | null,
  sessionId: string,
  cwd?: string,
  elsewhere = true,
): string | null {
  const projects = join(config ?? join(homedir(), '.claude'), 'projects')
  if (cwd !== undefined) {
    const named = join(projects, folderName(cwd), `${sessionId}.jsonl`)
    if (existsSync(named)) return named
    if (!elsewhere && folderName(cwd).length <= 200) return null
  }
  if (!existsSync(projects)) return null
  const folder = readdirSync(projects).find((f) =>
    existsSync(join(projects, f, `${sessionId}.jsonl`)),
  )
  return folder === undefined ? null : join(projects, folder, `${sessionId}.jsonl`)
}

// The folder session `sessionId` was opened in, which Claude Code resumes it from; null when its
// transcript does not say. The folder the session's Bash stands in may have moved on, so this reads
// the transcript: its lines say where the session stood each time, and the one its folder in
// projects/ is named after (transcriptPath) is where it was opened.
export function openedIn(config: string | null, sessionId: string): string | null {
  const path = transcriptPath(config, sessionId)
  if (path === null) return null
  const folder = basename(dirname(path))
  const stood = readFileSync(path, 'utf8').matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)
  for (const [, quoted] of stood) {
    const cwd = z.string().parse(JSON.parse(quoted ?? ''))
    if (namedAfter(folder, cwd)) return cwd
  }
  return null
}

// Whether `folder` is the name Claude Code gives the folder of what it keeps of the sessions opened
// in `cwd`, transcripts (transcriptPath says the rule) and temp files (claude-tmp.ts) alike. Any
// hash past 200 characters matches.
export function namedAfter(folder: string, cwd: string): boolean {
  const name = folderName(cwd)
  return name === folder || (name.length > 200 && folder.startsWith(name.slice(0, 200)))
}

// The name before any hash (namedAfter).
const folderName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')

// Claude Code (2.1.332) opens its diff panel on its own in a new session, in a full-screen terminal
// of a git repo at least 144 columns wide, unless its global config says `diffSidebarOpen`: false
// keeps it shut, true opens it from 110 columns. /diff saves true, closing it false. Nothing else
// (settings.json, an option, the environment) says so, so before nod starts Claude Code with `env`
// it puts false in the file it reads, if the key is not there yet: in effect once per account.
// What is there stays, and so does the rest of the file, byte for byte.
// The file: .claude.json in CLAUDE_CONFIG_DIR, else in the home folder (`.claude-custom-oauth.json`
// with CLAUDE_CODE_CUSTOM_OAUTH_URL). An old `.config.json` in CLAUDE_CONFIG_DIR (else ~/.claude) can
// stand in for it, so nod leaves both alone then. A file that is not there is left so: Claude Code
// offers to restore one from its backups, which a file nod made would hide. One that does not parse
// is Claude Code's to report.
// A Claude Code running as the account writes the file at any time, so nod writes it in its folder
// and renames it over, unless it changed since nod read it. Never throws: a session starts anyway.
// A relative CLAUDE_CONFIG_DIR is left alone, as Claude Code finds it from the folder it opens in.
// ponytail: reads and parses the whole file at each start, key or not; one of a few MB takes ms.
// `wrote`: runs once the new file is written, before nod looks again (tests).
export function shutDiffPanel(
  env: Record<string, string | undefined>,
  wrote: () => void = () => {},
): void {
  const dir = env.CLAUDE_CONFIG_DIR || null
  const name = env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? '.claude-custom-oauth.json' : '.claude.json'
  let path = dir === null ? join('~', name) : join(dir, name)
  let temp: string | null = null
  try {
    if (dir !== null && !isAbsolute(dir)) return
    const home = env.HOME || homedir()
    path = join(dir ?? home, name)
    if (existsSync(join(dir ?? join(home, '.claude'), '.config.json'))) return
    // A link stays one: nod writes the file it leads to.
    const file = realpathSync(path)
    const read = statSync(file)
    let text: string
    let config: unknown
    try {
      // Bytes that are not UTF-8 would not go back as they were, and a BOM does not parse.
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
      config = JSON.parse(text)
    } catch {
      return
    }
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return
    if (Object.hasOwn(config, 'diffSidebarOpen')) return
    // The object's closing brace: only blanks may follow it.
    const end = text.lastIndexOf('}')
    const head = text.slice(0, end).trimEnd()
    const comma = head.endsWith('{') ? '' : ','
    const next = `${file}.nod-${crypto.randomUUID()}`
    const fd = openSync(next, 'wx', 0o600)
    temp = next
    try {
      writeFileSync(fd, `${head}${comma}\n  "diffSidebarOpen": false\n${text.slice(end)}`)
      // On disk before it takes the file's place, so a power cut leaves one or the other whole.
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(temp, read.mode & 0o7777)
    wrote()
    const now = statSync(file)
    if (now.ino !== read.ino || now.size !== read.size || now.mtimeMs !== read.mtimeMs) return
    renameSync(temp, file)
    temp = null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && temp === null) return
    // The error says the path and why, never what the file holds.
    console.error(`nod: left the diff panel setting in ${path} as it was: ${message(error)}`)
  } finally {
    // A copy of the file, secrets and all: said where, if it stays.
    try {
      if (temp !== null) rmSync(temp, { force: true })
    } catch (error) {
      console.error(`nod: could not remove ${temp}: ${message(error)}`)
    }
  }
}
