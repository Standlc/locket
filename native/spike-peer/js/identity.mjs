// Check 3: which tuple means "the same process" for a session root, and what checking it costs per request.
//   node js/identity.mjs
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { BIN, MARKERS, check, cleanup, fmt, runOnce, stats, summary } from './lib.mjs'

const require = createRequire(import.meta.url)
const lines = s => s.trim().split('\n').map(l => JSON.parse(l))

try {
  // exec: same pid, same uniqueid, same start time, NEW pidversion (also in the audit token).
  {
    const [before, after] = lines((await runOnce(BIN.probe, ['exec-check'])).out)
    check('exec keeps pid, uniqueid and start time', before.pid === after.pid && before.uniqueid === after.uniqueid && before.start === after.start,
      `uniqueid ${before.uniqueid}, start ${before.start}`)
    check('exec bumps pidversion (proc_pidinfo and the audit token agree)', after.pidversion !== before.pidversion
      && before.pidversion === before.token_pidversion && after.pidversion === after.token_pidversion,
      `pidversion ${before.pidversion} -> ${after.pidversion}`)
  }

  // reparenting: ppid becomes 1, but puniqueid / orig_ppidversion still name the dead parent.
  {
    const out = lines((await runOnce(BIN.probe, ['orphan'])).out)
    const mid = out.find(o => o.label === 'middle')
    const orph = out.find(o => o.label === 'orphan')
    const chain = out.find(o => o.label === 'orphan_chain')
    check('orphan: ppid 1 but puniqueid and orig_ppidversion still name the exited parent', orph.ppid === 1
      && orph.puniqueid === mid.uniqueid && orph.orig_ppidversion === mid.pidversion && orph.launchd_uniqueid === 1,
      `puniqueid ${orph.puniqueid} = middle's uniqueid; launchd uniqueid ${orph.launchd_uniqueid}`)
    check('orphan: the walk marks the launchd edge "adopted" (no false parent)', chain.complete === true && chain.chain[1]?.link === 'adopted')
  }

  // Cost of the per-request "is the root still that process?" checks.
  {
    const addon = require(BIN.addon)
    const me = JSON.parse(addon.info(process.pid))
    const N = 20000
    const t0 = performance.now()
    let ok = 0
    for (let i = 0; i < N; i++) {
      const j = JSON.parse(addon.info(process.pid))
      if (j.uniqueid === me.uniqueid && j.start === me.start) ok++
    }
    const per = (performance.now() - t0) / N
    check('lazy root check in-process (addon info: pid -> uniqueid, start)', ok === N, `${fmt(per * 1000)} µs per check`)

    const samples = []
    for (let i = 0; i < 60; i++) {
      const s = performance.now()
      const r = JSON.parse((await runOnce(BIN.swift, ['chain', String(process.pid)], { input: JSON.stringify({ markers: MARKERS }) })).out)
      samples.push(performance.now() - s)
      if (r.complete !== true) throw new Error('chain incomplete')
    }
    const st = stats(samples.slice(10))
    check('root check through a helper spawn (Swift chain)', true, `p50 ${fmt(st.p50)} ms, p95 ${fmt(st.p95)} ms`)

    const gone = JSON.parse(addon.info(99999))
    check('a pid that does not exist answers ESRCH (never a stale identity)', gone.type === 'error' && gone.errno === 3)
  }
} finally {
  cleanup()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
