/**
 * `locket://app/` (docs/electron-app.md §7.3 scheme.ts; 0.4 SchemeHandler.swift): serves only the files of APP_FILES
 * from `<appPath>/web` (inside app.asar in a release), with the CSP as a response header. No `electron` import at run
 * time: the handler is registered on the Session main.ts and sheets.ts pass in.
 *
 * - GET only, and only `locket://app/` with no port or credentials: anything else 403.
 * - The raw, still percent-encoded path must be exactly a key of APP_FILES (`/` is `/index.html`): one segment, no dot
 *   segment, no backslash, no query or fragment; anything else 404. The file is read from `<web root>/<name>` and the
 *   joined path must stay directly under the web root (realpath does not resolve into app.asar, so the check is
 *   lexical; asar integrity covers the archive itself).
 * - 200 carries Content-Type, Content-Length, Content-Security-Policy (APP_CSP), Cache-Control no-store,
 *   X-Content-Type-Options nosniff, Cross-Origin-Opener-Policy and Cross-Origin-Resource-Policy same-origin,
 *   Referrer-Policy no-referrer; a refusal an empty body with Content-Length 0, no-store and the CSP.
 * - Refusals are logged by status and path only (bounded), never the query.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Session } from 'electron'
import { APP_CSP, APP_FILES, APP_SCHEME } from '../contracts.js'
import type { Logger } from '../contracts.js'

const PREFIX = `${APP_SCHEME}://app/`

export type SchemeDecision = { status: 200; name: string; type: string } | { status: 403 | 404 }

/** What to answer for `method rawUrl` (pure). */
export function decide(method: string, rawUrl: string): SchemeDecision {
  if (method !== 'GET' || !rawUrl.startsWith(PREFIX)) return { status: 403 }
  const raw = rawUrl.slice(PREFIX.length - 1)
  if (raw.includes('?') || raw.includes('#')) return { status: 404 }
  const p = raw === '/' ? '/index.html' : raw
  const type = Object.prototype.hasOwnProperty.call(APP_FILES, p) ? APP_FILES[p] : undefined
  const name = p.slice(1)
  if (type === undefined || name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('%') || name.startsWith('.')) {
    return { status: 404 }
  }
  return { status: 200, name, type }
}

export function servedHeaders(type: string, length: number): Record<string, string> {
  return {
    'Content-Type': type,
    'Content-Length': String(length),
    'Content-Security-Policy': APP_CSP,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
  }
}

export function refusalHeaders(): Record<string, string> {
  return { 'Content-Length': '0', 'Cache-Control': 'no-store', 'Content-Security-Policy': APP_CSP }
}

/** `<webRoot>/<name>` when it stays directly under webRoot, else null. */
export function servedFile(webRoot: string, name: string): string | null {
  const root = path.resolve(webRoot)
  const file = path.resolve(root, name)
  return path.dirname(file) === root && path.basename(file) === name ? file : null
}

/** The path part of a URL for the log: no scheme, host, query or fragment; at most 200 characters. */
export function loggedPath(rawUrl: string): string {
  const afterScheme = rawUrl.indexOf('://')
  const start = afterScheme < 0 ? 0 : rawUrl.indexOf('/', afterScheme + 3)
  if (start < 0) return '/'
  const p = rawUrl.slice(start).split(/[?#]/, 1)[0] ?? '/'
  return p.length > 200 ? p.slice(0, 200) + '…' : p
}

/** The request handler, separate from the registration for the tests. */
export function appSchemeHandler(webRoot: string, log: Logger): (request: Request) => Promise<Response> {
  const refuse = (status: 403 | 404, url: string): Response => {
    log.event('scheme_refused', { status, path: loggedPath(url) })
    return new Response(null, { status, headers: refusalHeaders() })
  }
  return async request => {
    const d = decide(request.method, request.url)
    if (d.status !== 200) return refuse(d.status, request.url)
    const file = servedFile(webRoot, d.name)
    if (file === null) return refuse(404, request.url)
    let data: Buffer
    try {
      data = await fs.promises.readFile(file)
    } catch {
      return refuse(404, request.url)
    }
    return new Response(new Uint8Array(data), { status: 200, headers: servedHeaders(d.type, data.length) })
  }
}

/** session.protocol.handle('locket', …) for one session (the main window's or the sheets'). */
export function registerAppScheme(ses: Session, webRoot: string, log: Logger): void {
  ses.protocol.handle(APP_SCHEME, appSchemeHandler(webRoot, log))
}
