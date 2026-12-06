/**
 * src/native/peer.ts: validatePeerAnswer (every check of ARCHITECTURE §8.1 rejected once, the spike's sample answer
 * accepted, adopted edges), the fail-closed mapping, helperExitWatcher over the fake helper's `watch`, and the
 * helper-backed provider over a real Unix socket (fd 3, then socket.resume()). No real helper, no `ps`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RESYNC_MS, defaultPeerIdentityProvider, helperExitWatcher, helperPeerIdentityProvider, identityFromPeerAnswer,
  inspectPeerAnswer, unverifiedIdentity, validatePeerAnswer,
} from '../src/native/peer.js'
import { Helper } from '../src/native/helper.js'
import type { HelperWatch, ProcExitWhy } from '../src/native/helper.js'
import type { PeerIdentity } from '../src/types.js'
import { CLAUDE_MARKERS, CLAUDE_NATIVE, HUMAN_TMUX, SPIKE_ANSWER, peerAnswerJson, refOf } from './fixtures/fake-peer.js'

const FAKE_HELPER = fileURLToPath(new URL('./fixtures/fake-helper', import.meta.url))
const UID = typeof process.getuid === 'function' ? process.getuid() : 501
const SENT = { markers: CLAUDE_MARKERS, uid: UID }

type Json = Record<string, unknown>
type Item = Record<string, unknown>

function sample(): Json {
  return structuredClone(SPIKE_ANSWER)
}
function items(a: Json): Item[] {
  return a['chain'] as Item[]
}
function invalid(a: unknown, sent = SENT): string {
  const c = inspectPeerAnswer(a, sent)
  if (c.kind !== 'invalid') throw new Error(`expected invalid, got ${c.kind}`)
  expect(validatePeerAnswer(a, sent)).toEqual(unverifiedIdentity('helper_failed'))
  return c.why
}

describe('validatePeerAnswer: accepted answers', () => {
  it('carries native window attestation only from a complete valid helper answer', () => {
    expect(validatePeerAnswer(sample(), SENT)).not.toHaveProperty('nativeWindow')
    expect(validatePeerAnswer({ ...sample(), nativeWindow: false }, SENT)).not.toHaveProperty('nativeWindow')
    expect(validatePeerAnswer({ ...sample(), nativeWindow: true }, SENT)).toMatchObject({ verified: true, nativeWindow: true })
    expect(validatePeerAnswer({ ...sample(), nativeWindow: true, complete: false, reason: 'link_broken' }, SENT)).not.toHaveProperty('nativeWindow')
    const wrongUser = { ...sample(), nativeWindow: true }
    ;(wrongUser['peer'] as Json)['euid'] = UID + 1
    expect(validatePeerAnswer(wrongUser, SENT)).toMatchObject({ verified: false })
  })
  it('accepts CLI attestation only from a valid, complete helper answer', () => {
    expect(validatePeerAnswer(sample(), SENT)).not.toHaveProperty('trustedCLI')
    expect(validatePeerAnswer({ ...sample(), trustedCLI: true }, SENT)).toMatchObject({ verified: true, trustedCLI: true })
    expect(validatePeerAnswer({ ...sample(), trustedCLI: true, complete: false, reason: 'link_broken' }, SENT)).not.toHaveProperty('trustedCLI')
    expect(invalid({ ...sample(), trustedCLI: 1 })).toBe('trustedCLI')
  })

  it('the spike\'s sample answer (README "Proposed JSON", launchd without argv0/script keys)', () => {
    const id = validatePeerAnswer(sample(), SENT)
    if (!id.verified) throw new Error(id.detail)
    expect(id.peer).toEqual({ pid: 66342, pidversion: 24773598, uid: UID })
    expect(id.chain).toHaveLength(7)
    expect(id.chain[0]!.markers).toEqual(['CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT'])
    expect(id.chain[1]!.script).toBeNull()                 // absent key → null
    expect(id.chain[6]).toMatchObject({ pid: 1, argv0: null, script: null, env: 'unreadable' })
    // Extra keys of the answer or the items are not carried over.
    const extra = sample()
    extra['diagnostics'] = { alt: 1 }
    ;(items(extra)[0]!)['envnames'] = ['X']
    const id2 = validatePeerAnswer(extra, SENT) as Extract<PeerIdentity, { verified: true }>
    expect(Object.keys(id2.chain[0]!).sort()).toEqual(Object.keys(id.chain[0]!).sort())
    expect(id2.chain[0]).not.toHaveProperty('envnames')
  })

  it('an adopted edge (tmux server): parent launchd, child ppid 1, puniqueid naming the exited parent', () => {
    const a = peerAnswerJson(HUMAN_TMUX)
    const tmux = items(a)[2]!
    expect(tmux['ppid']).toBe(1)
    expect(tmux['puniqueid']).not.toBe(1)
    expect(items(a)[3]!['link']).toBe('adopted')
    expect(validatePeerAnswer(a, SENT).verified).toBe(true)
  })

  it('the shortest chain: the peer and launchd', () => {
    const a = sample()
    const chain = items(a)
    a['chain'] = [{ ...chain[0]!, ppid: 1, puniqueid: 1 }, chain[6]!]
    expect(validatePeerAnswer(a, SENT).verified).toBe(true)
  })
})

describe('validatePeerAnswer: every check rejected once', () => {
  const cases: Array<[string, (a: Json) => void, RegExp]> = [
    ['not a peer answer', a => { a['type'] = 'peers' }, /^type$/],
    ['complete missing', a => { delete a['complete'] }, /^complete$/],
    ['native window attestation is not a boolean', a => { a['nativeWindow'] = 'true' }, /^nativeWindow$/],
    ['complete with a reason', a => { a['reason'] = 'peer_gone' }, /^reason$/],
    ['no peer token', a => { delete a['peer'] }, /^peer$/],
    ['peer pid 0', a => { (a['peer'] as Json)['pid'] = 0 }, /peer\.pid/],
    ['peer pid 100000', a => { (a['peer'] as Json)['pid'] = 100_000 }, /peer\.pid/],
    ['peer pidversion negative', a => { (a['peer'] as Json)['pidversion'] = -1 }, /peer\.pidversion/],
    ['peer euid a string', a => { (a['peer'] as Json)['euid'] = '501' }, /peer\.euid/],
    ['peer egid fractional', a => { (a['peer'] as Json)['egid'] = 20.5 }, /peer\.egid/],
    ['chain of 1', a => { a['chain'] = [items(a)[0]] }, /^chain$/],
    ['chain of 65', a => { a['chain'] = Array.from({ length: 65 }, () => items(a)[0]) }, /^chain$/],
    ['chain not an array', a => { a['chain'] = {} }, /^chain$/],
    ['item pid 100000', a => { items(a)[1]!['pid'] = 100_000 }, /chain\[1\]\.pid/],
    ['item ppid negative', a => { items(a)[1]!['ppid'] = -1 }, /chain\[1\]\.ppid/],
    ['item uniqueid unsafe', a => { items(a)[2]!['uniqueid'] = 2 ** 60 }, /chain\[2\]\.uniqueid/],
    ['item start a string', a => { items(a)[2]!['start'] = '1794141246357487' }, /chain\[2\]\.start/],
    ['item uid above 32 bits', a => { items(a)[2]!['uid'] = 2 ** 33 }, /chain\[2\]\.uid/],
    ['item name over 1024 bytes', a => { items(a)[1]!['name'] = 'é'.repeat(513) }, /chain\[1\]\.name/],
    ['item comm missing', a => { delete items(a)[1]!['comm'] }, /chain\[1\]\.comm/],
    ['item path a number', a => { items(a)[1]!['path'] = 7 }, /chain\[1\]\.path/],
    ['item script over 1024 bytes', a => { items(a)[0]!['script'] = 'x'.repeat(1025) }, /chain\[0\]\.script/],
    ['item env unknown', a => { items(a)[1]!['env'] = 'secret' }, /chain\[1\]\.env/],
    ['item 33 markers', a => { items(a)[0]!['markers'] = Array.from({ length: 33 }, () => 'AI_AGENT') }, /chain\[0\]\.markers/],
    ['item link unknown', a => { items(a)[1]!['link'] = 'child' }, /chain\[1\]\.link/],
    ['chain[0] another pid', a => { (a['peer'] as Json)['pid'] = 66343 }, /not the audited peer/],
    ['chain[0] another pidversion (an exec or a reused pid)', a => { (a['peer'] as Json)['pidversion'] = 24773599 }, /not the audited peer/],
    ['chain[0] link parent', a => { items(a)[0]!['link'] = 'parent' }, /chain\[0\]\.link/],
    ['a peer link further up', a => { items(a)[2]!['link'] = 'peer' }, /chain\[2\]\.link/],
    ['child.ppid ≠ parent.pid', a => { items(a)[1]!['ppid'] = 84196 }, /chain\[2\] is not the parent of chain\[1\]/],
    ['child.puniqueid ≠ parent.uniqueid', a => { items(a)[1]!['puniqueid'] = 12610620 }, /chain\[2\] is not the parent of chain\[1\]/],
    ['adopted by a process other than launchd', a => { items(a)[2]!['link'] = 'adopted' }, /adoption by a process other than launchd/],
    ['adopted, but the child\'s ppid is not 1', a => {
      const c = items(a)
      c[5]!['puniqueid'] = 999
      c[6]!['link'] = 'adopted'
      c[5]!['ppid'] = 20010
    }, /adoption by a process other than launchd/],
    ['the chain does not end at launchd', a => { a['chain'] = items(a).slice(0, 6) }, /does not end at launchd/],
    ['markers on a hidden environment', a => { items(a)[1]!['markers'] = ['AI_AGENT'] }, /markers without a readable environment/],
    ['markers on an unreadable environment', a => { items(a)[6]!['markers'] = ['AI_AGENT'] }, /markers without a readable environment/],
    ['a marker that was not sent', a => { items(a)[0]!['markers'] = ['CLAUDECODE=1', 'GEMINI_CLI=1'] }, /not sent/],
    ['a marker twice', a => { items(a)[0]!['markers'] = ['AI_AGENT', 'AI_AGENT'] }, /repeats/],
    ['another user\'s process', a => { (a['peer'] as Json)['euid'] = UID + 1 }, /another user/],
  ]
  for (const [name, mutate, why] of cases) {
    it(name, () => {
      const a = sample()
      mutate(a)
      expect(invalid(a)).toMatch(why)
    })
  }

  it('launchd in the middle of the chain', () => {
    const a = sample()
    const c = items(a)
    // peer ← launchd ← (more): launchd's ppid is 0, so nothing can follow it; the check names it either way.
    a['chain'] = [{ ...c[0]!, ppid: 1, puniqueid: 1 }, c[6]!, c[6]!]
    expect(invalid(a)).toMatch(/launchd|parent/)
  })

  it('non-objects', () => {
    for (const raw of [null, undefined, 'peer', 42, [], { type: 'error', code: 'peer_unavailable' }]) expect(invalid(raw)).toBeTypeOf('string')
  })
})

describe('the fail-closed mapping', () => {
  it('incomplete chains: peer_gone → null (client gone), the other reasons → unverified with their reason', () => {
    const inc = (reason: string) => ({ type: 'peer', complete: false, reason, peer: null, chain: [] })
    expect(identityFromPeerAnswer(inc('peer_gone'), SENT)).toBeNull()
    expect(inspectPeerAnswer(inc('peer_gone'), SENT)).toEqual({ kind: 'peer_gone' })
    for (const reason of ['pid_reused', 'link_broken', 'too_deep'] as const) {
      expect(identityFromPeerAnswer(inc(reason), SENT)).toEqual(unverifiedIdentity(reason))
      expect(validatePeerAnswer(inc(reason), SENT)).toEqual(unverifiedIdentity(reason))
    }
    // The §7 signature has no null: peer_gone is helper_failed there.
    expect(validatePeerAnswer(inc('peer_gone'), SENT)).toEqual(unverifiedIdentity('helper_failed'))
    // An incomplete answer's chain is never used, even a plausible one.
    const partial = { ...sample(), complete: false, reason: 'link_broken' }
    expect(validatePeerAnswer(partial, SENT)).toEqual(unverifiedIdentity('link_broken'))
    expect(inspectPeerAnswer({ type: 'peer', complete: false, reason: 'bored' }, SENT).kind).toBe('invalid')
  })

  it('the unverified details are the §8.1 lines', () => {
    expect(unverifiedIdentity('no_helper')).toEqual({ verified: false, reason: 'no_helper', detail: 'the native helper is not available, so the calling process cannot be verified' })
    expect(unverifiedIdentity('too_deep').detail).toBe('the calling process is nested too deeply to verify')
  })

  it('the default provider: none without a helper, the kernel provider over a helper', () => {
    expect(defaultPeerIdentityProvider({ helper: null })).toBeNull()
    expect(defaultPeerIdentityProvider({ helper: new Helper(FAKE_HELPER) })?.kind).toBe('kernel')
  })
})

// ---------------------------------------------------------------------------
// Over the fake helper

let dir: string
let logFile: string
let exitFile: string
const cleanups: Array<() => void | Promise<void>> = []

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ls-p-'))
  logFile = path.join(dir, 'log.jsonl')
  exitFile = path.join(dir, 'exits')
  await fsp.writeFile(exitFile, '')
})

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  await fsp.rm(dir, { recursive: true, force: true })
})

async function until<T>(check: () => T | Promise<T>, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 20))
  }
}

async function logged(sub: string): Promise<Array<{ request: Json }>> {
  let text = ''
  try { text = await fsp.readFile(logFile, 'utf8') } catch { return [] }
  return text.split('\n').filter(l => l !== '').map(l => JSON.parse(l) as { sub: string; request: Json }).filter(l => l.sub === sub)
}

function fakeHelper(env: Record<string, string> = {}, opts: { peerTimeoutMs?: number } = {}): Helper {
  return new Helper(FAKE_HELPER, { ...opts, extraEnv: { FAKE_HELPER_LOG: logFile, FAKE_HELPER_EXIT_FILE: exitFile, ...env } })
}

function startWatch(h: Helper): HelperWatch {
  const w = h.watch(() => undefined)
  cleanups.push(async () => { w.stop(); await w.exited })
  return w
}

describe('helperExitWatcher over the fake helper\'s watch', () => {
  it('sends watch_pid with pid and uniqueid; proc_exit fires onExit once; stop sends unwatch_pid', async () => {
    const w = startWatch(fakeHelper())
    const exits = helperExitWatcher(() => w)
    cleanups.push(() => exits.close())
    const root = refOf(CLAUDE_NATIVE.chain[2]!)
    const fired: string[] = []
    exits.watch(root, () => fired.push('a'))
    const other = exits.watch({ pid: 5100, uniqueid: 5_100_007, start: 1 }, () => fired.push('b'))
    await until(async () => (await logged('watch_pid')).length === 2)
    expect((await logged('watch_pid')).map(l => [l.request['pid'], l.request['uniqueid']])).toEqual([[4242, root.uniqueid], [5100, 5_100_007]])
    other.stop()
    await until(async () => (await logged('unwatch_pid')).length === 1)
    await fsp.appendFile(exitFile, '4242\n5100\n')
    await until(() => fired.length === 1)
    await new Promise(r => setTimeout(r, 100))
    expect(fired).toEqual(['a'])
    expect(exits.size).toBe(0)
  })

  it('a root already gone is reported at once (gone)', async () => {
    const w = startWatch(fakeHelper())
    const exits = helperExitWatcher(() => w)
    cleanups.push(() => exits.close())
    await w.ready
    await fsp.appendFile(exitFile, '4242 gone\n')
    await new Promise(r => setTimeout(r, 100))
    let fired = 0
    exits.watch({ pid: 4242, uniqueid: 1, start: 1 }, () => { fired++ })
    await until(() => fired === 1)
  })

  it('watches made while no watch runs are sent once one is ready; a restarted watch gets every live one again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      let current: HelperWatch | null = null
      const exits = helperExitWatcher(() => current)
      cleanups.push(() => exits.close())
      const fired: number[] = []
      exits.watch({ pid: 4242, uniqueid: 7, start: 1 }, () => fired.push(4242))
      exits.watch({ pid: 4343, uniqueid: 8, start: 1 }, () => fired.push(4343))
      const first = startWatch(fakeHelper())
      current = first
      await first.ready
      vi.advanceTimersByTime(RESYNC_MS)
      await until(async () => (await logged('watch_pid')).length === 2)

      // The helper's watch dies; a new one starts: both watches are sent again to it.
      first.stop()
      await first.exited
      const second = startWatch(fakeHelper())
      current = second
      await second.ready
      vi.advanceTimersByTime(RESYNC_MS)
      await until(async () => (await logged('watch_pid')).length === 4)
      await fsp.appendFile(exitFile, '4343\n')
      await until(() => fired.length === 1)
      expect(fired).toEqual([4343])
      expect(exits.size).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sync() picks up a new watch at once; close() forgets everything', async () => {
    let current: HelperWatch | null = null
    const exits = helperExitWatcher(() => current)
    let fired = 0
    exits.watch({ pid: 4242, uniqueid: 7, start: 1 }, () => { fired++ })
    current = startWatch(fakeHelper())
    exits.sync()
    await until(async () => (await logged('watch_pid')).length === 1)
    exits.close()
    await fsp.appendFile(exitFile, '4242\n')
    await new Promise(r => setTimeout(r, 150))
    expect(fired).toBe(0)
    expect(exits.size).toBe(0)
  })
})

describe('HelperWatch.watchPid / unwatchPid / onProcExit (helper.ts)', () => {
  it('lines before ready are queued; invalid arguments refused; unknown ids ignored; each id fires once', async () => {
    const w = startWatch(fakeHelper())
    const seen: Array<[string, ProcExitWhy]> = []
    w.onProcExit = (id, why) => seen.push([id, why])
    expect(w.watchPid('early', 4242, 9)).toBe(true)       // before ready: queued
    expect(w.watchPid('bad id!', 4242, 9)).toBe(false)
    expect(w.watchPid('x', 0, 9)).toBe(false)
    expect(w.watchPid('x', 4242, -1)).toBe(false)
    expect(w.unwatchPid('never')).toBe(false)
    expect(await w.ready).toBe(true)
    await until(async () => (await logged('watch_pid')).length === 1)
    expect(w.watchPid('late', 4242, 9)).toBe(true)
    await until(async () => (await logged('watch_pid')).length === 2)
    await fsp.appendFile(exitFile, 'id late gone\n{"not":"a pid line"}\n')
    await until(() => seen.length === 1)
    await fsp.appendFile(exitFile, '4242\n')
    await until(() => seen.length === 2)
    expect(seen).toEqual([['late', 'gone'], ['early', 'exit']])
    expect(w.unwatchPid('early')).toBe(false)              // already fired
    w.stop()
    expect(w.watchPid('after', 4242, 9)).toBe(false)
  })
})

describe('helperPeerIdentityProvider over the fake helper (a real socket as fd 3)', () => {
  let server: net.Server
  let sockPath: string
  let accepted: net.Socket[]

  beforeEach(async () => {
    sockPath = path.join(dir, 's.sock')
    accepted = []
    server = net.createServer(s => { accepted.push(s) })
    await new Promise<void>(r => server.listen(sockPath, () => r()))
  })

  afterEach(async () => {
    for (const s of accepted) s.destroy()
    await new Promise<void>(r => server.close(() => r()))
  })

  async function connect(): Promise<{ client: net.Socket; conn: net.Socket }> {
    const client = net.connect(sockPath)
    await new Promise<void>(r => client.once('connect', () => r()))
    const conn = await until(() => accepted.at(-1))
    return { client, conn }
  }

  it('verified identity from the answer; the socket is resumed afterwards (data, end and close still arrive; server.close completes)', async () => {
    const peerFile = path.join(dir, 'peer.json')
    await fsp.writeFile(peerFile, JSON.stringify(peerAnswerJson(CLAUDE_NATIVE)))
    const provider = helperPeerIdentityProvider(fakeHelper({ FAKE_HELPER_PEER: peerFile }))
    const { client, conn } = await connect()
    const received: string[] = []
    let ended = false
    let closed = false
    conn.on('data', d => received.push(String(d)))
    conn.on('end', () => { ended = true; conn.end() })
    conn.on('close', () => { closed = true })
    const id = await provider.identify(conn, { markers: CLAUDE_MARKERS })
    expect(id).toEqual(CLAUDE_NATIVE)
    const call = (await logged('peer'))[0]!
    expect(call.request).toEqual({ markers: CLAUDE_MARKERS, fd3: 'socket' })
    client.write('after the capture\n')
    client.end()
    await until(() => ended && closed)
    expect(received.join('')).toBe('after the capture\n')
    await provider.close()
  })

  it('fails closed: an answer that fails a check, an error answer, a timeout, a crash; peer_gone resolves null', async () => {
    const failures: string[] = []
    const run = async (env: Record<string, string>, opts: { peerTimeoutMs?: number } = {}) => {
      const provider = helperPeerIdentityProvider(fakeHelper(env, opts), { onFailure: w => failures.push(w) })
      const { client, conn } = await connect()
      const id = await provider.identify(conn, { markers: CLAUDE_MARKERS })
      client.destroy()
      return id
    }
    const wrongUser = peerAnswerJson(CLAUDE_NATIVE, { euid: UID + 1 })
    expect(await run({ FAKE_HELPER_PEER: JSON.stringify(wrongUser) })).toEqual(unverifiedIdentity('helper_failed'))
    expect(await run({})).toEqual(unverifiedIdentity('helper_failed'))                         // peer_unavailable
    expect(await run({ FAKE_HELPER_OVERRIDES: '{"peer":"hang"}' }, { peerTimeoutMs: 300 })).toEqual(unverifiedIdentity('helper_failed'))
    expect(await run({ FAKE_HELPER_OVERRIDES: '{"peer":"crash"}' })).toEqual(unverifiedIdentity('helper_failed'))
    expect(await run({ FAKE_HELPER_OVERRIDES: '{"peer":"raw:{\\"type\\":\\"peer\\"}"}' })).toEqual(unverifiedIdentity('helper_failed'))
    expect(await run({ FAKE_HELPER_PEER: JSON.stringify({ type: 'peer', complete: false, reason: 'too_deep', peer: null, chain: [] }) })).toEqual(unverifiedIdentity('too_deep'))
    expect(await run({ FAKE_HELPER_PEER: JSON.stringify({ type: 'peer', complete: false, reason: 'peer_gone', peer: null, chain: [] }) })).toBeNull()
    expect(failures).toEqual(['the peer runs as another user', 'peer_unavailable', 'internal', 'internal', 'internal'])
  })

  it('a socket already destroyed is peer_gone without spawning; close() makes later calls helper_failed', async () => {
    const provider = helperPeerIdentityProvider(fakeHelper({ FAKE_HELPER_PEER: JSON.stringify(peerAnswerJson(CLAUDE_NATIVE)) }))
    const { client, conn } = await connect()
    conn.destroy()
    expect(await provider.identify(conn, { markers: [] })).toBeNull()
    expect(await logged('peer')).toEqual([])
    await provider.close()
    const second = await connect()
    expect(await provider.identify(second.conn, { markers: [] })).toEqual(unverifiedIdentity('helper_failed'))
    client.destroy()
    second.client.destroy()
  })
})
