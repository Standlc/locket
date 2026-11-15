#!/usr/bin/env node
// Real Vite + WKWebView integration, with a fake agent and no visible windows.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const UI = path.join(ROOT, 'src/window/ui')
const home = await fs.realpath(await fs.mkdtemp('/tmp/lsvite-'))
const socket = path.join(home, 'window.sock')
const realHome = path.join(home, 'real')
const realSocket = path.join(realHome, 'window.sock')
const probe = `dev-probe-${process.pid}`
const files = ['tsx', 'css', 'mount.tsx'].map(ext => path.join(UI, `${probe}.${ext}`))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let fake
let dev
let devExit
let output = ''

function send(body, socketPath = socket) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath)
    let data = ''
    const timer = setTimeout(() => { client.destroy(); reject(new Error('socket timeout')) }, 5000)
    client.on('connect', () => client.write(JSON.stringify(body) + '\n'))
    client.on('data', chunk => {
      data += chunk
      if (!data.includes('\n')) return
      clearTimeout(timer)
      client.destroy()
      try { resolve(JSON.parse(data.slice(0, data.indexOf('\n')))) } catch (error) { reject(error) }
    })
    client.on('error', error => { clearTimeout(timer); reject(error) })
    client.on('close', () => { clearTimeout(timer); reject(new Error('socket closed')) })
  })
}

async function until(label, fn, timeout = 30000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await fn()) return } catch {}
    await sleep(100)
  }
  throw new Error(`Timed out: ${label}\n${output}`)
}

async function js(source) {
  const reply = await send({ v: 1, type: 'eval', js: source })
  assert.equal(reply.type, 'eval', JSON.stringify(reply))
  return reply.result
}

function probeSource(label) {
  return `import { useState } from 'react';
export default function Probe() {
  const [count, setCount] = useState(0);
  return <button id="hmr-counter" onClick={() => setCount(c => c + 1)}>${label}: {count}</button>;
}\n`
}

try {
  const portProbe = net.createServer()
  portProbe.listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const port = portProbe.address().port
  await new Promise(resolve => portProbe.close(resolve))
  const url = `http://127.0.0.1:${port}/dev.html`
  const devExe = path.join(ROOT, 'native/window/bin/Load Secrets.app/Contents/MacOS/load-secrets-window')
  const releaseExe = path.join(ROOT, `packages/darwin-${process.arch}/app/Load Secrets.app/Contents/MacOS/load-secrets-window`)
  for (const [exe, argv] of [
    [releaseExe, ['serve', '--home', home, '--dev-url', url]],
    [devExe, ['serve', '--dev-url', url]],
    [devExe, ['serve', '--home', home, '--dev-url', 'https://example.com/dev.html']],
    [devExe, ['serve', '--home', home, '--dev-url', `http://user@127.0.0.1:${port}/dev.html`]],
  ]) {
    const result = spawnSync(exe, argv, { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 2, result.stderr + result.stdout)
  }
  console.log('PASS dev flags refuse release builds, the default home, remote URLs and URL credentials')

  await fs.writeFile(files[0], probeSource('Before'))
  await fs.writeFile(files[1], '#hmr-counter { color: rgb(1, 2, 3); }\n')
  await fs.writeFile(files[2], `import { createRoot } from 'react-dom/client';
import Probe from './${probe}.tsx';
import './${probe}.css';
const target = document.createElement('div'); target.id = 'hmr-probe'; document.body.append(target);
createRoot(target).render(<Probe />);\n`)
  fake = spawn(process.execPath, ['native/window/test/fake-daemon.mjs', home], { cwd: ROOT, stdio: 'ignore' })
  await until('fake agent', async () => (await fs.stat(path.join(home, 'agent.sock'))).isSocket())
  dev = spawn(process.execPath, ['scripts/dev-window.mjs', '--offscreen', '--home', home, '--port', String(port)], {
    cwd: ROOT, env: { ...process.env, LOAD_SECRETS_HELPER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  devExit = once(dev, 'exit')
  dev.stdout.on('data', chunk => { output += chunk })
  dev.stderr.on('data', chunk => { output += chunk })
  await until('native Vite page', async () => (await send({ v: 1, type: 'state' })).page?.project === 'api')
  assert.equal(await js("return typeof window.$RefreshReg$ === 'function'"), true)
  const response = await fetch(url)
  assert.match(response.headers.get('content-security-policy'), /nonce-/)
  assert.doesNotMatch(response.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/)
  console.log('PASS native bridge renders the Vite page under a nonce-based CSP')

  await js(`window.__devSentinel = 'still here'; await import('/${probe}.mount.tsx'); return true`)
  await until('probe mounts', async () => await js("return document.querySelector('#hmr-counter')?.textContent === 'Before: 0'"))
  await js("document.querySelector('#hmr-counter').click(); return true")
  await until('state changes', async () => await js("return document.querySelector('#hmr-counter')?.textContent === 'Before: 1'"))
  await fs.writeFile(files[0], probeSource('After'))
  await until('React Fast Refresh', async () => await js("return document.querySelector('#hmr-counter')?.textContent === 'After: 1'"))
  assert.equal(await js('return window.__devSentinel'), 'still here')
  console.log('PASS editing a React component updates the native window and preserves its state')

  await fs.writeFile(files[1], '#hmr-counter { color: rgb(12, 34, 56); }\n')
  await until('CSS HMR', async () => await js("return getComputedStyle(document.querySelector('#hmr-counter')).color === 'rgb(12, 34, 56)'"))
  console.log('PASS CSS hot updates work without reloading the page')
  await js("document.querySelector('#hmr-probe').remove(); return true")

  for (const dark of [false, true]) {
    const name = `vite-dev-${dark ? 'dark' : 'light'}.png`
    const shot = await send({ v: 1, type: 'snapshot', dark, out: path.join(home, name) })
    assert.equal(shot.type, 'snapshot')
    const style = await js(`const s = getComputedStyle(document.documentElement); const b = getComputedStyle(document.querySelector('.secrets-table'));
      return { dark: matchMedia('(prefers-color-scheme: dark)').matches, token: s.getPropertyValue('--ui-background').trim(), background: b.backgroundColor, foreground: b.color };`)
    assert.equal(style.dark, dark)
    assert.equal(style.token, dark ? '240 10% 3.9%' : '0 0% 100%')
    assert.equal(style.background, dark ? 'rgb(9, 9, 11)' : 'rgb(255, 255, 255)')
    assert.equal(style.foreground, dark ? 'rgb(250, 250, 250)' : 'rgb(9, 9, 11)')
    await fs.copyFile(path.join(home, name), path.join(ROOT, '.tmp-dist', name))
  }
  console.log('PASS shadcn light and dark colors in WebKit')

  dev.kill('SIGINT')
  const [code] = await devExit
  assert.equal(code, 0, output)
  await until('window socket cleanup', async () => { try { await fs.stat(socket); return false } catch { return true } })
  await assert.rejects(fetch(url))
  console.log('PASS Ctrl-C stops Vite and the dev window')

  // A fresh checkout must also start the real TypeScript agent without a prior CLI launch.
  output = ''
  dev = spawn(process.execPath, ['scripts/dev-window.mjs', '--offscreen', '--home', realHome, '--port', String(port)], {
    cwd: ROOT, env: { ...process.env, LOAD_SECRETS_HELPER: 'none' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  devExit = once(dev, 'exit')
  dev.stdout.on('data', chunk => { output += chunk })
  dev.stderr.on('data', chunk => { output += chunk })
  await until('real agent setup screen', async () => (await send({ v: 1, type: 'state' }, realSocket)).page?.title === 'Set up your vault')
  const state = JSON.parse(await fs.readFile(path.join(realHome, 'window.json'), 'utf8'))
  assert.equal(state.agentCommand.at(-1), path.join(ROOT, 'src/agent/main.ts'))
  // Exercise graceful native termination (the same path as Cmd-Q) with the launcher still running.
  await send({ v: 1, type: 'dev-quit' }, realSocket)
  assert.equal((await devExit)[0], 0, output)
  await until('real dev agent stops', async () => {
    try { await fs.stat(path.join(realHome, 'agent.sock')); return false } catch { return true }
  })
  console.log('PASS a fresh dev home starts the real source agent; quitting the window stops the dev session')
} catch (error) {
  console.error(error)
  console.error(output)
  try { console.error(await fs.readFile(path.join(home, 'dev-window.log'), 'utf8')) } catch {}
  try { console.error(await fs.readFile(path.join(realHome, 'dev-window.log'), 'utf8')) } catch {}
  try { console.error(await fs.readFile(path.join(realHome, 'agent.log'), 'utf8')) } catch {}
  process.exitCode = 1
} finally {
  dev?.kill('SIGINT')
  if (devExit) await Promise.race([devExit, sleep(5000)])
  if (dev?.exitCode === null) dev.kill('SIGKILL')
  await send({ v: 1, type: 'dev-quit' }).catch(() => {})
  await send({ v: 1, type: 'dev-quit' }, realSocket).catch(() => {})
  await send({ v: 2, type: 'shutdown' }, path.join(realHome, 'agent.sock')).catch(() => {})
  fake?.kill('SIGTERM')
  await Promise.all(files.map(file => fs.rm(file, { force: true })))
  await fs.rm(home, { recursive: true, force: true })
}
