#!/usr/bin/env node
// `npm run test:dev` (docs/electron-app.md §8.1): the dev loop end to end, headless. Vite (vite.config.mjs) on a free
// loopback port and the Electron app's test-mode build started by Playwright with --offscreen --dev-url, a temporary
// home, LOAD_SECRETS_HELPER=none and the fake agent. Nothing is shown and nothing takes focus.
//
// Checks: the Vite page runs under the host with its nonce CSP and React Refresh; editing a component updates the
// running page without a reload (its React state and a window sentinel survive); a CSS edit applies in place;
// watchAppCode rebuilds a changed preload or sheet and dev-app.mjs's `dev-reload` reloads the window, and a changed
// main-process module asks for a restart; closing the window quits the app. The probe component lives in new files
// under src/window/ui, removed in `finally`; the preload, sheet and main-process edits are a trailing comment, and
// those files are restored byte for byte in `finally`.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { _electron } from '@playwright/test'
import { createServer } from 'vite'
import { watchAppCode } from './build-app-code.mjs'
import { request } from './dev-app.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const UI = path.join(ROOT, 'src/window/ui')
const BUILD = path.join(ROOT, '.tmp-dist', 'app-test-dev')
const root = await fs.realpath(await fs.mkdtemp('/tmp/lsvite-'))
const home = path.join(root, 'h')
const userHome = path.join(root, 'u')
const socket = path.join(home, 'window.sock')
const probe = `dev-probe-${process.pid}`
const files = ['tsx', 'css', 'mount.tsx'].map(ext => path.join(UI, `${probe}.${ext}`))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const touched = ['src/app/preload/sheet.ts', 'src/app/sheets/sheet.tsx', 'src/app/main/test-hooks.ts'].map(f => path.join(ROOT, f))
const originals = new Map()
let fake
let vite
let app
let appProcess
let watcher
const reloads = []
let restarts = 0

async function until(label, fn, timeout = 30000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await fn()) return } catch {}
    await sleep(100)
  }
  throw new Error(`Timed out: ${label}`)
}

function probeSource(label) {
  return `import { useState } from 'react';
export default function Probe() {
  const [count, setCount] = useState(0);
  return <button id="hmr-counter" onClick={() => setCount(c => c + 1)}>${label}: {count}</button>;
}\n`
}

async function freePort() {
  const s = net.createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(resolve => s.close(resolve))
  return port
}

try {
  await fs.mkdir(home, { mode: 0o700 })
  await fs.mkdir(userHome, { mode: 0o700 })
  for (const f of touched) originals.set(f, await fs.readFile(f))
  watcher = await watchAppCode({
    mode: 'test',
    out: BUILD,
    onMain: () => { restarts++ },
    onReload: async what => {
      reloads.push(what)
      await request(socket, { v: 1, type: 'dev-reload' }).catch(() => {})
    },
    onError: error => console.error(`build: ${error.message}`),
  })
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/dev.html`

  await fs.writeFile(files[0], probeSource('Before'))
  await fs.writeFile(files[1], '#hmr-counter { color: rgb(1, 2, 3); }\n')
  await fs.writeFile(files[2], `import { createRoot } from 'react-dom/client';
import Probe from './${probe}.tsx';
import './${probe}.css';
const target = document.createElement('div'); target.id = 'hmr-probe'; document.body.append(target);
createRoot(target).render(<Probe />);\n`)

  fake = spawn(process.execPath, ['test/app/fixtures/fake-agent.mjs', home], { cwd: ROOT, stdio: 'ignore' })
  await until('fake agent', async () => (await fs.stat(path.join(home, 'agent.sock'))).isSocket())
  vite = await createServer({ configFile: path.join(ROOT, 'vite.config.mjs'), server: { port }, logLevel: 'warn' })
  await vite.listen()

  const env = { ...process.env, LOAD_SECRETS_HELPER: 'none', LOAD_SECRETS_HOME: home, HOME: userHome }
  delete env.NODE_OPTIONS
  delete env.ELECTRON_RUN_AS_NODE
  app = await _electron.launch({ args: [BUILD, '--home', home, '--offscreen', '--dev-url', url], env, cwd: root, timeout: 30000 })
  appProcess = app.process()
  const exited = new Promise(resolve => appProcess.once('exit', code => resolve(code)))
  const page = await app.firstWindow()
  await until('the Vite page', async () => page.url() === url)
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.isVisible())), [false])
  await until('the page renders the fake agent through the bridge', async () => await page.evaluate(() => document.querySelector('[data-testid=project-pane]')?.dataset.project === 'api'))
  assert.equal(await page.evaluate(() => typeof window.$RefreshReg$ === 'function'), true)
  const response = await fetch(url)
  assert.match(response.headers.get('content-security-policy'), /nonce-/)
  assert.doesNotMatch(response.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/)
  console.log('PASS the Vite page runs in the test-mode app (hidden) under a nonce CSP, with the bridge')

  await page.evaluate(async src => { window.__devSentinel = 'still here'; await import(src) }, `/${probe}.mount.tsx`)
  await until('probe mounts', async () => await page.evaluate(() => document.querySelector('#hmr-counter')?.textContent === 'Before: 0'))
  await page.evaluate(() => document.querySelector('#hmr-counter').click())
  await until('state changes', async () => await page.evaluate(() => document.querySelector('#hmr-counter')?.textContent === 'Before: 1'))
  await fs.writeFile(files[0], probeSource('After'))
  await until('React Fast Refresh', async () => await page.evaluate(() => document.querySelector('#hmr-counter')?.textContent === 'After: 1'))
  assert.equal(await page.evaluate(() => window.__devSentinel), 'still here')
  console.log('PASS editing a React component updates the running app and keeps its state (no reload)')

  await fs.writeFile(files[1], '#hmr-counter { color: rgb(12, 34, 56); }\n')
  await until('CSS HMR', async () => await page.evaluate(() => getComputedStyle(document.querySelector('#hmr-counter')).color === 'rgb(12, 34, 56)'))
  assert.equal(await page.evaluate(() => window.__devSentinel), 'still here')
  console.log('PASS CSS hot updates apply without reloading the page')

  const status = await request(socket, { v: 1, type: 'dev-status' })
  assert.deepEqual(status, { type: 'dev-status', pid: appProcess.pid, url })
  assert.equal((await request(socket, { v: 1, type: 'dev-reload' })).type, 'ok')
  await until('the page reloads', async () => await page.evaluate(() => window.__devSentinel === undefined && document.querySelector('[data-testid=project-pane]') !== null))
  console.log('PASS dev-reload (preload and sheet rebuilds) reloads the window')

  const mark = async (file, what, done) => {
    await page.evaluate(() => { window.__devSentinel = 'before rebuild' })
    await fs.writeFile(file, Buffer.concat([originals.get(file), Buffer.from(`\n// dev probe ${Date.now()}\n`)]))
    await until(`${what} rebuild`, done, 30000)
    await fs.writeFile(file, originals.get(file))
  }
  await mark(touched[0], 'preload', async () => reloads.includes('preload') && await page.evaluate(() => window.__devSentinel === undefined))
  await mark(touched[1], 'sheets', async () => reloads.includes('sheets') && await page.evaluate(() => window.__devSentinel === undefined))
  await mark(touched[2], 'main', async () => restarts > 0)
  await watcher.dispose()
  watcher = undefined
  console.log('PASS preload and sheet rebuilds reload the window; a main-process rebuild asks for a restart')

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  assert.equal(await Promise.race([exited, sleep(10000).then(() => 'timeout')]), 0)
  await until('window socket cleanup', async () => { try { await fs.stat(socket); return false } catch { return true } })
  console.log('PASS closing the window quits the app')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  for (const [file, bytes] of originals) await fs.writeFile(file, bytes)
  await watcher?.dispose().catch(() => {})
  if (appProcess && appProcess.exitCode === null && appProcess.signalCode === null) {
    await Promise.race([app.close().catch(() => {}), sleep(5000)])
    if (appProcess.exitCode === null && appProcess.signalCode === null) appProcess.kill('SIGKILL')
  }
  await vite?.close()
  fake?.kill('SIGTERM')
  await Promise.all(files.map(file => fs.rm(file, { force: true })))
  await fs.rm(root, { recursive: true, force: true })
  await fs.rm(BUILD, { recursive: true, force: true })
}
