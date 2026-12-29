// 보드에서 사람이 보는 글. 키마다 한국어(ko)와 영어(en)를 함께 두어, 한쪽이 빠지면 타입 검사에서 걸린다.
// 언어 고르기(langOf)도 여기 둔다. 장부도 엔진도 읽지 않는 순수 함수라 시험이 바로 부른다.
export type Lang = 'ko' | 'en'

export const WORDS = {
  // 맨 위 패널과 읽기
  ledger: { ko: 'nod 장부', en: 'nod ledger' },
  running: { ko: (n: number) => `● ${n} 도는 중`, en: (n: number) => `● ${n} running` },
  idle: { ko: '○ 쉬는 중', en: '○ idle' },
  focus: { ko: '집중', en: 'Focus' },
  inbox: { ko: '받은 일함', en: 'Inbox' },
  overdue: { ko: '마감 지남', en: 'Overdue' },
  decisions: { ko: '결정', en: 'Decisions' },
  reading: { ko: '장부를 읽는 중…', en: 'Reading the ledger…' },
  readFailed: { ko: '⚠ 읽기 실패: ', en: '⚠ Read failed: ' },
  staleFailed: {
    ko: '⚠ 읽기 실패(지난 값 표시 중): ',
    en: '⚠ Read failed (showing last values): ',
  },
  ranFailed: {
    ko: (cmd: string, code: number) => `${cmd} 실패(${code})`,
    en: (cmd: string, code: number) => `${cmd} failed (${code})`,
  },
  // 작업 상태(shape.ts 의 STATUS)와 최근 기록의 종류
  needsDecision: { ko: '결정 대기', en: 'Needs decision' },
  error: { ko: '오류', en: 'Error' },
  runningTask: { ko: '도는 중', en: 'Running' },
  queued: { ko: '대기열', en: 'Queued' },
  done: { ko: '끝남', en: 'Done' },
  asked: { ko: '결정 요청', en: 'Decision' },
  // 작업 카드와 목록
  tasks: { ko: '작업', en: 'Tasks' },
  answer: { ko: '답하기', en: 'Answer' },
  // 결정 카드를 누르면 입력창에 채우는 머리말.
  answerPrefix: { ko: (id: number) => `n${id} 결정 답: `, en: (id: number) => `n${id} answer: ` },
  // 화면 쪽 시계가 없는 곳의 도는 시간(분).
  minutes: { ko: (m: number) => `${m}분`, en: (m: number) => `${m}m` },
  recent: { ko: '최근 기록', en: 'Recent' },
  noneYet: { ko: '아직 없음', en: 'None yet' },
  // 허브: 오케스트레이터·보조·릴레이
  hub: { ko: '허브', en: 'Hub' },
  orchestrator: { ko: '오케스트레이터', en: 'Orchestrator' },
  helper: { ko: '보조', en: 'Helper' },
  relay: { ko: '릴레이', en: 'Relay' },
  off: { ko: (what: string) => `${what} 꺼짐`, en: (what: string) => `${what} off` },
  // 프로젝트
  projects: { ko: '프로젝트', en: 'Projects' },
  waiting: { ko: '대기', en: 'wait' },
  untold: { ko: (n: number) => `못 전한 말 ${n}`, en: (n: number) => `Untold ${n}` },
  noNext: { ko: '다음 행동 없음', en: 'No next action' },
  // 할 일 목록
  focusToday: { ko: '오늘 집중', en: 'Focus today' },
  dueToday: { ko: '오늘 마감', en: 'Due today' },
  more: { ko: (n: number) => `외 ${n}건`, en: (n: number) => `${n} more` },
  legend: {
    ko: '● 세션 열림 ○ 없음 · ◆ 결정(질문을 누르면 답 쓰기) ✕ 오류 ◐ 도는 중 … 대기열',
    en: '● open ○ none · ◆ decision (press the question to answer) ✕ error ◐ running … queued',
  },
  // 보드 자리인데 터미널이 좁아 창이 기다릴 때 입력창 아래에 띄우는 안내(shape.ts 의 noticeChange).
  narrow: {
    ko: '터미널 폭이 좁아 nod 보드가 기다리는 중입니다. /nod-board 로 여세요.',
    en: 'The terminal is too narrow, so the nod board is waiting. Open it with /nod-board.',
  },
  // /nod-board
  command: {
    ko: 'nod 보드를 이 세션으로 옮겨 장부 창을 열고 새로 읽는다',
    en: 'Move the nod board to this session, open its pane and read the ledger again',
  },
  notMoved: {
    ko: (why: string) => `nod 보드를 이 세션으로 옮기지 못했습니다: ${why}`,
    en: (why: string) => `Could not move the nod board to this session: ${why}`,
  },
  unknownSession: {
    ko: 'nod 장부가 이 세션을 몰라 보드를 옮기지 못했습니다. nod open 으로 연 세션이나 nod session claim 으로 자리를 받은 세션에서 /nod-board 를 칩니다.',
    en: 'The nod ledger does not know this session, so the board stayed where it was. Run /nod-board in a session opened with nod open or given a seat with nod session claim.',
  },
  screen: {
    ko: (isFullscreen: boolean, columns: number, isShown: boolean) =>
      `전체 화면 ${isFullscreen ? '켜짐' : '꺼짐'}, 폭 ${columns}칸, ${isShown ? '앞에 보임' : '다른 창 뒤 탭'}`,
    en: (isFullscreen: boolean, columns: number, isShown: boolean) =>
      `fullscreen ${isFullscreen ? 'on' : 'off'}, ${columns} columns, ${isShown ? 'in front' : 'a tab behind another pane'}`,
  },
  moved: {
    ko: (seat: string, screen: string) =>
      `nod 보드를 이 세션(${seat})으로 옮기고 새로 읽었습니다 (${screen}).`,
    en: (seat: string, screen: string) =>
      `Moved the nod board to this session (${seat}) and read the ledger again (${screen}).`,
  },
  movedNoPane: {
    ko: (seat: string, reason: string | undefined, screen: string) =>
      `nod 보드를 이 세션(${seat})으로 옮겼지만 창을 열지 못했습니다: ${reason} (${screen})`,
    en: (seat: string, reason: string | undefined, screen: string) =>
      `Moved the nod board to this session (${seat}) but could not open its pane: ${reason} (${screen})`,
  },
} satisfies Record<string, Record<Lang, unknown>>

export type Words = { [K in keyof typeof WORDS]: (typeof WORDS)[K]['ko'] }

// 한 언어의 글만 모은 것.
export const wordsIn = (lang: Lang): Words =>
  Object.fromEntries(Object.entries(WORDS).map(([key, both]) => [key, both[lang]])) as Words

// 보드의 언어: Claude Code 의 language 설정(setting, /config 의 행)이 있으면 그것, 없으면 NOD_LANG, 그다음 LANG.
// ko·한국으로 시작하면 한국어, 그 밖(아무것도 없을 때도)은 영어. 설정을 비워 두면 그 행은 「Default (English)」 를
// 준다(Claude Code 2.1.352 에서 잼): 고르지 않은 것으로 보고 환경 변수로 넘어간다.
export const langOf = (setting?: string, nodLang?: string, envLang?: string): Lang => {
  const chosen = setting?.startsWith('Default') ? undefined : setting
  return /^(ko|한국)/i.test(chosen || nodLang || envLang || '') ? 'ko' : 'en'
}
