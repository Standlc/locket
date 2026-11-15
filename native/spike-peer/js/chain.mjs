// Check 2: ancestry from the peer up to launchd, environment markers, and what is readable for which process.
//   node js/chain.mjs
// The client is started the way an agent's Bash tool starts a command: through /bin/zsh -c.
import fs from 'node:fs'
import path from 'node:path'
import { BIN, HERE, MARKERS, check, cleanup, peerViaExe, runOnce, sleep, startLines, startServer, summary, tempDir, track } from './lib.mjs'
import { classify } from './detect.mjs'
import { spawn } from 'node:child_process'

const brief = e => `${e.name}(${e.pid})`
const conns = []
const waiters = []
const srv = await startServer(socket => {
  socket.on('error', () => undefined)
  socket.setEncoding('utf8')
  let buf = ''
  socket.on('data', d => {
    buf += d
    if (!buf.includes('\n')) return
    const item = { socket, req: JSON.parse(buf.slice(0, buf.indexOf('\n'))) }
    if (waiters.length) waiters.shift()(item)
    else conns.push(item)
  })
})
const nextConn = () => (conns.length ? Promise.resolve(conns.shift()) : new Promise(r => waiters.push(r)))

try {
  // --- the chain of a CLI started by a shell, as an agent's Bash tool does ------------------------------------
  const client = track(spawn('/bin/zsh', ['-c', `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(HERE, 'client.mjs'))} ${srv.sock} 1; true`],
    { stdio: ['ignore', 'pipe', 'inherit'], env: process.env }))
  const { socket, req } = await nextConn()
  const c = await peerViaExe(socket, ['--envnames'])
  const sw = JSON.parse((await runOnce(BIN.swift, ['peer'], { stdio3: socket, input: JSON.stringify({ markers: MARKERS }) })).out)
  socket.end('ok\n')
  await new Promise(r => client.once('exit', r))

  const chain = c.chain ?? []
  console.log('      observed: ' + chain.map(brief).join(' <- '))
  for (const e of chain) {
    console.log(`        ${String(e.pid).padStart(6)} ${e.link.padEnd(7)} uid=${e.uid} name=${JSON.stringify(e.name)} path=${e.path}` +
      ` argv0=${JSON.stringify(e.argv0 ?? null)}${e.script ? ` script=${e.script}` : ''} env=${e.args_errno ? `errno ${e.args_errno}` : e.env_count}` +
      ` markers=${JSON.stringify(e.markers)} agent-env-names=${JSON.stringify(e.envnames ?? [])}`)
  }
  fs.writeFileSync(path.join(HERE, '..', '.build', 'chain.json'), JSON.stringify(c, null, 2))
  check('chain reaches launchd, every link verified by uniqueid', c.type === 'peer' && c.complete === true && chain.at(-1)?.pid === 1
    && chain.slice(1).every(e => e.link === 'parent' || e.link === 'adopted'), `${chain.length} processes, ${c.us} µs`)
  check('peer is the client (token pid = the pid the client reported)', c.peer?.pid === req.pid)
  check('Swift prototype and C agree (pids, uniqueids, links, markers)', JSON.stringify((sw.chain ?? []).map(e => [e.pid, e.uniqueid, e.link, e.markers]))
    === JSON.stringify(chain.map(e => [e.pid, e.uniqueid, e.link, e.markers])))
  const withClaude = chain.filter(e => e.markers.includes('CLAUDECODE=1')).map(brief)
  const underClaude = process.env.CLAUDECODE === '1'
  check('CLAUDECODE=1 visible where the environment is readable', underClaude ? withClaude.length > 0 : null,
    underClaude ? `visible in: ${withClaude.join(', ')}` : 'not running under Claude Code')
  const hidden = chain.filter(e => e.env_count === 0 && e.path?.startsWith('/bin/')).map(brief)
  console.log(`      environment hidden (Apple platform binaries): ${hidden.join(', ') || 'none'}`)
  const cls = classify(c)
  console.log(`      classify: agent=${cls.agent} via=${cls.via}${cls.root ? ` root=${cls.root.name}(${cls.root.pid}) uniqueid=${cls.root.uniqueid}` : ''}`)
  check('agent detection on this chain', underClaude ? cls.agent === 'claude' && cls.root !== null : cls.agent === null,
    underClaude ? `session root ${cls.root ? `${cls.root.name}(${cls.root.pid}) ${cls.root.path}` : 'none'}` : '')

  // --- environment readability by kind of binary --------------------------------------------------------------
  const kinds = [
    ['own ad-hoc-signed binary', BIN.probe, ['zombie'], true],
    ['Homebrew node (ad hoc)', process.execPath, ['-e', 'setTimeout(()=>{},5000)'], true],
    ['Apple platform binary /bin/sleep', '/bin/sleep', ['5'], false],
    ['Apple platform binary /bin/zsh', '/bin/zsh', ['-c', 'sleep 5'], false],
  ]
  for (const [label, file, args, expect] of kinds) {
    const p = track(spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: '/usr/bin:/bin', SPIKE_MARK: '1' } }))
    await sleep(150)
    const r = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(p.pid), '--marker', 'SPIKE_MARK=1'])).out)
    const e = r.chain?.[0]
    const seen = e?.markers?.includes('SPIKE_MARK=1') === true
    check(`same-uid env via KERN_PROCARGS2: ${label} ${expect ? 'readable' : 'hidden'}`, seen === expect, `env_count ${e?.env_count}`)
    p.kill('SIGKILL')
  }
  {
    const r = JSON.parse((await runOnce(BIN.peerExe, ['--pid', '1'])).out)
    check('other-uid process (launchd): identity readable, env not', r.chain?.[0]?.uniqueid === 1 && typeof r.chain?.[0]?.args_errno === 'number',
      `args errno ${r.chain?.[0]?.args_errno}`)
  }

  // --- an ancestor whose real parent exited (screen/tmux/nohup daemonize): "adopted", still complete ----------
  {
    const dir = tempDir()
    fs.mkdirSync(path.join(dir, 'screens'), { mode: 0o700 })
    const env = { PATH: '/usr/bin:/bin', SCREENDIR: path.join(dir, 'screens'), HOME: dir, TERM: 'xterm' }
    const pidFile = path.join(dir, 'pid')
    const r0 = await runOnce('/usr/bin/screen', ['-dmS', 'lsp', '/bin/sh', '-c', `echo $$ > ${pidFile}; exec ${BIN.probe} zombie`], { env })
    let pid
    for (let i = 0; i < 50 && !pid; i++) {
      await sleep(20)
      try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || undefined } catch { /* not yet */ }
    }
    if (r0.code !== 0 || !pid) {
      check('chain through a daemonized ancestor (screen) is complete, marked "adopted"', null, 'screen did not start')
    } else {
      const r = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(pid)])).out)
      check('chain through a daemonized ancestor (screen) is complete, marked "adopted"', r.complete === true && r.chain.some(e => e.link === 'adopted'),
        r.chain.map(e => `${brief(e)}${e.link === 'adopted' ? '[adopted]' : ''}`).join(' <- '))
    }
    await runOnce('/usr/bin/screen', ['-S', 'lsp', '-X', 'quit'], { env })
    if (pid) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // --- a root-owned ancestor (login under Terminal/iTerm) read through the any-uid fallback ------------------
  {
    const ps = await runOnce('/usr/bin/pgrep', ['-x', 'login'])
    const login = ps.out.split('\n').map(Number).find(n => n > 0)
    const kid = login ? (await runOnce('/usr/bin/pgrep', ['-P', String(login)])).out.split('\n').map(Number).find(n => n > 0) : undefined
    if (!kid) check('chain through a root-owned ancestor (login)', null, 'no login session open')
    else {
      const r = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(kid)])).out)
      const l = r.chain.find(e => e.pid === login)
      check('chain through a root-owned ancestor (login)', r.complete === true && l?.uid === 0 && l.link === 'parent',
        r.chain.map(brief).join(' <- '))
    }
  }
} finally {
  cleanup()
  await srv.close()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
