// Check 5: what a same-user process can and cannot do to look like a descendant of a session root.
//   node js/forge.mjs
import path from 'node:path'
import { BIN, HERE, check, cleanup, peerViaExe, runOnce, startLines, startServer, summary, track, waitGone } from './lib.mjs'
import { classify, insideSession, rootOf } from './detect.mjs'
import { spawn } from 'node:child_process'

const node = process.execPath
const client = path.join(HERE, 'client.mjs')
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
const identify = async () => {
  const { socket } = await nextConn()
  const j = await peerViaExe(socket)       // accept-time capture
  socket.end('ok\n')
  return j
}
const brief = j => (j.chain ?? []).map(e => `${e.name}(${e.pid})${e.link === 'adopted' ? '[adopted]' : ''}`).join(' <- ')
const q = s => JSON.stringify(s)

try {
  const agent = startLines(node, [path.join(HERE, 'fake-agent.mjs')], { env: process.env })
  const hello = JSON.parse(await agent.nextLine())
  const rootEntry = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(hello.pid), '--no-args'])).out).chain[0]
  const root = rootOf(rootEntry)
  console.log(`      session root: ${root.name}(${root.pid}) uniqueid=${root.uniqueid} start=${root.start}`)

  // A descendant (the agent's shell runs the CLI): inside.
  agent.write(`${q(node)} ${q(client)} ${srv.sock} 1\n`)
  const d = await identify()
  check('descendant of the session root is inside the session', insideSession(d, root), brief(d))

  // A same-user process outside the tree: outside, whatever it claims in its environment.
  track(spawn(node, [client, srv.sock, '1'], { stdio: 'ignore', env: { ...process.env, CLAUDECODE: '1', CLAUDE_PID: String(root.pid) } }))
  const o = await identify()
  check('outsider (sibling process, CLAUDECODE=1 and CLAUDE_PID=<root> in its env) is outside', !insideSession(o, root), brief(o))
  {
    // A marker claim without an agent executable above it (synthetic chain: this harness itself runs under an agent).
    const fake = { type: 'peer', complete: true, chain: [
      { pid: 10, name: 'node', comm: 'node', path: '/opt/homebrew/bin/node', markers: ['CLAUDECODE=1'] },
      { pid: 9, name: 'zsh', comm: 'zsh', path: '/bin/zsh', markers: [] },
      { pid: 1, name: 'launchd', comm: 'launchd', path: '/sbin/launchd', markers: [] }] }
    const fc = classify(fake)
    check('a marker claim only restricts the claimant (agent by marker, no session root to bind a token to)', fc.agent === 'claude' && fc.root === null,
      `classify agent=${fc.agent} via=${fc.via}`)
  }

  // A descendant that daemonizes (its parent exits before it connects): adopted by launchd, leaves the tree.
  agent.write(`/usr/bin/env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u AI_AGENT /bin/sh -c '(sleep 0.3; exec ${node} ${client} ${srv.sock} 1) & exit 0'\n`)
  const z = await identify()
  check('a daemonized descendant (double fork) is no longer inside: a token fails closed', z.complete === true && !insideSession(z, root), brief(z))
  const zc = classify(z)
  check('LIMIT: the same double fork, markers stripped, evades agent detection (user grants would apply)', zc.agent === null,
    `classify agent=${zc.agent} via=${zc.via}`)

  // There is no way to choose one's parent: re-parenting only ever goes to launchd. A pid-reused root (same pid,
  // other uniqueid and start time) never matches.
  {
    const forged = structuredClone(d)
    const e = forged.chain.find(x => x.pid === root.pid)
    e.uniqueid += 1
    e.start += 1
    check('a reused pid of the root (same pid, other uniqueid/start) does not match', !insideSession(forged, root))
    const broken = { ...d, complete: false, reason: 'link_broken' }
    check('an incomplete chain (peer gone, pid reused, broken link) never matches', !insideSession(broken, root))
  }

  // task_for_pid on the agent from an unentitled same-user binary: refused (no code injection that way).
  {
    const t = JSON.parse((await runOnce(BIN.probe, ['tfp', String(root.pid)])).out)
    check('task_for_pid on the session root from an unentitled same-user process is refused', t.task_for_pid === 5,
      `kr ${t.task_for_pid} (${t.task_for_pid_msg}); task_name_for_pid ${t.task_name_for_pid} (name port: inspection only)`)
  }

  // The root exits: its running descendants are adopted by launchd and lose the session.
  agent.write(`sleep 0.4; ${q(node)} ${q(client)} ${srv.sock} 1\n`)
  JSON.parse(await agent.nextLine()) // the descendant zsh for that line (and the earlier ones)
  agent.end()
  await waitGone(hello.pid)
  const after = await identify()
  check('after the session root exits, its surviving descendants are outside', after.complete === true && !insideSession(after, root), brief(after))
} finally {
  cleanup()
  await srv.close()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
