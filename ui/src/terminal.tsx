import type { ITerminalOptions, Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

// How long a box whose connection closed waits to attach again (the UI server restarted, say): as
// long as the page waits to reload.
export const RETRY_MS = 5000

// The worker's terminal while its session is alive. The server renders the screen as it was a
// moment ago (`screen`); the browser then attaches to the session through the UI server
// (terminal.server.ts), and the box shows it live and takes keys until the page leaves it or the
// session ends. Until the first bytes come, and while it is not attached, the screen as it was
// shows, which the page reloads every few seconds.
export function Screen({ id, screen }: { id: number; screen: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [live, setLive] = useState(false)
  // A page out of sight lets go. Attached, it holds off what waits for a person to leave a worker
  // (gc, the tick, landing, an account's restart).
  const shown = useShown()
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: each attempt attaches anew
  useEffect(() => {
    if (!shown || box.current === null) return
    const leave = new AbortController()
    const again = () => {
      const timer = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS)
      leave.signal.addEventListener('abort', () => clearTimeout(timer))
    }
    attach(id, box.current, setLive, leave.signal, again).catch(() => {
      setLive(false)
      again()
    })
    return () => leave.abort()
  }, [id, shown, attempt])
  return (
    <div className="window">
      <div className="window-bar">
        <span className="lights">
          <i />
          <i />
          <i />
        </span>
        <span className="window-title">n{id}</span>
        <span className="live">live</span>
      </div>
      <div className="term-box">
        <div ref={box} className="term" />
        <pre className="screen" hidden={live}>
          {screen}
        </pre>
      </div>
    </div>
  )
}

// The worker's terminal as the person sees it in a terminal app: drawn with WebGL, with Unicode 11
// widths (attach), a macOS monospace font, and a common dark theme for the colours a program does
// not set itself. The colours it does set show as they are: no minimum contrast lightens them.
export const TERMINAL = {
  allowProposedApi: true,
  cursorBlink: true,
  cursorStyle: 'block',
  cursorInactiveStyle: 'outline',
  fontSize: 14,
  fontFamily:
    '"SF Mono", "Menlo", "Monaco", "Cascadia Mono", "Consolas", "DejaVu Sans Mono", "Liberation Mono", "Symbols Nerd Font Mono", "MesloLGS Nerd Font", "JetBrainsMono Nerd Font", "Hack Nerd Font", monospace',
  fontWeight: '300',
  fontWeightBold: '500',
  macOptionIsMeta: false,
  macOptionClickForcesSelection: true,
  drawBoldTextInBrightColors: true,
  theme: {
    background: '#282c34',
    foreground: '#ffffff',
    cursor: '#ffffff',
    cursorAccent: '#282c34',
    selectionBackground: '#5a7898',
    selectionForeground: '#ffffff',
    black: '#1d1f21',
    red: '#cc6666',
    green: '#b5bd68',
    yellow: '#f0c674',
    blue: '#81a2be',
    magenta: '#b294bb',
    cyan: '#8abeb7',
    white: '#c5c8c6',
    brightBlack: '#666666',
    brightRed: '#d54e53',
    brightGreen: '#b9ca4a',
    brightYellow: '#e7c547',
    brightBlue: '#7aa6da',
    brightMagenta: '#c397d8',
    brightCyan: '#70c0b1',
    brightWhite: '#eaeaea',
  },
} satisfies ITerminalOptions

// Whether the page is in sight: not a hidden app window or a tab behind others.
export const useShown = (): boolean =>
  useSyncExternalStore(
    onVisibility,
    () => document.visibilityState === 'visible',
    () => false,
  )

function onVisibility(changed: () => void): () => void {
  document.addEventListener('visibilitychange', changed)
  return () => document.removeEventListener('visibilitychange', changed)
}

// Loaded here, not with the page: xterm.js needs a browser, and pages without a live worker never
// use it.
// `closed`: the connection went other than by `leave`.
async function attach(
  id: number,
  box: HTMLElement,
  setLive: (live: boolean) => void,
  leave: AbortSignal,
  closed: () => void,
): Promise<void> {
  const [{ Terminal }, { FitAddon }, { Unicode11Addon }, { WebglAddon }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-unicode11'),
    import('@xterm/addon-webgl'),
  ])
  if (leave.aborted) return
  const term = new Terminal(TERMINAL)
  // Gone with the attempt, also one that fails below and is tried again: not one more in the box.
  leave.addEventListener('abort', () => term.dispose())
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  term.open(box)
  // Drawn with WebGL; where WebGL cannot run, or loses its context, the DOM renderer xterm.js starts
  // with draws instead.
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => webgl.dispose())
    term.loadAddon(webgl)
  } catch {
    // No WebGL here: the DOM renderer stays.
  }
  // Around the cells too, in the padding.
  box.style.background = TERMINAL.theme.background
  fit.fit()
  // The terminal is made before the socket, so it has the first screen tmux draws on attaching.
  const ws = new WebSocket(
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/terminal/${id}?cols=${term.cols}&rows=${term.rows}`,
  )
  ws.binaryType = 'arraybuffer'
  ws.onmessage = (e: MessageEvent<ArrayBuffer>) => {
    setLive(true)
    term.write(new Uint8Array(e.data))
  }
  ws.onclose = () => {
    setLive(false)
    if (!leave.aborted) closed()
  }
  const send = (m: unknown[]) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m))
  }
  term.onData((text) => send(['in', text]))
  if (term.textarea !== undefined) {
    sendEditsInPlace(term, term.textarea, () => ws.readyState === WebSocket.OPEN)
  }
  term.onResize(({ cols, rows }) => send(['size', cols, rows]))
  // The wheel scrolls the page. In tmux's alternate screen xterm.js would send it as ↑ and ↓,
  // which the worker's Claude Code takes as going through its history.
  term.attachCustomWheelEventHandler(() => false)
  const resized = new ResizeObserver(() => fit.fit())
  resized.observe(box)
  leave.addEventListener('abort', () => {
    resized.disconnect()
    ws.close()
  })
}

// The edits an input method makes in place in xterm.js's field, outside a composition.
const EDITS = new Set(['insertReplacementText', 'deleteContentBackward'])

// WebKit's Korean input method, in a state where it sends no composition events (seen in the
// app's WKWebView), puts each syllable in xterm.js's field as an insertText of its first letter and
// then replaces it in place as it grows: ㄹ, then 리 and 립 in its place, then 리 again and 뷰
// after it. xterm.js sends only the insertTexts, so the worker got ㄹ뷰 for 리뷰. Here each such
// edit goes to the worker as DELs over what it replaced, then the new text. Only when what it
// replaced is what the worker last got: otherwise the new text goes alone, and no letter typed
// before it is taken back. While a composition goes on, xterm.js sends it as ever.
// `open`: whether what is sent now reaches the worker.
function sendEditsInPlace(term: Terminal, field: HTMLTextAreaElement, open: () => boolean): void {
  let tail = ''
  let sent = 0
  term.onData((text) => {
    tail = open() ? typed(tail, text) : ''
    sent++
  })
  // A composition lasts until the key after its end: xterm.js sends it a moment after it ends.
  let composing = false
  let ended = false
  field.addEventListener('compositionstart', () => {
    composing = true
    ended = false
  })
  field.addEventListener('compositionend', () => {
    ended = true
  })
  let before = ''
  let sentBefore = 0
  field.addEventListener('beforeinput', () => {
    before = field.value
    sentBefore = sent
  })
  // xterm.js sends what the field takes after a keydown of 229 outside a composition, reading it
  // again on the next turn: an edit in that keydown's turn is left to it.
  let keyed = false
  // A Backspace whose keydown comes right after the edit it made (the input method took the key) was
  // sent with that edit: xterm.js would send one more DEL for it. One a while after (the edit came
  // without a key: a pick with the mouse, dictation) is the person's.
  let editedAt = Number.NEGATIVE_INFINITY
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true
    if (ended) composing = ended = false
    if (e.keyCode === 229 && !composing) {
      keyed = true
      setTimeout(() => {
        keyed = false
      })
    }
    const own = e.keyCode === 8 && Date.now() - editedAt < EDIT_KEY_MS
    editedAt = Number.NEGATIVE_INFINITY
    if (own) e.preventDefault()
    return !own
  })
  // After xterm.js's own listener: it was added first, and for the capture phase.
  field.addEventListener('input', (e) => {
    const { inputType, data } = e as InputEvent
    if (composing || keyed) return
    // A new syllable xterm.js left out: it skips an insertText that comes after a keydown whose
    // keyup has not (keys typed overlapping). Only Hangul: a space it left out may have gone on its
    // keypress.
    if (inputType === 'insertText' && sent === sentBefore && HANGUL.test(data ?? '')) {
      term.input(data ?? '')
      return
    }
    if (!EDITS.has(inputType)) return
    const [gone, put] = changed(before, field.value)
    // Nothing taken out: a letter kept as it was, or one xterm.js already sent before it emptied
    // the field (Enter, ⌃C).
    if (gone === '') return
    const text = '\x7f'.repeat(tail.endsWith(gone) ? [...gone].length : 0) + put
    if (text === '') return
    term.input(text)
    editedAt = Date.now()
  })
}

const HANGUL = /\p{Script=Hangul}/u
// How soon after an edit its own key's keydown comes: in the same millisecond in the record, and a
// person's next key is slower than this.
const EDIT_KEY_MS = 50

// The end of the worker's input line as typed in this box: text adds to it, DEL takes off its last
// character, and Enter or a ⌃ key forgets it. An escape sequence leaves it: an arrow key moves
// only after the input method has kept its letter, and the terminal's own answers (focus, cursor
// reports) can come between a letter and its edit.
// ponytail: one DEL a code point, as a precomposed Hangul syllable is; a line editor that deletes a
// cluster of several (a decomposed syllable, an emoji sequence) would lose more.
function typed(tail: string, text: string): string {
  if (text.startsWith('\x1b')) return tail
  const chars = [...tail]
  for (const c of text) {
    if (c < ' ') return ''
    if (c === '\x7f') chars.pop()
    else chars.push(c)
  }
  return chars.slice(-64).join('')
}

// What an edit took out of the field and put in, from the first character it changed to the end.
function changed(before: string, after: string): [string, string] {
  const was = [...before]
  const is = [...after]
  let i = 0
  while (i < was.length && was[i] === is[i]) i++
  return [was.slice(i).join(''), is.slice(i).join('')]
}
