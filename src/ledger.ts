import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  CamelCasePlugin,
  type Compilable,
  DummyDriver,
  type Generated,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from 'kysely'
import { localDay } from './days'
import { limitReset } from './limit'

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'needs_decision'
  | 'cancelled'
  | 'error'
// The statuses a task ends in, which stamp its finishedAt (setStatus).
export const FINISHED: ReadonlySet<TaskStatus> = new Set(['succeeded', 'cancelled', 'error'])
// `waiting`: the turn ended while background work the worker started still ran, which starts its
// next turn once done, so nobody is asked anything yet (settle in worker.ts). `run`: it ended on
// asking nod to run one of the repo's commands (runs.ts).
export type Outcome = 'succeeded' | 'needs_decision' | 'waiting' | 'run'
// `land`: a turn nod gave the worker as it lands the task (land.ts): a conflict, a failed check,
// the pull request's text. `run`: one that starts with what came of a command nod ran for it.
export type AttemptKind = 'start' | 'retry' | 'answer' | 'resume' | 'followup' | 'land' | 'run'
export type DecisionReason =
  | 'question'
  | 'check_failed'
  | 'permission'
  | 'trust'
  // A message nod sent did not reach the worker (sending.ts).
  | 'stuck'
  | 'rule'
  // The worker's Claude Code ended in the middle of a turn, or kept exiting as it started.
  | 'interrupted'
  // Landing the task stopped on something only the person can clear (a push or merge the git
  // service refused, say): yes tries again, anything else stops landing it.
  | 'land'
// What a person answers with yes or no: the web UI's buttons, nod's dialog in a session (mcp.ts).
export const YES_OR_NO: readonly DecisionReason[] = ['permission', 'trust', 'rule', 'land']
// What the root session answers itself while its answer only goes on with the task, passing on to
// the person what reaches outside it (the nod skill's decisions.md). The same as ASKED
// (decisions.ts), which inbox.ts would import in a cycle through notify.ts.
export const ROOT_ANSWERS: readonly DecisionReason[] = ['question', 'check_failed', 'interrupted']

export type Task = {
  id: number
  brief: string
  repo: string | null
  // The branch a repo task works on, named at `nod add`. Null without a repo.
  branch: string | null
  // The commit that branch starts at, as `nod add --from` resolved it then, so a ref that moves
  // later does not move the start. Null for one that starts where it always did (startPoint).
  fromCommit: string | null
  checkCmd: string | null
  // 1 for one added as low risk (nod add --skip-review): a passed check is enough, with no independent
  // review (skipsReview in verify.ts). Nothing changes it later.
  skipReview: 0 | 1
  model: string | null
  // The issue the task works on, such as `PROJ-12`, so tasks and their decisions can be seen by
  // issue. From `--issue`.
  issue: string | null
  // Set on the task a retrospective runs in: the retrospective (r<n>), which names the task whose
  // trouble it looks back on.
  retroId: number | null
  // The person's todo the task does, when it was delegated from one (todos.ts).
  todoId: number | null
  // The Claude session that ran `nod add`, its whole id so `claude --resume` can reopen it; a
  // retrospective takes its task's. Null for a task added outside a Claude session.
  rootSession: string | null
  workspace: string | null
  // Set by gc: the human has dealt with what the task produced, so ls stops listing it.
  collectedAt: string | null
  // Set by gc on a repo task: the commit its branch pointed at, to rebuild the worktree from.
  head: string | null
  // The CLAUDE_CONFIG_DIR its Claude Code last started with, '' for none. Set by the terminal that
  // keeps Claude Code running (keepWorker in worker.ts), so null means no such terminal started it.
  account: string | null
  status: TaskStatus
  error: string | null
  createdAt: string
  finishedAt: string | null
}

// A look back at a task that ran into trouble (startRetro in worker.ts). It is nod's own record, so
// it is kept apart from the person's todos: the rule it proposed, null until it reports one, and
// what became of it, null while it runs or after it errored. `declined` is a rule the person turned
// down; `dropped`, a retrospective ended before it proposed one; `todo`, one that put a fix for nod
// or the task's repo or check in the person's inbox instead of proposing a rule.
export type RetroOutcome = 'added' | 'declined' | 'none' | 'dropped' | 'todo'
// The status a retrospective's task has once its outcome is in, whatever path ended it or comes
// after: setStatus and setRunning keep it there, and endRetro moves it there.
export const RETRO_STATUS: Record<RetroOutcome, TaskStatus> = {
  added: 'succeeded',
  none: 'succeeded',
  todo: 'succeeded',
  declined: 'cancelled',
  dropped: 'cancelled',
}
export type Retro = {
  id: number
  ofTaskId: number
  rule: string | null
  outcome: RetroOutcome | null
  createdAt: string
  endedAt: string | null
}

// A rule every worker gets after the built-in ones, while it is on: one a retrospective proposed and
// the person approved, or one the person wrote (retroId null). Nothing deletes a rule; turned off,
// it stays tied to the retrospective it came from. Every change records who made it, as a todo's do.
export type RuleState = 'on' | 'off'
export type Rule = {
  id: number
  text: string
  retroId: number | null
  state: RuleState
  createdAt: string
  changedAt: string
}
// Each field a change set, as [before, after], the way todo_changes keeps it (todos.ts).
type Changed = Record<string, [unknown, unknown]>

// How far nod takes a repo task's work once it succeeds (land.ts): not at all, as before; up to a
// pull request on the default branch; or through its squash merge. Only the person sets it.
export type LandLevel = 'off' | 'pr' | 'merge'
export const LAND_LEVELS: readonly LandLevel[] = ['off', 'pr', 'merge']
// A repo as nod may land its tasks, keyed by the path tasks record (`tasks.repo`). `checkCmd`: the
// full check after each rebase, else the task's own; `gateCmd`: the person's check before each push.
// `runs`: the commands nod runs for its tasks' workers, by name, as JSON (runs.ts); null for none.
// `raisedAt`: when `land` last went up from off; tasks added since land on their own.
export type Repo = {
  path: string
  land: LandLevel
  checkCmd: string | null
  gateCmd: string | null
  runs: string | null
  raisedAt: string | null
  changedAt: string
}
export type RepoEdit = Partial<Pick<Repo, 'land' | 'checkCmd' | 'gateCmd' | 'runs'>>
// A change to a repo's setting (setRepo) or a task's check (setCheck).
export type Change = { actor: string; change: Changed; at: string }
// How far a task's landing has got (land.ts). `base`: the commit its own work sits on, moved by
// each rebase; `ready`: the head that passed the check on that base; `title`, `body`: the pull
// request's text the worker wrote, on the head `textHead` (moved by nod's rebases that keep the
// branch's changes, so a later commit asks for the text again); `pushed`: what nod last pushed to its branch; `pr`: the pull
// request nod opened. `handedAt`: since when the worker has
// landing work (a conflict, a failed check, the pull request's text) it has not finished;
// `reviewedHead`: the head a pass last took as reviewed (unreviewed in verify.ts), moved by nod's
// rebases, and kept when its landing is dropped; `busy`:
// the process working in its worktree right now. `stopped`: why landing stopped, null while it goes
// on; `note`: what it waits for or last failed on, which the person hears once each time it changes.
export type Landing = {
  taskId: number
  base: string | null
  ready: string | null
  title: string | null
  body: string | null
  textHead: string | null
  pushed: string | null
  pr: string | null
  handedAt: string | null
  reviewedHead: string | null
  busy: number | null
  stopped: string | null
  note: string | null
  mergedAt: string | null
  updatedAt: string
}
export type LandingEdit = Partial<Omit<Landing, 'taskId' | 'updatedAt'>>

// What `nod add` gives a new task.
export type NewTask = {
  brief: string
  repo: string | null
  branch: string | null
  checkCmd: string | null
  model: string | null
  after: number[]
  issue: string | null
  // Left out by a task added outside a Claude session.
  rootSession?: string | null
  // Left out by one added without --from.
  fromCommit?: string | null
  // Left out by one whose work is reviewed, as most is.
  skipReview?: boolean
}

export type Attempt = {
  id: number
  taskId: number
  kind: AttemptKind
  decisionId: number | null
  sessionId: string
  prompt: string
  outcome: Outcome | 'error' | null
  summary: string | null
  report: string | null
  checkResult: 'passed' | 'failed' | null
  checkOutput: string | null
  // What the independent review of a turn that passed said, with its notes, or that it was skipped and
  // why. Null for a turn that did not pass, one with no review (a retrospective's), and those before v49.
  review: string | null
  error: string | null
  startedAt: string
  finishedAt: string | null
  // The task whose worker sent the message that started this turn (`NOD: tell`); null for the
  // person's, nod's, or one Claude Code went on to by itself.
  fromTask: number | null
}

// A message that went into the turn `attemptId` while it ran (deliver in worker.ts). `fromTask`:
// as on an attempt.
export type Message = {
  id: number
  taskId: number
  attemptId: number
  text: string
  createdAt: string
  fromTask: number | null
}

// What `fromTask`'s worker told a task that had not started (`NOD: tell`), as it wrote it, until the
// task's first turn takes it as a Message (startTask in worker.ts). `lostAt`: when the person heard
// it instead, the task having ended before it started; a resume after that does not send it.
export type PendingTell = {
  id: number
  taskId: number
  fromTask: number
  text: string
  createdAt: string
  lostAt: string | null
}

// A command a task's worker asked nod to run in the turn `attemptId` (runs.ts), recorded before it
// starts. `asked`: in the worker's words, the name and paths. `command`: what ran; null for one nod
// refused. `pid`: the Stop hook that runs it. `result`: how it ended, or why nod refused it; null
// while it runs, and for one cut off with its hook.
export type Run = {
  id: number
  taskId: number
  attemptId: number
  repo: string
  asked: string
  command: string | null
  pid: number
  result: string | null
  output: string | null
  startedAt: string
  finishedAt: string | null
}

export type Decision = {
  id: number
  taskId: number
  attemptId: number
  reason: DecisionReason
  question: string
  answer: string | null
  createdAt: string
  // When a person's answer reached a turn waiting on it; null while open, and for one closed while
  // no turn waited on it (dismiss).
  answeredAt: string | null
  // Who answered or closed it, as actorFromEnv names one (`human`, `claude:<session>`,
  // `worker:<n>`, NOD_ACTOR's value), or `nod` for one nod closed itself; null while open, and for
  // one closed before v43.
  answeredBy: string | null
}

// What a project's session hears (inbox.ts): a task's end (a status in FINISHED, with the worker's
// last done summary or the error as `note`), a decision that opened, a person's words (`tell`, in
// `note` as said, with `projectId`), or what nod allowed the task's worker itself (`allowed`, in
// `note`: a command, allow.ts, or its repo's trust, awaitStart in worker.ts), which is also the
// ledger's record of it, or a decision a person answered or dropped elsewhere than in that session
// (`answered`, decisions.ts's noticeAnswered; the answer is the decision's, or `note` for one a
// person's tell went on past), or nod resuming a task once the usage limit that stopped it reset
// (`resumed`, resumeDue in worker.ts), or a review or failed CI on the task's pull request (`pr`,
// addPrNotice), or what nod tells of again by itself (`nudge`, the whole message in `note`,
// nudge.ts). One is only the ledger's record, told to no session: a call nod sent back
// (`sent_back`, with the command in `note`, allow.ts). `attemptId`: the
// task's latest turn as it happened. `sessionId` and `sentAt`: the session it went to and when; null
// and set for one closed unsent, which had no session to go to (a task in no project, a decision's
// opening once it was answered first) or nothing to tell it (`sent_back`, comments on a pull request
// that were none to tell, and until 2026-11-25 a read nod allowed).
export type NoticeEvent =
  | 'succeeded'
  | 'error'
  | 'cancelled'
  | 'decision'
  | 'tell'
  | 'allowed'
  | 'answered'
  | 'resumed'
  | 'pr'
  | 'sent_back'
  | 'nudge'
export type Notice = {
  id: number
  taskId: number | null
  projectId: number | null
  decisionId: number | null
  attemptId: number | null
  event: NoticeEvent
  note: string | null
  createdAt: string
  // The session it went to (the sessions table in todos.ts); null for none, or for one nod knows
  // only as the session that added the task (root_sockets, Todos.hearer).
  sessionId: number | null
  // The Claude session it went to, by its ID, whether it has a row or not; null for none, and for
  // one sent before nod kept it (v41).
  sentTo: string | null
  // The name of the project's helper it is for (nod tell <helper>), or with no project, of the
  // orchestrator or orchestrator's helper (nod tell <orchestrator>); null for any other.
  helper: string | null
  // Of a person's words, the seat of the session that told them (tellerSeat in todo-cli.ts: p<n>,
  // or a helper's or orchestrator's name), by which nod counts the tells between two seats
  // (tellsRefusal); null for a shell, any other session, and words told before v47.
  toldBy: string | null
  sentAt: string | null
}

// What nod told of again by itself (nudge.ts), and when: a todo due by today that nobody touched,
// at the start of the day (`morning`) or its end (`evening`); a succeeded task whose result went
// nowhere (`unsent`); a message the outbox held unsent (`outbox`); a session stopped at a tool call
// (`stalled`). `ref`: the todo's, task's, message's or session's id.
export type NudgeKind = 'morning' | 'evening' | 'unsent' | 'outbox' | 'stalled'
export type Nudged = { kind: NudgeKind; ref: number; noticeId: number; at: string }

export type Stats = {
  tasks: Record<TaskStatus, number>
  succeededWithoutDecision: number
  attempts: number
  retries: number
  decisions: { total: number; open: number; medianWaitSecs: number | null }
  // The calls nod sent back (Notice), by local day, of the last SENT_BACK_DAYS days with any.
  sentBack: Record<string, number>
}

// Append-only: never edit a shipped migration, add a new one. Exported so a test can build a ledger
// as an older version left it.
export const MIGRATIONS = [
  `
  create table tasks (
    id integer primary key,
    brief text not null,
    repo text,
    check_cmd text,
    workspace text,
    status text not null default 'queued',
    error text,
    created_at text not null,
    finished_at text
  );
  create table attempts (
    id integer primary key,
    task_id integer not null references tasks(id),
    kind text not null,
    decision_id integer references decisions(id),
    session_id text not null,
    prompt text not null,
    outcome text,
    summary text,
    check_result text,
    check_output text,
    cost_usd real,
    error text,
    started_at text not null,
    finished_at text
  );
  create table decisions (
    id integer primary key,
    task_id integer not null references tasks(id),
    attempt_id integer not null references attempts(id),
    reason text not null,
    question text not null,
    answer text,
    created_at text not null,
    answered_at text
  );
  create index attempts_task on attempts(task_id);
  create index decisions_task on decisions(task_id);
  `,
  // v2: the worker process, so a new runner can wait for a worker its dead predecessor started.
  // Unused once workers ran in terminals; v33 drops it.
  'alter table attempts add column pid integer;',
  // v3: tasks that wait for others, and the model, since a waiting task starts long after `nod add`.
  `
  create table task_deps (
    task_id integer not null references tasks(id),
    after_id integer not null references tasks(id),
    primary key (task_id, after_id)
  );
  alter table tasks add column model text;
  `,
  // v4: triggers, the source items each has seen, and which trigger added a task.
  `
  create table triggers (
    id integer primary key,
    cron text not null,
    brief text not null,
    repo text,
    check_cmd text,
    model text,
    source text,
    last_run_at text,
    last_error text,
    created_at text not null,
    removed_at text
  );
  create table trigger_items (
    trigger_id integer not null references triggers(id),
    key text not null,
    task_id integer references tasks(id),
    seen_at text not null,
    primary key (trigger_id, key)
  );
  alter table tasks add column trigger_id integer references triggers(id);
  `,
  // v5: retrospectives, which are tasks that look back on another task.
  'alter table tasks add column retro_of integer references tasks(id);',
  // v6: the worker's whole last message, since the report line alone drops the answer people read.
  'alter table attempts add column report text;',
  // v7: the issue a task works on.
  'alter table tasks add column issue text;',
  // v8: where a task's result went (a pull request, a posted review), and when gc collected it.
  `
  create table links (
    task_id integer not null references tasks(id),
    url text not null,
    created_at text not null,
    primary key (task_id, url)
  );
  alter table tasks add column collected_at text;
  `,
  // v9: the branch a repo task works on, and a trigger's prefix for its tasks' branches. Repo
  // tasks before this worked on `nod/<id>`.
  `
  alter table tasks add column branch text;
  update tasks set branch = 'nod/' || id where repo is not null;
  alter table triggers add column branch text;
  `,
  // v10: the person's own todos and projects, kept GTD-style (todos.ts). A todo is not a task: it
  // is something to do, by the person or, once delegated, by a task. Statuses are checked in
  // todos.ts, as tasks' are in code: a CHECK constraint in SQLite changes only by rebuilding the
  // table, which the foreign keys pointing at it make hard inside a migration.
  `
  create table projects (
    id integer primary key,
    title text not null,
    outcome text,
    status text not null default 'active',
    created_at text not null,
    status_at text not null
  );
  create table todos (
    id integer primary key,
    title text not null,
    notes text,
    status text not null default 'inbox',
    project_id integer references projects(id),
    context text,
    waiting_on text,
    source text not null,
    source_key text,
    created_at text not null,
    status_at text not null
  );
  create unique index todos_source_key on todos(source, source_key) where source_key is not null;
  create index todos_status on todos(status);
  create table todo_links (
    todo_id integer not null references todos(id),
    url text not null,
    title text,
    created_at text not null,
    primary key (todo_id, url)
  );
  create table todo_changes (
    id integer primary key,
    todo_id integer not null references todos(id),
    actor text not null,
    change text not null,
    at text not null
  );
  create index todo_changes_todo on todo_changes(todo_id);
  create table project_changes (
    id integer primary key,
    project_id integer not null references projects(id),
    actor text not null,
    change text not null,
    at text not null
  );
  create index project_changes_project on project_changes(project_id);
  `,
  // v11: the todo a task was delegated from. On the task, since one todo may be delegated again or
  // to a chain of tasks.
  'alter table tasks add column todo_id integer references todos(id);',
  // v12: a todo's dates, kept as local days and times (days.ts), and how it repeats.
  `
  alter table todos add column due text;
  alter table todos add column scheduled text;
  alter table todos add column start text;
  alter table todos add column repeat text;
  alter table todos add column focus text;
  `,
  // v13: a waiting todo's watch, the command that tells when what it waits on has happened, and
  // what it said when last run. A check is not a change to the todo, so it is kept apart from the
  // todo and its history, one row per todo.
  `
  alter table todos add column watch text;
  create table watch_checks (
    todo_id integer primary key references todos(id),
    watch text not null,
    at text not null,
    code integer not null,
    output text not null
  );
  `,
  // v14: the commit a repo task's branch pointed at when gc removed its worktree, so resume can
  // rebuild the worktree after gc deleted the branch.
  'alter table tasks add column head text;',
  // v15: the task a watched todo goes back to once its watch passes, instead of to the person.
  // v33 drops it.
  'alter table todos add column back_to integer references tasks(id);',
  // v16: retrospectives in a table of their own, apart from the person's todos, with the rule each
  // proposed and what became of it; the task a retrospective runs in points at it, as a delegated
  // task points at its todo. The retrospectives so far move over, each with its latest rule
  // decision: answering one with anything but yes and then resuming the task makes another. Yes is
  // what answer() takes for it, as typed. tasks.retro_of stays, unused: SQLite was thought unable to
  // drop a column with a foreign key, though it can (v32 drops tasks.trigger_id, which has one).
  `
  create table retros (
    id integer primary key,
    of_task_id integer not null unique references tasks(id),
    rule text,
    outcome text,
    created_at text not null,
    ended_at text
  );
  alter table tasks add column retro_id integer references retros(id);
  insert into retros (of_task_id, rule, outcome, created_at, ended_at)
  select t.retro_of, a.summary,
    case
      when lower(trim(d.answer)) in ('y', 'yes') then 'added'
      when d.answer is not null then 'declined'
      when t.status = 'cancelled' then 'dropped'
      when d.id is null and t.status = 'succeeded' then 'none'
    end,
    t.created_at,
    case when d.answer is not null then d.answered_at
      when t.status in ('succeeded', 'cancelled') then t.finished_at end
  from tasks t
  left join decisions d
    on d.id = (select max(id) from decisions where task_id = t.id and reason = 'rule')
  left join attempts a on a.id = d.attempt_id
  where t.id in (select min(id) from tasks where retro_of is not null group by retro_of)
  order by t.id;
  update tasks set retro_id = (select r.id from retros r where r.of_task_id = tasks.retro_of)
  where retro_of is not null;
  `,
  // v17: the rules every worker gets, which <home>/rules.md held until now, with the retrospective
  // each came from and who changed what, as todo_changes has it. The file's lines move over with
  // this migration (importRulesFile).
  `
  create table rules (
    id integer primary key,
    text text not null,
    retro_id integer references retros(id),
    state text not null default 'on',
    created_at text not null,
    changed_at text not null
  );
  create table rule_changes (
    id integer primary key,
    rule_id integer not null references rules(id),
    actor text not null,
    change text not null,
    at text not null
  );
  create index rule_changes_rule on rule_changes(rule_id);
  `,
  // v18: the Claude session that added a task. Tasks before this keep it empty: their history has
  // only the first 8 characters of the id (`claude:<session>`), too few to reopen the session.
  'alter table tasks add column root_session text;',
  // v19: the account (Claude config dir) a worker's Claude Code started with, so nod can tell when
  // the current account is another one.
  'alter table tasks add column account text;',
  // v20: what a person told a worker in the middle of a turn, which goes into that turn and so
  // starts no attempt of its own, kept for the reviewer with what they said in their own turns.
  `
  create table messages (
    id integer primary key,
    task_id integer not null references tasks(id),
    attempt_id integer not null references attempts(id),
    text text not null,
    created_at text not null
  );
  create index messages_task on messages(task_id);
  `,
  // v21: the task whose worker sent a turn's message or one that went into a turn (`NOD: tell`), so
  // a worker's message is told from the person's, and two tasks that keep telling each other stop.
  `
  alter table attempts add column from_task integer references tasks(id);
  alter table messages add column from_task integer references tasks(id);
  `,
  // v22: how far nod may take each repo's tasks once they succeed, who changed that and when, the
  // process landing a repo's tasks now (`lander`), and how far each task's landing has got.
  `
  create table repos (
    path text primary key,
    land text not null default 'off',
    check_cmd text,
    gate_cmd text,
    raised_at text,
    changed_at text not null,
    lander integer
  );
  create table repo_changes (
    id integer primary key,
    repo text not null references repos(path),
    actor text not null,
    change text not null,
    at text not null
  );
  create index repo_changes_repo on repo_changes(repo);
  create table landings (
    task_id integer primary key references tasks(id),
    base text,
    ready text,
    title text,
    body text,
    pushed text,
    pr text,
    handed_at text,
    busy integer,
    stopped text,
    note text,
    merged_at text,
    updated_at text not null
  );
  `,
  // v23: the Claude sessions `nod open` opened for a project, each with the folder it was opened
  // in, where Claude Code keeps its transcript. A project may have several; its latest is the
  // project's session (todos.ts). The projects table stays as it was.
  `
  create table project_sessions (
    id integer primary key,
    session_id text not null unique,
    project_id integer not null references projects(id),
    cwd text not null,
    created_at text not null
  );
  create index project_sessions_project on project_sessions(project_id);
  `,
  // v24: where each project session takes messages (its inbox socket), and what nod has to tell a
  // project's session (inbox.ts): a task's end or a decision, recorded with the change itself, or a
  // person's `nod tell p<n>`. A notice stays unsent until a send to that session's socket went
  // through; one nod has no session to send to is marked sent to none.
  `
  alter table project_sessions add column socket text;
  create table notices (
    id integer primary key,
    task_id integer references tasks(id),
    project_id integer references projects(id),
    decision_id integer references decisions(id),
    attempt_id integer references attempts(id),
    event text not null,
    note text,
    created_at text not null,
    session_id text,
    sent_at text
  );
  create index notices_unsent on notices(id) where sent_at is null;
  `,
  // v25: a retrospective's task as its outcome has it (RETRO_STATUS, as it stands at v25). An older
  // nod could leave one with its outcome waiting on a decision, which gc then never collected. Its
  // open decisions wait on nothing, so they close as nod closes one (dismiss), and the tasks queued
  // after one it cancels are cancelled with it, as setStatus does; this runs first, so it still sees
  // which ones it cancels. No notice goes out: these ended long before.
  `
  with recursive w(id, after) as (
    select d.task_id, d.after_id from task_deps d
      join tasks t on t.id = d.task_id
      join tasks a on a.id = d.after_id
      join retros r on r.id = a.retro_id
    where t.status = 'queued' and a.status != 'cancelled' and r.outcome in ('declined', 'dropped')
    union
    select d.task_id, d.after_id from task_deps d
      join w on d.after_id = w.id
      join tasks t on t.id = d.task_id
    where t.status = 'queued')
  update tasks set status = 'cancelled',
    error = 'task n' || (select min(after) from w where w.id = tasks.id) || ' it waits for was cancelled',
    finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  where id in (select id from w);
  update decisions set answer = '(the retrospective had ended)'
  where answer is null and task_id in (
    select t.id from tasks t join retros r on r.id = t.retro_id where r.outcome is not null);
  update tasks set status = 'succeeded', error = null,
    finished_at = coalesce((select ended_at from retros where id = tasks.retro_id), finished_at, created_at)
  where status != 'succeeded'
    and retro_id in (select id from retros where outcome in ('added', 'none', 'todo'));
  update tasks set status = 'cancelled', error = null,
    finished_at = coalesce((select ended_at from retros where id = tasks.retro_id), finished_at, created_at)
  where status != 'cancelled'
    and retro_id in (select id from retros where outcome in ('declined', 'dropped'));
  `,
  // v26: the head of its branch a landing's pull request text was written on (land.ts). A text
  // from before has none, so it is asked again before its pull request opens; but one nod pushed
  // with (its pull request then failed to open) has that push's head. The gate passed it there, and
  // a text asked again on the same head would open the pull request with no push, so no gate.
  `
  alter table landings add column text_head text;
  update landings set text_head = pushed
  where title is not null and pushed is not null and pr is null;
  `,
  // v27: the end of a todo's task that nod last moved it by, leaving it open on the task's work
  // (followTasks in todos.ts).
  'alter table todos add column followed text;',
  // v28: what a worker told a task that had not started. Not in messages: a message goes into a
  // turn, and such a task has none to name.
  `
  create table pending_tells (
    id integer primary key,
    task_id integer not null references tasks(id),
    from_task integer not null references tasks(id),
    text text not null,
    created_at text not null,
    lost_at text
  );
  create index pending_tells_task on pending_tells(task_id);
  `,
  // v29: the sessions nod open opened, each with a role and a name, in a table of their own, as an
  // orchestrator or relay session has no project. A project session's name is its project's title
  // until nod open writes it again. Ids stay, as a project's latest session is its highest id. A
  // notice's session is that row now, not the Claude session ID. nod deletes no session, so only a
  // ledger edited by hand has a notice sent to one no row names: it stays sent, with no session, and
  // unmatched_notice_sessions keeps the ID it held, as no role can be told for a row in sessions
  // (v33 drops it).
  `
  create table sessions (
    id integer primary key,
    session_key text not null unique,
    role text not null check (role in ('project', 'orchestrator', 'relay')),
    name text not null,
    cwd text not null,
    socket text,
    created_at text not null
  );
  insert into sessions (id, session_key, role, name, cwd, socket, created_at)
    select s.id, s.session_id, 'project', p.title, s.cwd, s.socket, s.created_at
    from project_sessions s join projects p on p.id = s.project_id;
  alter table project_sessions rename to project_sessions_v28;
  create table project_sessions (
    session_id integer primary key references sessions(id),
    project_id integer not null references projects(id)
  );
  insert into project_sessions (session_id, project_id)
    select id, project_id from project_sessions_v28;
  drop table project_sessions_v28;
  create index project_sessions_project on project_sessions(project_id);
  create table unmatched_notice_sessions (
    notice_id integer primary key references notices(id),
    session_key text not null
  );
  insert into unmatched_notice_sessions (notice_id, session_key)
    select id, session_id from notices
    where session_id is not null and session_id not in (select session_key from sessions);
  alter table notices rename column session_id to session_key;
  alter table notices add column session_id integer references sessions(id);
  update notices set session_id = (select s.id from sessions s where s.session_key = notices.session_key);
  alter table notices drop column session_key;
  `,
  // v30: what a project is about, so a session with work from outside can tell which project it
  // belongs to. Not its outcome, which says what done looks like.
  `alter table projects add column description text`,
  // v31: the orchestrator in charge of a project, one to a project, so its talk stays with one. Only
  // a project with one has a row, as projects keep no column that may stay empty for it. It holds
  // the session's name, not its row: --new adds a row of that name, and the charge goes on.
  `
  create table project_orchestrators (
    project_id integer primary key references projects(id),
    orchestrator text not null
  );
  `,
  // v32: no triggers. The OS scheduler runs `nod add` at a set time instead, and `nod in --source
  // --key` takes each item of a list once. saveTriggers keeps what a ledger held of them first.
  `
  alter table tasks drop column trigger_id;
  drop table trigger_items;
  drop table triggers;
  `,
  // v33: what nothing used. Attempts lose their cost, which interactive workers never report, and
  // the worker's process, which nothing wrote since workers run in terminals; the IDs v29 kept of
  // notices sent to a session no row names go, as only a ledger edited by hand had any. Todos lose
  // their context and the task to go back to once a watch passes, each value first recorded in the
  // todo's history as nod's change to none, so `nod todo <todo>` still shows it; and the reference
  // status, whose todos go to someday, recorded the same way. A worker's `NOD: failed` asks the
  // person as a question does, so its turns and decisions read as a question's (hadTrouble in
  // rules.ts reads that line in the report itself).
  `
  insert into todo_changes (todo_id, actor, change, at)
    select id, 'nod', json_object('context', json_array(context, null)),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    from todos where context is not null order by id;
  insert into todo_changes (todo_id, actor, change, at)
    select id, 'nod', json_object('backTo', json_array(back_to, null)),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    from todos where back_to is not null order by id;
  insert into todo_changes (todo_id, actor, change, at)
    select id, 'nod', json_object('status', json_array('reference', 'someday')),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    from todos where status = 'reference' order by id;
  update todos set status = 'someday', followed = null,
    status_at = (select at from todo_changes c where c.todo_id = todos.id order by c.id desc limit 1)
  where status = 'reference';
  alter table todos drop column context;
  alter table todos drop column back_to;
  alter table attempts drop column cost_usd;
  alter table attempts drop column pid;
  drop table unmatched_notice_sessions;
  update attempts set outcome = 'needs_decision' where outcome = 'failed';
  update decisions set reason = 'question' where reason = 'failed';
  `,
  // v34: who changed a task's check after nod add, and when (nod check), as repo_changes keeps a
  // repo's.
  `
  create table task_changes (
    id integer primary key,
    task_id integer not null references tasks(id),
    actor text not null,
    change text not null,
    at text not null
  );
  create index task_changes_task on task_changes(task_id);
  `,
  // v35: helper sessions, a project's besides its own (nod open --role helper), each with a name and
  // a project_sessions row; the CHECK takes the role only on a new table, which keeps the ids others
  // reference (REBUILDS). task_hands: the helper a task was handed to by its name (nod hand), as
  // project_orchestrators holds one; null hands it to the project's own session. Only a handed task
  // has a row.
  `
  create table sessions_v35 (
    id integer primary key,
    session_key text not null unique,
    role text not null check (role in ('project', 'orchestrator', 'relay', 'helper')),
    name text not null,
    cwd text not null,
    socket text,
    created_at text not null
  );
  insert into sessions_v35 (id, session_key, role, name, cwd, socket, created_at)
    select id, session_key, role, name, cwd, socket, created_at from sessions;
  drop table sessions;
  alter table sessions_v35 rename to sessions;
  create table task_hands (
    task_id integer primary key references tasks(id),
    helper text
  );
  `,
  // v36: what a project's helper is for (--description), by its name as task_hands holds it, so
  // each session of the name has it; the project's own session hands it the work that falls under
  // it. A helper with none has no row.
  `
  create table helper_descriptions (
    project_id integer not null references projects(id),
    name text not null,
    description text not null,
    primary key (project_id, name)
  );
  `,
  // v37: when the tick resumes a task a Claude usage limit stopped (resume_at, null once it has or
  // when it will not), and how many times nod resumed it so; only a task that hit one has a row.
  // waitOldLimits fills it for those stopped so before.
  `
  create table limit_waits (
    task_id integer primary key references tasks(id),
    resume_at text,
    resumed integer not null
  );
  `,
  // v38: the project's helper a person's words are for (nod tell <helper>), by its name as
  // task_hands holds it; null for the project's session and for every other notice.
  `alter table notices add column helper text`,
  // v39: the commands a person lets nod run for a repo's workers, and each run a worker asked for.
  `
  alter table repos add column runs text;
  create table runs (
    id integer primary key,
    task_id integer not null references tasks(id),
    attempt_id integer not null references attempts(id),
    repo text not null,
    asked text not null,
    command text,
    pid integer not null,
    result text,
    output text,
    started_at text not null,
    finished_at text
  );
  create index runs_task on runs(task_id);
  `,
  // v40: where a session nod open opened shows (screens.ts), as its SessionStart hook last found it;
  // null for one opened before, or without the hooks.
  `alter table sessions add column screen text`,
  // v41: where a Claude session nod open did not open, that added work, takes messages, as it said
  // at nod add and at each nod command since, so that work's notices reach it while nobody else
  // hears them (Todos.hearer); null once another session said the socket, or a send found it gone.
  // And the Claude session each notice went to, by its ID, as such a session has no row: what a
  // person answered goes where its decision went (sendNotices).
  `
  create table root_sockets (session_key text primary key, socket text);
  alter table notices add column sent_to text;
  `,
  // v42: the commit a repo task's branch starts at, from nod add --from; null for the others.
  `alter table tasks add column from_commit text`,
  // v43: who answered or closed each decision (nod audit); null for those closed before, unknown.
  `alter table decisions add column answered_by text`,
  // v44: helper sessions of an orchestrator (nod open --role helper --orchestrator), each with a row
  // naming the orchestrator, as project_orchestrators holds one, where a project's helper has its
  // project_sessions row; and what each is for, by its name, as helper_descriptions keeps a
  // project's. A helper with none has no description row. And for a task in no project, the
  // orchestrator whose work it stays (task_hands.orchestrator), by name: nod hand writes it, and so
  // does a helper leaving that orchestrator for the work that was its; null for the rest, whose
  // orchestrator is that of the session that added it (Todos.noProjectWork).
  `
  alter table task_hands add column orchestrator text;
  create table orchestrator_helpers (
    session_id integer primary key references sessions(id),
    orchestrator text not null
  );
  create table orchestrator_helper_descriptions (
    orchestrator text not null,
    name text not null,
    description text not null,
    primary key (orchestrator, name)
  );
  `,
  // v45: the outbox (outbox.ts): what a session wants sent outside, kept until the orchestrator
  // sends it or it is dropped. `recipients`: a JSON array of the messenger's user IDs.
  `
  create table outbox (
    id integer primary key,
    place text not null,
    recipients text not null,
    body text not null,
    requester text not null,
    purpose text not null,
    source text,
    after_id integer references outbox(id),
    session_key text,
    project_id integer references projects(id),
    actor text not null,
    status text not null check (status in ('added', 'sent', 'dropped')),
    sent_url text,
    note text,
    created_at text not null,
    closed_at text,
    closed_by text
  );
  `,
  // v46: the session the person picked to show the board (nod board, /nod-board in mods/nod-board),
  // one row at most: a named session's name, or p<n> for a project's sessions. No row: none picked,
  // and each orchestrator's session shows it.
  `
  create table board_seat (
    id integer primary key check (id = 1),
    seat text not null
  );
  `,
  // v47: the seat that told a person's words (Notice.toldBy); null for the rest.
  `alter table notices add column told_by text`,
  // v48: what nod told of again by itself (nudge.ts), each thing by its kind and id (`ref`: a todo's,
  // a task's or an outbox message's), with the notice that told of it, so it tells of each no more
  // often than nudge.ts allows, nor again while that notice waits for its session.
  `
  create table nudges (
    kind text not null,
    ref integer not null,
    notice_id integer not null references notices(id),
    at text not null
  );
  create index nudges_at on nudges(at);
  `,
  // v49: tasks added as low risk (Task.skipReview), none before, and what each turn's independent
  // review said (Attempt.review).
  `
  alter table tasks add column skip_review integer not null default 0;
  alter table attempts add column review text;
  `,
  // v50: the head a landing's pass last took as reviewed (Landing.reviewedHead); null for those begun
  // before, whose work is reviewed if their last turn did not pass.
  `alter table landings add column reviewed_head text`,
  // v51: the person's yes to merging a pull request at one head (approval.ts), with their words and
  // what Claude asked before them; `message_id`: the message's own in the session's transcript. And
  // when a pull request's were taken back, which counts for one said before and not recorded yet too.
  `
  create table merge_approvals (
    id integer primary key,
    action text not null check (action = 'merge'),
    repo text not null,
    number integer not null,
    head text not null,
    session_key text not null,
    project_id integer references projects(id),
    message_id text not null,
    said_at text not null,
    words text not null,
    question text,
    created_at text not null
  );
  create table merge_revocations (
    id integer primary key,
    repo text not null,
    number integer not null,
    at text not null,
    actor text not null
  );
  `,
]
// The migrations that make again a table others reference, by that table, which SQLite does only
// with foreign keys off, and the pragma does nothing inside a transaction; numbered as user_version
// counts.
const REBUILDS = new Map([[35, 'sessions']])
// The migration that moves <home>/rules.md into the ledger, numbered as user_version counts.
const RULES_FILE_MIGRATION = 17
// The migration that drops the triggers, before which saveTriggers runs.
const TRIGGERS_MIGRATION = 32
// The migration after which waitOldLimits runs.
const LIMIT_WAITS_MIGRATION = 37
// How many times nod resumes a task a usage limit stopped (limitWait), so one whose limit does not
// lift when it says goes back to the person rather than round and round.
// ponytail: counted over the task's life, never reset; per stop in a row if long tasks hit it.
export const MAX_LIMIT_RESUMES = 3
// After the minute a limit names it resets: the line leaves out the seconds.
const RESET_SECONDS_MS = 60_000

// The tables as the migrations leave them, in camelCase; CamelCasePlugin maps names to snake_case.
// The todo tables (v10) are typed in todos.ts.
type Tables = {
  tasks: Omit<Task, 'id' | 'status'> & { id: Generated<number>; status: Generated<TaskStatus> }
  taskDeps: { taskId: number; afterId: number }
  links: { taskId: number; url: string; createdAt: string }
  attempts: Omit<Attempt, 'id'> & { id: Generated<number> }
  decisions: Omit<Decision, 'id'> & { id: Generated<number> }
  messages: Omit<Message, 'id'> & { id: Generated<number> }
  pendingTells: Omit<PendingTell, 'id'> & { id: Generated<number> }
  retros: Omit<Retro, 'id'> & { id: Generated<number> }
  rules: Omit<Rule, 'id'> & { id: Generated<number> }
  ruleChanges: { id: Generated<number>; ruleId: number; actor: string; change: string; at: string }
  repos: Repo & { lander: number | null }
  repoChanges: { id: Generated<number>; repo: string; actor: string; change: string; at: string }
  taskChanges: { id: Generated<number>; taskId: number; actor: string; change: string; at: string }
  limitWaits: { taskId: number; resumeAt: string | null; resumed: number }
  landings: Landing
  runs: Omit<Run, 'id'> & { id: Generated<number> }
  notices: Omit<Notice, 'id'> & { id: Generated<number> }
  nudges: Nudged
}

// Kysely only builds and type-checks the queries; bun:sqlite runs them (runQuery), so the ledger
// stays synchronous and its transactions stay bun:sqlite ones.
export const queryBuilder = <T>(): Kysely<T> =>
  new Kysely<T>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
    plugins: [new CamelCasePlugin()],
  })
const q = queryBuilder<Tables>()

// Task and Attempt leave out a column their table has.
const TASK = [
  'id',
  'brief',
  'repo',
  'branch',
  'fromCommit',
  'checkCmd',
  'skipReview',
  'model',
  'issue',
  'retroId',
  'todoId',
  'rootSession',
  'workspace',
  'collectedAt',
  'head',
  'account',
  'status',
  'error',
  'createdAt',
  'finishedAt',
] as const
const ATTEMPT = [
  'id',
  'taskId',
  'kind',
  'decisionId',
  'sessionId',
  'prompt',
  'outcome',
  'summary',
  'report',
  'checkResult',
  'checkOutput',
  'review',
  'error',
  'startedAt',
  'finishedAt',
  'fromTask',
] as const
const REPO = ['path', 'land', 'checkCmd', 'gateCmd', 'runs', 'raisedAt', 'changedAt'] as const
const EMPTY_LANDING: Omit<Landing, 'taskId' | 'updatedAt'> = {
  base: null,
  ready: null,
  title: null,
  body: null,
  textHead: null,
  pushed: null,
  pr: null,
  handedAt: null,
  reviewedHead: null,
  busy: null,
  stopped: null,
  note: null,
  mergedAt: null,
}
const count = q.fn.countAll<number>().as('n')
const SENT_BACK_DAYS = 14

const WAL_WAIT_MS = 5000
const WAL_RETRY_MS = 20

export const nodHome = (): string => process.env.NOD_HOME ?? join(homedir(), '.nod')

export const now = (): string => new Date().toISOString()

// Every ledger transaction writes, so each begins immediate and waits busy_timeout for the write
// lock. A deferred one that reads first fails at its first write, at once and without the wait,
// when another process holds the lock or committed since that read (WAL). Readers outside a
// transaction never wait on a writer, so only writers queue.
class LedgerDatabase extends Database {
  override transaction<A extends unknown[], T>(fn: (...args: A) => T) {
    const t = super.transaction(fn)
    // bun:sqlite gives each variant the others too, so `.immediate()` and the rest still work.
    return t.immediate as typeof t
  }
}

// SQLite does not wait out every lock of the switch to WAL: with the timeout, 20 processes opening a
// new ledger at once still failed at once in about 1 run in 150 (bun 1.4.4), so this tries again.
function useWal(db: Database): void {
  const deadline = Date.now() + WAL_WAIT_MS
  for (;;) {
    try {
      db.exec('pragma journal_mode = wal')
      return
    } catch (error) {
      if (Date.now() > deadline || (error as { code?: string }).code !== 'SQLITE_BUSY') throw error
      Bun.sleepSync(WAL_RETRY_MS)
    }
  }
}

export class Ledger {
  readonly db: Database

  constructor(home: string = nodHome()) {
    mkdirSync(home, { recursive: true })
    this.db = new LedgerDatabase(join(home, 'nod.db'), { create: true, strict: true })
    // busy_timeout first: switching to WAL takes a lock, and without the timeout a ledger opened
    // by several processes at once fails with `database is locked` (1 in 30 measured).
    this.db.exec('pragma busy_timeout = 5000; pragma foreign_keys = on;')
    useWal(this.db)
    const version = (): number =>
      this.db.query<{ user_version: number }, []>('pragma user_version').get()?.user_version ?? 0
    for (const [i, sql] of MIGRATIONS.entries()) {
      if (i < version()) continue
      const rebuild = REBUILDS.get(i + 1)
      if (rebuild) this.db.exec('pragma foreign_keys = off')
      // Immediate, and the version read again inside: another process opening the ledger may have
      // run this migration while this one waited for the lock.
      try {
        this.db
          .transaction(() => {
            if (i < version()) return
            if (i + 1 === TRIGGERS_MIGRATION) this.saveTriggers(home)
            // One statement at a time: exec of several goes on past one that fails, without throwing
            // (bun 1.3.14), which would leave a migration half run. ponytail: split on `;`, as no
            // statement here has one inside it.
            for (const statement of sql.split(';')) {
              if (statement.trim() !== '') this.db.run(statement)
            }
            // With the keys off nothing checked the rows; one left pointing at no row of the table
            // made again undoes it all. Only those: what a ledger edited by hand left elsewhere
            // does not stop nod opening it, as no migration before stopped on it.
            const lost = rebuild
              ? this.db
                  .query<{ table: string; rowid: number }, [string]>(
                    'select "table", rowid from pragma_foreign_key_check where parent = ?',
                  )
                  .all(rebuild)
              : []
            if (lost.length > 0) {
              const rows = lost.map((r) => `${r.table} ${r.rowid}`).join(', ')
              throw new Error(
                `ledger migration ${i + 1} left rows that point at no row of ${rebuild}: ${rows}`,
              )
            }
            if (i + 1 === RULES_FILE_MIGRATION) this.importRulesFile(home)
            if (i + 1 === LIMIT_WAITS_MIGRATION) this.waitOldLimits()
            this.db.exec(`pragma user_version = ${i + 1}`)
          })
          .immediate()
      } finally {
        if (rebuild) this.db.exec('pragma foreign_keys = on')
      }
    }
  }

  // ── tasks ──

  // `after`: tasks that must succeed before this one starts. In one repo they must form a chain,
  // because a task's worktree starts from the branch of the task it comes after.
  add(t: NewTask): number {
    return this.db.transaction(() => {
      const after = t.after.map((id) => this.get(id))
      const sameRepo = after.filter((a) => t.repo !== null && a.repo === t.repo)
      if (sameRepo.length > 1) {
        const ids = sameRepo.map((a) => `n${a.id}`).join(', ')
        throw new Error(
          `${ids} all work in ${t.repo}; a task can come after only one task in its repo, so chain them`,
        )
      }
      const id = this.insert(
        q
          .insertInto('tasks')
          .values({
            brief: t.brief,
            repo: t.repo,
            branch: t.branch,
            fromCommit: t.fromCommit ?? null,
            checkCmd: t.checkCmd,
            skipReview: t.skipReview ? 1 : 0,
            model: t.model,
            issue: t.issue,
            rootSession: t.rootSession ?? null,
            createdAt: now(),
          })
          .returning('id'),
      )
      for (const a of after) {
        this.run(q.insertInto('taskDeps').values({ taskId: id, afterId: a.id }))
      }
      return id
    })()
  }

  // The tasks this one comes after.
  after(id: number): Task[] {
    return this.run(
      q
        .selectFrom('tasks')
        .select(TASK)
        .where('id', 'in', q.selectFrom('taskDeps').select('afterId').where('taskId', '=', id))
        .orderBy('id'),
    )
  }

  // The queued tasks that come after this one.
  waiting(id: number): number[] {
    return this.run(
      q
        .selectFrom('taskDeps as d')
        .innerJoin('tasks as t', 't.id', 'd.taskId')
        .select('t.id')
        .where('d.afterId', '=', id)
        .where('t.status', '=', 'queued'),
    ).map((t) => t.id)
  }

  // The tasks that come after this one, but those cancelled: its work goes on in them.
  followers(id: number): number[] {
    return this.run(
      q
        .selectFrom('taskDeps as d')
        .innerJoin('tasks as t', 't.id', 'd.taskId')
        .select('t.id')
        .where('d.afterId', '=', id)
        .where('t.status', '!=', 'cancelled'),
    ).map((t) => t.id)
  }

  // The tasks in this one's repo that come after it and have not started, so would start from its
  // branch (baseOf in worker.ts): queued, or failed before they started, which `nod resume` starts
  // again (claimRestart). Not one gc collected, as the person has dealt with it.
  notStartedAfter(id: number): number[] {
    return this.run(
      q
        .selectFrom('taskDeps as d')
        .innerJoin('tasks as t', 't.id', 'd.taskId')
        .innerJoin('tasks as a', 'a.id', 'd.afterId')
        .select('t.id')
        .where('d.afterId', '=', id)
        .whereRef('t.repo', '=', 'a.repo')
        .where('t.workspace', 'is', null)
        .where('t.collectedAt', 'is', null)
        .where('t.status', 'not in', ['succeeded', 'cancelled']),
    ).map((t) => t.id)
  }

  // Marks running the waiting tasks whose earlier tasks have all succeeded, and returns them. One
  // statement, so two workers finishing at once cannot both start the same task.
  claimReady(): number[] {
    return this.run(
      q
        .updateTable('tasks')
        .set({ status: 'running' })
        .where('status', '=', 'queued')
        .where(({ exists, selectFrom }) =>
          exists(
            selectFrom('taskDeps as d').select('d.taskId').whereRef('d.taskId', '=', 'tasks.id'),
          ),
        )
        .where(({ exists, not, selectFrom }) =>
          not(
            exists(
              selectFrom('taskDeps as d')
                .innerJoin('tasks as a', 'a.id', 'd.afterId')
                .select('a.id')
                .whereRef('d.taskId', '=', 'tasks.id')
                .where('a.status', '!=', 'succeeded'),
            ),
          ),
        )
        .returning('id'),
    ).map((r) => r.id)
  }

  get(id: number): Task {
    const task = this.first(q.selectFrom('tasks').select(TASK).where('id', '=', id))
    if (!task) throw new Error(`task n${id} not found`)
    return task
  }

  list(): Task[] {
    return this.run(q.selectFrom('tasks').select(TASK).orderBy('id'))
  }

  // A task cancelled while its folder was made keeps the folder, for gc, and its status.
  setWorkspace(id: number, workspace: string): void {
    this.run(q.updateTable('tasks').set({ workspace }).where('id', '=', id))
  }

  // Not a retrospective that has its outcome (RETRO_STATUS).
  setRunning(id: number, workspace: string): void {
    if (this.retroStatus(id) !== null) return
    this.run(q.updateTable('tasks').set({ status: 'running', workspace }).where('id', '=', id))
  }

  // Marks running again a task that errored before its worker started, with no workspace, once the
  // tasks it comes after have all succeeded, so it can start anew (resume in worker.ts); its failed
  // start keeps the error. `mark` stands in its error while it starts, naming who starts it;
  // `stale`, the mark of a start that was cut off (a resume stopped, a crash), which this one takes
  // over. A head gc recorded meanwhile is another branch's. One statement, so of two resumes at once
  // only one starts it. Returns whether this one did.
  claimRestart(id: number, mark: string, stale: string | null): boolean {
    const claimed = this.first(
      q
        .updateTable('tasks')
        .set({ status: 'running', error: mark, finishedAt: null, collectedAt: null, head: null })
        .where('id', '=', id)
        .where('workspace', 'is', null)
        .where((eb) =>
          stale === null
            ? eb('status', '=', 'error')
            : eb.and([eb('status', '=', 'running'), eb('error', '=', stale)]),
        )
        .where(({ exists, not, selectFrom }) =>
          not(
            exists(
              selectFrom('taskDeps as d')
                .innerJoin('tasks as a', 'a.id', 'd.afterId')
                .select('a.id')
                .where('d.taskId', '=', id)
                .where('a.status', '!=', 'succeeded'),
            ),
          ),
        )
        .returning('id'),
    )
    return claimed !== null
  }

  // Clears the mark claimRestart left, unless something changed it since (the start failed, say).
  unmark(id: number, mark: string): void {
    this.run(
      q.updateTable('tasks').set({ error: null }).where('id', '=', id).where('error', '=', mark),
    )
  }

  succeed(id: number): void {
    this.setStatus(id, 'succeeded', null)
  }

  error(id: number, message: string): void {
    this.setStatus(id, 'error', message)
  }

  // An error that says when a Claude usage limit resets (limitReset) has the tick resume the task
  // once it has (resumeDue in worker.ts), up to MAX_LIMIT_RESUMES times; any other error, or one past
  // them, leaves it to the person, as before. setStatus runs it on each error, in its transaction, so
  // a wait an earlier error set never outlives the latest.
  private waitLimit(id: number, error: string | null, at: Date): void {
    const reset = error === null ? null : limitReset(error, at)
    const had = this.first(q.selectFrom('limitWaits').select('resumed').where('taskId', '=', id))
    if (reset === null && had === null) return
    const resumed = had?.resumed ?? 0
    const resumeAt =
      reset !== null && resumed < MAX_LIMIT_RESUMES
        ? new Date(reset.getTime() + RESET_SECONDS_MS).toISOString()
        : null
    this.run(
      q
        .insertInto('limitWaits')
        .values({ taskId: id, resumeAt, resumed })
        .onConflict((oc) => oc.column('taskId').doUpdateSet({ resumeAt })),
    )
  }

  // Tasks a usage limit stopped before v37 wait as one stopped since, from when they errored, but
  // only until their limit resets: one past it the person may have left for good.
  private waitOldLimits(): void {
    const stopped = this.run(
      q
        .selectFrom('tasks')
        .select(['id', 'error', 'finishedAt'])
        .where('status', '=', 'error')
        .where('collectedAt', 'is', null),
    )
    for (const t of stopped) {
      if (t.finishedAt !== null) this.waitLimit(t.id, t.error, new Date(t.finishedAt))
    }
    this.run(
      q
        .deleteFrom('limitWaits')
        .where((eb) => eb.or([eb('resumeAt', '<=', now()), eb('resumeAt', 'is', null)])),
    )
  }

  // When the tick resumes the task (claimResume), and how many times nod resumed it after a limit;
  // null for a task no limit stopped. No time once nothing is due: it errored otherwise since, it is
  // no longer in error (the person resumed or cancelled it, or nod did), or gc collected it (the
  // person dealt with it).
  limitWait(id: number): { resumeAt: string | null; resumed: number } | null {
    const row = this.first(
      q
        .selectFrom('limitWaits as w')
        .innerJoin('tasks as t', 't.id', 'w.taskId')
        .select(['w.resumeAt', 'w.resumed', 't.status', 't.collectedAt'])
        .where('w.taskId', '=', id),
    )
    if (row === null) return null
    const due = row.status === 'error' && row.collectedAt === null
    return { resumeAt: due ? row.resumeAt : null, resumed: row.resumed }
  }

  // Takes the first task after task `after` due a resume by `now` (limitWait), counted as resumed,
  // in one statement, so of two ticks at once only one resumes it; null when none is due. One at a
  // time, so a tick that stops midway leaves the rest due; past `after`, so a tick resumes a task
  // once, even one that stopped on its limit again as fast.
  claimResume(now: string, after = 0): number | null {
    const claimed = this.first(
      q
        .updateTable('limitWaits')
        .set((eb) => ({ resumeAt: null, resumed: eb('resumed', '+', 1) }))
        .where('taskId', '=', (eb) =>
          eb
            .selectFrom('limitWaits as w')
            .innerJoin('tasks as t', 't.id', 'w.taskId')
            .select('w.taskId')
            .where('w.taskId', '>', after)
            .where('w.resumeAt', '<=', now)
            .where('t.status', '=', 'error')
            .where('t.collectedAt', 'is', null)
            .orderBy('w.taskId')
            .limit(1),
        )
        .returning('taskId'),
    )
    return claimed?.taskId ?? null
  }

  // A gc that finds the branch already gone has no head to record and keeps the one recorded.
  collected(id: number, head: string | null): void {
    const set = head === null ? { collectedAt: now() } : { collectedAt: now(), head }
    this.db.transaction(() => {
      this.run(q.updateTable('tasks').set(set).where('id', '=', id))
      this.dealtWith(id)
    })()
  }

  // collected, but only while the task is as gc read it, in one statement: one told to go on since
  // is not hidden from ls. One collected before keeps when.
  collectedAsRead(task: Task, head: string | null): boolean {
    const at = task.collectedAt ?? now()
    return this.db.transaction((): boolean => {
      const marked = this.run(
        q
          .updateTable('tasks')
          .set(head === null ? { collectedAt: at } : { collectedAt: at, head })
          .where('id', '=', task.id)
          .where('status', '=', task.status)
          .where('finishedAt', 'is', task.finishedAt)
          .where('collectedAt', 'is', task.collectedAt)
          .returning('id'),
      )
      if (marked.length > 0) this.dealtWith(task.id)
      return marked.length > 0
    })()
  }

  // A task gc collected the person has dealt with, so nod no longer resumes it after its usage
  // limit, nor once restore brings it back: a wait it kept would be past by then.
  private dealtWith(id: number): void {
    this.run(q.updateTable('limitWaits').set({ resumeAt: null }).where('taskId', '=', id))
  }

  // resume brought the task back after gc, so ls lists it again.
  uncollected(id: number): void {
    this.run(q.updateTable('tasks').set({ collectedAt: null }).where('id', '=', id))
  }

  setAccount(id: number, account: string): void {
    this.run(q.updateTable('tasks').set({ account }).where('id', '=', id))
  }

  // Records where the task's result went. The same address twice is kept once.
  link(id: number, urls: string[]): void {
    this.db.transaction(() => {
      this.get(id)
      for (const url of urls) {
        this.run(q.insertInto('links').orIgnore().values({ taskId: id, url, createdAt: now() }))
      }
    })()
  }

  links(id: number): string[] {
    return this.run(
      q.selectFrom('links').select('url').where('taskId', '=', id).orderBy('createdAt'),
    ).map((r) => r.url)
  }

  // A retrospective of `of`, and the task it runs in: an empty folder with the same model. Returns
  // the task. It keeps the issue and root session of `of`, so the session that hears of that task's
  // decisions hears of its rule decision too.
  addRetro(of: Task, brief: string): number {
    return this.db.transaction(() => {
      const retroId = this.insert(
        q.insertInto('retros').values({ ofTaskId: of.id, createdAt: now() }).returning('id'),
      )
      const id = this.add({
        brief,
        repo: null,
        branch: null,
        checkCmd: null,
        model: of.model,
        after: [],
        issue: of.issue,
        rootSession: of.rootSession,
      })
      this.run(q.updateTable('tasks').set({ retroId }).where('id', '=', id))
      return id
    })()
  }

  retro(id: number): Retro {
    const retro = this.first(q.selectFrom('retros').selectAll().where('id', '=', id))
    if (!retro) throw new Error(`retrospective r${id} not found`)
    return retro
  }

  // The rule a retrospective reports, before the person decides on it.
  proposeRule(id: number, rule: string): void {
    this.run(q.updateTable('retros').set({ rule }).where('id', '=', id))
  }

  // Its task goes to the status the outcome has (RETRO_STATUS), in the same transaction.
  endRetro(id: number, outcome: RetroOutcome): void {
    this.db.transaction(() => {
      this.run(q.updateTable('retros').set({ outcome, endedAt: now() }).where('id', '=', id))
      const task = this.first(q.selectFrom('tasks').select('id').where('retroId', '=', id))
      if (task !== null) this.setStatus(task.id, RETRO_STATUS[outcome], null)
    })()
  }

  // The status of a retrospective's task once it has its outcome; null before, and for other tasks.
  private retroStatus(taskId: number): TaskStatus | null {
    const row = this.first(
      q
        .selectFrom('tasks as t')
        .innerJoin('retros as r', 'r.id', 't.retroId')
        .select('r.outcome')
        .where('t.id', '=', taskId),
    )
    return row === null || row.outcome === null ? null : RETRO_STATUS[row.outcome]
  }

  // A task that does one of the person's todos (todos.ts delegate).
  addTodoTask(t: NewTask, todoId: number): number {
    return this.db.transaction(() => {
      const id = this.add(t)
      this.run(q.updateTable('tasks').set({ todoId }).where('id', '=', id))
      return id
    })()
  }

  // The tasks doing a todo, oldest first.
  tasksOf(todoId: number): Task[] {
    return this.run(q.selectFrom('tasks').select(TASK).where('todoId', '=', todoId).orderBy('id'))
  }

  // The task, the retrospective with the task it runs in, and the decision numbered n; null where
  // there is none (`nod search`).
  numbered(n: number): {
    task: Task | null
    retro: { retro: Retro; task: Task } | null
    decision: Decision | null
  } {
    const retro = this.first(q.selectFrom('retros').selectAll().where('id', '=', n))
    const retroTask = this.first(q.selectFrom('tasks').select(TASK).where('retroId', '=', n))
    return {
      task: this.first(q.selectFrom('tasks').select(TASK).where('id', '=', n)),
      retro: retro === null || retroTask === null ? null : { retro, task: retroTask },
      decision: this.first(q.selectFrom('decisions').selectAll().where('id', '=', n)),
    }
  }

  // The retrospective of a task, if one was started.
  retroFor(taskId: number): Retro | null {
    return this.first(q.selectFrom('retros').selectAll().where('ofTaskId', '=', taskId))
  }

  // ── rules ──

  // `retroId`: the retrospective that proposed it; null for one the person wrote.
  addRule(text: string, retroId: number | null, actor: string): Rule {
    ruleText(text)
    return this.db.transaction(() => {
      const at = now()
      const id = this.insert(
        q
          .insertInto('rules')
          .values({ text, retroId, state: 'on', createdAt: at, changedAt: at })
          .returning('id'),
      )
      const from: Changed = retroId === null ? {} : { retroId: [null, retroId] }
      this.recordRule(id, actor, { text: [null, text], ...from, state: [null, 'on'] }, at)
      return this.rule(id)
    })()
  }

  rule(id: number): Rule {
    const rule = this.first(q.selectFrom('rules').selectAll().where('id', '=', id))
    if (!rule) throw new Error(`rule ${id} not found`)
    return rule
  }

  rules(): Rule[] {
    return this.run(q.selectFrom('rules').selectAll().orderBy('id'))
  }

  // Turns a rule on or off and records who did; the state it is in already is not a change. Its
  // words never change: a new wording is a rule of its own (addRule), the old one turned off.
  setRule(id: number, state: RuleState, actor: string): Rule {
    return this.db.transaction(() => {
      const before = this.rule(id)
      if (before.state === state) return before
      const at = now()
      this.run(q.updateTable('rules').set({ state, changedAt: at }).where('id', '=', id))
      this.recordRule(id, actor, { state: [before.state, state] }, at)
      return this.rule(id)
    })()
  }

  private recordRule(id: number, actor: string, change: Changed, at: string): void {
    const row = { ruleId: id, actor, change: JSON.stringify(change), at }
    this.run(q.insertInto('ruleChanges').values(row))
  }

  // ── repos ──

  // Null for a repo nobody set, which nod does not land.
  repo(path: string): Repo | null {
    return this.first(q.selectFrom('repos').select(REPO).where('path', '=', path))
  }

  repos(): Repo[] {
    return this.run(q.selectFrom('repos').select(REPO).orderBy('path'))
  }

  // Changes what the edit names and records who changed what, as setRule does; a field set to the
  // value it has is not a change. Going up from off marks when, so only the tasks added from then on
  // land without being named.
  setRepo(path: string, edit: RepoEdit, actor: string): Repo {
    return this.db.transaction(() => {
      const at = now()
      const before = this.repo(path)
      if (before === null) {
        this.run(q.insertInto('repos').values({ path, land: 'off', changedAt: at }))
      }
      const was: Repo = before ?? {
        path,
        land: 'off',
        checkCmd: null,
        gateCmd: null,
        runs: null,
        raisedAt: null,
        changedAt: at,
      }
      const change = Object.fromEntries(
        (['land', 'checkCmd', 'gateCmd', 'runs'] as const)
          .filter((k) => edit[k] !== undefined && edit[k] !== was[k])
          .map((k): [string, Changed[string]] => [k, [was[k], edit[k]]]),
      )
      if (Object.keys(change).length === 0) return was
      const raised = was.land === 'off' && edit.land !== undefined && edit.land !== 'off'
      this.run(
        q
          .updateTable('repos')
          .set({ ...edit, changedAt: at, ...(raised ? { raisedAt: at } : {}) })
          .where('path', '=', path),
      )
      const row = { repo: path, actor, change: JSON.stringify(change), at }
      this.run(q.insertInto('repoChanges').values(row))
      return this.repo(path) ?? was
    })()
  }

  repoChanges(path: string): Change[] {
    return this.run(
      q
        .selectFrom('repoChanges')
        .select(['actor', 'change', 'at'])
        .where('repo', '=', path)
        .orderBy('id'),
    ).map((c) => ({ ...c, change: JSON.parse(c.change) as Changed }))
  }

  // Sets a task's acceptance check after nod add and records who did, as setRepo does; the check it
  // has already is not a change. Each stop reads the task again (settle), as each landing does, so a
  // check running now goes on with the old one, and the next uses this. A head its landing checked
  // with the old one (`ready`) is checked again, unless the repo's own check is what lands it.
  setCheck(id: number, checkCmd: string | null, actor: string): Task {
    return this.db.transaction(() => {
      const before = this.get(id)
      if (before.checkCmd === checkCmd) return before
      this.run(q.updateTable('tasks').set({ checkCmd }).where('id', '=', id))
      const change = JSON.stringify({ checkCmd: [before.checkCmd, checkCmd] })
      this.run(q.insertInto('taskChanges').values({ taskId: id, actor, change, at: now() }))
      const repoCheck = before.repo === null ? null : this.repo(before.repo)?.checkCmd
      if (repoCheck == null && this.landing(id) !== null) this.setLanding(id, { ready: null })
      return this.get(id)
    })()
  }

  taskChanges(id: number): Change[] {
    return this.run(
      q
        .selectFrom('taskChanges')
        .select(['actor', 'change', 'at'])
        .where('taskId', '=', id)
        .orderBy('id'),
    ).map((c) => ({ ...c, change: JSON.parse(c.change) as Changed }))
  }

  // Takes the repo for the process `pid` to land its tasks, unless a live one has it: two ticks at
  // once would rebase and push the same branches. One that died (a killed tick) leaves it to take.
  // ponytail: a pid the OS gave out again reads as alive until that process ends.
  // Immediate: two Stop hooks' landings (landSoon) start at once, and a read that then writes after
  // the other's write would fail at once (SQLITE_BUSY) rather than wait its turn.
  claimRepo(path: string, pid: number, alive: (pid: number) => boolean): boolean {
    return this.db
      .transaction(() => {
        const row = this.first(q.selectFrom('repos').select('lander').where('path', '=', path))
        if (row === null) return false
        if (row.lander !== null && row.lander !== pid && alive(row.lander)) return false
        this.run(q.updateTable('repos').set({ lander: pid }).where('path', '=', path))
        return true
      })
      .immediate()
  }

  releaseRepo(path: string, pid: number): void {
    this.run(
      q
        .updateTable('repos')
        .set({ lander: null })
        .where('path', '=', path)
        .where('lander', '=', pid),
    )
  }

  // ── runs (runs.ts) ──

  // Records a run as it starts. One that runs a command takes the repo's turn: null while a live
  // process runs another there. One that died with its Stop hook leaves it to take, and so does any
  // older than `since`, past what a hook gets: its pid may be another process's by now.
  startRun(
    run: Omit<Run, 'id' | 'result' | 'output' | 'startedAt' | 'finishedAt'>,
    since: string,
    alive: (pid: number) => boolean,
  ): number | null {
    return this.db.transaction(() => {
      const going = this.run(
        q
          .selectFrom('runs')
          .select('pid')
          .where('repo', '=', run.repo)
          .where('command', 'is not', null)
          .where('finishedAt', 'is', null)
          .where('startedAt', '>', since),
      )
      if (run.command !== null && going.some((r) => alive(r.pid))) return null
      return this.insert(
        q
          .insertInto('runs')
          .values({ ...run, startedAt: now() })
          .returning('id'),
      )
    })()
  }

  endRun(id: number, result: string, output: string): void {
    this.run(q.updateTable('runs').set({ result, output, finishedAt: now() }).where('id', '=', id))
  }

  runs(taskId: number): Run[] {
    return this.run(q.selectFrom('runs').selectAll().where('taskId', '=', taskId).orderBy('id'))
  }

  // ── landings ──

  landing(taskId: number): Landing | null {
    return this.first(q.selectFrom('landings').selectAll().where('taskId', '=', taskId))
  }

  setLanding(taskId: number, edit: LandingEdit): Landing {
    const updatedAt = now()
    this.run(
      q
        .insertInto('landings')
        .values({ ...EMPTY_LANDING, ...edit, taskId, updatedAt })
        .onConflict((oc) => oc.column('taskId').doUpdateSet({ ...edit, updatedAt })),
    )
    const landing = this.landing(taskId)
    if (landing === null) throw new Error(`task n${taskId} has no landing`)
    return landing
  }

  // Moves each line of <home>/rules.md, where approved rules were kept before v17, into the rules
  // table without its leading `- `, tied to the added retrospective that proposed the same words.
  // The file is renamed, not deleted, so it plainly no longer counts. Run inside the migration's
  // transaction, so a failed rename leaves the ledger as it was.
  private importRulesFile(home: string): void {
    const path = join(home, 'rules.md')
    if (!existsSync(path)) return
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const text = line.replace(/^- /, '').trim()
      if (text === '') continue
      const retro = this.first(
        q
          .selectFrom('retros')
          .select('id')
          .where('outcome', '=', 'added')
          .where('rule', '=', text)
          .orderBy('id'),
      )
      // Recorded as nod's: who wrote the line the file does not say, and nod moved it.
      this.addRule(text, retro?.id ?? null, 'nod')
    }
    renameSync(path, `${path}.imported`)
  }

  // Keeps what the ledger held of triggers before v32 drops them: every row of theirs, their source
  // items and the tasks they added go to <home>/triggers.json, and the triggers not removed, which
  // ran until now, go into the person's inbox as one todo, so a schedule does not stop unseen. Run
  // inside the migration's transaction, so a failed write leaves the ledger as it was.
  private saveTriggers(home: string): void {
    const rows = (sql: string): Record<string, string | number | null>[] =>
      this.db.query<Record<string, string | number | null>, []>(sql).all()
    const triggers = rows('select * from triggers order by id')
    if (triggers.length === 0) return
    const path = join(home, 'triggers.json')
    const saved = {
      triggers,
      items: rows('select * from trigger_items order by trigger_id, seen_at'),
      tasks: rows('select id, trigger_id from tasks where trigger_id is not null order by id'),
    }
    // Readable by the person alone: a source command may hold a token.
    try {
      writeFileSync(path, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 })
      chmodSync(path, 0o600)
    } catch (error) {
      throw new Error(
        `v32 keeps the triggers in ${path} before it drops them, and could not: ${error}`,
      )
    }
    const running = triggers.filter((t) => t.removed_at === null)
    if (running.length === 0) return
    const field = (name: string, v: unknown): string[] => (v === null ? [] : [`  ${name}: ${v}`])
    const notes = [
      'nod no longer runs triggers. These ran until now:',
      ...running.flatMap((t) => [
        `c${t.id} \`${t.cron}\`: ${t.brief}`,
        ...field('source', t.source),
        ...field('repo', t.repo),
        ...field('branch prefix', t.branch),
        ...field('check', t.check_cmd),
        ...field('model', t.model),
      ]),
      'Instead: at a set time, run nod add from cron or launchd; to take each item a command' +
        ' lists once, nod in --source <name> --key <key>.',
      `Every trigger row, the items their sources listed and the tasks they added: ${path}`,
    ].join('\n')
    const title = `Move ${running.length} trigger(s) to cron or launchd: nod no longer runs them`
    const at = now()
    const todo = this.db
      .query<{ id: number }, [string, string, string, string]>(
        "insert into todos (title, notes, status, source, created_at, status_at) values (?, ?, 'inbox', 'nod', ?, ?) returning id",
      )
      .get(title, notes, at, at)
    if (todo === null) throw new Error('insert returned no id')
    // As Todos.capture records a todo it puts in the inbox.
    const change = {
      title: [null, title],
      notes: [null, notes],
      status: [null, 'inbox'],
      source: [null, 'nod'],
    }
    this.db.run('insert into todo_changes (todo_id, actor, change, at) values (?, ?, ?, ?)', [
      todo.id,
      'nod',
      JSON.stringify(change),
      at,
    ])
  }

  // ── attempts ──

  startAttempt(a: {
    taskId: number
    kind: AttemptKind
    decisionId: number | null
    sessionId: string
    prompt: string
    fromTask?: number | null
  }): number {
    return this.insert(
      q
        .insertInto('attempts')
        .values({ ...a, startedAt: now() })
        .returning('id'),
    )
  }

  endAttempt(id: number, r: { outcome: Outcome; summary: string; report: string | null }): void {
    this.run(
      q
        .updateTable('attempts')
        .set({ ...r, finishedAt: now() })
        .where('id', '=', id),
    )
  }

  failAttempt(id: number, error: string): void {
    this.run(
      q
        .updateTable('attempts')
        .set({ outcome: 'error', error, finishedAt: now() })
        .where('id', '=', id),
    )
  }

  // Fails an attempt only while it is open, in one statement, so of two processes that find it open
  // at once one gets it. Returns whether this one did.
  failOpenAttempt(id: number, error: string): boolean {
    const failed = this.first(
      q
        .updateTable('attempts')
        .set({ outcome: 'error', error, finishedAt: now() })
        .where('id', '=', id)
        .where('finishedAt', 'is', null)
        .returning('id'),
    )
    return failed !== null
  }

  // Ends a turn that waited on background work as `outcome`, only while it still waits and no turn
  // has started since, in one statement: of two ticks at once one gets it, and a turn that came
  // (the work finished) keeps the task going. `past`: later attempts that count as no turn (a
  // person's that ended without a Stop, noTurn in turns.ts). Returns whether this one did.
  endWait(id: number, outcome: Outcome, past: number[] = []): boolean {
    const ended = this.first(
      q
        .updateTable('attempts')
        .set({ outcome })
        .where('id', '=', id)
        .where('outcome', '=', 'waiting')
        .where(({ exists, not, selectFrom }) =>
          not(
            exists(
              selectFrom('attempts as later')
                .select('later.id')
                .whereRef('later.taskId', '=', 'attempts.taskId')
                .whereRef('later.id', '>', 'attempts.id')
                .where('later.id', 'not in', [...past, -1]),
            ),
          ),
        )
        .returning('id'),
    )
    return ended !== null
  }

  addMessage(
    taskId: number,
    attemptId: number,
    text: string,
    fromTask: number | null = null,
  ): void {
    this.run(
      q.insertInto('messages').values({ taskId, attemptId, text, createdAt: now(), fromTask }),
    )
  }

  // Words a person typed that Claude Code never took in, out of the ledger (forgetHeldBack in
  // turns.ts): a message that went into a turn, or what started one.
  forgetMessage(id: number): void {
    this.run(q.deleteFrom('messages').where('id', '=', id))
  }

  // The task's open turn goes on in session `to`, which Claude Code made of the session `from` it was
  // in (taskOf in hooks.ts); a turn in another session, or none open, stays as it is.
  moveSession(taskId: number, from: string, to: string): void {
    this.run(
      q
        .updateTable('attempts')
        .set({ sessionId: to })
        .where('taskId', '=', taskId)
        .where('sessionId', '=', from)
        .where('finishedAt', 'is', null),
    )
  }

  setPrompt(attemptId: number, prompt: string): void {
    this.run(q.updateTable('attempts').set({ prompt }).where('id', '=', attemptId))
  }

  keepTell(taskId: number, fromTask: number, text: string): void {
    this.run(
      q
        .insertInto('pendingTells')
        .values({ taskId, fromTask, text, createdAt: now(), lostAt: null }),
    )
  }

  pendingTells(taskId: number): PendingTell[] {
    return this.run(
      q.selectFrom('pendingTells').selectAll().where('taskId', '=', taskId).orderBy('id'),
    )
  }

  // A kept tell goes into the turn `attemptId`, as `text`: from here on it is a message of that turn.
  takeTell(tell: PendingTell, attemptId: number, text: string): void {
    this.run(q.deleteFrom('pendingTells').where('id', '=', tell.id))
    this.addMessage(tell.taskId, attemptId, text, tell.fromTask)
  }

  // Marks lost the tells kept for tasks that ended without starting: cancelled, or failed before
  // they started and collected, which takes them off the person's list. Returns them. One
  // statement, so of two that find them at once only one has the person hear them.
  loseTells(): PendingTell[] {
    const ended = q
      .selectFrom('tasks')
      .select('id')
      .where((eb) =>
        eb.or([
          eb('status', '=', 'cancelled'),
          eb.and([eb('workspace', 'is', null), eb('collectedAt', 'is not', null)]),
        ]),
      )
    return this.run(
      q
        .updateTable('pendingTells')
        .set({ lostAt: now() })
        .where('lostAt', 'is', null)
        .where('taskId', 'in', ended)
        .returningAll(),
    )
  }

  // How many messages the workers of tasks `a` and `b` sent each other (`NOD: tell`), both ways:
  // the turns they started, those that went into a turn, and those kept for a task yet to start.
  tellsBetween(a: number, b: number): number {
    const pair = [a, b]
    const turns = this.first(
      q
        .selectFrom('attempts')
        .select(count)
        .where('taskId', 'in', pair)
        .where('fromTask', 'in', pair)
        .whereRef('taskId', '!=', 'fromTask'),
    )
    const within = this.first(
      q
        .selectFrom('messages')
        .select(count)
        .where('taskId', 'in', pair)
        .where('fromTask', 'in', pair)
        .whereRef('taskId', '!=', 'fromTask'),
    )
    const kept = this.first(
      q
        .selectFrom('pendingTells')
        .select(count)
        .where('taskId', 'in', pair)
        .where('fromTask', 'in', pair)
        .whereRef('taskId', '!=', 'fromTask'),
    )
    return (turns?.n ?? 0) + (within?.n ?? 0) + (kept?.n ?? 0)
  }

  messages(taskId: number): Message[] {
    return this.run(q.selectFrom('messages').selectAll().where('taskId', '=', taskId).orderBy('id'))
  }

  // Messages whose turn ended before its worker took them in start the next turn, `attemptId`
  // (carryUnheard in worker.ts): the first is that turn's prompt, so no longer a message, and the
  // rest go into it.
  carryMessages(ids: number[], attemptId: number): void {
    const [first, ...rest] = ids
    if (first === undefined) return
    this.run(q.deleteFrom('messages').where('id', '=', first))
    this.moveMessages(rest, attemptId)
  }

  // Messages that wait for the end of turn `attemptId`, whose carryUnheard picks them up.
  moveMessages(ids: number[], attemptId: number): void {
    if (ids.length === 0) return
    this.run(q.updateTable('messages').set({ attemptId }).where('id', 'in', ids))
  }

  // Records the check of a turn as failed with `output`, the mark of a check cut off, only while it
  // has no such mark, in one statement: of two that find it cut off at once (ticks, say), one goes
  // on from it. Returns whether this one did.
  cutCheck(id: number, output: string): boolean {
    const cut = this.first(
      q
        .updateTable('attempts')
        .set({ checkResult: 'failed', checkOutput: output })
        .where('id', '=', id)
        .where('checkOutput', 'is not', output)
        .returning('id'),
    )
    return cut !== null
  }

  recordCheck(id: number, passed: boolean, output: string, review: string | null): void {
    this.run(
      q
        .updateTable('attempts')
        .set({ checkResult: passed ? 'passed' : 'failed', checkOutput: output, review })
        .where('id', '=', id),
    )
  }

  attempts(taskId: number): Attempt[] {
    return this.run(
      q.selectFrom('attempts').select(ATTEMPT).where('taskId', '=', taskId).orderBy('id'),
    )
  }

  attempt(id: number): Attempt {
    const a = this.first(q.selectFrom('attempts').select(ATTEMPT).where('id', '=', id))
    if (!a) throw new Error(`attempt ${id} not found`)
    return a
  }

  openAttempt(taskId: number): Attempt | null {
    return this.attempts(taskId).find((a) => a.finishedAt === null) ?? null
  }

  lastAttempt(taskId: number): Attempt | null {
    return this.attempts(taskId).at(-1) ?? null
  }

  // The task a worker session belongs to; null for a session nod did not start.
  taskOfSession(sessionId: string): number | null {
    const row = this.first(
      q
        .selectFrom('attempts')
        .select('taskId')
        .where('sessionId', '=', sessionId)
        .orderBy('id', 'desc')
        .limit(1),
    )
    return row === null ? null : row.taskId
  }

  // ── decisions ──

  ask(taskId: number, attemptId: number, reason: DecisionReason, question: string): number {
    return this.db.transaction(() => {
      this.setStatus(taskId, 'needs_decision', null)
      const decisionId = this.insert(
        q
          .insertInto('decisions')
          .values({ taskId, attemptId, reason, question, createdAt: now() })
          .returning('id'),
      )
      this.addNotice({ taskId, decisionId, attemptId, event: 'decision' })
      return decisionId
    })()
  }

  // `by`, here and below: who answers or closes it (Decision's answeredBy).
  answer(decisionId: number, answer: string, by: string): void {
    this.close(decisionId, answer, 'running', now(), by)
  }

  // The human ends the task instead of answering, so nothing counts it a success.
  drop(decisionId: number, by: string): void {
    this.close(decisionId, '(dropped)', 'cancelled', now(), by)
  }

  // The person ends the task with no decision to drop (nod cancel); `why`, who did and why, is its
  // error, as the tasks cancelled with it have theirs.
  cancel(id: number, why: string): void {
    this.setStatus(id, 'cancelled', why)
  }

  // The person answers or drops a decision on landing the task (land.ts), which leaves it `status`:
  // succeeded, since its work stands either way.
  closeAnswered(decisionId: number, answer: string, status: TaskStatus, by: string): void {
    this.close(decisionId, answer, status, now(), by)
  }

  // Closes a decision no turn waits on: one nod closes as its worker goes on without it, or one a
  // person answers or drops on a task that ended. No answer reaches a turn, so it has no answeredAt
  // and the wait for answers (stats) leaves it out; the task stays as it is.
  dismiss(decisionId: number, answer: string, by: string): void {
    this.close(decisionId, answer, null, null, by)
  }

  private close(
    decisionId: number,
    answer: string,
    next: TaskStatus | null,
    answeredAt: string | null,
    answeredBy: string,
  ): void {
    this.db.transaction(() => {
      const decision = this.decision(decisionId)
      if (decision.answer !== null) throw new Error(`decision d${decisionId} is already answered`)
      this.run(
        q
          .updateTable('decisions')
          .set({ answer, answeredAt, answeredBy })
          .where('id', '=', decisionId),
      )
      if (next !== null) this.setStatus(decision.taskId, next, null)
    })()
  }

  decision(id: number): Decision {
    const d = this.first(q.selectFrom('decisions').selectAll().where('id', '=', id))
    if (!d) throw new Error(`decision d${id} not found`)
    return d
  }

  decisions(taskId: number): Decision[] {
    return this.run(
      q.selectFrom('decisions').selectAll().where('taskId', '=', taskId).orderBy('id'),
    )
  }

  openDecisions(): Decision[] {
    return this.run(q.selectFrom('decisions').selectAll().where('answer', 'is', null).orderBy('id'))
  }

  // The decisions open now or answered since `since`, which nod audit picks from (audit.ts).
  decisionsSince(since: string): Decision[] {
    return this.run(
      q
        .selectFrom('decisions')
        .selectAll()
        .where((eb) => eb.or([eb('answer', 'is', null), eb('answeredAt', '>=', since)]))
        .orderBy('id'),
    )
  }

  // Every turn's report of the tasks a turn of which ended since `since`, which nod audit reads
  // what workers decided themselves from (audit.ts): those before tell what one only says again.
  reportsSince(since: string): Pick<Attempt, 'id' | 'taskId' | 'finishedAt' | 'report'>[] {
    return this.run(
      q
        .selectFrom('attempts')
        .select(['id', 'taskId', 'finishedAt', 'report'])
        .where('report', 'is not', null)
        .where(
          'taskId',
          'in',
          q.selectFrom('attempts').select('taskId').where('finishedAt', '>=', since),
        )
        .orderBy('id'),
    )
  }

  // The trust decisions a person answered or dropped, the latest answer first, with their task's repo
  // (trustedBy in worker.ts). Those nod closed itself have no answeredAt (dismiss).
  trustAnswers(): (Decision & { repo: string })[] {
    return this.run(
      q
        .selectFrom('decisions as d')
        .innerJoin('tasks as t', 't.id', 'd.taskId')
        .selectAll('d')
        .select('t.repo')
        .where('d.reason', '=', 'trust')
        .where('d.answeredAt', 'is not', null)
        .where('t.repo', 'is not', null)
        .orderBy('d.answeredAt', 'desc')
        .orderBy('d.id', 'desc')
        .$narrowType<{ repo: string }>(),
    )
  }

  // ── notices (inbox.ts) ──

  // A person's words for a project's session or helper, or, from setStatus and ask, a task's end or
  // decision.
  addNotice(
    n: Partial<Omit<Notice, 'id' | 'createdAt' | 'sessionId' | 'sentTo' | 'sentAt'>> & {
      event: NoticeEvent
    },
  ): number {
    return this.insert(
      q
        .insertInto('notices')
        .values({ ...n, createdAt: now() })
        .returning('id'),
    )
  }

  notice(id: number): Notice {
    const n = this.first(q.selectFrom('notices').selectAll().where('id', '=', id))
    if (!n) throw new Error(`notice ${id} not found`)
    return n
  }

  unsentNotices(): Notice[] {
    return this.run(q.selectFrom('notices').selectAll().where('sentAt', 'is', null).orderBy('id'))
  }

  // The words a seat told (nod tell, Notice.toldBy) since `since` (an ISO time), sent or not.
  tellsSince(since: string): Notice[] {
    return this.run(
      q
        .selectFrom('notices')
        .selectAll()
        .where('event', '=', 'tell')
        .where('toldBy', 'is not', null)
        .where('createdAt', '>=', since)
        .orderBy('id'),
    )
  }

  // Something on a task's pull request (pr-events.ts) as one line, and below it, a line each, the keys
  // of what it tells of, which are how nod knows what it has told (prKeys). Only of the keys not known
  // yet, as read in the same transaction: another tick may have told the rest meanwhile. `line` makes
  // the line of those, by their places in `keys`; null only keeps the keys, with nothing to tell, again
  // if need be, as the last of a key says how things stand.
  addPrNotice(taskId: number, keys: string[], line: ((fresh: number[]) => string) | null): void {
    this.db.transaction(() => {
      // One line each, whatever a key or the line was made of.
      const one = (s: string): string => s.replace(/[\r\n]/g, ' ')
      const known = this.prKeys()
      const fresh = keys.flatMap((k, i) => (line === null || !known.has(one(k)) ? [i] : []))
      if (fresh.length === 0) return
      const note = [one(line?.(fresh) ?? ''), ...fresh.map((i) => one(keys[i] ?? ''))].join('\n')
      const id = this.addNotice({ taskId, event: 'pr', note })
      if (line === null) this.claimNotices([id], null)
    })()
  }

  // Each key, with the notice that last held it, in the order they were last held. ponytail: reads
  // every such notice there ever was; keep to the open pull requests' if it grows.
  prKeys(): Map<string, number> {
    const notes = this.run(
      q.selectFrom('notices').select(['id', 'note']).where('event', '=', 'pr').orderBy('id'),
    )
    const keys = new Map<string, number>()
    for (const n of notes) {
      for (const key of (n.note ?? '').split('\n').slice(1)) {
        keys.delete(key)
        keys.set(key, n.id)
      }
    }
    return keys
  }

  // What nod allowed a task's worker itself (Notice), oldest first; and the calls it sent back.
  allowed(taskId: number): Notice[] {
    return this.noticesOf(taskId, 'allowed')
  }

  sentBack(taskId: number): Notice[] {
    return this.noticesOf(taskId, 'sent_back')
  }

  // Records that nod sends a call back, when `may` says so of those sent back before: in one
  // transaction, so of two hooks at once (calls of one response) each knows of the other's.
  sendBack(taskId: number, command: string, may: (before: Notice[]) => boolean): boolean {
    return this.db
      .transaction(() => {
        if (!may(this.sentBack(taskId))) return false
        const attemptId = this.openAttempt(taskId)?.id ?? null
        const id = this.addNotice({ taskId, attemptId, event: 'sent_back', note: command })
        this.claimNotices([id], null)
        return true
      })
      .immediate()
  }

  private noticesOf(taskId: number, event: NoticeEvent): Notice[] {
    return this.run(
      q
        .selectFrom('notices')
        .selectAll()
        .where('taskId', '=', taskId)
        .where('event', '=', event)
        .orderBy('id'),
    )
  }

  // Marks sent to session `sessionId` (null: to none, or to one with no row), by its Claude ID
  // `sentTo`, those of `ids` still unsent, in one statement, so of two processes sending at once
  // only one sends each. Returns the ones this call marked, and when.
  claimNotices(
    ids: number[],
    sessionId: number | null,
    sentTo: string | null = null,
  ): { ids: number[]; at: string } {
    const at = now()
    const claimed = this.run(
      q
        .updateTable('notices')
        .set({ sessionId, sentTo, sentAt: at })
        .where('id', 'in', [...ids, -1])
        .where('sentAt', 'is', null)
        .returning('id'),
    )
    return { ids: claimed.map((n) => n.id), at }
  }

  // Unsent again: the send of what claimNotices marked at `at` did not go through.
  unclaimNotices(ids: number[], at: string): void {
    this.run(
      q
        .updateTable('notices')
        .set({ sessionId: null, sentTo: null, sentAt: null })
        .where('id', 'in', [...ids, -1])
        .where('sentAt', '=', at),
    )
  }

  // Whether Claude session `session` added any task (`rootSession`).
  addedAny(session: string): boolean {
    return (
      this.first(q.selectFrom('tasks').select('id').where('rootSession', '=', session).limit(1)) !==
      null
    )
  }

  // The Claude session that heard decision `decisionId` open (its `decision` notice); null while
  // none did: not sent yet, closed to none as answered first, or sent before nod kept it (v41).
  decisionHeardBy(decisionId: number): string | null {
    const n = this.first(
      q
        .selectFrom('notices')
        .select('sentTo')
        .where('event', '=', 'decision')
        .where('decisionId', '=', decisionId)
        .orderBy('id', 'desc')
        .limit(1),
    )
    return n?.sentTo ?? null
  }

  // ── nudges (nudge.ts) ──

  // What nod told of again since `since` (an ISO time), oldest first.
  nudgedSince(since: string): Nudged[] {
    return this.run(
      q.selectFrom('nudges').selectAll().where('at', '>=', since).orderBy('at').orderBy('ref'),
    )
  }

  // What nod told of again by itself in a notice that waits for its session still, by kind and id,
  // when, and the orchestrator or helper it waits for, if it is for one by name.
  nudgesUnsent(): (Pick<Nudged, 'kind' | 'ref' | 'at'> & Pick<Notice, 'helper'>)[] {
    return this.run(
      q
        .selectFrom('nudges as n')
        .innerJoin('notices as o', 'o.id', 'n.noticeId')
        .select(['n.kind', 'n.ref', 'n.at', 'o.helper'])
        .where('o.sentAt', 'is', null),
    )
  }

  // A notice nod tells of again by itself (`nudge`), with what it tells of as of `at` (an ISO time,
  // the tick's), in one transaction.
  addNudge(
    n: Pick<Notice, 'taskId' | 'projectId' | 'helper' | 'note'>,
    told: Pick<Nudged, 'kind' | 'ref'>[],
    at: string,
  ): number {
    return this.db.transaction(() => {
      const noticeId = this.addNotice({ ...n, event: 'nudge' })
      for (const t of told) this.run(q.insertInto('nudges').values({ ...t, noticeId, at }))
      return noticeId
    })()
  }

  // ── reporting ──

  stats(): Stats {
    const tasks: Record<TaskStatus, number> = {
      queued: 0,
      running: 0,
      succeeded: 0,
      needs_decision: 0,
      cancelled: 0,
      error: 0,
    }
    for (const row of this.run(q.selectFrom('tasks').select(['status', count]).groupBy('status'))) {
      tasks[row.status] = row.n
    }
    const one = (query: Compilable<{ n: number | null }>): number => this.first(query)?.n ?? 0
    const waits = this.run(
      q
        .selectFrom('decisions')
        // Raw SQL is not renamed by CamelCasePlugin, so its columns are snake_case.
        .select(sql<number>`(julianday(answered_at) - julianday(created_at)) * 86400`.as('secs'))
        .where('answeredAt', 'is not', null)
        .orderBy('secs'),
    ).map((r) => r.secs)
    return {
      tasks,
      succeededWithoutDecision: one(
        q
          .selectFrom('tasks as t')
          .select(count)
          .where('status', '=', 'succeeded')
          .where(({ exists, not, selectFrom }) =>
            not(
              exists(selectFrom('decisions as d').select('d.id').whereRef('d.taskId', '=', 't.id')),
            ),
          ),
      ),
      attempts: one(q.selectFrom('attempts').select(count)),
      retries: one(q.selectFrom('attempts').select(count).where('kind', '=', 'retry')),
      decisions: {
        total: one(q.selectFrom('decisions').select(count)),
        open: one(q.selectFrom('decisions').select(count).where('answer', 'is', null)),
        medianWaitSecs: median(waits),
      },
      sentBack: this.sentBackByDay(),
    }
  }

  private sentBackByDay(): Record<string, number> {
    const days: Record<string, number> = {}
    for (const { createdAt } of this.run(
      q.selectFrom('notices').select('createdAt').where('event', '=', 'sent_back').orderBy('id'),
    )) {
      const day = localDay(new Date(createdAt))
      days[day] = (days[day] ?? 0) + 1
    }
    return Object.fromEntries(Object.entries(days).slice(-SENT_BACK_DAYS))
  }

  // Each end is a notice for the task's project session, in one transaction with it.
  // A retrospective that has its outcome takes the status that outcome has instead, and once it has
  // that, nothing changes: no other path (an answer, an error, a late turn) moves it off.
  private setStatus(id: number, wanted: TaskStatus, wantedError: string | null): void {
    this.db.transaction(() => {
      const settled = this.retroStatus(id)
      if (settled !== null && this.get(id).status === settled) return
      const status = settled ?? wanted
      const error = settled === null ? wantedError : null
      const finishedAt = FINISHED.has(status) ? now() : null
      this.run(q.updateTable('tasks').set({ status, error, finishedAt }).where('id', '=', id))
      if (status === 'error') this.waitLimit(id, error, new Date())
      if (FINISHED.has(status)) {
        const attempts = this.attempts(id)
        const done = attempts.findLast((a) => a.outcome === 'succeeded')
        this.addNotice({
          taskId: id,
          attemptId: attempts.at(-1)?.id ?? null,
          event: status as NoticeEvent,
          note: status === 'succeeded' ? (done?.summary ?? null) : error,
        })
      }
      // A task that waits for a cancelled one can never start. An error is left alone: the task can
      // still be resumed and succeed.
      if (status !== 'cancelled') return
      for (const w of this.waiting(id)) {
        this.setStatus(w, 'cancelled', `task n${id} it waits for was cancelled`)
      }
    })()
  }

  private insert(query: Compilable<{ id: number }>): number {
    const row = this.first(query)
    if (!row) throw new Error('insert returned no id')
    return row.id
  }

  private run<O>(query: Compilable<O>): O[] {
    return runQuery(this.db, query)
  }

  private first<O>(query: Compilable<O>): O | null {
    return this.run(query)[0] ?? null
  }
}

// Runs a query and returns its rows, whether or not it reads any. Shared with the todo tables
// (todos.ts), which keep their own query builder.
export function runQuery<O>(db: Database, query: Compilable<O>): O[] {
  const { sql, parameters } = query.compile()
  const rows = db
    .query<Record<string, unknown>, SQLQueryBindings[]>(sql)
    // Kysely compiles only the values the query was typed with: strings, numbers and nulls.
    .all(...(parameters as SQLQueryBindings[]))
  // CamelCasePlugin renames result columns only when Kysely runs the query, so do it here.
  return rows.map(camelKeys) as O[]
}

const camelKeys = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      v,
    ]),
  )

// A rule goes into every worker's prompt as one line of a list.
function ruleText(text: string): void {
  if (text.trim() === '') throw new Error('empty rule')
  if (text.includes('\n')) throw new Error('a rule is one line')
}

function median(sorted: number[]): number | null {
  const mid = Math.floor(sorted.length / 2)
  const hi = sorted[mid]
  if (hi === undefined) return null
  const lo = sorted.length % 2 === 0 ? sorted[mid - 1] : hi
  return Math.round(((lo ?? hi) + hi) / 2)
}
