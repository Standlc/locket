// Check 6: which executables and environment markers identify coding agents, verified against what is installed
// and running on this machine (read-only: chains of running processes, marker strings inside installed binaries).
//   node js/agents.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENT_RULES, agentOf, classify } from './detect.mjs'
import { BIN, check, cleanup, runOnce, summary } from './lib.mjs'

const home = os.homedir()
const chainOf = async pid => JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(pid), '--envnames'])).out)
const brief = c => c.chain.map(e => `${e.name}(${e.pid})`).join(' <- ')

/** Count fixed-string occurrences in a (possibly huge) file without loading it whole. */
function contains(file, needles) {
  const found = new Set()
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(8 << 20)
  let carry = Buffer.alloc(0)
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      const chunk = Buffer.concat([carry, buf.subarray(0, n)])
      for (const s of needles) if (!found.has(s) && chunk.includes(s)) found.add(s)
      carry = Buffer.from(chunk.subarray(Math.max(0, chunk.length - 128)))
    }
  } finally { fs.closeSync(fd) }
  return found
}

try {
  // --- running processes: every executable a rule recognises, and the agent its children are attributed to ----
  const ps = await runOnce('/bin/ps', ['-axo', 'pid=,uid='])
  const pids = ps.out.trim().split('\n').map(l => l.trim().split(/\s+/).map(Number)).filter(([, uid]) => uid === process.getuid()).map(([p]) => p)
  const seen = new Map()   // agent → [{pid, path, comm, argv0}]
  for (const pid of pids) {
    let c
    try { c = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(pid), '--no-args'], { timeoutMs: 2000 })).out) } catch { continue }
    const e = c.chain?.[0]
    if (!e) continue
    const a = agentOf(e)
    if (a) {
      if (!seen.has(a)) seen.set(a, [])
      seen.get(a).push(e)
    }
  }
  for (const r of AGENT_RULES) {
    const list = seen.get(r.agent) ?? []
    const forms = [...new Set(list.map(e => `comm=${e.comm} path=${(e.path ?? "?").replace(home, "~")}`))]
    check(`running ${r.agent} processes recognised by executable`, list.length ? true : null,
      list.length ? `${list.length} process(es): ${forms.slice(0, 4).join(' | ')}${forms.length > 4 ? ' | ...' : ''}` : 'none running here (unverified)')
  }

  // --- one real child chain per running agent: the nearest agent ancestor becomes the session root -----------
  for (const [agent, list] of seen) {
    let shown = false
    for (const e of list) {
      const kids = (await runOnce('/usr/bin/pgrep', ['-P', String(e.pid)])).out.split('\n').map(Number).filter(n => n > 0)
      for (const k of kids) {
        const c = await chainOf(k)
        const cls = classify({ ...c, type: 'peer' })
        if (cls.agent === agent && cls.root?.pid === e.pid) {
          const names = [...new Set(c.chain[0].envnames ?? [])].join(',')
          check(`a child of ${agent} is attributed to it, root = that ${agent} process`, true,
            `${brief(c)}; child's agent env names: ${names || 'none readable'}`)
          shown = true
          break
        }
      }
      if (shown) break
    }
    if (!shown) check(`a child of ${agent} is attributed to it`, null, 'no running child found')
  }

  // --- markers each agent sets for the commands it runs, as found inside the installed binaries -------------
  const real = p => { try { return fs.realpathSync(p) } catch { return null } }
  const statics = [
    ['claude', real(path.join(home, '.local/bin/claude')), ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'CLAUDE_PID']],
    ['codex', real(path.join(home, '.local/bin/codex')), ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID']],
  ]
  const cursorExec = '/Applications/Cursor.app/Contents/Resources/app/extensions/cursor-agent-exec'
  for (const [agent, file, needles] of statics) {
    if (!file) { check(`${agent} binary contains its marker names`, null, 'not installed'); continue }
    const found = contains(file, needles)
    check(`${agent} binary contains its marker names`, found.size === needles.length, `${[...found].join(', ')} in ${file.replace(home, '~')}`)
  }
  if (fs.existsSync(cursorExec)) {
    const files = (await runOnce('/usr/bin/find', [cursorExec, '-name', '*.js', '-type', 'f'])).out.trim().split('\n').filter(Boolean)
    const hit = files.find(f => contains(f, ['CURSOR_AGENT:"1"']).size > 0)
    check('Cursor.app agent sets CURSOR_AGENT=1 for the commands it runs', !!hit, hit ? hit.replace('/Applications/', '') : 'not found')
  } else {
    check('Cursor.app agent sets CURSOR_AGENT=1 for the commands it runs', null, 'Cursor not installed')
  }
  for (const a of ['gemini', 'aider', 'opencode', 'cursor-agent']) {
    const found = (await runOnce('/bin/sh', ['-c', `command -v ${a} || true`], { env: { PATH: `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` } })).out.trim()
    check(`${a} CLI`, found ? null : null, found ? `installed at ${found}, not exercised` : 'not installed: rules unverified')
  }
} finally {
  cleanup()
}
const { failed } = summary()
process.exit(failed ? 1 : 0)
