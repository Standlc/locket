#!/usr/bin/env node
// Vite + the native dev host, with a persistent vault separate from normal use.
// --offscreen is for integration checks; it never opens or activates a window.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'vite'
import { DEFAULT_DEV_HOME, PROJECT_ROOT as ROOT } from './dev-paths.mjs'

const APP = path.join(ROOT, 'native/window/bin/Load Secrets.app')
const EXE = path.join(APP, 'Contents/MacOS/load-secrets-window')
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Usage: npm run dev -- [--home PATH] [--port PORT] [--offscreen]')
  console.log('Opens the native Mac app with Vite and a separate persistent dev vault. Default port: 5173.')
  process.exit(0)
}
let offscreen = false
let home = DEFAULT_DEV_HOME
let port = 5173
for (let i = 0; i < args.length; i++) {
  const flag = args[i]
  if (flag === '--offscreen') { offscreen = true; continue }
  if ((flag !== '--home' && flag !== '--port') || !args[i + 1] || args[i + 1].startsWith('--')) {
    console.error(`Unknown option or missing value: ${flag}. Run npm run dev -- --help.`)
    process.exit(1)
  }
  const value = args[++i]
  if (flag === '--home') home = path.resolve(value)
  else port = Number(value)
}
const socket = path.join(home, 'window.sock')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function request(socketPath, body, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath)
    let buffer = ''
    const timer = setTimeout(() => { client.destroy(); reject(new Error('socket response timed out')) }, timeout)
    client.on('connect', () => client.write(JSON.stringify(body) + '\n'))
    client.on('data', chunk => {
      buffer += chunk.toString()
      const end = buffer.indexOf('\n')
      if (end < 0) return
      clearTimeout(timer)
      client.destroy()
      try { resolve(JSON.parse(buffer.slice(0, end))) } catch (error) { reject(error) }
    })
    client.on('error', error => { clearTimeout(timer); reject(error) })
    client.on('close', () => { clearTimeout(timer); reject(new Error('socket closed')) })
  })
}

async function command(bin, argv, extra = {}) {
  const child = spawn(bin, argv, { cwd: ROOT, stdio: 'inherit', ...extra })
  const [code] = await once(child, 'exit')
  if (code !== 0) throw new Error(`${path.basename(bin)} exited with ${code}`)
}

async function needsBuild(component, executable) {
  try {
    const built = (await fsp.stat(executable)).mtimeMs
    const componentDir = path.join(ROOT, 'native', component)
    const sourceDir = path.join(componentDir, 'Sources')
    const inputs = (await fsp.readdir(sourceDir)).map(name => path.join(sourceDir, name))
    inputs.push(path.join(componentDir, 'build.sh'), path.join(componentDir, 'Info.plist'))
    for (const input of inputs) {
      if ((await fsp.stat(input)).mtimeMs > built) return true
    }
    return false
  } catch { return true }
}

let server
let native
let monitor
let windowStarted = false
let stopping = false
let logFd

async function stop(code = 0) {
  if (stopping) return
  stopping = true
  clearInterval(monitor)
  if (windowStarted) {
    await request(socket, { v: 1, type: 'dev-quit' }).catch(() => {})
    native?.kill('SIGTERM')
    // Let the host exit before stopping its agent, otherwise its next poll can restart the agent.
    let closed = false
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!await request(socket, { v: 1, type: 'dev-status' }, 200).catch(() => null)) { closed = true; break }
      await sleep(50)
    }
    if (closed) await request(path.join(home, 'agent.sock'), { v: 2, type: 'shutdown' }).catch(() => {})
    else { console.error('The dev window did not close. Quit Load Secrets — Development to finish stopping it.'); code = 1 }
  }
  await server?.close()
  if (logFd !== undefined) fs.closeSync(logFd)
  process.exit(code)
}

process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())

try {
  if (process.platform !== 'darwin') throw new Error('The native dev window needs macOS.')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be between 1 and 65535')
  const defaultHome = path.join(os.homedir(), 'Library/Application Support/load-secrets')
  const real = p => { try { return fs.realpathSync(p) } catch { return p } }
  if (real(home) === real(defaultHome)) throw new Error('Use a separate dev home, not the normal vault.')
  if (Buffer.byteLength(socket) >= 104) throw new Error('The dev home path is too long; use --home /tmp/lsdev.')
  await fsp.mkdir(home, { recursive: true, mode: 0o700 })
  await fsp.chmod(home, 0o700)
  const existing = await request(socket, { v: 1, type: 'dev-status' }).catch(() => null)
  if (existing) throw new Error('A window already uses this dev home. Close it before starting another dev session.')
  const releaseHosts = ['arm64', 'x64'].map(arch => path.join(ROOT, 'packages', `darwin-${arch}`, 'app', 'Load Secrets.app', 'Contents/MacOS/load-secrets-window'))
  if (await needsBuild('window', EXE) || releaseHosts.some(executable => !fs.existsSync(executable))) {
    console.log('Building the native dev host (needed once, and after Swift changes)…')
    // The helper validates both release pins even in development; a fresh checkout needs both signed bundles.
    await command('bash', ['native/window/build.sh'], { env: { ...process.env, ARCHS: 'arm64 x86_64' } })
  }
  // Signing the window updates the helper's trusted window pins. Rebuild the helper after the host, before
  // starting the source daemon; otherwise a fresh dev host cannot authenticate its edit session.
  if (await needsBuild('helper', path.join(ROOT, 'native/helper/bin/load-secrets-helper'))) {
    console.log('Building the native authentication helper…')
    await command('bash', ['native/helper/build.sh'], { env: { ...process.env, ARCHS: process.arch === 'arm64' ? 'arm64' : 'x86_64' } })
  }
  const agentCommand = [fs.realpathSync(process.execPath), '--import', path.join(ROOT, 'node_modules/tsx/dist/loader.mjs'), path.join(ROOT, 'src/agent/main.ts')]
  const statePath = path.join(home, 'window.json')
  let lastProjectId = null
  try { lastProjectId = JSON.parse(await fsp.readFile(statePath, 'utf8')).lastProjectId ?? null } catch {}
  await fsp.writeFile(statePath, JSON.stringify({ lastProjectId, agentCommand }) + '\n', { mode: 0o600 })
  await fsp.chmod(statePath, 0o600)

  server = await createServer({ configFile: path.join(ROOT, 'vite.config.mjs'), server: { port } })
  await server.listen()
  const url = `http://127.0.0.1:${port}/dev.html`
  const hostArgs = ['serve', '--home', home, '--dev-url', url]
  windowStarted = true
  if (offscreen) {
    logFd = fs.openSync(path.join(home, 'dev-window.log'), 'a', 0o600)
    native = spawn(EXE, [...hostArgs, '--offscreen', '--test-hooks', '--snapshots', home], {
      cwd: ROOT, env: { ...process.env, LOAD_SECRETS_HELPER: 'none' }, stdio: ['ignore', logFd, logFd],
    })
    native.on('error', error => { console.error(error.message); void stop(1) })
    native.on('exit', code => { if (!stopping) void stop(code ?? 0) })
  } else {
    await command('/usr/bin/open', ['-n', '-a', APP, '--args', ...hostArgs])
  }
  let ready = false
  for (let attempt = 0; attempt < 150 && !stopping; attempt++) {
    const reply = await request(socket, { v: 1, type: 'dev-status' }).catch(() => null)
    if (reply?.type === 'dev-status' && reply.url === url) { ready = true; break }
    await sleep(100)
  }
  if (!ready) throw new Error('The dev window did not start. See the terminal or dev-window.log.')
  console.log(`Vite: ${url}`)
  console.log(`Dev vault: ${home}`)
  console.log('React Fast Refresh and CSS updates are live. Set up this separate vault once in the window.')
  console.log('Ctrl-C or closing the window stops the dev session. Swift changes need a restart.')
  let misses = 0
  monitor = setInterval(async () => {
    const reply = await request(socket, { v: 1, type: 'dev-status' }).catch(() => null)
    misses = reply?.type === 'dev-status' ? 0 : misses + 1
    if (misses >= 3) void stop()
  }, 1000)
} catch (error) {
  console.error(error.message)
  await stop(1)
}
