/**
 * The activation hand-off loader (src/app/main/activation.ts, native/app-addon). The real addon, when built, is only
 * loaded and its exports' types checked: yieldActivation and activate are never called here. Display sleep is wired
 * with a fake addon to the bridge's endWindowSession, as main.ts does.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMain, WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { addonPath, loadActivation } from '../../src/app/main/activation.js'
import { otherInstancesInProcessList, otherInstancesRunning } from '../../src/app/main/other-instances.js'
import { Bridge } from '../../src/app/main/bridge.js'
import { pathsFor } from '../../src/paths.js'
import { FakeAgent, FakeIpc, FakeLog, FakePresenter, FakeState, FakeUi, fakeContents, fakeFrame, from, hello, invoke } from './fixtures/bridge-fakes.js'

const events: string[] = []
const log = { event: (type: string, fields: Record<string, unknown> = {}) => { events.push(`${type}:${String(fields['why'] ?? '')}`) } }

describe('addonPath', () => {
  it('a release loads Resources/addon/activation.node; a dev build the repo binary for its arch; a test build nothing', () => {
    const o = { resourcesPath: '/A/Locket.app/Contents/Resources', appPath: '/A/Locket.app/Contents/Resources/app.asar', arch: 'arm64' }
    expect(addonPath('release', o)).toBe('/A/Locket.app/Contents/Resources/addon/activation.node')
    const dev = { resourcesPath: '/x', appPath: '/repo/.tmp-dist/electron-dev/build', arch: 'x64' }
    expect(addonPath('dev', dev)).toBe('/repo/native/app-addon/bin/activation-x86_64.node')
    expect(addonPath('dev', { ...dev, arch: 'arm64' })).toBe('/repo/native/app-addon/bin/activation-arm64.node')
    expect(addonPath('dev', { ...dev, appPath: '/repo/elsewhere' })).toBeNull()
    expect(addonPath('dev', { ...dev, arch: 'ia32' })).toBeNull()
    expect(addonPath('test', dev)).toBeNull()
  })
})

describe('loadActivation', () => {
  it('is a no-op without a path, and logs a failed load once', () => {
    expect(loadActivation(null, log).yieldActivation('x')).toBe(false)
    const a = loadActivation('/missing.node', log, () => { throw Object.assign(new Error('nope'), { code: 'ERR_DLOPEN_FAILED' }) })
    expect([a.yieldActivation('com.locket.helper'), a.activate()]).toEqual([false, false])
    expect(events).toContain('activation_unavailable:ERR_DLOPEN_FAILED')
  })

  it('refuses unexpected exports and stops after a throwing call', () => {
    expect(loadActivation('/x.node', log, m => { m.exports = { yieldActivation: 1 } }).activate()).toBe(false)
    let calls = 0
    const a = loadActivation('/x.node', log, m => { m.exports = { yieldActivation: () => { calls++; throw new Error('boom') }, activate: () => true } })
    expect(a.yieldActivation('b')).toBe(false)
    expect(a.activate()).toBe(false)
    expect(calls).toBe(1)
    const ok = loadActivation('/x.node', log, m => { m.exports = { yieldActivation: (id: string) => id === 'com.locket.helper', activate: () => true } })
    expect([ok.yieldActivation('com.locket.helper'), ok.activate()]).toEqual([true, true])
  })

  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  const built = path.resolve(import.meta.dirname, '..', '..', 'native', 'app-addon', 'bin', `activation-${arch}.node`)
  it.skipIf(!fs.existsSync(built))('the built addon loads in plain node and reports no AppKit instance information', () => {
    const m: { exports: Record<string, unknown> } = { exports: {} }
    process.dlopen(m, built)
    expect(Object.keys(m.exports).sort()).toEqual(['activate', 'onScreensSleep', 'otherInstancesRunning', 'yieldActivation'])
    expect((m.exports['otherInstancesRunning'] as () => unknown)()).toBeNull()
  })
})

describe('update restart preflight', () => {
  it.each([true, false])('uses the native running-instance result (%s)', async result => {
    const activation = loadActivation('/x.node', log, m => {
      m.exports = { activate: () => true, yieldActivation: () => true, otherInstancesRunning: () => result }
    })
    expect(await otherInstancesRunning(activation)).toBe(result)
  })

  it('recognizes the same executable through a link and ignores its own PID and another installation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'locket-process-list-'))
    try {
      const dir = path.join(root, 'First Install')
      fs.mkdirSync(dir)
      const exe = path.join(dir, 'Locket')
      fs.writeFileSync(exe, '')
      const other = path.join(root, 'Locket')
      fs.writeFileSync(other, '')
      const alias = path.join(root, 'Alias')
      fs.symlinkSync(dir, alias)
      const self = `  10  ${exe}\n  11  ${other}\n`
      expect(otherInstancesInProcessList(self, 10, exe)).toBe(false)
      expect(otherInstancesInProcessList(self + `  13 ${alias}/Locket\n`, 10, exe)).toBe(true)
      expect(otherInstancesInProcessList(` 10 /different/executable\n11 ${other}`, 10, exe)).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('onScreensSleep', () => {
  it('display sleep ends the edit session (main.ts: activation.onScreensSleep(() => bridge.endWindowSession()))', async () => {
    let fire: (() => void) | null = null
    const a = loadActivation('/x.node', log, m => {
      m.exports = { yieldActivation: () => true, activate: () => true, onScreensSleep: (cb: () => void) => { fire = cb; return true } }
    })
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-sleep-'))
    try {
      const agent = new FakeAgent()
      const bridge = new Bridge({
        paths: pathsFor(home), build: 'test', devOrigin: null, presenter: new FakePresenter(), approvalUi: new FakeUi(), agent,
        state: new FakeState(), log: new FakeLog(), writeText: () => undefined,
      })
      const ipc = new FakeIpc()
      const contents = fakeContents(fakeFrame('locket://app/index.html'))
      bridge.attach(ipc as unknown as IpcMain, contents as unknown as WebContents)
      const page = from(contents)
      const documentId = hello(ipc, page)
      await invoke(ipc, page, { call: 'ready', documentId })
      expect(a.onScreensSleep(() => bridge.endWindowSession())).toBe(true)
      expect(agent.types()).toEqual([])
      fire!()
      await new Promise(r => setTimeout(r, 0))
      expect(agent.types()).toEqual(['window_session_end'])
      expect(contents.mainFrame.sent.map(s => (s[1] as { event?: string }).event)).toEqual(['window_session'])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('a throwing callback stays inside; an addon without it, or refusing, is logged and still activates', () => {
    let fire: (() => void) | null = null
    const a = loadActivation('/x.node', log, m => {
      m.exports = { yieldActivation: () => true, activate: () => true, onScreensSleep: (cb: () => void) => { fire = cb; return true } }
    })
    a.onScreensSleep(() => { throw new Error('boom') })
    expect(() => fire!()).not.toThrow()
    events.length = 0
    const old = loadActivation('/x.node', log, m => { m.exports = { yieldActivation: () => true, activate: () => true } })
    expect(old.onScreensSleep(() => undefined)).toBe(false)
    expect(old.activate()).toBe(true)
    const refusing = loadActivation('/x.node', log, m => { m.exports = { yieldActivation: () => true, activate: () => true, onScreensSleep: () => false } })
    expect(refusing.onScreensSleep(() => undefined)).toBe(false)
    const throwing = loadActivation('/x.node', log, m => { m.exports = { yieldActivation: () => true, activate: () => true, onScreensSleep: () => { throw new TypeError('x') } } })
    expect(throwing.onScreensSleep(() => undefined)).toBe(false)
    expect(events).toEqual(['screens_sleep_unwatched:', 'screens_sleep_unwatched:', 'screens_sleep_unwatched:'])
    expect(loadActivation(null, log).onScreensSleep(() => undefined)).toBe(false)
  })
})
