// Fake daemon for the window spike: the real agent's framing (src/protocol.ts): a 0600 Unix socket, one request per
// connection, the client writes one JSON line, the server answers one JSON line and ends the connection.
// Usage: node fake-daemon.mjs <socket path> <log path>. Prints "ready <pid>" once listening; SIGTERM unlinks and exits.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const [sock, logPath] = process.argv.slice(2)
if (!sock || !logPath) { console.error('usage: fake-daemon.mjs <socket> <log>'); process.exit(2) }

// Fake values: they must never show up in the page (the selftest searches the DOM and every reply for them).
export const FAKE_VALUE = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api'
const projects = [
  { name: 'api', scope: ['repo:github.com/acme/api'], defaultEnv: null, envs: [
    { name: 'prod', entries: [{ name: 'PSQL_URL', kind: 'value' }, { name: 'STRIPE_KEY', kind: 'value' }, { name: 'TLS_CERT', kind: 'file' }] },
    { name: 'staging', entries: [{ name: 'PSQL_URL', kind: 'value' }] },
  ] },
  { name: 'billing', scope: ['repo:github.com/acme/billing'], defaultEnv: 'prod', envs: [
    { name: 'prod', entries: [{ name: 'INVOICE_API_KEY', kind: 'value' }, { name: 'SMTP_PASSWORD', kind: 'value' }] },
  ] },
  { name: 'web-console', scope: ['path:/Users/me/src/web-console'], defaultEnv: null, envs: [{ name: 'prod', entries: [] }] },
]
const seen = {}

function respond(req) {
  seen[req.type] = (seen[req.type] ?? 0) + 1
  switch (req.type) {
    case 'status':
      return { type: 'status', version: 2, vaultExists: true, unlocked: true, grants: [], pid: process.pid, settings: {}, seen, echo: req }
    case 'list':
      return { type: 'projects', projects, sessions: 2 }
    case 'resolve': {
      // The window resolves for the CLI's context (`for`), not for its own caller.
      const base = path.basename(req.for?.cwd ?? req.caller?.cwd ?? '/')
      const p = projects.find(x => x.name === base)
      return p ? { type: 'resolved', project: p.name } : { type: 'resolved', project: null, create: { name: base, scope: `repo:github.com/acme/${base}` } }
    }
    case 'get':
      return { type: 'value', name: req.name, value: Buffer.from(FAKE_VALUE).toString('base64') }
    case 'set':
      if (!req.auth) return { type: 'needs_unlock', reason: 'passphrase', untilLock: false }
      return { type: 'secret', project: req.project, env: req.env, name: req.name, kind: 'value',
               authReceived: typeof req.auth.passphrase === 'string', valueBytes: Buffer.from(req.value ?? '', 'base64').length }
    case 'env_list':
      // A misbehaving response carrying a value: the bridge must withhold it from the page.
      return { type: 'env_list', envs: ['prod'], value: Buffer.from(FAKE_VALUE).toString('base64') }
    case 'grants_list':
      return { type: 'grants', grants: [] }
    default:
      return { type: 'error', code: 'invalid_request', message: `fake daemon: unsupported ${req.type}` }
  }
}

try { fs.unlinkSync(sock) } catch {}
const server = net.createServer(c => {
  let buf = ''
  c.setEncoding('utf8')
  c.on('error', () => {})
  c.on('data', d => {
    buf += d
    const i = buf.indexOf('\n')
    if (i < 0) return
    let req
    try { req = JSON.parse(buf.slice(0, i)) } catch {
      c.end(JSON.stringify({ type: 'error', code: 'invalid_request', message: 'not JSON' }) + '\n'); return
    }
    fs.appendFileSync(logPath, JSON.stringify(req) + '\n', { mode: 0o600 })
    c.end(JSON.stringify(respond(req)) + '\n')
  })
})
const old = process.umask(0o177)
server.listen(sock, () => {
  process.umask(old)
  fs.chmodSync(sock, 0o600)
  console.log(`ready ${process.pid}`)
})
const stop = () => { server.close(); try { fs.unlinkSync(sock) } catch {} ; process.exit(0) }
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
