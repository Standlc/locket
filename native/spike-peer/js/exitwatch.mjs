// Check 4: exit detection for a same-user process that is NOT our child (a session root), with kqueue
// EVFILT_PROC/NOTE_EXIT in a long-running process (swift/ExitWatch.swift), versus checking lazily on use.
//   node js/exitwatch.mjs
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { BIN, check, cleanup, fmt, runOnce, sleep, startLines, stats, summary, track } from './lib.mjs'

const info = async pid => JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(pid), '--no-args'])).out).chain?.[0]

const w = startLines(BIN.swift, ['exit-watch'])
const send = o => w.write(JSON.stringify(o) + '\n')
const next = async () => JSON.parse(await w.nextLine(5000))

try {
  check('exit-watch starts', (await next()).type === 'ready')

  // A same-user process that is not the watcher's child: the harness spawns it, the watcher only knows its pid.
  const latencies = []
  let allExit = true
  for (let i = 0; i < 25; i++) {
    const t = track(spawn('/bin/sleep', ['30'], { stdio: 'ignore' }))
    const e = await info(t.pid)
    send({ op: 'add', id: `t${i}`, pid: t.pid, uniqueid: e.uniqueid })
    const a = await next()
    if (a.type !== 'watching') { allExit = false; break }
    const k0 = performance.now()
    t.kill('SIGKILL')
    const x = await next()
    latencies.push(performance.now() - k0)
    if (!(x.type === 'exited' && x.why === 'exit' && x.id === `t${i}` && x.pid === t.pid)) allExit = false
  }
  const st = stats(latencies)
  check('NOTE_EXIT fires for a non-child same-user process (25 runs)', allExit && latencies.length === 25,
    `kill -> event p50 ${fmt(st.p50)} ms, p95 ${fmt(st.p95)} ms (includes the pipe to Node)`)

  // Already gone before we asked: answered at once.
  {
    const t = track(spawn('/usr/bin/true', [], { stdio: 'ignore' }))
    await new Promise(r => t.once('exit', r))
    await sleep(20)
    send({ op: 'add', id: 'gone', pid: t.pid, uniqueid: 1234 })
    const x = await next()
    check('a pid already gone is reported at once ("gone")', x.type === 'exited' && x.why === 'gone')
  }

  // The pid is alive but is another process (what a reused pid looks like): armed, verified, rejected.
  {
    const t = track(spawn('/bin/sleep', ['30'], { stdio: 'ignore' }))
    const e = await info(t.pid)
    send({ op: 'add', id: 'reused', pid: t.pid, uniqueid: e.uniqueid + 1 })
    const x = await next()
    check('a pid that now names another process (uniqueid differs) is reported "gone"', x.type === 'exited' && x.why === 'gone')
    t.kill('SIGKILL')
  }

  // A zombie (exited, not yet reaped by its parent) counts as gone.
  {
    const z = startLines(BIN.probe, ['zombie'])
    const { pid } = JSON.parse(await z.nextLine())
    const e = await info(pid)
    send({ op: 'add', id: 'zombie', pid, uniqueid: e?.uniqueid ?? 0 })
    const x = await next()
    check('a zombie is reported "gone"', x.type === 'exited' && x.why === 'gone', `info ${e ? `status ${e.status}` : 'unavailable'}`)
    z.end()
  }

  // Another uid's process (launchd): NOTE_EXIT can be armed for it too (no privilege needed to watch).
  {
    send({ op: 'add', id: 'launchd', pid: 1, uniqueid: 1 })
    const x = await next()
    check('watching another uid\'s process (launchd) is allowed', x.type === 'watching', JSON.stringify(x))
    send({ op: 'remove', id: 'launchd' })
  }

  // Many watches at once.
  {
    const kids = []
    for (let i = 0; i < 100; i++) kids.push(track(spawn('/bin/sleep', ['30'], { stdio: 'ignore' })))
    for (const [i, k] of kids.entries()) {
      const e = await info(k.pid)
      send({ op: 'add', id: `m${i}`, pid: k.pid, uniqueid: e.uniqueid })
    }
    let watching = 0
    for (let i = 0; i < kids.length; i++) if ((await next()).type === 'watching') watching++
    for (const k of kids) k.kill('SIGKILL')
    let exited = 0
    for (let i = 0; i < kids.length; i++) if ((await next()).type === 'exited') exited++
    check('100 concurrent watches, 100 exits reported', watching === 100 && exited === 100)
  }

  w.end()
  const code = await new Promise(r => w.child.once('exit', c => r(c)))
  check('exit-watch exits 0 at stdin EOF', code === 0)
} finally {
  cleanup()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
