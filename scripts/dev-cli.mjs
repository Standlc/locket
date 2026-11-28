#!/usr/bin/env node
// Match `npm run dev` by default; an explicit LOCKET_HOME still selects another vault.
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_DEV_HOME, PROJECT_ROOT } from './dev-paths.mjs'

const home = path.resolve(process.env.LOCKET_HOME || process.env.LOAD_SECRETS_HOME || DEFAULT_DEV_HOME)
console.error(`CLI vault: ${home}`)
const child = spawn(process.execPath, [
  '--import', pathToFileURL(path.join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href,
  path.join(PROJECT_ROOT, 'src/cli/main.ts'), ...process.argv.slice(2),
], { stdio: 'inherit', env: { ...process.env, LOCKET_HOME: home } })

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
child.on('error', error => { console.error(error.message); process.exitCode = 1 })
child.on('exit', (code, signal) => { process.exitCode = code ?? 128 + (os.constants.signals[signal] ?? 0) })
