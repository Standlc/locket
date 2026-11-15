// A stand-in session root: runs each stdin line as `/bin/zsh -c LINE` (as an agent's Bash tool does), prints
// {"pid":N} for each child, exits at stdin EOF without waiting for its children.
import { spawn } from 'node:child_process'
import readline from 'node:readline'

process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  const c = spawn('/bin/zsh', ['-c', line], { stdio: ['ignore', 'ignore', 'inherit'], env: process.env })
  c.unref()
  process.stdout.write(JSON.stringify({ pid: c.pid }) + '\n')
})
rl.on('close', () => process.exit(0))
