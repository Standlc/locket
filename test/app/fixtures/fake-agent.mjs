// Fake agent for the Electron app's Playwright suite (test/app/e2e, docs/electron-app.md §10.2), adapted from
// native/window/test/fake-daemon.mjs: the real agent's framing (src/protocol.ts) on <home>/agent.sock (0600, one
// request per connection, one JSON line each way) and protocol-2 response shapes, over a small in-memory world.
//
//   node fake-agent.mjs <home>         explicit home (the fixture starts it before the app)
//   node fake-agent.mjs                started by the app from a saved agentCommand: the home from LOAD_SECRETS_HOME.
//                                      It then records its argv and environment in <home>/fake-agent-start.json and,
//                                      when the repository's dev helper is built (native/helper/bin), runs its
//                                      `launcher-check` (no UI) and records the answer there too.
//
// <home>/fake-mode (read per request): normal | novault | empty | leak | … (see respond()). In `held-read`, a `get`
// waits until <home>/fake-release exists (at most 60 s), so a check can hold an approval open as long as it needs.
// Every request is appended to <home>/fake-daemon.log (test home only: it carries the canned passphrase and values,
// which the checks look for in the page). Fake secrets below must never reach the page.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FAKE_VALUE = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api'
export const FAKE_TOKEN = 'lst_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0'
const B64 = s => Buffer.from(s).toString('base64')

const argHome = process.argv[2]
const home = argHome ?? process.env.LOAD_SECRETS_HOME
if (!home) { console.error('usage: fake-agent.mjs <home>'); process.exit(2) }
const sock = path.join(home, 'agent.sock')
const logPath = path.join(home, 'fake-daemon.log')
const modePath = path.join(home, 'fake-mode')

if (!argHome) {
  // Started by the window host: what it gave us, and what the helper's launcher check says about it.
  const self = fileURLToPath(import.meta.url)
  const helper = path.resolve(path.dirname(self), '..', '..', '..', 'native', 'helper', 'bin', 'load-secrets-helper')
  let launcher = null
  if (fs.existsSync(helper)) {
    const r = spawnSync(helper, ['launcher-check'], { input: '{}', encoding: 'utf8', timeout: 10000 })
    try { launcher = JSON.parse(r.stdout.trim().split('\n').pop()) } catch { launcher = { raw: r.stdout, status: r.status } }
  }
  fs.writeFileSync(path.join(home, 'fake-agent-start.json'), JSON.stringify({
    argv: [process.execPath, ...process.argv.slice(1)], execArgv: process.execArgv, env: process.env, ppid: process.ppid,
    pid: process.pid, cwd: process.cwd(), launcher,
  }) + '\n', { mode: 0o600 })
}

const mode = () => { try { return fs.readFileSync(modePath, 'utf8').trim() || 'normal' } catch { return 'normal' } }

const NOW = Date.parse('2026-11-08T10:00:00.000Z')
const iso = ms => new Date(ms).toISOString()
const ID = {
  api: '11111111-1111-4111-8111-111111111111',
  billing: '22222222-2222-4222-8222-222222222222',
  web: '33333333-3333-4333-8333-333333333333',
  global: '44444444-4444-4444-8444-444444444444',
}
let seq = 0
const entry = (env, name, masking = 'masked', notes) => {
  const e = { id: `e${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`, env, name, kind: 'value',
              created_at: iso(NOW), updated_at: iso(NOW), masking }
  if (notes !== undefined) e.notes = notes
  return e
}
const projects = [
  { id: ID.api, name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }], environments: [{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }],
    default_env: 'staging', created_at: iso(NOW), matchesCaller: false,
    entries: [entry('prod', 'PSQL_URL', 'masked', 'primary database, read-write'), entry('prod', 'STRIPE_KEY'), entry('prod', 'TLS_CERT'),
              entry('staging', 'PSQL_URL'), entry('staging', 'DEBUG_PIN', 'too_short', 'four digits')] },
  { id: ID.billing, name: 'billing', scopes: [{ kind: 'repo', identity: 'github.com/acme/billing' }], environments: [{ name: 'prod' }],
    default_env: null, created_at: iso(NOW), matchesCaller: false,
    entries: [entry('prod', 'INVOICE_API_KEY'), entry('prod', 'SMTP_PASSWORD')] },
  { id: ID.global, name: 'global', scopes: [{ kind: 'repo', identity: 'github.com/acme/global' }], environments: [{ name: 'prod' }], default_env: null, created_at: iso(NOW),
    matchesCaller: false, entries: [entry('prod', 'OPENAI_API_KEY')] },
  { id: ID.web, name: 'web-console', scopes: [{ kind: 'repo', identity: 'dir:/Users/me/src/web-console/.git' }], environments: [{ name: 'prod' }],
    default_env: null, created_at: iso(NOW), matchesCaller: false, entries: [] },
]
const label = p => ({ id: p.id, name: p.name })
const sortEntries = p => {
  const order = new Map(p.environments.map((e, i) => [e.name, i]))
  p.entries.sort((a, b) => (order.get(a.env) - order.get(b.env)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}
const grants = [{ id: '5a5a5a5a-0000-4000-8000-000000000001', kind: 'write', project: label(projects[0]), env: 'prod', names: 'all', until: 'time',
                  created_at: NOW, expires_at: NOW + 15 * 60_000, requester: 'Load Secrets ← launchd' }]
const tokens = [{ id: '7b7b7b7b-0000-4000-8000-000000000002', project: label(projects[0]), env: 'staging', names: ['PSQL_URL'], requested: ['PSQL_URL', 'STRIPE_KEY'],
                  label: 'claude: fix the payments test', root: { pid: 4242, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' },
                  agent: 'claude (4242)', until: 'session', created_at: NOW, expires_at: null }]
let vaultCreated = false
// UI fixtures start with an authenticated app. Dedicated bridge checks explicitly lock and unlock this session.
let windowUnlocked = true
const seen = {}

const err = (code, message, hints) => ({ type: 'error', code, message, ...(hints ? { hints } : {}) })
const status = m => ({
  type: 'status', version: 2, vaultExists: m !== 'novault' || vaultCreated, vaultFormat: m === 'novault' && !vaultCreated ? null : 2,
  unlocked: false, grants: m === 'normal' || m === 'leak' ? grants : [], tokens: m === 'normal' || m === 'leak' ? tokens : [], pid: process.pid,
  settings: { lock_on_sleep: true, agent_idle_minutes: 30, clipboard_clear_seconds: 30, agent_executables: ['claude'], agent_env_markers: ['CLAUDECODE=1'] },
  protectors: ['passphrase'], helper: null, watch: 'unavailable', startedFrom: 'gui', peerIdentity: 'none', peerWhy: 'fake daemon',
})
const find = ref => projects.find(p => ref && p.id === ref.id)
const needsUnlock = (req, p, env, names, opts = {}) => ({
  type: 'needs_unlock', methods: ['passphrase'], reason: opts.reason ?? 'write', op: req.type,
  project: p ? { id: p.id, name: p.name } : { id: null, name: req.create?.project?.name ?? '?' }, env, names, missing: [],
  canGrant: opts.canGrant ?? true, ...(opts.canGrant === false ? {} : { grantKind: 'write', untilLock: true, maxMinutes: 720 }),
  agent: null, verified: true, detail: opts.detail,
})
const authFails = req => req.auth && req.auth.passphrase === 'wrong passphrase'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const released = async () => {
  for (let i = 0; i < 3000 && !fs.existsSync(path.join(home, 'fake-release')); i++) await sleep(20)
}

async function respond(req) {
  seen[req.type] = (seen[req.type] ?? 0) + 1
  const m = mode()
  if (req.v !== 2) return err('invalid_request', `protocol v${req.v} != v2`)
  if (req.type === 'status') return status(m)
  if (req.type === 'window_session' || req.type === 'get') {
    if (m === 'auth-cancelled' || (m === 'auth-cancelled-retry' && req.auth)) {
      return { ...err('denied', 'authentication cancelled'), cancelled: true }
    }
    if (m === 'auth-timeout') return err('denied', 'no answer within 60 s')
    if (m === 'auth-failed') return err('bad_passphrase', 'wrong passphrase')
  }
  if (req.type === 'window_session_status' || req.type === 'window_session' || req.type === 'window_session_end') {
    const available = (m !== 'novault' || vaultCreated)
    if (req.type === 'window_session_end') windowUnlocked = false
    if (req.type === 'window_session' && available) {
      if (!req.auth) return { ...needsUnlock(req, null, undefined, [], { reason: 'admin', canGrant: false }), project: null, env: null,
        detail: 'Allow edits in this app until it closes or the Mac locks or sleeps. Revealing or copying a secret still requires fresh authentication.' }
      if (authFails(req)) return err('bad_passphrase', 'wrong passphrase')
      windowUnlocked = true
    }
    const session = { type: 'window_session', unlocked: available && windowUnlocked, available, expiresAt: null }
    if (m === 'session-leak') session.value = B64(FAKE_VALUE)
    return session
  }
  if (m === 'novault' && !vaultCreated && req.type !== 'setup') return err('no_vault', 'no vault yet: run secrets setup', ['secrets setup'])
  const list = m === 'empty' ? [] : projects
  switch (req.type) {
    case 'list':
      return { type: 'list', projects: list, resolved: { kind: 'none', create: null } }
    case 'project_directory': {
      if (!find(req.project)) return err('not_found', 'no such project')
      let directory = null
      try { directory = fs.realpathSync(fs.readFileSync(path.join(home, 'fake-project-directory'), 'utf8').trim()) } catch {}
      const response = { type: 'project_directory', directory }
      if (m === 'import-directory-leak') response.value = B64(FAKE_VALUE)
      return response
    }
    case 'describe_dir': {
      let dir
      try { dir = fs.realpathSync(req.dir) } catch { return err('not_found', `no directory ${req.dir}`) }
      const base = path.basename(dir) || 'project'
      const commonDir = path.join(dir, '.git')
      const repo = base === 'newthing' || base.startsWith('repo-')
        ? { identity: `github.com/acme/${base}`, commonDir, root: dir }
        : null
      const scope = { kind: 'repo', identity: repo?.identity ?? `dir:${commonDir}` }
      const suggestion = { name: base, scope }
      const owner = projects.find(p => p.scopes.some(s => s.kind === 'repo'
        && (s.identity === scope.identity || s.identity === `dir:${commonDir}`)))
      return { type: 'dir', dir, repo, suggestion,
        resolved: owner ? { kind: 'project', projectId: owner.id, rule: owner.scopes.find(s => s.kind === 'repo'), create: null }
          : { kind: 'none', create: repo ? suggestion : null } }
    }
    case 'grants_list':
      if (m === 'leak') return { type: 'grants', grants, tokens: [{ ...tokens[0], token: FAKE_TOKEN }] }
      return { type: 'grants', grants: m === 'normal' ? grants : [], tokens: m === 'normal' ? tokens : [] }
    case 'grant_revoke': {
      const i = tokens.findIndex(t => t.id === req.id); const j = grants.findIndex(g => g.id === req.id)
      if (req.id === 'all') { const n = grants.length + tokens.length; grants.length = 0; tokens.length = 0; return { type: 'revoked', count: n } }
      if (i >= 0) tokens.splice(i, 1); if (j >= 0) grants.splice(j, 1)
      return { type: 'revoked', count: (i >= 0 ? 1 : 0) + (j >= 0 ? 1 : 0) }
    }
    case 'lock': { const n = grants.length + tokens.length; grants.length = 0; tokens.length = 0; windowUnlocked = false; return { type: 'revoked', count: n } }
    case 'setup':
      if (m !== 'novault' || vaultCreated) return err('vault_exists', 'a vault already exists')
      if (typeof req.passphrase !== 'string' || req.passphrase.length < 8) return err('invalid_request', 'passphrase too short')
      vaultCreated = true
      return { type: 'setup', touch_id: 'unavailable', detail: 'the native helper is not installed' }
    case 'get': {
      if (m === 'slow-read') await sleep(2500)
      if (m === 'held-read') await released()
      const p = find(req.project)
      if (!p) return err('not_found', 'no such project')
      const e = p.entries.find(x => x.env === req.env && x.name === req.name)
      if (!e) return err('not_found', `no ${req.name} in ${p.name} [${req.env}]`)
      if (req.deliver === 'clipboard' && m === 'copy-denied') return err('denied', 'Copy was not approved.')
      if (req.deliver === 'clipboard' && m === 'copy-passphrase' && !req.auth) return needsUnlock(req, p, req.env, [req.name], { reason: 'reveal', canGrant: false })
      if (!req.auth && req.name === 'STRIPE_KEY' && req.purpose === 'reveal') return needsUnlock(req, p, req.env, [req.name], { reason: 'reveal', canGrant: false })
      if (authFails(req)) return err('bad_passphrase', 'wrong passphrase')
      if (req.deliver === 'clipboard') return { type: 'copied', project: label(p), env: req.env, name: req.name, clearsInSeconds: 30 }
      return { type: 'value', project: label(p), env: req.env, name: req.name, kind: e.kind, value: B64(FAKE_VALUE) }
    }
    case 'import': {
      if (!windowUnlocked) return err('denied', 'Unlock Load Secrets to import secrets.')
      if (m === 'inline-save-error') return err('invalid_request', 'Import failed (test).')
      const p = find(req.project)
      if (!p) return err('not_found', 'no such project')
      if (!p.environments.some(e => e.name === req.env)) return err('unknown_env', 'No such environment')
      if (!Array.isArray(req.entries) || req.entries.length === 0) return err('invalid_request', 'No entries to import')
      if (req.entries.some(e => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name) || typeof e.value !== 'string')) return err('invalid_request', 'Invalid imported entries')
      const imported = { created: [], updated: [] }
      for (const item of req.entries) {
        const old = p.entries.find(e => e.env === req.env && e.name === item.name)
        if (old) {
          old.masking = Buffer.from(item.value, 'base64').length < 8 ? 'too_short' : 'masked'
          old.updated_at = iso(NOW)
          imported.updated.push(item.name)
        } else {
          p.entries.push(entry(req.env, item.name, Buffer.from(item.value, 'base64').length < 8 ? 'too_short' : 'masked'))
          imported.created.push(item.name)
        }
      }
      sortEntries(p)
      return { type: 'project', project: p, imported }
    }
    case 'set': {
      if (m === 'inline-save-error') return err('invalid_request', 'Save failed (test).')
      let p = find(req.project)
      if (!p && !req.create?.project) return err('not_found', 'no such project')
      if (!windowUnlocked) return err('denied', 'Unlock Load Secrets to edit your vault.')
      if (authFails(req)) return err('bad_passphrase', 'wrong passphrase')
      const created = { project: false, env: false }
      if (!p) {
        p = { id: `9${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`, name: req.create.project.name, scopes: req.create.project.scopes,
              environments: [{ name: 'prod' }], default_env: null, entries: [], created_at: iso(NOW), matchesCaller: false }
        projects.push(p)
        created.project = true
      }
      if (!p.environments.some(e => e.name === req.env)) {
        if (!req.create?.env) return err('unknown_env', `${req.env} does not exist in ${p.name}`)
        p.environments.push({ name: req.env })
        created.env = true
      }
      const old = p.entries.findIndex(e => e.env === req.env && e.name === req.name)
      if (old >= 0 && !req.replace) return err('exists', `${req.name} already has a ${req.env} entry in ${p.name}`)
      const notes = req.notes === undefined && old >= 0 ? p.entries[old].notes : req.notes
      if (old >= 0) p.entries.splice(old, 1)
      p.entries.push(entry(req.env, req.name, Buffer.from(req.value, 'base64').length < 8 ? 'too_short' : 'masked', notes))
      sortEntries(p)
      const res = { type: 'project', project: p, created }
      if (req.grant) res.grant = { id: '5a5a5a5a-0000-4000-8000-0000000000aa', kind: 'write', project: label(p), env: req.env, names: 'all', until: 'time',
                                   created_at: NOW, expires_at: NOW + 15 * 60_000, requester: 'Load Secrets ← launchd' }
      return res
    }
    case 'project_add': {
      if (m === 'project-add-error') return err('invalid_request', 'Project creation failed (test).')
      const p = { id: `8${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`, name: req.name, scopes: req.scopes, environments: [{ name: 'prod' }],
                  default_env: null, entries: [], created_at: iso(NOW), matchesCaller: false }
      projects.push(p)
      return { type: 'project', project: p }
    }
    case 'env_add': {
      let p = find(req.project)
      const created = { project: false, env: true }
      if (!p && req.create?.project) {
        p = { id: `8${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`, name: req.create.project.name,
          scopes: req.create.project.scopes, environments: [{ name: 'prod' }], default_env: null,
          entries: [], created_at: iso(NOW), matchesCaller: false }
        created.project = true
      }
      if (!p) return err('not_found', 'no such project')
      if (p.environments.some(e => e.name === req.name)) return err('exists', `${req.name} already exists`)
      p.environments.push({ name: req.name, ...(req.inject_as ? { inject_as: req.inject_as } : {}) })
      if (created.project) projects.push(p)
      return { type: 'project', project: p, created }
    }
    default: {
      const p = find(req.project)
      if (!p) return err('not_found', 'no such project')
      if (authFails(req)) return err('bad_passphrase', 'wrong passphrase')
      // Misbehaving answers the response filter must stop.
      if (req.type === 'rename' && req.to === 'LEAK_VALUE') return { type: 'value', project: label(p), env: req.env, name: req.from, kind: 'value', value: B64(FAKE_VALUE) }
      if (req.type === 'update_entry' && req.notes === 'LEAK_VALUE') return { type: 'project', project: p, value: B64(FAKE_VALUE) }
      if (req.type === 'env_update' && req.name === 'leak') return { type: 'run', project: label(p), env: 'prod', environment: { name: 'prod' }, values: [{ name: 'X', kind: 'value', value: B64(FAKE_VALUE) }], missing: [], outcome: 'grant', agent: null }
      if (req.type === 'env_rename' && req.from === 'leak-entries') return { type: 'project', project: p, entries: [{ name: 'X', kind: 'value', value: B64(FAKE_VALUE) }] }
      if (req.type === 'project_rename') { await sleep(2500); p.name = req.to }
      if (req.type === 'env_default') p.default_env = req.env
      if (req.type === 'env_remove') {
        if (!p.environments.some(e => e.name === req.name)) return err('unknown_env', `${req.name} does not exist in ${p.name}`)
        if (!req.deleteEntries && p.entries.some(e => e.env === req.name)) return err('invalid_request', `${req.name} still has secrets`)
        p.environments = p.environments.filter(e => e.name !== req.name)
        p.entries = p.entries.filter(e => e.env !== req.name)
        if (p.default_env === req.name) p.default_env = null
      }
      if (req.type === 'remove') p.entries = p.entries.filter(e => !(e.env === req.env && e.name === req.name))
      if (req.type === 'rename') { const e = p.entries.find(x => x.env === req.env && x.name === req.from); if (e) e.name = req.to; sortEntries(p) }
      if (req.type === 'update_entry') {
        const e = p.entries.find(x => x.env === req.env && x.name === req.name)
        if (!e) return err('not_found', 'no such entry')
        if (m === 'inline-save-error') return err('invalid_request', 'Save failed (test).')
        const name = req.toName ?? e.name, env = req.toEnv ?? e.env
        if (p.entries.some(x => x !== e && x.env === env && x.name === name)) return err('exists', 'destination already exists')
        e.name = name
        e.env = env
        if (req.notes !== undefined) { if (req.notes === null) delete e.notes; else e.notes = req.notes }
        sortEntries(p)
      }
      if (req.type === 'project_remove') { projects.splice(projects.indexOf(p), 1); return { type: 'ok' } }
      return { type: 'project', project: p }
    }
  }
}

try { fs.unlinkSync(sock) } catch {}
const server = net.createServer(c => {
  let buf = ''
  c.setEncoding('utf8')
  c.on('error', () => {})
  c.on('data', async d => {
    buf += d
    const i = buf.indexOf('\n')
    if (i < 0) return
    let req
    try { req = JSON.parse(buf.slice(0, i)) } catch { c.end(JSON.stringify(err('invalid_request', 'not JSON')) + '\n'); return }
    fs.appendFileSync(logPath, JSON.stringify(req) + '\n', { mode: 0o600 })
    const res = await respond(req)
    // Mirror projectSummary's inferred default without storing it in the fixture's project model.
    const summary = p => ({ ...p, default_env: p.default_env ?? (p.environments.length === 1 ? p.environments[0].name : null) })
    if (res.type === 'project') res.project = summary(res.project)
    if (res.type === 'list') res.projects = res.projects.map(summary)
    c.end(JSON.stringify(res) + '\n')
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
