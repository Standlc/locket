/**
 * An Electron main process for test/app/consent-layout.test.ts, which bundles it and drives it with one JSON message
 * per line on stdin and stdout: {id, op, ...arguments} answered by {id, result} or {id, error}. It opens the real run
 * and token windows (src/app/main/consent-panel.ts) offscreen: it is a background app that never takes the focus, and no
 * window is ever shown. The display's height is the test's choice, so nothing depends on the real one.
 * It exits when stdin closes, so it never outlives the test.
 */
import readline from 'node:readline'
import { app, BrowserWindow, protocol, screen } from 'electron'
import { presentConsentPanel, runPanel, tokenPanel } from '../../../src/app/main/consent-panel.js'
import type { RunPresentation } from '../../../src/app/sheets/run-model.js'
import type { TokenPresentation } from '../../../src/app/sheets/token-model.js'

export interface Rect { left: number; right: number; top: number; bottom: number }

/** What the page shows now, in window coordinates. */
export interface PageState {
  /** Approve run / Allow can be pressed. */
  enabled: boolean
  /** The line above the actions, while it is visible. */
  cue: string | null
  reducedMotion: boolean
  width: number
  height: number
  scrollTop: number
  /** The largest scrollTop. */
  scrollEnd: number
  /** The top of the footer, or of the cue while that is visible: what lies below it is covered. */
  covered: number
  regions: Record<string, Rect>
}

export type Request =
  /** Open a window on a display with room for one at most `room` px tall, and wait until it has its final size. */
  | { op: 'open'; kind: 'run'; model: RunPresentation; room: number }
  | { op: 'open'; kind: 'token'; model: TokenPresentation; room: number }
  | { op: 'state' }
  | { op: 'scroll'; top: number }
  /** Press Enter. */
  | { op: 'enter' }
  /** Submit the form whatever its button says, as Enter in one of its fields would. */
  | { op: 'submit' }
  | { op: 'width'; width: number }
  /** Where the characters of `text` in the first element matching `selector` lie. */
  | { op: 'text'; selector: string; text: string }
  /** Set one style property of the first element matching `selector`. */
  | { op: 'style'; selector: string; property: string; value: string }
  /** The window's answer: undefined while it is open. */
  | { op: 'answer' }
  | { op: 'close' }

// consent-panel.ts drops all input for 350 ms after it has sized the window.
const GUARD_MS = 500
const root = process.env['LOCKET_HOME'] as string

app.setActivationPolicy('prohibited')
app.setPath('userData', root)
app.on('window-all-closed', () => { /* the next test opens another */ })
protocol.registerSchemesAsPrivileged([{ scheme: 'locket', privileges: { standard: true, secure: true } }])

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
let answer: unknown

function current(): BrowserWindow {
  const win = BrowserWindow.getAllWindows()[0]
  if (win === undefined) throw new Error('no window is open')
  return win
}

/** Run a function of the page's own world; it is sent as source, so it can use only its arguments and the page. */
function inPage<A extends unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<Awaited<R>> {
  return current().webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`)
}

function readState(): PageState {
  const page = document.scrollingElement as HTMLElement
  const cue = document.querySelector('[data-cue="window"]') as HTMLElement
  const visible = getComputedStyle(cue).visibility === 'visible' && cue.getBoundingClientRect().height > 0
  const footer = document.querySelector('.consent-footer') as HTMLElement
  const regions: PageState['regions'] = {}
  for (const el of document.querySelectorAll<HTMLElement>('[data-review]')) {
    const { left, right, top, bottom } = el.getBoundingClientRect()
    regions[el.dataset['review'] as string] = { left, right, top, bottom }
  }
  return {
    enabled: !(document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled,
    cue: visible ? cue.textContent : null,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    width: innerWidth, height: innerHeight, scrollTop: page.scrollTop, scrollEnd: page.scrollHeight - page.clientHeight,
    covered: (visible ? cue : footer).getBoundingClientRect().top,
    regions,
  }
}

function readText(selector: string, text: string): Rect | null {
  const el = document.querySelector(selector)
  if (el === null) return null
  const nodes: Text[] = []
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  const from = nodes.map(n => n.data).join('').lastIndexOf(text)
  if (from < 0) return null
  const rects: DOMRect[] = []
  let at = 0
  for (const node of nodes) {
    const range = document.createRange()
    const start = Math.max(0, from - at)
    const end = Math.min(node.length, from + text.length - at)
    if (start < end) {
      range.setStart(node, start)
      range.setEnd(node, end)
      rects.push(...range.getClientRects())
    }
    at += node.length
  }
  return {
    left: Math.min(...rects.map(r => r.left)), right: Math.max(...rects.map(r => r.right)),
    top: Math.min(...rects.map(r => r.top)), bottom: Math.max(...rects.map(r => r.bottom)),
  }
}

/** Two frames: the scroll event and what the page rendered for it are done. */
function scrollPage(top: number): Promise<void> {
  window.scrollTo({ top, behavior: 'instant' })
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

async function open(request: Extract<Request, { op: 'open' }>): Promise<PageState> {
  const height = request.room + 80 // consent-panel.ts leaves 80 px of the display free.
  screen.getDisplayMatching = () => ({ ...screen.getPrimaryDisplay(), workAreaSize: { width: 1440, height } })
  answer = undefined
  const asked = request.kind === 'run' ? presentConsentPanel(runPanel, request.model, true)
    : presentConsentPanel(tokenPanel, request.model, true)
  void asked.then(a => { answer = a }, (e: unknown) => { answer = String(e) })
  for (;;) {
    if (answer !== undefined) throw new Error(`the window closed: ${JSON.stringify(answer)}`)
    if (BrowserWindow.getAllWindows().length > 0) {
      const form = await inPage(() => {
        const el = document.querySelector('form')
        return el && { height: Math.ceil(el.getBoundingClientRect().height), inner: innerHeight }
      }).catch(() => null)
      const wanted = form && Math.max(200, Math.min(form.height, request.room))
      if (form && form.inner === wanted && current().getContentBounds().height === wanted) break
    }
    await sleep(10)
  }
  await sleep(GUARD_MS)
  return inPage(readState)
}

async function handle(request: Request): Promise<unknown> {
  switch (request.op) {
    case 'open': return open(request)
    case 'state': return inPage(readState)
    case 'scroll': await inPage(scrollPage, request.top); return inPage(readState)
    case 'enter': {
      const wc = current().webContents
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
      return null
    }
    case 'submit': return inPage(() => { (document.querySelector('form') as HTMLFormElement).requestSubmit() })
    case 'width': current().setContentSize(request.width, current().getContentBounds().height); return null
    case 'text': return inPage(readText, request.selector, request.text)
    case 'style': return inPage((selector: string, property: string, value: string) => {
      (document.querySelector(selector) as HTMLElement).style.setProperty(property, value)
    }, request.selector, request.property, request.value)
    case 'answer': return answer
    case 'close': for (const win of BrowserWindow.getAllWindows()) win.destroy(); return null
  }
}

void app.whenReady().then(() => {
  const lines = readline.createInterface({ input: process.stdin })
  lines.on('close', () => app.exit(0))
  lines.on('line', line => {
    const request = JSON.parse(line) as Request & { id: number }
    handle(request).then(result => ({ id: request.id, result }), (e: unknown) => ({ id: request.id, error: String(e) }))
      .then(message => process.stdout.write(JSON.stringify(message) + '\n'))
  })
  process.stdout.write(JSON.stringify({ id: 0 }) + '\n')
})
