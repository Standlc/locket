/**
 * The contracts between the Electron main-process modules, the preloads and the page (docs/electron-app.md §7).
 * Types, constants and small pure functions: nothing here imports `electron` at run time, so every module that depends
 * only on this file can be unit-tested under vitest. A module that needs Electron objects takes them as parameters (type-only
 * `import type … from 'electron'`); only main.ts, window.ts, scheme.ts, sheets.ts, menu.ts, install.ts and updates.ts
 * import `electron` at run time.
 */
import type { BridgeEvent, BridgeReply } from '../protocol.js'
import type { WindowSelection } from '../types.js'
import type { StatePaths } from '../paths.js'

export type BuildKind = 'release' | 'dev' | 'test'

// ---------------------------------------------------------------------------
// Origins, pages and the CSP (ARCHITECTURE §15.1, kept byte for byte from 0.4's SchemeHandler.swift)

export const APP_SCHEME = 'locket'
export const APP_HOST = 'app'
export const APP_ORIGIN = 'locket://app'
export const START_URL = 'locket://app/index.html'
export const SHEET_URL = 'locket://app/sheet.html'
export const TOKEN_PANEL_URL = 'locket://app/token.html'
export const RUN_PANEL_URL = 'locket://app/run.html'

/** Everything from our origin only; nothing inline, no eval, no network, no frames, no forms, no workers. */
export const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** The only paths `locket://app/` serves, with their Content-Type (scheme.ts). Anything else: 404 (403 for another origin or method). */
export const APP_FILES: Readonly<Record<string, string>> = {
  '/index.html': 'text/html; charset=utf-8',
  '/app.css': 'text/css; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/sheet.html': 'text/html; charset=utf-8',
  '/sheet.js': 'text/javascript; charset=utf-8',
  '/token.html': 'text/html; charset=utf-8',
  '/token.js': 'text/javascript; charset=utf-8',
  '/run.html': 'text/html; charset=utf-8',
  '/run.js': 'text/javascript; charset=utf-8',
}

/**
 * The development origin (§8): `http://127.0.0.1:<port>/dev.html` exactly, dev and test builds only, never with the
 * default home. Returns the origin (`http://127.0.0.1:<port>`) or null. Same rule as 0.4's DevelopmentOrigin.
 */
export function parseDevUrl(raw: string): { url: string; origin: string } | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.port === '' || u.username !== '' || u.password !== '') return null
  const port = Number(u.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (u.pathname !== '/dev.html' || u.search !== '' || u.hash !== '') return null
  if (raw !== `http://127.0.0.1:${port}/dev.html`) return null
  return { url: raw, origin: `http://127.0.0.1:${port}` }
}

// ---------------------------------------------------------------------------
// The vault on screen. A vault other than the account's default one (home.ts shownVault) is named wherever the
// window is: its title, a badge in the page (the `ready` reply's `vault`), and the unlock and setup screens and sheets.

/**
 * A path or other text from outside the app, as the window shows it (home.ts shownVault, the page's format.ts
 * scopeSummary). Each control, invisible format (bidi controls and zero-width characters among them), line separator
 * and paragraph separator character, and each blank-looking Hangul filler (U+115F, U+1160, U+3164, U+FFA0), becomes
 * U+FFFD. So no bidi control can reorder the text, and none of these characters can hide in it. Other look-alikes pass
 * through: combining marks, blank symbols such as U+2800 and letters of other scripts. Two texts can still look alike.
 */
export function shownText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/gu, '\uFFFD')
}

/** How the window names a vault other than the account's default one: its real path. */
export function separateVault(vault: string): string {
  return `Separate vault: ${vault}`
}

/** The main window's title. The page cannot change it (window.ts drops page-title-updated). */
export function windowTitle(dev: boolean, vault: string | null): string {
  return [dev ? 'Locket — Development' : 'Locket', ...(vault === null ? [] : [separateVault(vault)])].join(' — ')
}

// ---------------------------------------------------------------------------
// IPC channels. The page never sees ipcRenderer: the preloads expose only the functions below (contextBridge).

export const IPC = {
  tokenAsk: 'token:ask',
  tokenDone: 'token:done',
  runAsk: 'run:ask',
  runDone: 'run:done',
  /** preload → main, sendSync at preload start: a fresh documentId for this page load (or null when refused). */
  hello: 'locket:hello',
  /** preload → main, invoke: one BridgeCall with the documentId added; resolves to a BridgeReply. */
  call: 'locket:call',
  /** main → preload of the main frame: one BridgeEvent. */
  event: 'locket:event',
  /** sheet preload → main, invoke: what the sheet asks (SheetAsk) for this sheet window. */
  sheetAsk: 'sheet:ask',
  /** sheet preload → main, send: the answer (SheetAnswer) or a cancel, once. */
  sheetDone: 'sheet:done',
} as const

/** What the bridge preload exposes on the page as `window.locketHost` (src/window/ui/bridge.ts reads it). */
export interface LocketHostApi {
  /** Issued by the main process for this page load; stale messages after a reload are rejected with it. */
  readonly documentId: string | null
  call(call: unknown): Promise<unknown>
  /** Delivers queued events at once, then every new one (the semantics of 0.4's `__locketBridge`). */
  subscribe(fn: (event: unknown) => void): () => void
}

// ---------------------------------------------------------------------------
// Native UI the bridge drives (0.4 Presenter.swift). Implemented by sheets.ts.

/** The passphrase sheet's content, from the needs_unlock fields (0.4 Approval.ask). */
export interface PassphraseAsk {
  title: string
  lines: string[]
  canGrant: boolean
  /** "Remember for api [prod] (writes):" */
  grantLabel: string
  untilLock: boolean
  maxMinutes: number
  attemptsLeft: number
  /** The previous attempt was a wrong passphrase. */
  wrong: boolean
}

/** The grant the user picked when it is not "once" (the agent's GrantChoice). */
export type GrantPick = { type: 'minutes'; minutes: number } | { type: 'until-lock' }

export interface PassphraseAnswer {
  passphrase: string
  grant: GrantPick | null
}

export interface Presenter {
  /** The passphrase sheet (with the grant pop-up when ask.canGrant); null when cancelled. */
  askPassphrase(ask: PassphraseAsk): Promise<PassphraseAnswer | null>
  /** The setup sheet (new passphrase twice); null when cancelled. */
  askNewPassphrase(): Promise<string | null>
  /** A project folder, or the checkout for an agent skill when a starting directory hint is supplied. */
  chooseFolder(skill?: { directory: string | null }): Promise<string | null>
  /** One file, hidden files shown, starting in `directory` when given; null when cancelled. */
  chooseImportFile(directory: string | null): Promise<string | null>
}

/** What the sheet page receives (sheet preload `ask()`). `vault`: a vault other than the default one (separateVault). */
export type SheetAsk = ({ kind: 'passphrase'; ask: PassphraseAsk } | { kind: 'setup' }) & { vault?: string }
/** What the sheet page sends back once (sheet preload `submit()`); cancel is `{kind: 'cancel'}`. */
export type SheetAnswer =
  | { kind: 'passphrase'; passphrase: string; grant: GrantPick | null }
  | { kind: 'setup'; passphrase: string }
  | { kind: 'cancel' }

/**
 * Blocking the window while an approval-needing request waits (0.4 ClickShield + yieldActivation, §7.4).
 * Implemented by window.ts. begin(): hand activation to the helper and stop clicks from reaching the page;
 * end(): undo that and bring the window forward when it is not active. Test builds log only (nothing takes focus).
 */
export interface ApprovalUi {
  begin(): void
  end(): void
}

// ---------------------------------------------------------------------------
// The agent link (0.4 AgentLink.swift, AgentStart.swift). Implemented by agent.ts.

export interface AgentFailure {
  code: string
  message: string
  hints: string[]
}

export type AgentResult = { ok: true; response: Record<string, unknown> } | { ok: false; failure: AgentFailure }

export interface AgentLink {
  /**
   * One request on its own connection to agent.sock (protocol 2 framing), starting the agent when it does not answer
   * unless `opts.start` is false (shutdown and session end must never start one).
   */
  send(request: Record<string, unknown>, timeoutMs?: number, opts?: { start?: boolean }): Promise<AgentResult>
  /** The agent's socket stopped or started answering (the page's `agent` event). Returns the unsubscribe function. */
  onState(fn: (state: 'up' | 'down') => void): () => void
}

// ---------------------------------------------------------------------------
// Window state (0.4 WindowState.swift). Implemented by state.ts.

export interface WindowStateFile {
  lastProjectId: string | null
  /** Development builds only: the agent command the dev CLI sent with WindowShow (§7.3 agent.ts). */
  agentCommand?: string[]
}

export interface WindowStateStore {
  read(): WindowStateFile
  rememberSelection(projectId: string | null): void
  /** Saved only in dev and test builds, and only when the dev rule would run it; a no-op in release builds. */
  saveAgentCommand(command: string[]): void
}

// ---------------------------------------------------------------------------
// The bridge (0.4 Bridge.swift, Validate.swift). Implemented by bridge.ts; driven by main.ts and host.ts.

export interface UpdateOffer {
  version: string
  install(): Promise<void>
}

/** Only fixed, user-facing restart refusals should be exposed to the renderer. */
export class UpdateRestartError extends Error {}

export interface BridgeApi {
  /** A WindowShow arrived (host.ts): the page gets a `select` event, or the selection waits for its `ready`. */
  select(selection: WindowSelection): void
  /** The window is closing: end the edit session and stop timers. Never throws. */
  shutdown(): Promise<void>
}

export interface Logger {
  /** One JSON line on stdout (tests read it). Never pass a value, a passphrase or a token. */
  event(type: string, fields?: Record<string, unknown>): void
}

export type { BridgeEvent, BridgeReply, StatePaths, WindowSelection }
