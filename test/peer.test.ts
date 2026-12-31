/**
 * The kernel peer identity (ARCHITECTURE §8.1, §8.2, §12.2) against the real helper (native/helper/bin, built by
 * native/helper/build.sh; skipped when it is not built), with node clients this test starts on a Unix socket it
 * serves: the client's identity and verified chain, markers matched on the client only, `peer_gone` for a client that
 * left before the capture, the socket resumed after the call (the client's end and close still arrive and
 * server.close() completes), an adopted (orphaned) client, session binding through insideSession (and a user grant
 * bound to a session root against a double fork away from it), and `proc_exit` for a killed child through the helper's
 * `watch` and helperExitWatcher. No UI: `peer` and `watch` never show anything.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Helper, type HelperWatch, type ProcExitWhy } from '../src/native/helper.js'
import { defaultPeerIdentityProvider, helperExitWatcher, inspectPeerAnswer } from '../src/native/peer.js'
import { detectAgent, insideSession } from '../src/agent/detect.js'
import { GrantStore, grantEligible } from '../src/agent/grants.js'
import type { PeerIdentity, PeerIdentityProvider, ProcessInfo, ProcessRef } from '../src/types.js'
import { DEFAULT_SETTINGS } from '../src/types.js'

const REAL_HELPER = fileURLToPath(new URL('../native/helper/bin/locket-helper', import.meta.url))
const HAS_REAL_HELPER = process.platform === 'darwin' && fs.existsSync(REAL_HELPER)

/**
 * The client: connects, says hi, then obeys `bye` (end), `exit`, `spawn` (a copy of itself, which connects too),
 * `detach` (a copy of itself through `sh -c '… &'`: the shell exits at once, so launchd adopts the copy).
 */
const CLIENT = `
const net = require('node:net')
const { spawn } = require('node:child_process')
const sock = process.argv[2]
const s = net.connect(sock, () => {
  s.write('hi ' + process.pid + '\\n', () => { if (process.env.LS_EXIT_NOW === '1') { s.destroy(); process.exit(0) } })
})
s.on('data', d => {
  for (const cmd of String(d).split('\\n')) {
    if (cmd === 'bye') s.end()
    if (cmd === 'exit') process.exit(0)
    if (cmd === 'spawn') spawn(process.execPath, [__filename, sock], { stdio: 'ignore', env: { PATH: process.env.PATH } })
    if (cmd === 'detach') spawn('/bin/sh', ['-c', '"$0" "$1" "$2" </dev/null >/dev/null 2>&1 &', process.execPath, __filename, sock], { stdio: 'ignore', env: { PATH: process.env.PATH } })
  }
})
s.on('close', () => process.exit(0))
s.on('error', () => process.exit(1))
setInterval(() => {}, 1 << 30)
`

let dir: string
let clientScript: string
let server: net.Server
let sock: string
let queue: net.Socket[]
let waiters: Array<(s: net.Socket) => void>
const children: ChildProcess[] = []
const pids: number[] = []
const sockets: net.Socket[] = []

beforeEach(async () => {
  // Under /tmp: Unix socket paths are limited to 104 bytes and $TMPDIR can be long.
  dir = await fsp.mkdtemp('/tmp/ls-peer-')
  clientScript = path.join(dir, 'client.cjs')
  await fsp.writeFile(clientScript, CLIENT)
  sock = path.join(dir, 's')
  queue = []
  waiters = []
  server = net.createServer({ pauseOnConnect: true }, s => {
    sockets.push(s)
    const w = waiters.shift()
    if (w) w(s)
    else queue.push(s)
  })
  await new Promise<void>(r => server.listen(sock, () => r()))
})

afterEach(async () => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const s of sockets.splice(0)) s.destroy()
  if (server.listening) await new Promise<void>(r => server.close(() => r()))
  await fsp.rm(dir, { recursive: true, force: true })
})

function accepted(): Promise<net.Socket> {
  const s = queue.shift()
  if (s !== undefined) return Promise.resolve(s)
  return new Promise(r => waiters.push(r))
}

function client(env: Record<string, string> = {}): ChildProcess {
  const c = spawn(process.execPath, [clientScript, sock], { stdio: 'ignore', env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', ...env } })
  children.push(c)
  return c
}

function exited(c: ChildProcess): Promise<void> {
  return c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise(r => c.once('exit', () => r()))
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: nothing within ${ms} ms`)), ms) })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

function verified(id: PeerIdentity | null): Extract<PeerIdentity, { verified: true }> {
  if (id === null) throw new Error('identity is null (client gone)')
  if (!id.verified) throw new Error(`unverified: ${id.reason} (${id.detail})`)
  return id
}

function refOf(p: ProcessInfo): ProcessRef {
  return { pid: p.pid, uniqueid: p.uniqueid, start: p.start }
}

describe.skipIf(!HAS_REAL_HELPER)('kernel peer identity through the real helper', () => {
  let helper: Helper
  let provider: PeerIdentityProvider<net.Socket>

  beforeEach(async () => {
    helper = new Helper(REAL_HELPER)
    const v = await helper.version()
    if (v.type !== 'version' || v.protocol !== 2) throw new Error(`native/helper/bin is not a protocol-2 build: ${JSON.stringify(v)}`)
    provider = defaultPeerIdentityProvider({ helper })!
  })

  afterEach(async () => {
    await provider?.close()
  })

  it('the default provider over a found helper is the kernel provider; without a helper there is none', () => {
    expect(provider.kind).toBe('kernel')
    expect(defaultPeerIdentityProvider({ helper: null })).toBeNull()
  })

  it('identifies the client: its own pid and uid, then this process, then up to launchd, every link verified', async () => {
    const c = client()
    const s = await accepted()
    const id = verified(await provider.identify(s, { markers: [] }))
    expect(id.peer).toEqual({ pid: c.pid, pidversion: id.chain[0]!.pidversion, uid: process.getuid!() })
    const [peer, parent] = id.chain
    expect(peer).toMatchObject({ pid: c.pid, ppid: process.pid, link: 'peer', env: 'read', uid: process.getuid!(), path: fs.realpathSync(process.execPath), script: clientScript, markers: [] })
    expect(peer!.argv0).toBe(process.execPath)
    expect(parent).toMatchObject({ pid: process.pid, link: 'parent', markers: [] })   // env: read, or hidden (vitest's fork starts empty)
    expect(peer!.puniqueid).toBe(parent!.uniqueid)
    const last = id.chain[id.chain.length - 1]!
    expect(last).toMatchObject({ pid: 1, ppid: 0, uid: 0, name: 'launchd', env: 'unreadable', argv0: null, markers: [] })
    for (let i = 1; i < id.chain.length; i++) {
      const child = id.chain[i - 1]!
      const p = id.chain[i]!
      if (p.link === 'parent') expect([child.ppid, child.puniqueid]).toEqual([p.pid, p.uniqueid])
      else expect([p.link, p.pid, child.ppid]).toEqual(['adopted', 1, 1])
    }
    // Two captures of the same client agree on who it is.
    const again = verified(await provider.identify(s, { markers: [] }))
    expect(refOf(again.chain[0]!)).toEqual(refOf(peer!))
  })

  it('markers are matched on the client only: NAME=VALUE exactly, NAME present, in the order sent', async () => {
    const value = randomBytes(6).toString('hex')
    expect(process.env['LS_PEER_TEST']).toBeUndefined()
    client({ LS_PEER_TEST: value })
    const s = await accepted()
    const markers = ['LS_PEER_ABSENT', `LS_PEER_TEST=${value}`, 'LS_PEER_TEST=other', 'LS_PEER_TEST']
    const id = verified(await provider.identify(s, { markers }))
    expect(id.chain[0]!.markers).toEqual([`LS_PEER_TEST=${value}`, 'LS_PEER_TEST'])
    expect(id.chain.slice(1).every(p => p.markers.length === 0)).toBe(true)
  })

  it('a client that exited before the capture: peer_gone, so the provider resolves null (the request is skipped)', async () => {
    const c = client({ LS_EXIT_NOW: '1' })
    const s = await accepted()
    await exited(c)
    expect(s.destroyed).toBe(false)   // paused: the kernel path runs, not the destroyed-socket shortcut
    expect(await helper.peer(s, [])).toEqual({ type: 'peer', complete: false, reason: 'peer_gone', peer: null, chain: [] })
    expect(await provider.identify(s, { markers: [] })).toBeNull()
  })

  it('the socket is resumed after the call: data, the client\'s end and close reach the server, and server.close() completes', async () => {
    const c = client()
    const s = await accepted()
    verified(await provider.identify(s, { markers: [] }))
    let received = ''
    s.on('data', d => { received += String(d) })
    const ended = new Promise<void>(r => s.once('end', () => r()))
    const closed = new Promise<void>(r => s.once('close', () => r()))
    s.write('bye\n')
    await within(ended, 3000, 'end')
    await within(closed, 3000, 'close')
    expect(received).toBe(`hi ${c.pid}\n`)
    await within(new Promise<void>(r => server.close(() => r())), 3000, 'server.close()')
    expect(server.listening).toBe(false)
  })

  it('an orphaned client (its parent exited, as for tmux servers and nohup): [client, launchd], link adopted, verified', async () => {
    const sh = spawn('/bin/sh', ['-c', '"$0" "$1" "$2" </dev/null >/dev/null 2>&1 & echo $!; sleep 0.5', process.execPath, clientScript, sock],
      { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    sh.stdout!.on('data', d => { out += String(d) })
    await exited(sh)
    const orphan = Number(out.trim())
    pids.push(orphan)
    const s = await accepted()
    const id = verified(await provider.identify(s, { markers: [] }))
    expect(id.chain.map(p => [p.pid, p.link])).toEqual([[orphan, 'peer'], [1, 'adopted']])
    expect(id.chain[0]!.ppid).toBe(1)
    expect(id.chain[0]!.puniqueid).not.toBe(id.chain[1]!.uniqueid)
  })

  it('session binding: a process the root started is inside its session, another client is not (insideSession)', async () => {
    const root = client()
    const rs = await accepted()
    const rootId = verified(await provider.identify(rs, { markers: [] }))
    const ref = refOf(rootId.chain[0]!)
    rs.write('spawn\n')
    const gs = await accepted()
    const grandchild = verified(await provider.identify(gs, { markers: [] }))
    pids.push(grandchild.peer.pid)
    expect(grandchild.chain[1]!.pid).toBe(root.pid)
    expect(insideSession(grandchild, ref)).toBe(true)
    client()
    const os_ = await accepted()
    const other = verified(await provider.identify(os_, { markers: [] }))
    expect(insideSession(other, ref)).toBe(false)
    expect(insideSession(grandchild, { ...ref, uniqueid: ref.uniqueid + 1 })).toBe(false)
    expect(insideSession(grandchild, { ...ref, start: ref.start + 1 })).toBe(false)
  })

  it('a user grant bound to a session root covers a process it starts, not the same program double-forked away from it', async () => {
    const root = client()
    const rs = await accepted()
    const rootId = verified(await provider.identify(rs, { markers: [] }))
    const r = rootId.chain[0]!
    const grants = new GrantStore()
    const now = Date.now()
    grants.add({ type: 'minutes', minutes: 15 }, 'write', 'p-api', 'staging', 'all', { requester: 'test', root: { ...refOf(r), name: 'node', path: r.path } }, now)
    rs.write('spawn\n')
    const child = verified(await provider.identify(await accepted(), { markers: [] }))
    pids.push(child.peer.pid)
    expect(child.chain[1]!.pid).toBe(root.pid)
    expect(grants.coveringWrite('p-api', 'staging', child, now)).not.toBeNull()
    rs.write('detach\n')
    const ds = await accepted()
    let detached = verified(await provider.identify(ds, { markers: [] }))
    pids.push(detached.peer.pid)
    // Read again until the intermediate shell has exited and launchd has adopted the copy.
    for (let i = 0; i < 300 && detached.chain[1]!.pid !== 1; i++) {
      await new Promise(res => setTimeout(res, 10))
      detached = verified(await provider.identify(ds, { markers: [] }))
    }
    // launchd's link is `adopted`, or `parent` when the kernel already records launchd as the parent: either way the
    // root is gone from the chain.
    expect(detached.chain.map(p => p.pid)).toEqual([detached.peer.pid, 1])
    expect(detached.chain[0]!.ppid).toBe(1)
    const d = detectAgent(detached, DEFAULT_SETTINGS)
    expect([d.agent, d.root, grantEligible(detached, d)]).toEqual([null, null, true])   // agent-free, but no session
    expect(grants.coveringWrite('p-api', 'staging', detached, now)).toBeNull()
  })

  it('a raw answer passes every §8.1 check (inspectPeerAnswer) with the markers sent and our uid', async () => {
    client({ LS_PEER_TEST: '1' })
    const s = await accepted()
    const raw = await helper.peer(s, ['LS_PEER_TEST=1'])
    if (raw.type !== 'peer') throw new Error(raw.message)
    expect(inspectPeerAnswer(raw, { markers: ['LS_PEER_TEST=1'], uid: process.getuid!() }).kind).toBe('verified')
    expect(inspectPeerAnswer(raw, { markers: [], uid: process.getuid!() }).kind).toBe('invalid')   // a marker not sent
    expect(inspectPeerAnswer(raw, { markers: ['LS_PEER_TEST=1'], uid: process.getuid!() + 1 }).kind).toBe('invalid')
  })

  it('proc_exit for a killed child (exit), and gone at once for a reused pid or one already gone', async () => {
    const w: HelperWatch = helper.watch(() => undefined)
    try {
      expect(await within(w.ready, 3000, 'watch ready')).toBe(true)
      const events: Array<[string, ProcExitWhy]> = []
      w.onProcExit = (id, why) => { events.push([id, why]) }
      const c = client()
      const s = await accepted()
      const info = verified(await provider.identify(s, { markers: [] })).chain[0]!
      expect(w.watchPid('live', info.pid, info.uniqueid)).toBe(true)
      expect(w.watchPid('reused', info.pid, info.uniqueid + 1)).toBe(true)
      const dead = client()
      const ds = await accepted()
      const deadInfo = verified(await provider.identify(ds, { markers: [] })).chain[0]!
      dead.kill('SIGKILL')
      await exited(dead)
      expect(w.watchPid('dead', deadInfo.pid, deadInfo.uniqueid)).toBe(true)
      const deadline = Date.now() + 3000
      while (events.length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
      expect(events.sort()).toEqual([['dead', 'gone'], ['reused', 'gone']])
      const killed = Date.now()
      c.kill('SIGKILL')
      while (events.length < 3 && Date.now() < killed + 3000) await new Promise(r => setTimeout(r, 10))
      expect(events[2]).toEqual(['live', 'exit'])
      expect(Date.now() - killed).toBeLessThan(1500)
    } finally {
      w.stop()
      await within(w.exited, 3000, 'watch exit')
    }
  })

  it('helperExitWatcher over the real watch: onExit fires once when a session root is killed', async () => {
    const w = helper.watch(() => undefined)
    const watcher = helperExitWatcher(() => w)
    try {
      expect(await within(w.ready, 3000, 'watch ready')).toBe(true)
      const c = client()
      const s = await accepted()
      const ref = refOf(verified(await provider.identify(s, { markers: [] })).chain[0]!)
      let fired = 0
      const once = new Promise<void>(r => watcher.watch(ref, () => { fired += 1; r() }))
      await new Promise(r => setTimeout(r, 100))
      expect(fired).toBe(0)
      c.kill('SIGKILL')
      await within(once, 3000, 'onExit')
      await new Promise(r => setTimeout(r, 200))
      expect(fired).toBe(1)
      expect(watcher.size).toBe(0)
    } finally {
      watcher.close()
      w.stop()
      await within(w.exited, 3000, 'watch exit')
    }
  })
})
