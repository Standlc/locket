// Check 1a: latency of each way for the Node daemon to get a kernel-verified peer identity + chain.
//   node js/bench.mjs [N=200]
// For each method, one external client (js/client.mjs, a stand-in for the CLI) makes N+10 sequential connections;
// the server times "request line received → identity JSON parsed" and checks that the identity is the client.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { BIN, BUILD, HERE, MARKERS, ROOT, check, cleanup, fmt, runOnce, startServer, stats, summary, tempDir, track } from './lib.mjs'

const N = Number(process.argv[2] ?? 200)
const WARMUP = 10
const require = createRequire(import.meta.url)
const PROD_HELPER = path.resolve(ROOT, '..', 'helper', 'bin', 'load-secrets-helper')
const PROD_PEER = path.join(BUILD, 'prodcopy', 'load-secrets-helper-peer')
const home = tempDir()
const env = { PATH: '/usr/bin:/bin', LOAD_SECRETS_HOME: home, LOAD_SECRETS_HELPER: 'none' }

const markerArgs = MARKERS.flatMap(m => ['--marker', m])

/** method name → { setup(), identify(socket) → parsed JSON (type peer), teardown() } */
const methods = {
  'a-c: spawn peer-exe (C), socket as fd 3': {
    identify: async s => JSON.parse((await runOnce(BIN.peerExe, markerArgs, { stdio3: s, env })).out),
  },
  'a-swift: spawn peer-helper peer (Swift+Foundation), fd 3': {
    identify: async s => JSON.parse((await runOnce(BIN.swift, ['peer'], { stdio3: s, env, input: JSON.stringify({ markers: MARKERS }) + '\n' })).out),
  },
  'a-floor: spawn load-secrets-helper version (AppKit-linked, no work)': {
    skip: () => (fs.existsSync(PROD_HELPER) ? null : 'native/helper/bin/load-secrets-helper not built'),
    identify: async s => {
      const r = await runOnce(PROD_HELPER, ['version'], { stdio3: s, env, input: '{}\n' })
      const v = JSON.parse(r.out)
      return { type: 'floor', version: v }
    },
  },
  'a-prod: spawn helper copy + `peer` subcommand (= production)': {
    skip: () => (fs.existsSync(PROD_PEER) ? null : 'helper copy not built (build.sh prints why)'),
    identify: async s => JSON.parse((await runOnce(PROD_PEER, ['peer'], { stdio3: s, env, input: JSON.stringify({ markers: MARKERS }) + '\n' })).out),
  },
  'b: long-running peer-serve, socket sent over the Node IPC channel': {
    setup() {
      this.child = track(spawn(BIN.peerServe, markerArgs, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env }))
      this.pending = new Map()
      this.seq = 0
      this.child.on('message', m => { const r = this.pending.get(m.id); if (r) { this.pending.delete(m.id); r(m.result) } })
    },
    identify(s) {
      const id = ++this.seq
      return new Promise((resolve, reject) => {
        this.pending.set(id, resolve)
        this.child.send({ id }, s, { keepOpen: true }, e => { if (e) reject(e) })
      })
    },
    teardown() { this.child.disconnect(); this.child.kill() },
  },
  'c: N-API addon, token + chain in-process': {
    setup() { this.addon = require(BIN.addon) },
    identify(s) { return JSON.parse(this.addon.peer(s._handle.fd, MARKERS)) },
  },
  'c-token: N-API addon, token only (accept-time capture)': {
    setup() { this.addon = require(BIN.addon) },
    identify(s) {
      const t = JSON.parse(this.addon.token(s._handle.fd))
      return { ...t, type: t.type === 'token' ? 'peer' : t.type, complete: true }
    },
  },
}

const results = {}
for (const [name, m] of Object.entries(methods)) {
  const why = m.skip?.()
  if (why) { check(`latency ${name}`, null, why); continue }
  m.setup?.()
  const samples = []
  const inner = []
  let bad = 0
  let firstBad = null
  let clientPid = null
  const srv = await startServer(socket => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('error', () => undefined)
    socket.on('data', async d => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(buf.slice(0, i))
      buf = ''
      const t0 = performance.now()
      let j
      try { j = await m.identify(socket) } catch (e) { j = { type: 'error', message: String(e) } }
      const dt = performance.now() - t0
      clientPid ??= req.pid
      const ok = j.type === 'floor' || (j.type === 'peer' && j.peer.pid === req.pid && j.complete === true)
      if (!ok) { bad++; firstBad ??= j }
      if (req.i >= WARMUP) {
        samples.push(dt)
        if (typeof j.us === 'number') inner.push(j.us / 1000)
      }
      socket.end('ok\n')
    })
  })
  const t0 = performance.now()
  const r = await runOnce(process.execPath, [path.join(HERE, 'client.mjs'), srv.sock, String(N + WARMUP)], { timeoutMs: 600_000, env })
  const wall = performance.now() - t0
  if (r.code !== 0) { bad++; firstBad ??= r.err }
  // (b) must not keep server.close() from completing: Node polls the "worker" that received the sockets.
  const closed = await Promise.race([srv.close().then(() => true), new Promise(res => setTimeout(() => res(false), 3000))])
  m.teardown?.()
  const st = stats(samples)
  const inn = inner.length ? stats(inner) : null
  results[name] = { ...st, inner: inn, wall, bad, closed }
  check(`latency ${name}`, bad === 0 && samples.length === N && closed,
    `p50 ${fmt(st.p50)} ms, p95 ${fmt(st.p95)} ms, p99 ${fmt(st.p99)} ms, max ${fmt(st.max)} ms` +
    (inn ? `; native work p50 ${fmt(inn.p50)} ms` : '') + (bad ? `; ${bad} wrong answers, first: ${JSON.stringify(firstBad).slice(0, 300)}` : '') +
    (closed ? '' : '; server.close() did not complete'))
}

fs.writeFileSync(path.join(BUILD, 'bench.json'), JSON.stringify({ n: N, node: process.version, results }, null, 2))
console.log('\n  method'.padEnd(72) + 'p50 ms   p95 ms   p99 ms   native p50')
for (const [name, r] of Object.entries(results)) {
  console.log(`  ${name.padEnd(70)}${fmt(r.p50).padStart(7)}  ${fmt(r.p95).padStart(7)}  ${fmt(r.p99).padStart(7)}  ${r.inner ? fmt(r.inner.p50).padStart(9) : '        -'}`)
}
cleanup()
fs.rmSync(home, { recursive: true, force: true })
const { failed } = summary()
process.exit(failed ? 1 : 0)
