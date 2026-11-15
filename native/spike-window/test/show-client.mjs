// What the production CLI would do for a second `secrets` invocation: connect to <home>/window.sock (0600, owned by
// the running window), send one `show` line, read one reply line. Exit 0 and print the reply when an instance
// answered; exit 3 when nothing listens (the CLI would then launch the app).
// Usage: node show-client.mjs <home> <cwd> [project]
import net from 'node:net'
import path from 'node:path'

const [home, cwd, project] = process.argv.slice(2)
const msg = { v: 1, type: 'show', context: { cwd, repo: null, project: project ?? null }, from: { pid: process.pid } }
const s = net.connect(path.join(home, 'window.sock'))
let buf = ''
const t = setTimeout(() => { console.log(JSON.stringify({ error: 'timeout' })); process.exit(4) }, 10000)
s.on('connect', () => s.write(JSON.stringify(msg) + '\n'))
s.on('data', d => {
  buf += d
  const i = buf.indexOf('\n')
  if (i >= 0) { clearTimeout(t); console.log(buf.slice(0, i)); s.destroy(); process.exit(0) }
})
s.on('error', e => { clearTimeout(t); console.log(JSON.stringify({ error: e.code })); process.exit(3) })
