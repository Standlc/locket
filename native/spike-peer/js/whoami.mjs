// For MANUAL.md: run from inside an agent session (or a terminal) to see what the daemon would see for a CLI started
// there: the verified chain, which marker specs match where, which agent-ish variable NAMES exist (never values),
// and the classification. Needs ./build.sh first.
//   node native/spike-peer/js/whoami.mjs
import { BIN, runOnce } from './lib.mjs'
import { classify } from './detect.mjs'

const markerArgs = ['CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CURSOR_AGENT=1',
  'GEMINI_CLI=1', 'OPENCODE=1'].flatMap(m => ['--marker', m])
const r = JSON.parse((await runOnce(BIN.peerExe, ['--pid', String(process.pid), '--envnames', ...markerArgs])).out)
for (const e of r.chain) {
  console.log(`${String(e.pid).padStart(7)} ${e.link.padEnd(7)} ${e.name.padEnd(18)} ${e.path ?? '?'}` +
    `${e.script ? `  script=${e.script}` : ''}\n${' '.repeat(16)}argv0=${JSON.stringify(e.argv0 ?? null)} env=${e.args_errno ? `unreadable (errno ${e.args_errno})` : e.env_count}` +
    ` markers=${JSON.stringify(e.markers)} names=${JSON.stringify(e.envnames ?? [])}`)
}
const c = classify({ ...r, type: 'peer' })
console.log(`\ncomplete=${r.complete} reason=${r.reason}`)
console.log(`classify: agent=${c.agent} via=${c.via}${c.root ? ` root=${c.root.name}(${c.root.pid}) ${c.root.path}` : ''}`)
