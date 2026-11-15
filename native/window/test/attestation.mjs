// Real kernel peer + dynamic code attestation. All hosts use a fresh temporary home and --offscreen; the fake
// socket never authenticates or returns vault data. No system authentication, visible window or pasteboard access.
import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'

const [root, work] = process.argv.slice(2)
if (!root || !work) throw new Error('usage: attestation.mjs <repo> <temporary directory>')
const helper = path.join(root, 'native/helper/bin/load-secrets-helper')
const appName = 'Load Secrets.app'
const relativeExe = 'Contents/MacOS/load-secrets-window'
const dev = path.join(root, 'native/window/bin', appName)
const release = arch => path.join(root, 'packages/darwin-' + arch + '/app', appName)
let sequence = 0, failures = 0
const children = new Set(), sockets = new Set()
function check(name, condition, detail) {
  if (!condition) failures++
  console.log(JSON.stringify({ check: 'attestation.' + name, ok: !!condition, detail }))
}
function peer(socket, helperPath) {
  return new Promise((resolve, reject) => {
    const p = spawn(helperPath, ['peer'], { stdio: ['pipe', 'pipe', 'pipe', socket], timeout: 10_000 })
    children.add(p)
    let out = '', err = ''
    p.stdout.on('data', d => out += d)
    p.stderr.on('data', d => err += d)
    p.on('error', reject)
    p.on('close', code => {
      children.delete(p)
      try {
        if (code !== 0 || err) throw new Error(`peer exit ${code}: ${err}`)
        resolve(JSON.parse(out))
      } catch (error) { reject(error) }
    })
    p.stdin.end(JSON.stringify({ markers: [] }))
  })
}

async function probe({ app = dev, helperPath = helper, flags = [], mode = 'serve', beforePeer, node = false }) {
  const home = fs.mkdtempSync(path.join(work, 'a'))
  fs.chmodSync(home, 0o700)
  const socketPath = path.join(home, 'agent.sock')
  let child, first = true, timer
  let done, failed
  const result = new Promise((resolve, reject) => { done = resolve; failed = reject })
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let input = ''
    socket.on('data', async bytes => {
      input += bytes
      if (!input.includes('\n') || !first) return
      first = false
      socket.pause()
      try {
        if (beforePeer) beforePeer()
        const answer = await peer(socket, helperPath)
        socket.destroy()
        done(answer)
      } catch (error) { failed(error) }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  fs.chmodSync(socketPath, 0o600)
  let stderr = ''
  try {
    if (node) {
      child = spawn(process.execPath, ['-e', `const s=require('node:net').connect(process.argv[1]);s.on('connect',()=>s.write(JSON.stringify({v:2,type:'window_session',caller:{client:'window',gui:true}})+String.fromCharCode(10)));s.on('error',()=>{});`, socketPath], { stdio: ['ignore', 'ignore', 'pipe'] })
    } else {
      child = spawn(path.join(app, relativeExe), [mode, '--home', home, '--offscreen', ...flags], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LOAD_SECRETS_HELPER: 'none' } })
    }
    children.add(child)
    child.stderr.on('data', d => stderr += d)
    child.once('error', failed)
    child.once('exit', code => { if (first) failed(new Error(`host exited ${code} before socket request: ${stderr.slice(-500)}`)) })
    timer = setTimeout(() => failed(new Error(`no peer connection: ${stderr.slice(-500)}`)), 20_000)
    return await result
  } finally {
    clearTimeout(timer)
    if (child) {
      child.kill('SIGTERM')
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 500))])
      if (child.exitCode === null) child.kill('SIGKILL')
      children.delete(child)
    }
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

async function expect(name, options, expected) {
  try {
    const answer = await probe(options)
    check(name, answer.type === 'peer' && answer.complete === true && answer.nativeWindow === expected,
      { nativeWindow: answer.nativeWindow, complete: answer.complete, reason: answer.reason, pid: answer.peer?.pid,
        path: answer.chain?.[0]?.path })
  } catch (error) { check(name, false, { error: String(error) }) }
}

try {
  await expect('sealed-dev', {}, true)
  await expect('sealed-release-arm64', { app: release('arm64') }, true)
  if (process.arch === 'x64' || spawnSync('arch', ['-x86_64', '/usr/bin/true']).status === 0) {
    await expect('sealed-release-x64', { app: release('x64') }, true)
  }
  await expect('forged-node-client-window', { node: true }, false)
  await expect('test-hooks-rejected', { flags: ['--test-hooks'] }, false)
  await expect('alternate-web-rejected', { flags: ['--web', path.join(dev, 'Contents/Resources/web')] }, false)
  await expect('inspector-rejected', { flags: ['--inspectable'] }, false)
  await expect('selftest-rejected', { mode: 'selftest' }, false)

  // The explicit dev Vite exception must remain usable only with a loopback /dev.html origin. This tiny page only
  // asks for status; production applications cannot select an alternate origin at all.
  const web = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<script>window.webkit.messageHandlers.secrets.postMessage({call:"window_session",action:"status"});</script>')
  })
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${web.address().port}/dev.html`
    await expect('explicit-dev-loopback', { flags: ['--dev-url', url] }, true)
    await expect('dev-loopback-with-test-hooks-rejected', { flags: ['--dev-url', url, '--test-hooks'] }, false)
  } finally { await new Promise(resolve => web.close(resolve)) }

  // Work only on copied bundles/helper in a disposable installation. Keep a process with a different running
  // signature alive, restore the authentic executable on disk, then attest: the dynamic code must still fail.
  const layout = path.join(work, 'installation')
  const copiedHelper = path.join(layout, 'native/helper/bin/load-secrets-helper')
  const copiedApp = path.join(layout, 'native/window/bin', appName)
  fs.mkdirSync(path.dirname(copiedHelper), { recursive: true })
  fs.mkdirSync(path.dirname(copiedApp), { recursive: true })
  fs.copyFileSync(helper, copiedHelper)
  fs.chmodSync(copiedHelper, 0o755)
  execFileSync('ditto', [dev, copiedApp])
  await expect('matching-copied-installation', { app: copiedApp, helperPath: copiedHelper }, true)
  const packageArch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const copiedRelease = path.join(layout, 'packages/darwin-' + packageArch + '/app', appName)
  fs.mkdirSync(path.dirname(copiedRelease), { recursive: true })
  execFileSync('ditto', [release(packageArch), copiedRelease])
  await expect('release-sealed-resource-tamper', {
    app: copiedRelease, helperPath: copiedHelper,
    beforePeer() { fs.appendFileSync(path.join(copiedRelease, 'Contents/Resources/web/app.js'), '\n/* modified after page load */\n') },
  }, false)
  execFileSync('codesign', ['--force', '--sign', '-', '--identifier', 'com.load-secrets.window.rogue', '--options', 'runtime', copiedApp], { stdio: 'pipe' })
  await expect('different-running-code-restored-disk', {
    app: copiedApp, helperPath: copiedHelper,
    beforePeer() {
      // Restore signature-bearing files atomically without renaming the app directory. The process's kernel
      // executable path still points at the expected install path, so rejection must include dynamic identity.
      for (const file of [relativeExe, 'Contents/_CodeSignature/CodeResources']) {
        const target = path.join(copiedApp, file)
        fs.copyFileSync(path.join(dev, file), target + '.restore')
        fs.renameSync(target + '.restore', target)
      }
    },
  }, false)
} finally {
  for (const child of children) child.kill('SIGKILL')
  for (const socket of sockets) socket.destroy()
}
process.exitCode = failures ? 1 : 0
