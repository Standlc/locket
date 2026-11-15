// What `secrets` (src/window/launch.ts) sends to a running window: one WindowShow line on <home>/window.sock, one
// reply line back. Exit 0 and print the reply when a host answered; 3 when nothing listens.
// Usage: node show-client.mjs <home> <selection JSON> [agentCommand JSON]   (MANUAL.md uses it)
import net from 'node:net'
import path from 'node:path'

const [home, selection, command] = process.argv.slice(2)
const msg = { v: 1, type: 'show', selection: JSON.parse(selection ?? '{"kind":"last"}'),
              agentCommand: JSON.parse(command ?? JSON.stringify([process.execPath, '/nonexistent/dist/agent/main.js'])) }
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
