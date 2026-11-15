// A stand-in for the `secrets` CLI: N sequential connections, one request line each, waits for the answer.
//   node js/client.mjs SOCKET N
import net from 'node:net'

const [sock, nArg] = process.argv.slice(2)
const n = Number(nArg ?? 1)
for (let i = 0; i < n; i++) {
  await new Promise((resolve, reject) => {
    const s = net.connect(sock)
    let buf = ''
    s.setEncoding('utf8')
    s.on('error', reject)
    s.on('connect', () => s.write(JSON.stringify({ pid: process.pid, i }) + '\n'))
    s.on('data', d => {
      buf += d
      if (buf.includes('\n')) { s.end(); resolve() }
    })
  })
}
process.stdout.write(JSON.stringify({ done: n, pid: process.pid }) + '\n')
