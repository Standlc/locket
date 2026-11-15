/**
 * Terminal prompts. Owner: cli. Open /dev/tty directly (read+write) so prompts work when stdin/stdout are
 * pipes. Ctrl-C / Escape reject with SecretsError('cancelled'). Nothing here ever echoes secret input.
 *
 * Every prompt runs in raw mode on its own /dev/tty handle and closes it when done. The `*From(io, …)` variants
 * are extra exports that take an explicit terminal so the key handling can be tested without a real tty.
 */
import fs from 'node:fs'
import tty from 'node:tty'
import type { Readable } from 'node:stream'
import type { GrantChoice } from '../types.js'
import { MAX_GRANT_MINUTES, SecretsError } from '../types.js'

const TTY_PATH = '/dev/tty'
const BULLET = '•'

/** The terminal a prompt talks to. `input` yields raw key bytes once `setRawMode(true)` has been called. */
export interface PromptIO {
  input: Readable & { setRawMode?: (mode: boolean) => unknown }
  write(text: string): void
  close(): void
}

/** True when /dev/tty can be opened read-write. The single source of truth for "can prompt". */
export function hasTty(): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(TTY_PATH, 'r+')
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* already closed */ } }
  }
}

/** Open /dev/tty read-write. Output goes straight to the fd; input is a tty.ReadStream for raw mode. */
function openTtyIO(): PromptIO {
  let fd: number
  try {
    fd = fs.openSync(TTY_PATH, 'r+')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'error'
    throw new SecretsError('io', `cannot open ${TTY_PATH}: ${code}`, ['run from an interactive shell'])
  }
  let input: tty.ReadStream
  try {
    input = new tty.ReadStream(fd)
  } catch (e) {
    try { fs.closeSync(fd) } catch { /* ignore */ }
    throw new SecretsError('io', `cannot open ${TTY_PATH}: ${(e as Error).message}`, ['run from an interactive shell'])
  }
  return {
    input,
    write: (text: string) => { fs.writeSync(fd, text) },
    close: () => {
      try { input.setRawMode(false) } catch { /* not raw */ }
      input.pause()
      input.destroy()
      // libuv may have reopened the tty for its own handle, in which case our fd is still open.
      try { fs.closeSync(fd) } catch { /* the handle owned and closed it */ }
    },
  }
}

function cancelled(): SecretsError {
  return new SecretsError('cancelled', 'cancelled')
}

/** Bytes a UTF-8 lead byte announces (1 for ASCII or a stray continuation byte). */
function utf8Length(lead: number): number {
  if (lead >= 0xf0) return 4
  if (lead >= 0xe0) return 3
  if (lead >= 0xc0) return 2
  return 1
}

/** Length of the escape sequence starting at chunk[i] (which is ESC and not the last byte). */
function escapeSequenceLength(chunk: Buffer, i: number): number {
  const next = chunk[i + 1]
  if (next === 0x5b /* [ */ || next === 0x4f /* O */) {
    let j = i + 2
    while (j < chunk.length) {
      const b = chunk[j]!
      if (b >= 0x40 && b <= 0x7e) return j - i + 1
      j++
    }
    return chunk.length - i
  }
  return 2   // Alt+key
}

type ByteHandler = (chunk: Buffer) => void

/** Shared wiring: print the label, enter raw mode, feed chunks to `onChunk`, and tear down exactly once. */
function session<T>(io: PromptIO, label: string, run: (ctx: {
  finish: (err: SecretsError | null, value?: T) => void
}) => ByteHandler): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    let onData: ByteHandler = () => {}
    const onError = (e: Error): void => finish(new SecretsError('io', `terminal read failed: ${e.message}`))
    const onEnd = (): void => finish(cancelled())
    const finish = (err: SecretsError | null, value?: T): void => {
      if (done) return
      done = true
      io.input.off('data', onData)
      io.input.off('error', onError)
      io.input.off('end', onEnd)
      try { io.write('\n') } catch { /* terminal gone */ }
      try { io.close() } catch { /* ignore */ }
      if (err) reject(err)
      else resolve(value as T)
    }
    const handler = run({ finish })
    onData = (chunk: Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      handler(buf)
      buf.fill(0)
    }
    try {
      io.write(label)
      io.input.setRawMode?.(true)
    } catch (e) {
      finish(new SecretsError('io', `cannot prompt on the terminal: ${(e as Error).message}`))
      return
    }
    io.input.on('data', onData)
    io.input.once('error', onError)
    io.input.once('end', onEnd)
  })
}

/**
 * Line input in raw mode. Enter finishes; Ctrl-C or a lone Escape cancels; backspace removes one code point;
 * escape sequences (arrows etc.) and other control bytes are ignored. `mask` prints • instead of the character.
 * The returned Buffer holds exactly the bytes typed; every working buffer is zeroed.
 */
function collectLine(io: PromptIO, label: string, mask: boolean): Promise<Buffer> {
  return session<Buffer>(io, label, ({ finish }) => {
    let store = Buffer.alloc(64)
    let len = 0
    const grow = (need: number): void => {
      if (len + need <= store.length) return
      const next = Buffer.alloc(Math.max(store.length * 2, len + need))
      store.copy(next, 0, 0, len)
      store.fill(0)
      store = next
    }
    const push = (bytes: Buffer): void => {
      grow(bytes.length)
      bytes.copy(store, len)
      len += bytes.length
    }
    const backspace = (): void => {
      if (len === 0) return
      let j = len - 1
      while (j > 0 && (store[j]! & 0xc0) === 0x80) j--
      store.fill(0, j, len)
      len = j
      io.write('\b \b')
    }
    const done = (err: SecretsError | null): void => {
      const out = err ? undefined : Buffer.from(store.subarray(0, len))
      store.fill(0)
      len = 0
      finish(err, out)
    }
    return (chunk: Buffer) => {
      let i = 0
      while (i < chunk.length) {
        const b = chunk[i]!
        if (b === 0x03) { done(cancelled()); return }                       // Ctrl-C
        if (b === 0x1b) {                                                   // Escape
          if (i === chunk.length - 1) { done(cancelled()); return }
          i += escapeSequenceLength(chunk, i)
          continue
        }
        if (b === 0x0d || b === 0x0a) { done(null); return }                // Enter
        if (b === 0x7f || b === 0x08) { backspace(); i++; continue }        // Backspace
        if (b < 0x20) { i++; continue }                                     // other control bytes
        const seq = chunk.subarray(i, Math.min(chunk.length, i + utf8Length(b)))
        push(seq)
        io.write(mask ? BULLET : seq.toString('utf8'))
        i += seq.length
      }
    }
  })
}

/**
 * Single-key choice. `keys` maps a lowercase ASCII key to its result; Enter yields `onEnter` when given;
 * Ctrl-C / lone Escape cancel; anything else is ignored. The chosen key is echoed.
 */
function chooseKey<T>(io: PromptIO, label: string, keys: Map<string, T>, onEnter: T | undefined): Promise<T> {
  return session<T>(io, label, ({ finish }) => (chunk: Buffer) => {
    let i = 0
    while (i < chunk.length) {
      const b = chunk[i]!
      if (b === 0x03) { finish(cancelled()); return }
      if (b === 0x1b) {
        if (i === chunk.length - 1) { finish(cancelled()); return }
        i += escapeSequenceLength(chunk, i)
        continue
      }
      if (b === 0x0d || b === 0x0a) {
        if (onEnter !== undefined) { finish(null, onEnter); return }
        i++
        continue
      }
      const key = String.fromCharCode(b).toLowerCase()
      if (keys.has(key)) {
        io.write(key)
        finish(null, keys.get(key) as T)
        return
      }
      i += utf8Length(b)
    }
  })
}

/** Raw mode, no echo (prints • per char, handles backspace), Enter finishes. Returns the bytes without the newline. */
export function readSecret(label: string): Promise<Buffer> {
  return withTty(io => readSecretFrom(io, label))
}
export function readLine(label: string): Promise<string> {
  return withTty(io => readLineFrom(io, label))
}
/** `${label} [y/N]` (or [Y/n] when dflt). Enter → dflt. */
export function confirm(label: string, dflt?: boolean): Promise<boolean> {
  return withTty(io => confirmFrom(io, label, dflt))
}
/** What a grant chosen at the terminal would cover (from needs_unlock: project.name, env, grantKind). */
export interface GrantTarget {
  project: string
  env: string | null
  kind: 'run' | 'write'
}

export interface GrantPromptOptions {
  /**
   * false: no `[l] until lock (max 12h)` and no `l` key. The client passes `needs_unlock.untilLock !== false`: the agent
   * says false when it has no lock notifications (no helper, or its `watch` failed) and would refuse an until-lock
   * grant. Default true.
   */
  untilLock?: boolean
  /** Upper bound of `[c] custom` (needs_unlock.maxMinutes). Default MAX_GRANT_MINUTES. */
  maxMinutes?: number
}

/**
 * Single-key choice printed as
 *   `Remember for ${project} [${env}] (${runs|writes})? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [l] until lock (max 12h)  [c] custom  (Enter = once)`
 * (without ` [${env}]` when env is null, without `[l] until lock (max 12h)` when `untilLock` is false)
 * → {type:'once'} | {type:'minutes', minutes: 15|60|240} | {type:'until-lock'}. `c` then asks `Minutes (1-720): `
 * until an integer in range, at most three times, then rejects with `cancelled`.
 */
export function askGrant(target: GrantTarget, opts: GrantPromptOptions = {}): Promise<GrantChoice> {
  return askGrantFrom(openTtyIO, target, opts)
}

function withTty<T>(fn: (io: PromptIO) => Promise<T>): Promise<T> {
  let io: PromptIO
  try { io = openTtyIO() } catch (e) { return Promise.reject(e) }
  return fn(io)
}

// --- explicit-terminal variants (the real prompts delegate here; tests drive them with fake streams) ---

export function readSecretFrom(io: PromptIO, label: string): Promise<Buffer> {
  return collectLine(io, `${label}: `, true)
}

export async function readLineFrom(io: PromptIO, label: string): Promise<string> {
  const buf = await collectLine(io, `${label}: `, false)
  const s = buf.toString('utf8')
  buf.fill(0)
  return s
}

export function confirmFrom(io: PromptIO, label: string, dflt = false): Promise<boolean> {
  return chooseKey(io, `${label} ${dflt ? '[Y/n]' : '[y/N]'} `, new Map([['y', true], ['n', false]]), dflt)
}

/** The exact prompt text askGrant prints (without the trailing space). */
export function grantPromptLabel(target: GrantTarget, opts: GrantPromptOptions = {}): string {
  const env = target.env === null ? '' : ` [${target.env}]`
  const kind = target.kind === 'run' ? 'runs' : 'writes'
  const untilLock = opts.untilLock === false ? '' : '  [l] until lock (max 12h)'
  return `Remember for ${target.project}${env} (${kind})? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours${untilLock}  [c] custom  (Enter = once)`
}

/** The custom-duration question askGrant asks after `c`, printed as `${label}: `. */
export function customMinutesLabel(opts: GrantPromptOptions = {}): string {
  return `Minutes (1-${customMax(opts)})`
}

/** needs_unlock.maxMinutes, never above MAX_GRANT_MINUTES. */
function customMax(opts: GrantPromptOptions): number {
  return Math.min(opts.maxMinutes ?? MAX_GRANT_MINUTES, MAX_GRANT_MINUTES)
}

/** How many answers `[c] custom` accepts before it gives up with `cancelled`. */
const CUSTOM_TRIES = 3

/**
 * askGrant on terminals from `open`: one for the key, then one per `Minutes` answer (each prompt opens and closes
 * its own, as every prompt here does). Tests pass a function returning the same fake terminal.
 */
export async function askGrantFrom(open: () => PromptIO, target: GrantTarget, opts: GrantPromptOptions = {}): Promise<GrantChoice> {
  const once: GrantChoice = { type: 'once' }
  const custom = Symbol('custom')
  const keys = new Map<string, GrantChoice | typeof custom>([
    ['o', once],
    ['f', { type: 'minutes', minutes: 15 }],
    ['h', { type: 'minutes', minutes: 60 }],
    ['4', { type: 'minutes', minutes: 240 }],
  ])
  if (opts.untilLock !== false) keys.set('l', { type: 'until-lock' })
  keys.set('c', custom)
  const picked = await chooseKey<GrantChoice | typeof custom>(open(), grantPromptLabel(target, opts) + ' ', keys, once)
  if (picked !== custom) return picked
  const max = customMax(opts)
  for (let i = 0; i < CUSTOM_TRIES; i++) {
    const answer = (await readLineFrom(open(), customMinutesLabel(opts))).trim()
    if (/^[0-9]{1,6}$/.test(answer)) {
      const minutes = Number.parseInt(answer, 10)
      if (minutes >= 1 && minutes <= max) return { type: 'minutes', minutes }
    }
  }
  throw cancelled()
}

/** Read all of stdin as a Buffer. Strips exactly one trailing "\n" (or "\r\n"). */
export function readStdin(): Promise<Buffer> {
  const stdin: NodeJS.ReadStream | Readable = process.stdin
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const onData = (c: Buffer | string): void => { chunks.push(typeof c === 'string' ? Buffer.from(c) : c) }
    const cleanup = (): void => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onError)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      const all = Buffer.concat(chunks)
      for (const c of chunks) c.fill(0)
      let end = all.length
      if (end >= 2 && all[end - 2] === 0x0d && all[end - 1] === 0x0a) end -= 2
      else if (end >= 1 && all[end - 1] === 0x0a) end -= 1
      const out = Buffer.from(all.subarray(0, end))
      all.fill(0)
      resolve(out)
    }
    const onError = (e: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      for (const c of chunks) c.fill(0)
      reject(new SecretsError('io', `cannot read stdin: ${e.message}`))
    }
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('error', onError)
    stdin.resume()
  })
}
