// Check 1b: what LOCAL_PEERTOKEN / LOCAL_PEERPID / LOCAL_PEERCRED report when the client exits, hands its fd to
// another process, or when its pid has been reused by the time we ask; and the accept-time capture that fixes it.
//   node js/semantics.mjs [--no-reuse]
import { BIN, alive, check, cleanup, killPid, peerViaExe, startLines, startServer, summary, trackPid, waitGone } from './lib.mjs'

const withReuse = !process.argv.includes('--no-reuse')
const conns = []
const waiters = []
const srv = await startServer(socket => {
  socket.on('error', () => undefined)
  if (waiters.length) waiters.shift()(socket)
  else conns.push(socket)
})
const nextConn = () => (conns.length ? Promise.resolve(conns.shift()) : new Promise(r => waiters.push(r)))

const show = j => (j.type === 'peer'
  ? `token pid=${j.peer.pid} pidversion=${j.peer.pidversion} euid=${j.peer.euid}; LOCAL_PEERPID=${j.alt.peerpid}; chain ${j.complete ? 'complete' : `incomplete (${j.reason})`}`
  : `error errno=${j.errno} (${j.message}); LOCAL_PEERPID=${j.alt?.peerpid} LOCAL_PEERCRED uid=${j.alt?.cred_uid}`)
const ident = j => (j.type === 'peer' ? { pid: j.peer.pid, pidversion: j.peer.pidversion, uniqueid: j.chain[0]?.uniqueid, start: j.chain[0]?.start } : null)

try {
  // 1. Client alive and waiting: the token names it.
  {
    const p = startLines(BIN.probe, ['connect', srv.sock, 'hold'])
    const hello = JSON.parse(await p.nextLine())
    const s = await nextConn()
    const j = await peerViaExe(s)
    check('token names the live client (LOCAL_PEERTOKEN, LOCAL_PEERPID and LOCAL_PEERCRED agree)', j.type === 'peer' && j.peer.pid === hello.pid
      && j.complete === true && j.peer.euid === process.getuid() && j.alt.peerpid === hello.pid && j.alt.cred_uid === process.getuid(), show(j))
    p.end()
    await waitGone(hello.pid)
    s.destroy()
  }

  // 2. Client wrote its request and exited (socket closed): nothing to ask any more.
  {
    const p = startLines(BIN.probe, ['connect', srv.sock, 'exit'])
    const hello = JSON.parse(await p.nextLine())
    const s = await nextConn()
    await waitGone(hello.pid)
    const j = await peerViaExe(s)
    check('client exited, socket closed: the query fails (ENOTCONN), no stale identity', j.type === 'error' && j.errno === 57, show(j))
    s.destroy()
  }

  // 3. Accept-time capture, then the client exits while its child keeps the fd: is the identity connect-time?
  let reuse = null
  {
    const p = startLines(BIN.probe, ['connect', srv.sock, 'fork-exit'])
    const hello = JSON.parse(await p.nextLine())
    trackPid(hello.holder)
    const s = await nextConn()
    const t0 = await peerViaExe(s)                      // the capture the daemon makes as soon as it accepts
    check('accept-time capture names the connecting client', t0.type === 'peer' && t0.peer.pid === hello.pid, show(t0))
    p.write('go\n')                                      // now the client exits; its child H keeps the connection
    await waitGone(hello.pid)
    const j = await peerViaExe(s)
    check('after the client exited (fd kept by its child): NOT connect-time, LOCAL_PEERTOKEN fails, LOCAL_PEERPID still says the dead pid',
      j.type === 'error' && j.errno === 22 && j.alt.peerpid === hello.pid, show(j))
    console.log(`      holder ${hello.holder} alive: ${alive(hello.holder)}`)
    reuse = { pid: hello.pid, holder: hello.holder, socket: s, t0: ident(t0) }
  }

  // 4. The child that inherited the fd writes: the identity follows the last process that used the socket.
  {
    const p = startLines(BIN.probe, ['connect', srv.sock, 'fork-write'])
    const hello = JSON.parse(await p.nextLine())
    trackPid(hello.holder)
    const s = await nextConn()
    await waitGone(hello.pid)
    const h = JSON.parse(await p.nextLine())             // the holder prints once it has written
    await new Promise(r => setTimeout(r, 20))
    const j = await peerViaExe(s)
    check('token follows the last process that used the socket (fd handed to a child that wrote)',
      j.type === 'peer' && j.peer.pid === h.pid && j.peer.pid !== hello.pid, show(j))
    killPid(hello.holder)
    s.destroy()
  }

  // 5. pid reuse: a fresh process takes the exited client's pid while the fd is still held elsewhere.
  if (withReuse && reuse) {
    const cyc = startLines(BIN.probe, ['pidcycle', String(reuse.pid), '150'])
    const r = JSON.parse(await cyc.nextLine(170_000))
    if (!r.hit) {
      check('pid reuse: LOCAL_PEERTOKEN names the NEW process', null, `pid ${reuse.pid} not reached after ${r.forks} forks in ${r.ms} ms`)
    } else {
      const j = await peerViaExe(reuse.socket)
      const now = ident(j)
      check('pid reuse: LOCAL_PEERTOKEN then names the NEW process, which never touched the socket',
        j.type === 'peer' && j.peer.pid === reuse.pid, `${show(j)}; pid reached again after ${r.forks} forks in ${(r.ms / 1000).toFixed(1)} s`)
      check('accept-time capture + re-check catches it: pidversion, uniqueid and start time all differ',
        now !== null && now.pidversion !== reuse.t0.pidversion && now.uniqueid !== reuse.t0.uniqueid && now.start !== reuse.t0.start,
        `captured ${JSON.stringify(reuse.t0)} vs now ${JSON.stringify(now)}`)
    }
    cyc.end()
  } else {
    check('pid reuse: LOCAL_PEERTOKEN names the NEW process', null, 'skipped (--no-reuse / --quick)')
  }
  if (reuse) { killPid(reuse.holder); reuse.socket.destroy() }
} finally {
  cleanup()
  await srv.close()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
