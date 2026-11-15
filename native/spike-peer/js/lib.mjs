// Shared helpers for the spike's Node drivers. No dependencies.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..')
export const BUILD = path.join(ROOT, '.build')
export const BIN = {
  peerExe: path.join(BUILD, 'peer-exe'),
  peerServe: path.join(BUILD, 'peer-serve'),
  probe: path.join(BUILD, 'probe'),
  swift: path.join(BUILD, 'peer-helper'),
  addon: path.join(BUILD, 'peer.node'),
}

/** Marker specs the daemon would pass (settings-editable in production). */
export const MARKERS = [
  'CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CODEX_CI',
  'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'GEMINI_CLI=1', 'OPENCODE=1', 'AIDER_CHAT', 'SPIKE_MARK=1',
]

/** A short private directory for sockets (sun_path is limited to 104 bytes). */
export function tempDir() {
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir()
  return fs.mkdtempSync(path.join(base, 'lsp'))
}

/** Every child we start, so that cleanup() can kill what is still alive. */
const children = new Set()
export function track(child) {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}
/** Pids we did not spawn directly (grandchildren that hold a socket) and must kill too. */
const strays = new Set()
export function trackPid(pid) { strays.add(pid); return pid }
export function killPid(pid) {
  try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  strays.delete(pid)
}
export function cleanup() {
  for (const c of children) {
    try { c.kill('SIGKILL') } catch { /* gone */ }
  }
  for (const pid of strays) killPid(pid)
}
process.on('exit', cleanup)

/** Start a Unix-socket server; `onSocket(socket)` gets every accepted connection. */
export async function startServer(onSocket) {
  const dir = tempDir()
  const sock = path.join(dir, 's')
  const server = net.createServer(onSocket)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve) })
  fs.chmodSync(sock, 0o600)
  return {
    sock, dir, server,
    async close() {
      await new Promise(resolve => server.close(() => resolve()))
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Run an executable to completion, collecting stdout; `stdio3` (a socket) becomes the child's fd 3. */
export function runOnce(file, args, { stdio3, input, timeoutMs = 10_000, env } = {}) {
  return new Promise((resolve, reject) => {
    const stdio = ['pipe', 'pipe', 'pipe']
    if (stdio3) stdio.push(stdio3)
    const child = track(spawn(file, args, { stdio, env: env ?? { PATH: '/usr/bin:/bin' } }))
    let out = ''
    let err = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${path.basename(file)} timed out`)) }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', d => { out += d })
    child.stderr.setEncoding('utf8').on('data', d => { err += d })
    child.on('error', e => { clearTimeout(timer); reject(e) })
    child.on('close', code => {
      clearTimeout(timer)
      // Node stops reading a socket it passed in the stdio array (it is paused, readStop on the handle); without
      // this the server never sees the client's end/close (no abort-on-client-gone, server.close() never completes).
      if (stdio3 && typeof stdio3.resume === 'function' && !stdio3.destroyed) stdio3.resume()
      resolve({ code, out, err })
    })
    child.stdin.on('error', () => undefined)   // EPIPE when the child exits without reading its stdin
    child.stdin.end(input ?? '')
  })
}

/** Start a long-running child; resolves lines through `nextLine()`. */
export function startLines(file, args, opts = {}) {
  const child = track(spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'], ...opts }))
  child.stdin.on('error', () => undefined)
  const queue = []
  const waiters = []
  let pending = ''
  child.stdout.setEncoding('utf8').on('data', d => {
    pending += d
    let i
    while ((i = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, i)
      pending = pending.slice(i + 1)
      if (waiters.length) waiters.shift()(line)
      else queue.push(line)
    }
  })
  return {
    child,
    nextLine(timeoutMs = 10_000) {
      if (queue.length) return Promise.resolve(queue.shift())
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no line from ${path.basename(file)} within ${timeoutMs} ms`)), timeoutMs)
        waiters.push(line => { clearTimeout(t); resolve(line) })
      })
    },
    write(s) { child.stdin.write(s) },
    end() { child.stdin.end() },
    kill() { try { child.kill('SIGKILL') } catch { /* gone */ } },
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms))

/** True while `pid` exists (signal 0). */
export function alive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

export async function waitGone(pid, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs
  while (alive(pid)) {
    if (Date.now() > end) return false
    await sleep(2)
  }
  return true
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return NaN
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[i]
}

export function stats(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b)
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  return { n: s.length, p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), max: s[s.length - 1], mean }
}

export const fmt = x => (x < 1 ? x.toFixed(3) : x.toFixed(2))

/** Ask peer-exe (approach a) about the socket. */
export async function peerViaExe(socket, extra = []) {
  const args = []
  for (const m of MARKERS) args.push('--marker', m)
  const r = await runOnce(BIN.peerExe, [...args, ...extra], { stdio3: socket })
  return JSON.parse(r.out)
}

let results = []
export function check(name, ok, detail = '') {
  results.push({ name, ok })
  const tag = ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL'
  console.log(`${tag}  ${name}${detail ? `  -- ${detail}` : ''}`)
  return ok
}
export function summary() {
  const failed = results.filter(r => r.ok === false).length
  return { failed, total: results.length }
}
