/**
 * `<home>/window.sock` (docs/electron-app.md §7.3 host.ts; 0.4 Host.swift and SingleInstance.swift). No `electron`
 * import: main.ts passes the window's actions in.
 *
 * - Bound only by the single instance lock holder (main.ts calls startHost after app.requestSingleInstanceLock()), so
 *   unlinking a stale socket before listening never races another instance. Created under umask 0177 at a private
 *   name, chmod 0600, then renamed to window.sock; refused when the home is not a 0700 directory of this user. Node has no getpeereid, so the
 *   home's permissions are the boundary: each connection is closed unread when the home stopped being private.
 * - One JSON line each way per connection: at most 64 KiB in, 5 s to send it, then one reply line and the end.
 * - WindowShow v1 (`{v: 1, type: 'show', selection, agentCommand}`, validated as Host.swift does) saves the agent
 *   command (the store keeps it in development only), hands the selection to the bridge and brings the window forward
 *   → `{type: 'ok', pid}`. The sender is not identified, so any process of this user can choose the selection: a
 *   `create` selection is only a draft, which shows its name and repository scope until the user saves it
 *   (ProjectPane.tsx). One for another scope closes the draft's open form (App.tsx nextDraft). Development (a dev
 *   or test build started with --dev-url) adds devControls' messages for scripts/dev-app.mjs. Anything else →
 *   `{type: 'error', message}`. Test hooks never go through the socket (test-hooks.ts).
 * - close() unlinks the socket only while it is still the one this process bound.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { BridgeApi, Logger, StatePaths, WindowStateStore } from '../contracts.js'
import { homeIsPrivate, socketPathFits } from './home.js'
import { isObject, own, parseSelection, validCommand } from './validate.js'

export const SHOW_VERSION = 1
export const MAX_MESSAGE = 64 * 1024
export const READ_TIMEOUT_MS = 5_000

export type HostReply = Record<string, unknown> & { type: string }

/** Extra message types (development only: devControls). Returns null for a type it does not know. */
export interface DevControls {
  handle(type: string, pid: number): HostReply | null
}

/**
 * scripts/dev-app.mjs's messages: `dev-status` (the dev URL), `dev-quit` and `dev-reload` (preload or sheet changes).
 * main.ts builds these only in a dev or test build started with --dev-url, so a release bundle drops this function.
 */
export function devControls(o: { url: string; quit(): void; reload(): void }): DevControls {
  return {
    handle(type, pid) {
      if (type === 'dev-status') return { type: 'dev-status', pid, url: o.url }
      if (type === 'dev-quit') {
        setTimeout(() => o.quit(), 100)
        return { type: 'ok', pid }
      }
      if (type === 'dev-reload') {
        setImmediate(() => o.reload())
        return { type: 'ok', pid }
      }
      return null
    },
  }
}

export interface HostDeps {
  paths: StatePaths
  bridge: BridgeApi
  state: WindowStateStore
  /** `show` brings the window forward; `activate` is false for the default home, where the CLI runs `open -a` next. */
  bringForward(activate: boolean): void
  /** True when paths.home is the default home. */
  isDefaultHome: boolean
  log: Logger
  dev: DevControls | null
  pid?: number
}

const error = (message: string): HostReply => ({ type: 'error', message })

/** One message → one reply (0.4 Host.handle without the test hooks). `msg` is the parsed line, or null. */
export function handleMessage(msg: unknown, deps: HostDeps): HostReply {
  const pid = deps.pid ?? process.pid
  if (!isObject(msg) || own(msg, 'v') !== SHOW_VERSION || typeof own(msg, 'type') !== 'string') return error('expected {v: 1, type}')
  const type = own(msg, 'type') as string
  if (type === 'show') {
    const selection = parseSelection(own(msg, 'selection'))
    if (selection === null) return error('invalid selection')
    const command = validCommand(own(msg, 'agentCommand'))
    if (command === null) return error('invalid agentCommand')
    deps.state.saveAgentCommand(command)
    deps.bridge.select(selection)
    deps.bringForward(!deps.isDefaultHome)
    deps.log.event('show', { kind: selection.kind })
    return { type: 'ok', pid }
  }
  const dev = deps.dev?.handle(type, pid) ?? null
  if (dev !== null) return dev
  return error('unknown message type')
}

/** The first line of `buf` parsed as JSON, null when unparsable; undefined while no newline arrived. */
function firstLine(buf: Buffer): unknown {
  const i = buf.indexOf(0x0a)
  if (i < 0) return undefined
  try {
    return JSON.parse(buf.subarray(0, i).toString('utf8')) as unknown
  } catch {
    return null
  }
}

export interface HostServer {
  close(): Promise<void>
}

export class HostError extends Error {}

/** Listens on paths.windowSocket. Throws HostError when the home is not private or the socket cannot be bound. */
export async function startHost(deps: HostDeps): Promise<HostServer> {
  const sock = deps.paths.windowSocket
  if (!socketPathFits(sock)) throw new HostError('window.sock: the path is longer than 103 bytes')
  if (!homeIsPrivate(deps.paths.home)) throw new HostError('window.sock: the home is not a 0700 directory of this user')
  try {
    fs.unlinkSync(sock)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new HostError(`window.sock: unlink: ${(e as NodeJS.ErrnoException).code ?? 'error'}`)
  }

  const server = net.createServer(conn => {
    conn.on('error', () => undefined)
    if (!homeIsPrivate(deps.paths.home)) {
      deps.log.event('window_sock_refused', { why: 'home not private' })
      conn.destroy()
      return
    }
    conn.setTimeout(READ_TIMEOUT_MS, () => conn.destroy())
    let buf = Buffer.alloc(0)
    let answered = false
    const answer = (msg: unknown): void => {
      if (answered) return
      answered = true
      conn.removeAllListeners('data')
      conn.pause()
      let reply: HostReply
      try {
        reply = handleMessage(msg, deps)
      } catch (e) {
        deps.log.event('window_sock_error', { message: e instanceof Error ? e.message : 'error' })
        reply = error('internal error')
      }
      conn.end(JSON.stringify(reply) + '\n')
    }
    conn.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const msg = firstLine(buf)
      if (msg !== undefined) answer(msg)
      else if (buf.length > MAX_MESSAGE) answer(null)
    })
    conn.on('end', () => answer(null))
  })
  server.maxConnections = 16

  // Bound under a private name, made 0600, then renamed into place: window.sock never exists with other permissions,
  // and Node's own unlink at close hits the private name, never a window.sock someone else bound since.
  const staging = path.join(deps.paths.home, `.ws${process.pid}`)
  fs.rmSync(staging, { force: true })
  const old = process.umask(0o177)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(staging, () => {
        server.off('error', reject)
        resolve()
      })
    })
    fs.chmodSync(staging, 0o600)
    fs.renameSync(staging, sock)
  } catch (e) {
    server.close()
    fs.rmSync(staging, { force: true })
    throw new HostError(`window.sock: ${(e as NodeJS.ErrnoException).code ?? 'listen failed'}`)
  } finally {
    process.umask(old)
  }
  const bound = fs.lstatSync(sock)
  server.on('error', e => deps.log.event('window_sock_error', { message: e.message }))

  let closed: Promise<void> | null = null
  return {
    close() {
      closed ??= new Promise<void>(resolve => {
        try {
          const now = fs.lstatSync(sock)
          if (now.ino === bound.ino && now.dev === bound.dev) fs.unlinkSync(sock)
        } catch {
          // already gone
        }
        server.close(() => resolve())
        setTimeout(resolve, 500).unref()
      })
      return closed
    },
  }
}
