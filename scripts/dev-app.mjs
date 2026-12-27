// Vite owns the renderer. Run the checkout's Electron binary directly so its exit
// ends the session and a main-process rebuild can restart just that child.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { AgentClient } from '../src/agent/client.ts'
import { isDefaultHome, prepareHome, socketPathFits } from '../src/app/main/home.ts'
import { openWindowState } from '../src/app/main/state.ts'
import { DEV_BUILD_REL } from '../src/bundle.ts'
import { agentCommand } from '../src/cli/context.ts'
import { pathsFor } from '../src/paths.ts'
import { PROTOCOL_VERSION } from '../src/protocol.ts'
import { helperEnv } from '../src/run/spawn.ts'
import { DEFAULT_DEV_HOME, PROJECT_ROOT as ROOT } from './dev-paths.mjs'

export function options(args) {
  const { values } = parseArgs({ args, options: {
    home: { type: 'string', default: DEFAULT_DEV_HOME },
    port: { type: 'string' },
    offscreen: { type: 'boolean' },
    'watch-agent': { type: 'boolean' },
    'watch-helper': { type: 'boolean' },
    help: { type: 'boolean' },
  } })
  const port = Number(values.port ?? 5173)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be between 1 and 65535')
  return { ...values, port, strictPort: values.port !== undefined, home: path.resolve(values.home) }
}

export function devPaths(home) {
  if (isDefaultHome(home)) throw new Error('Use a separate dev home, not the normal vault.')
  if (!socketPathFits(pathsFor(home).windowSocket)) throw new Error('The dev home path is too long. Use --home /tmp/lsdev.')
  const paths = pathsFor(prepareHome(home))
  if (isDefaultHome(paths.home) || !socketPathFits(paths.windowSocket)) throw new Error('Invalid dev home')
  return paths
}

async function stopAgent(home) {
  try {
    const client = await AgentClient.connect({ home, autoStart: false, timeoutMs: 1000 })
    await client.request({ v: PROTOCOL_VERSION, type: 'shutdown' })
  } catch { /* The agent may already have stopped. */ }
}

async function buildNative() {
  const make = spawn('make', ['-s', '-f', 'scripts/dev.mk'], { cwd: ROOT, stdio: 'inherit' })
  const [code] = await once(make, 'exit')
  if (code !== 0) throw new Error('Native build failed')
}

async function main() {
  const opts = options(process.argv.slice(2))
  if (opts.help) {
    console.log('npm run dev -- [--home PATH] [--port PORT] [--offscreen] [--watch-agent] [--watch-helper]')
    return
  }
  if (process.platform !== 'darwin') throw new Error('The dev app needs macOS.')
  const { home, windowSocket, windowState } = devPaths(opts.home)
  const socket = net.connect(windowSocket)
  const running = await once(socket, 'connect').then(() => true, () => false)
  socket.destroy()
  if (running) throw new Error('A window already uses this dev home. Close it before starting another dev session.')

  const { default: electron } = await import('electron')
  const mode = opts.offscreen ? 'test' : 'dev'
  const out = path.join(ROOT, DEV_BUILD_REL + (opts.offscreen ? '-test' : ''))
  const state = openWindowState(windowState, mode, {
    event(name) { throw new Error(`Cannot save the dev agent command (${name}). Check the local Electron install and vault permissions.`) },
  }, { execPath: electron })
  state.saveAgentCommand(agentCommand())
  if (!opts.offscreen) await buildNative()

  const { createServer } = await import('vite')
  const { watchAppCode } = await import('./build-app-code.mjs')
  const server = await createServer({ server: { port: opts.port, strictPort: opts.strictPort } })
  let builds, child, log
  let restart = false
  let stopping = false
  function stop() {
    stopping = true
    child?.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    await server.listen()
    const url = `http://127.0.0.1:${server.httpServer.address().port}/dev.html`
    const args = [out, '--home', home, '--dev-url', url]
    const env = helperEnv()
    if (opts.offscreen) {
      args.push('--offscreen')
      env.LOCKET_HELPER = 'none'
      log = fs.openSync(path.join(home, 'dev-window.log'), 'a', 0o600)
    }
    builds = await watchAppCode({
      mode, out,
      onMain() {
        restart = true
        child?.kill()
      },
      onPreload() { server.ws.send({ type: 'full-reload' }) },
    })

    if (opts['watch-agent']) {
      const shared = fs.readdirSync(path.join(ROOT, 'src')).filter(name => name.endsWith('.ts'))
      server.watcher.add(['agent', ...shared].map(name => path.join(ROOT, 'src', name)))
      server.watcher.on('change', file => {
        if (/^src\/(agent\/.*|[^/]+)\.ts$/.test(path.relative(ROOT, file))) void stopAgent(home)
      })
    }
    if (opts['watch-helper'] && !opts.offscreen) {
      const sources = path.join(ROOT, 'native/helper/Sources')
      let building = Promise.resolve()
      server.watcher.add(sources)
      server.watcher.on('change', file => {
        if (path.dirname(file) === sources && file.endsWith('.swift') && !file.endsWith('/SigningTeam.swift')) {
          building = building.then(buildNative).catch(console.error)
        }
      })
    }

    console.log(`Locket Dev · ${url} · vault ${home}`)
    while (!stopping) {
      restart = false
      child = spawn(electron, args, { cwd: ROOT, env, stdio: log === undefined ? 'inherit' : ['ignore', log, log] })
      const [code] = await once(child, 'exit')
      if (!restart) {
        process.exitCode = code ?? 0
        break
      }
    }
  } finally {
    if (child) await stopAgent(home)
    await builds?.dispose()
    await server.close()
    if (log !== undefined) fs.closeSync(log)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
