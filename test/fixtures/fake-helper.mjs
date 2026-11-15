/**
 * Fake load-secrets-helper for tests: helper protocol 2 (ARCHITECTURE §12, §18 "daemon"; v1 basics in
 * docs/m2-design.md §3/§8) with software P-256 keys. It never shows UI, touches the Secure Enclave, the keychain or a
 * real pasteboard, and never reads another process. Run it through the executable wrapper next to it
 * (`test/fixtures/fake-helper`), e.g.
 *   new Helper(FAKE_HELPER, { extraEnv: { FAKE_HELPER_MODE: 'deny:user', FAKE_HELPER_LOG: logFile } })
 *
 * Keys: `se-create` makes a software P-256 key; key_blob = base64("FAKE1:" + 32-byte private scalar). `se-agree`
 * accepts only such blobs (anything else → error/bad_key_blob, before any "UI"), so a test can recover the scalar.
 *
 * Validation mirrors the real helper: canonical base64 (bad_base64), lengths (bad_length), 0x04 + on-curve public
 * keys (bad_public_key), scalars in [1, n-1] (bad_private_key), reason 1-120 characters, timeout_s in (0, 600], the
 * panel of protocol 2 (bad_request: below), copy value UTF-8 (bad_utf8), clear_after_s in (0, 3600], private
 * pasteboard names only, `peer` marker specs (at most 32, `NAME` or `NAME=VALUE`, 256 bytes each) and fd 3 being a
 * socket (peer_unavailable). Exit 0 whenever a JSON line was written. Like the real one, se-agree answers
 * denied/cancelled and exits on SIGTERM (the agent's signal that the client went away) and logs a
 * `{sub: 'se-agree-terminated'}` line.
 *
 * Panel (se-agree `panel`, required): every field present (`detail`, `whyUnverified`, `customMinutes` optional), keys
 * as types.ts. approval: kind, op 1-64, title 1-256, project/env null or 1-256, names and missing ≤ 256 items of
 * 1-1024, command ≤ 16384, cwd ≤ 4096, detail ≤ 1024, chain 0..32 ChainItems (0 only when verified is false),
 * verified, whyUnverified ≤ 1024, agent null or 1-256, durations distinct ApprovalDuration members ([] allowed),
 * maxMinutes 720. token: kind, project and env 1-256, names 1..256 items of 1-1024, cwd, chain 2..32, root
 * ChainItem, rootPath null or ≤ 4096, agent null or 1-256, label null or ≤ 256, durations exactly the five
 * TokenDurationOption values, preselect one of them, customMinutes 1..maxMinutes when preselect is custom, maxMinutes
 * 43200. ChainItem: name 1-256, pid 1..99999, agent and root booleans. Characters count as Swift does (graphemes).
 *
 * Environment (all optional):
 *   FAKE_HELPER_MODE       outcome of se-agree (FAKE_HELPER_MODE_FILE, when set and non-empty, overrides it per call):
 *                            approve                          → shared, decision approval/once
 *                            approve:<GrantChoice JSON>       → that choice, echoed even when the panel did not offer
 *                              it, so the caller's own checks can be tested; shorthands approve:once,
 *                              approve:until-lock, approve:minutes:<n>
 *                            token                            → shared, decision token: every name, the preselected
 *                              duration (custom → customMinutes)
 *                            token:<names csv>:<minutes|session> → that token decision as given (an empty csv gives [])
 *                            A mode for the other panel kind answers that kind's default (approve once / token).
 *                            deny:user | deny:cancelled | deny:timeout → denied
 *                            untrusted_launcher               → error/untrusted_launcher before reading the request
 *                            error | error:<code> → {type:'error', code (default internal)}
 *                            crash → exit 1 without writing anything      hang → never answer (until killed)
 *                            raw:<text> → <text> as the response line (malformed answers)
 *   FAKE_HELPER_MODE_FILE  a file whose trimmed content, when non-empty, replaces FAKE_HELPER_MODE for each se-agree
 *                          (lets one agent's helper change its answers between requests)
 *   FAKE_HELPER_DELAY_MS   wait this long before answering se-agree (queueing, "waiting for approval", timeouts)
 *   FAKE_HELPER_AVAILABLE  JSON merged over {type:'available', se:true, biometry:'touchID', gui:true}; se:false also
 *                          makes se-create/se-agree answer se_unavailable, gui:false makes se-agree answer no_gui
 *   FAKE_HELPER_OVERRIDES  JSON {"<subcommand>": spec} applied before anything else for that subcommand; spec is
 *                          "crash" | "hang" | "error:<code>" | "raw:<text>" | an object written as the response
 *   FAKE_HELPER_PEER       the `peer` answer: a JSON object written verbatim (after the request and fd 3 were checked),
 *                          or the path of a file holding one (read at every call). Unset → error/peer_unavailable.
 *   FAKE_HELPER_LOG        file: one JSON line per request {ts, pid, sub, request, env, outcome}; `request` holds
 *                          the panel, reason and public fields only (never a value, scalar or key blob: se-agree
 *                          logs key_id = first 16 hex of sha256(key_blob), copy logs value_bytes); `env` lists the
 *                          names (not values) of the variables the fake received. `peer` logs {markers, fd3}; the
 *                          watch also logs each `watch_pid` / `unwatch_pid` line (sub = the op) and each proc_exit.
 *   FAKE_HELPER_EVENTS     file polled by `watch` every 25 ms: each line appended AFTER the watch started (its log
 *                          line is written once the start offset is taken) is emitted: an event name →
 *                          {type:'event', event}; a line starting with "{" → written verbatim; "!exit <n>" → exit n
 *   FAKE_HELPER_EXIT_FILE  file polled by `watch` the same way, for session-root exits: a line `<pid> [exit|gone]`
 *                          (or `pid <pid> …`) emits proc_exit for every watched id of that pid and marks the pid dead
 *                          (a later watch_pid of it answers `gone` at once); `id <id> [exit|gone]` names one id
 *   FAKE_HELPER_CLIPBOARD  file standing in for the pasteboard: `copy` writes the value there (0600) and empties it
 *                          after clear_after_s unless it changed; `debug-read-pasteboard` reads it back
 */
import crypto from 'node:crypto'
import fs from 'node:fs'

const VERSION = '0.4.0'
const PROTOCOL = 2
const APPROVAL_DURATIONS = ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'until-lock', 'custom']
const TOKEN_DURATIONS = ['minutes:15', 'minutes:60', 'minutes:240', 'session', 'custom']
const MAX_GRANT_MINUTES = 720
const MAX_TOKEN_MINUTES = 43200
const DENIALS = ['user', 'cancelled', 'timeout']
const CURVE = 'prime256v1'
const BLOB_PREFIX = Buffer.from('FAKE1:', 'utf8')
const MAX_REQUEST = 1 << 20
const MAX_BLOB = 8 * 1024
const MAX_VALUE = 1 << 20
const MAX_MARKERS = 32
const MARKER_SPEC = /^[A-Za-z_][A-Za-z0-9_]*(=.*)?$/s
const SUBCOMMANDS = new Set(['version', 'available', 'se-create', 'se-agree', 'test-agree', 'watch', 'copy', 'peer',
  'panel-snapshot', 'launcher-check', 'debug-read-pasteboard'])
const PASTEBOARD_TYPES = ['public.utf8-plain-text', 'org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType']

class HelperError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Output: raw synchronous writes to fd 1 (process.stdout on a pipe is asynchronous on macOS and would be cut off
// by process.exit), never touching process.stdout so fd 1 stays blocking.

function writeLine(lineOrObject) {
  const text = typeof lineOrObject === 'string' ? lineOrObject : JSON.stringify(lineOrObject)
  const data = Buffer.from(text + '\n', 'utf8')
  let offset = 0
  while (offset < data.length) {
    try {
      offset += fs.writeSync(1, data, offset)
    } catch (e) {
      if (e && e.code === 'EAGAIN') continue
      return false
    }
  }
  return true
}

function finish(response) {
  process.exit(writeLine(response) ? 0 : 1)
}

function errorResponse(code, message) {
  return { type: 'error', code, message }
}

// ---------------------------------------------------------------------------
// Log

let logged = false
function log(sub, request, outcome) {
  if (logged) return
  logged = true
  logLine(sub, request, outcome)
}

function logLine(sub, request, outcome) {
  const file = process.env.FAKE_HELPER_LOG
  if (!file) return
  const entry = { ts: new Date().toISOString(), pid: process.pid, sub, request, env: Object.keys(process.env).sort(), outcome }
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })
}

/** Only public fields: never a value, a private scalar or a key blob. */
function redact(sub, req) {
  if (req === null || typeof req !== 'object' || Array.isArray(req)) return null
  switch (sub) {
    case 'se-agree':
      return {
        key_id: typeof req.key_blob === 'string' ? crypto.createHash('sha256').update(req.key_blob).digest('hex').slice(0, 16) : null,
        peer_public_key: req.peer_public_key ?? null,
        reason: req.reason ?? null,
        timeout_s: req.timeout_s ?? null,
        panel: req.panel ?? null,
        ...(req.window_auth !== undefined ? { window_auth: req.window_auth } : {}),
      }
    case 'test-agree':
      return { peer_public_key: req.peer_public_key ?? null }
    case 'copy': {
      let bytes = null
      if (typeof req.value === 'string') bytes = Buffer.from(req.value, 'base64').length
      return { value_bytes: bytes, clear_after_s: req.clear_after_s ?? null, pasteboard: req.pasteboard ?? null }
    }
    case 'peer':
      return { markers: Array.isArray(req.markers) ? req.markers : null, fd3: fd3Kind() }
    case 'debug-read-pasteboard':
      return { pasteboard: req.pasteboard ?? null }
    default:
      return {}
  }
}

// ---------------------------------------------------------------------------
// Input: the request is the first JSON value on stdin, read without waiting for EOF (watch keeps stdin open); a
// single-line request is the first line, and what follows it is handed, line by line, to `onExtraLine` (watch's
// watch_pid / unwatch_pid). Empty stdin or a TTY = {}.

let stdinEnded = false
const stdinEndHandlers = []
let extraLineHandler = null
let extraPending = ''

function feedExtra(text) {
  extraPending += text
  if (!extraLineHandler) return   // kept until a subcommand takes them
  let nl
  while ((nl = extraPending.indexOf('\n')) >= 0) {
    const line = extraPending.slice(0, nl).trim()
    extraPending = extraPending.slice(nl + 1)
    if (line !== '' && extraLineHandler) extraLineHandler(line)
  }
}

function onExtraLine(handler) {
  extraLineHandler = handler
  feedExtra('')
}

function readRequest() {
  return new Promise(resolve => {
    if (process.stdin.isTTY) {
      resolve({ value: {} })
      return
    }
    let text = ''
    let done = false
    const attempt = atEof => {
      const nl = text.indexOf('\n')
      if (nl >= 0) {
        const first = text.slice(0, nl).trim()
        if (first !== '') {
          try {
            const value = JSON.parse(first)
            return { value, rest: text.slice(nl + 1) }
          } catch {
            // maybe a multi-line JSON value: fall through
          }
        }
      }
      const t = text.trim()
      if (t === '') return atEof ? { value: {} } : null
      const complete = t.startsWith('{') || t.startsWith('[') ? /[}\]]$/.test(t) : text.includes('\n')
      if (!atEof && !complete) return null
      try {
        return { value: JSON.parse(t) }
      } catch {
        return atEof || !(t.startsWith('{') || t.startsWith('[')) ? { error: new HelperError('bad_request', 'request is not valid JSON') } : null
      }
    }
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      if (done) {
        feedExtra(chunk)
        return
      }
      text += chunk
      if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST) {
        done = true
        resolve({ error: new HelperError('request_too_large', `request exceeds ${MAX_REQUEST} bytes`) })
        return
      }
      const r = attempt(false)
      if (r) {
        done = true
        if (r.rest) feedExtra(r.rest)
        resolve(r)
      }
    })
    process.stdin.on('end', () => {
      stdinEnded = true
      for (const h of stdinEndHandlers) h()
      if (done) return
      done = true
      const r = attempt(true)
      if (r.rest) feedExtra(r.rest)
      resolve(r)
    })
    process.stdin.on('error', () => {
      stdinEnded = true
      for (const h of stdinEndHandlers) h()
    })
  })
}

function onStdinEnd(handler) {
  if (stdinEnded) handler()
  else stdinEndHandlers.push(handler)
}

// ---------------------------------------------------------------------------
// Field validation (same codes as native/helper/Sources/Validation.swift)

function object(req) {
  if (req === null || typeof req !== 'object' || Array.isArray(req)) throw new HelperError('bad_request', 'request must be a JSON object')
  return req
}

function has(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key) && o[key] !== null && o[key] !== undefined
}

function present(o, key, field) {
  if (!Object.prototype.hasOwnProperty.call(o, key)) throw new HelperError('bad_request', `missing field \`${field}\``)
}

function string(o, key, field = key) {
  present(o, key, field)
  if (o[key] === null) throw new HelperError('bad_request', `field \`${field}\` must not be null`)
  if (typeof o[key] !== 'string') throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected string)`)
  return o[key]
}

function boolean(o, key, field) {
  present(o, key, field)
  if (typeof o[key] !== 'boolean') throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected boolean)`)
  return o[key]
}

function integer(o, key, field, min, max) {
  present(o, key, field)
  const v = o[key]
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected integer)`)
  if (v < min || v > max) throw new HelperError('bad_request', `\`${field}\` must be between ${min} and ${max}`)
  return v
}

function base64(text, field, { length, max } = {}) {
  if (text.length === 0) throw new HelperError('bad_base64', `\`${field}\` is empty`)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) throw new HelperError('bad_base64', `\`${field}\` is not canonical base64`)
  const buf = Buffer.from(text, 'base64')
  if (buf.toString('base64') !== text) throw new HelperError('bad_base64', `\`${field}\` is not canonical base64`)
  if (length !== undefined && buf.length !== length) throw new HelperError('bad_length', `\`${field}\` must decode to ${length} bytes, got ${buf.length}`)
  if (max !== undefined && buf.length > max) throw new HelperError('bad_length', `\`${field}\` must decode to at most ${max} bytes, got ${buf.length}`)
  return buf
}

function publicKey(text, field) {
  const raw = base64(text, field, { length: 65 })
  if (raw[0] !== 0x04) throw new HelperError('bad_public_key', `\`${field}\` is not an uncompressed X9.63 point (first byte must be 0x04)`)
  try {
    crypto.ECDH.convertKey(raw, CURVE)
  } catch {
    throw new HelperError('bad_public_key', `\`${field}\` is not a point on P-256`)
  }
  return raw
}

function ecdhFor(scalar, field) {
  try {
    const ecdh = crypto.createECDH(CURVE)
    ecdh.setPrivateKey(scalar)
    return ecdh
  } catch {
    throw new HelperError('bad_private_key', `\`${field}\` is not a valid P-256 private scalar`)
  }
}

function pad32(buf) {
  if (buf.length >= 32) return buf
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf])
}

/** Characters as Swift counts them (grapheme clusters). */
function characters(s) {
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length
}

function text(value, field, max, allowEmpty = true) {
  if (!allowEmpty && value.length === 0) throw new HelperError('bad_request', `\`${field}\` must not be empty`)
  if (characters(value) > max) throw new HelperError('bad_request', `\`${field}\` must be at most ${max} characters`)
  return value
}

function nullableText(o, key, field, max) {
  present(o, key, field)
  if (o[key] === null) return null
  if (typeof o[key] !== 'string') throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected string or null)`)
  return text(o[key], field, max, false)
}

function optionalText(o, key, field, max) {
  if (!has(o, key)) return undefined
  if (typeof o[key] !== 'string') throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected string)`)
  return text(o[key], field, max)
}

function seconds(o, key, max, required) {
  if (!has(o, key)) {
    if (required) throw new HelperError('bad_request', `missing field \`${key}\``)
    return undefined
  }
  const v = o[key]
  if (typeof v !== 'number') throw new HelperError('bad_request', `field \`${key}\` has the wrong type (expected number)`)
  if (!Number.isFinite(v) || v <= 0 || v > max) throw new HelperError('bad_request', `\`${key}\` must be a number greater than 0 and at most ${max}`)
  return v
}

function stringArray(o, key, field) {
  present(o, key, field)
  const v = o[key]
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) {
    throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected array of strings)`)
  }
  return v
}

function names(o, key, field, min) {
  const v = stringArray(o, key, field)
  if (v.length < min || v.length > 256) throw new HelperError('bad_request', `\`${field}\` must have ${min} to 256 items`)
  v.forEach((n, i) => text(n, `${field}[${i}]`, 1024, false))
  return v
}

function chainItem(c, field) {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new HelperError('bad_request', `field \`${field}\` has the wrong type (expected object)`)
  text(string(c, 'name', `${field}.name`), `${field}.name`, 256, false)
  integer(c, 'pid', `${field}.pid`, 1, 99999)
  boolean(c, 'agent', `${field}.agent`)
  boolean(c, 'root', `${field}.root`)
}

function chain(p, min) {
  present(p, 'chain', 'panel.chain')
  if (!Array.isArray(p.chain)) throw new HelperError('bad_request', 'field `panel.chain` has the wrong type (expected array)')
  if (p.chain.length < min || p.chain.length > 32) throw new HelperError('bad_request', `\`panel.chain\` must have ${min} to 32 items`)
  p.chain.forEach((c, i) => chainItem(c, `panel.chain[${i}]`))
}

function validateApprovalPanel(p) {
  text(string(p, 'op', 'panel.op'), 'panel.op', 64, false)
  text(string(p, 'title', 'panel.title'), 'panel.title', 256, false)
  nullableText(p, 'project', 'panel.project', 256)
  nullableText(p, 'env', 'panel.env', 256)
  names(p, 'names', 'panel.names', 0)
  names(p, 'missing', 'panel.missing', 0)
  text(string(p, 'command', 'panel.command'), 'panel.command', 16384)
  text(string(p, 'cwd', 'panel.cwd'), 'panel.cwd', 4096)
  optionalText(p, 'detail', 'panel.detail', 1024)
  const verified = boolean(p, 'verified', 'panel.verified')
  chain(p, verified ? 1 : 0)
  optionalText(p, 'whyUnverified', 'panel.whyUnverified', 1024)
  nullableText(p, 'agent', 'panel.agent', 256)
  const seen = []
  stringArray(p, 'durations', 'panel.durations').forEach((d, i) => {
    if (!APPROVAL_DURATIONS.includes(d)) throw new HelperError('bad_request', `\`panel.durations[${i}]\` must be one of ${APPROVAL_DURATIONS.join(', ')}`)
    if (seen.includes(d)) throw new HelperError('bad_request', `\`panel.durations\` lists \`${d}\` twice`)
    seen.push(d)
  })
  integer(p, 'maxMinutes', 'panel.maxMinutes', MAX_GRANT_MINUTES, MAX_GRANT_MINUTES)
}

function validateTokenPanel(p) {
  text(string(p, 'project', 'panel.project'), 'panel.project', 256, false)
  text(string(p, 'env', 'panel.env'), 'panel.env', 256, false)
  names(p, 'names', 'panel.names', 1)
  text(string(p, 'cwd', 'panel.cwd'), 'panel.cwd', 4096)
  chain(p, 2)
  present(p, 'root', 'panel.root')
  chainItem(p.root, 'panel.root')
  nullableText(p, 'rootPath', 'panel.rootPath', 4096)
  nullableText(p, 'agent', 'panel.agent', 256)
  present(p, 'label', 'panel.label')
  if (p.label !== null) {
    if (typeof p.label !== 'string') throw new HelperError('bad_request', 'field `panel.label` has the wrong type (expected string or null)')
    text(p.label, 'panel.label', 256)
  }
  const durations = stringArray(p, 'durations', 'panel.durations')
  if (durations.length !== TOKEN_DURATIONS.length || new Set(durations).size !== durations.length || !TOKEN_DURATIONS.every(d => durations.includes(d))) {
    throw new HelperError('bad_request', `\`panel.durations\` must be exactly ${TOKEN_DURATIONS.join(', ')}`)
  }
  const preselect = string(p, 'preselect', 'panel.preselect')
  if (!TOKEN_DURATIONS.includes(preselect)) throw new HelperError('bad_request', `\`panel.preselect\` must be one of ${TOKEN_DURATIONS.join(', ')}`)
  integer(p, 'maxMinutes', 'panel.maxMinutes', MAX_TOKEN_MINUTES, MAX_TOKEN_MINUTES)
  if (preselect === 'custom') integer(p, 'customMinutes', 'panel.customMinutes', 1, MAX_TOKEN_MINUTES)
  else if (has(p, 'customMinutes')) integer(p, 'customMinutes', 'panel.customMinutes', 1, MAX_TOKEN_MINUTES)
}

function validatePanel(p) {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new HelperError('bad_request', 'field `panel` has the wrong type (expected object)')
  const kind = string(p, 'kind', 'panel.kind')
  if (kind === 'approval') validateApprovalPanel(p)
  else if (kind === 'token') validateTokenPanel(p)
  else throw new HelperError('bad_request', '`panel.kind` must be approval or token')
}

function pasteboardName(o, required) {
  if (!has(o, 'pasteboard')) {
    if (required) throw new HelperError('bad_request', '`pasteboard` is required')
    return null
  }
  const name = o.pasteboard
  if (typeof name !== 'string') throw new HelperError('bad_request', 'field `pasteboard` has the wrong type (expected string)')
  if (name.length === 0 || name.length > 128 || !/^[\x20-\x7e]+$/.test(name)) {
    throw new HelperError('bad_request', '`pasteboard` must be 1-128 printable ASCII characters')
  }
  if (name.startsWith('Apple ')) throw new HelperError('bad_request', '`pasteboard` must name a private pasteboard, not a system one')
  return name
}

// ---------------------------------------------------------------------------
// Configuration

function jsonEnv(name) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return null
  try {
    return JSON.parse(raw)
  } catch {
    process.stderr.write(`fake-helper: ${name} is not JSON\n`)
    return null
  }
}

function availability() {
  const override = jsonEnv('FAKE_HELPER_AVAILABLE')
  return { type: 'available', se: true, biometry: 'touchID', gui: true, ...(override && typeof override === 'object' ? override : {}) }
}

function currentMode() {
  const file = process.env.FAKE_HELPER_MODE_FILE
  if (file) {
    try {
      const m = fs.readFileSync(file, 'utf8').trim()
      if (m !== '') return m
    } catch {
      // no file: the variable decides
    }
  }
  return process.env.FAKE_HELPER_MODE || ''
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const hang = () => { setInterval(() => undefined, 1 << 30) }

/** Apply a "crash" | "hang" | "error:<code>" | "raw:<text>" | object spec. Returns true when it took over. */
function applySpec(spec) {
  if (spec === undefined || spec === null) return false
  if (typeof spec === 'object') finish(spec)
  if (typeof spec !== 'string') return false
  if (spec === 'crash') {
    process.stderr.write('fake-helper: crashing on purpose\n')
    process.exit(1)
  }
  if (spec === 'hang') {
    hang()
    return true
  }
  if (spec === 'error' || spec.startsWith('error:')) {
    const code = spec === 'error' ? 'internal' : spec.slice('error:'.length)
    finish(errorResponse(code, `fake helper: ${code}`))
  }
  if (spec.startsWith('raw:')) {
    process.exit(writeLine(spec.slice('raw:'.length)) ? 0 : 1)
  }
  return false
}

function outcomeOf(spec) {
  return typeof spec === 'object' ? 'override' : String(spec)
}

// ---------------------------------------------------------------------------
// Subcommands

function seCreate(req) {
  object(req)
  if (availability().se !== true) throw new HelperError('se_unavailable', 'this Mac has no Secure Enclave')
  const ecdh = crypto.createECDH(CURVE)
  const pub = ecdh.generateKeys()
  const scalar = pad32(ecdh.getPrivateKey())
  const blob = Buffer.concat([BLOB_PREFIX, scalar])
  return { type: 'se_key', key_blob: blob.toString('base64'), public_key: pub.toString('base64') }
}

/** Everything se-agree checks before it would show anything; returns the ECDH object and the peer key. */
function prepareAgree(req) {
  object(req)
  const blob = base64(string(req, 'key_blob'), 'key_blob', { max: MAX_BLOB })
  const peer = publicKey(string(req, 'peer_public_key'), 'peer_public_key')
  text(string(req, 'reason'), 'reason', 120, false)
  seconds(req, 'timeout_s', 600, false)
  present(req, 'panel', 'panel')
  validatePanel(req.panel)
  const available = availability()
  if (available.se !== true) throw new HelperError('se_unavailable', 'this Mac has no Secure Enclave')
  if (available.gui !== true) throw new HelperError('no_gui', 'no WindowServer session on the console: cannot ask the user')
  if (blob.length !== BLOB_PREFIX.length + 32 || !blob.subarray(0, BLOB_PREFIX.length).equals(BLOB_PREFIX)) {
    throw new HelperError('bad_key_blob', 'the Secure Enclave rejected key_blob: not a fake helper key')
  }
  let ecdh
  try {
    ecdh = ecdhFor(blob.subarray(BLOB_PREFIX.length), 'key_blob')
  } catch {
    throw new HelperError('bad_key_blob', 'the Secure Enclave rejected key_blob: invalid scalar')
  }
  return { ecdh, peer }
}

/** `approve` modes → an approval choice (echoed as given, even when not offered). null = bad mode. */
function approvalChoice(mode) {
  if (mode === 'approve' || mode === 'approve:once') return { type: 'once' }
  const arg = mode.slice('approve:'.length)
  if (arg === 'until-lock') return { type: 'until-lock' }
  if (arg.startsWith('minutes:')) return { type: 'minutes', minutes: Number(arg.slice('minutes:'.length)) }
  try {
    const c = JSON.parse(arg)
    return c !== null && typeof c === 'object' ? c : null
  } catch {
    return null
  }
}

function preselectedDuration(panel) {
  switch (panel.preselect) {
    case 'session': return { type: 'session' }
    case 'custom': return { type: 'minutes', minutes: panel.customMinutes }
    default: return { type: 'minutes', minutes: Number(String(panel.preselect).slice('minutes:'.length)) }
  }
}

/** `token` modes → a token decision (as given). null = bad mode. */
function tokenDecision(mode, panel) {
  if (mode === 'token') return { kind: 'token', names: [...panel.names], duration: preselectedDuration(panel) }
  const m = /^token:([^:]*):(session|\d+)$/.exec(mode)
  if (!m) return null
  const picked = m[1] === '' ? [] : m[1].split(',')
  return { kind: 'token', names: picked, duration: m[2] === 'session' ? { type: 'session' } : { type: 'minutes', minutes: Number(m[2]) } }
}

function decisionFor(mode, panel) {
  if (panel.kind === 'token') {
    if (mode === '' || mode.startsWith('approve')) return tokenDecision('token', panel)
    return tokenDecision(mode, panel)
  }
  if (mode === '' || mode.startsWith('token')) return { kind: 'approval', choice: { type: 'once' } }
  const choice = approvalChoice(mode)
  return choice === null ? null : { kind: 'approval', choice }
}

async function seAgree(req) {
  const { ecdh, peer } = prepareAgree(req)
  const mode = currentMode()
  const delay = Number(process.env.FAKE_HELPER_DELAY_MS || 0)
  log('se-agree', redact('se-agree', req), mode || (req.panel.kind === 'token' ? 'token' : 'approve'))
  // The agent's SIGTERM (its client went away): close the "panel", answer cancelled, exit.
  process.on('SIGTERM', () => {
    const file = process.env.FAKE_HELPER_LOG
    if (file) fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, sub: 'se-agree-terminated', request: null, env: [], outcome: 'denied:cancelled' }) + '\n')
    finish({ type: 'denied', why: 'cancelled' })
  })
  if (delay > 0) await sleep(delay)
  if (mode === '' || mode.startsWith('approve') || mode.startsWith('token')) {
    const decision = decisionFor(mode, req.panel)
    if (decision === null) finish(errorResponse('internal', `fake helper: bad FAKE_HELPER_MODE ${mode}`))
    const shared = pad32(ecdh.computeSecret(peer))
    finish({ type: 'shared', shared_secret: shared.toString('base64'), decision })
  }
  if (mode.startsWith('deny:')) {
    const why = mode.slice('deny:'.length)
    if (!DENIALS.includes(why)) finish(errorResponse('internal', `fake helper: bad FAKE_HELPER_MODE ${mode}`))
    finish({ type: 'denied', why })
  }
  if (!applySpec(mode)) finish(errorResponse('internal', `fake helper: bad FAKE_HELPER_MODE ${mode}`))
}

function testAgree(req) {
  object(req)
  const scalar = base64(string(req, 'private_key'), 'private_key', { length: 32 })
  const ecdh = ecdhFor(scalar, 'private_key')
  const peer = publicKey(string(req, 'peer_public_key'), 'peer_public_key')
  return { type: 'shared', shared_secret: pad32(ecdh.computeSecret(peer)).toString('base64'), choice: 'once' }
}

/** What fd 3 is: 'socket', 'other' (open, not a socket) or 'missing'. */
function fd3Kind() {
  try {
    return fs.fstatSync(3).isSocket() ? 'socket' : 'other'
  } catch {
    return 'missing'
  }
}

function peerAnswer() {
  const raw = process.env.FAKE_HELPER_PEER
  if (raw === undefined || raw === '') return errorResponse('peer_unavailable', 'fake helper: FAKE_HELPER_PEER is not set')
  let text = raw
  if (!raw.trimStart().startsWith('{')) {
    try {
      text = fs.readFileSync(raw, 'utf8')
    } catch {
      return errorResponse('peer_unavailable', 'fake helper: cannot read the FAKE_HELPER_PEER file')
    }
  }
  try {
    const answer = JSON.parse(text)
    if (answer === null || typeof answer !== 'object') throw new Error('not an object')
    return answer
  } catch {
    return errorResponse('peer_unavailable', 'fake helper: FAKE_HELPER_PEER is not a JSON object')
  }
}

function peerCommand(req) {
  object(req)
  const markers = stringArray(req, 'markers', 'markers')
  if (markers.length > MAX_MARKERS) throw new HelperError('bad_request', `\`markers\` must have at most ${MAX_MARKERS} items`)
  markers.forEach((m, i) => {
    if (!MARKER_SPEC.test(m) || Buffer.byteLength(m, 'utf8') > 256) throw new HelperError('bad_request', `\`markers[${i}]\` is not a marker spec`)
  })
  const fd3 = fd3Kind()
  if (fd3 !== 'socket') {
    return { type: 'error', code: 'peer_unavailable', errno: fd3 === 'missing' ? 9 : 38, message: fd3 === 'missing' ? 'fd 3 is not open' : 'fd 3 is not a socket' }
  }
  return peerAnswer()
}

/** Polls `file` every 25 ms; every line appended after the start is passed to `onLine`. */
function tail(file, onLine) {
  let offset = 0
  try { offset = fs.statSync(file).size } catch { offset = 0 }
  let partial = ''
  setInterval(() => {
    let data
    try {
      const size = fs.statSync(file).size
      if (size < offset) { offset = 0; partial = '' }   // truncated: start over
      if (size === offset) return
      const fd = fs.openSync(file, 'r')
      try {
        data = Buffer.alloc(size - offset)
        fs.readSync(fd, data, 0, data.length, offset)
      } finally {
        fs.closeSync(fd)
      }
      offset = size
    } catch {
      return
    }
    partial += data.toString('utf8')
    let nl
    while ((nl = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, nl).trim()
      partial = partial.slice(nl + 1)
      if (line !== '') onLine(line)
    }
  }, 25)
}

function watch(req) {
  object(req)
  const eventsFile = process.env.FAKE_HELPER_EVENTS
  const exitFile = process.env.FAKE_HELPER_EXIT_FILE
  const watched = new Map()   // id → pid
  const dead = new Set()      // pids reported exited by the exit file
  const emitExit = (id, why) => {
    watched.delete(id)
    logLine('proc_exit', { id, why }, why)
    if (!writeLine({ type: 'event', event: 'proc_exit', id, why })) process.exit(0)
  }
  // Read the start offsets before `ready`, so a line a test appends after ready is never missed.
  if (eventsFile) {
    tail(eventsFile, line => {
      if (line.startsWith('!exit')) process.exit(Number(line.slice('!exit'.length).trim() || 0))
      if (!writeLine(line.startsWith('{') ? line : { type: 'event', event: line })) process.exit(0)
    })
  }
  if (exitFile) {
    tail(exitFile, line => {
      const parts = line.split(/\s+/)
      if (parts[0] === 'id') {
        const id = parts[1]
        if (id !== undefined && watched.has(id)) emitExit(id, parts[2] === 'gone' ? 'gone' : 'exit')
        return
      }
      const pid = Number(parts[0] === 'pid' ? parts[1] : parts[0])
      const why = (parts[0] === 'pid' ? parts[2] : parts[1]) === 'gone' ? 'gone' : 'exit'
      if (!Number.isInteger(pid)) return
      dead.add(pid)
      for (const [id, p] of [...watched]) if (p === pid) emitExit(id, why)
    })
  }
  log('watch', {}, 'ready')
  if (!writeLine({ type: 'ready' })) process.exit(1)
  onExtraLine(line => {
    let o
    try {
      o = JSON.parse(line)
    } catch {
      return
    }
    if (o === null || typeof o !== 'object') return
    if (o.op === 'watch_pid' && typeof o.id === 'string' && Number.isInteger(o.pid) && Number.isInteger(o.uniqueid)) {
      logLine('watch_pid', { id: o.id, pid: o.pid, uniqueid: o.uniqueid }, 'watching')
      watched.set(o.id, o.pid)
      if (dead.has(o.pid)) emitExit(o.id, 'gone')
    } else if (o.op === 'unwatch_pid' && typeof o.id === 'string') {
      logLine('unwatch_pid', { id: o.id }, watched.has(o.id) ? 'removed' : 'unknown')
      watched.delete(o.id)
    }
  })
  onStdinEnd(() => process.exit(0))
  hang()
}

function copy(req) {
  object(req)
  const value = base64(string(req, 'value'), 'value', { max: MAX_VALUE })
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(value)
  } catch {
    throw new HelperError('bad_utf8', '`value` is not UTF-8 text')
  }
  const clearAfter = seconds(req, 'clear_after_s', 3600, true)
  pasteboardName(req, false)   // validated like the real helper; the fake has one stand-in pasteboard
  const file = process.env.FAKE_HELPER_CLIPBOARD
  if (file) fs.writeFileSync(file, value, { mode: 0o600 })
  log('copy', redact('copy', req), 'ok')
  const clear = () => {
    if (file) {
      try {
        if (fs.readFileSync(file).equals(value)) fs.writeFileSync(file, '')
      } catch {
        // gone: nothing to clear
      }
    }
    process.exit(0)
  }
  process.on('SIGHUP', () => undefined)
  process.on('SIGTERM', clear)
  process.on('SIGINT', clear)
  if (!writeLine({ type: 'ok' })) clear()
  fs.closeSync(1)
  setTimeout(clear, clearAfter * 1000)
}

function debugReadPasteboard(req) {
  object(req)
  pasteboardName(req, true)
  const file = process.env.FAKE_HELPER_CLIPBOARD
  let value = null
  if (file) {
    try {
      const data = fs.readFileSync(file)
      if (data.length > 0) value = data.toString('base64')
    } catch {
      value = null
    }
  }
  return { type: 'pasteboard', value, types: value === null ? [] : PASTEBOARD_TYPES, change_count: 0 }
}

// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    process.stderr.write('usage: load-secrets-helper <version|available|se-create|se-agree|test-agree|watch|copy|peer> < request.json\n')
    finish(errorResponse('usage', 'missing subcommand'))
  }
  if (args.length > 1) finish(errorResponse('usage', 'unexpected arguments after the subcommand; the request goes on stdin'))
  const sub = args[0]
  if (!SUBCOMMANDS.has(sub)) finish(errorResponse('unknown_subcommand', `unknown subcommand \`${sub.slice(0, 40)}\``))

  // The launcher check comes before anything else, as in the real helper: no request read, no UI.
  if (sub === 'se-agree' && currentMode() === 'untrusted_launcher') {
    log(sub, null, 'error:untrusted_launcher')
    finish(errorResponse('untrusted_launcher', 'fake helper: not started by the load-secrets agent'))
  }

  const input = await readRequest()
  if (input.error) {
    log(sub, null, `error:${input.error.code}`)
    finish(errorResponse(input.error.code, input.error.message))
  }
  const req = input.value

  const overrides = jsonEnv('FAKE_HELPER_OVERRIDES')
  const spec = overrides && typeof overrides === 'object' ? overrides[sub] : undefined
  if (spec !== undefined) {
    log(sub, redact(sub, req), outcomeOf(spec))
    if (applySpec(spec)) return
  }

  try {
    switch (sub) {
      case 'version':
        object(req)
        log(sub, {}, 'version')
        finish({ type: 'version', version: VERSION, protocol: PROTOCOL })
        break
      case 'available':
        object(req)
        log(sub, {}, 'available')
        finish(availability())
        break
      case 'se-create': {
        const r = seCreate(req)
        log(sub, {}, 'se_key')
        finish(r)
        break
      }
      case 'se-agree':
        await seAgree(req)
        break
      case 'test-agree': {
        const r = testAgree(req)
        log(sub, redact(sub, req), 'shared')
        finish(r)
        break
      }
      case 'peer': {
        const r = peerCommand(req)
        log(sub, redact(sub, req), r.type === 'error' ? `error:${r.code}` : 'peer')
        finish(r)
        break
      }
      case 'watch':
        watch(req)
        break
      case 'copy':
        copy(req)
        break
      case 'launcher-check': {
        const ok = currentMode() !== 'untrusted_launcher'
        log(sub, {}, ok ? 'ok' : 'refused')
        finish({ type: 'launcher', ok, why: ok ? null : 'fake helper: FAKE_HELPER_MODE is untrusted_launcher' })
        break
      }
      case 'debug-read-pasteboard': {
        const r = debugReadPasteboard(req)
        log(sub, redact(sub, req), 'pasteboard')
        finish(r)
        break
      }
      case 'panel-snapshot':
        throw new HelperError('snapshot_failed', 'the fake helper renders no panels')
    }
  } catch (e) {
    if (e instanceof HelperError) {
      log(sub, redact(sub, req), `error:${e.code}`)
      finish(errorResponse(e.code, e.message))
    }
    log(sub, redact(sub, req), 'error:internal')
    finish(errorResponse('internal', 'unexpected error in the fake helper'))
  }
}

main()
