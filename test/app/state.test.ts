/**
 * state.ts against WindowState.swift: 0600, written through a temp file and a rename, tolerant reads, the bounds,
 * and agentCommand only in development and test builds and only when the dev rule would run it.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openWindowState } from '../../src/app/main/state.js'
import { devEntries } from '../../src/app/main/agent-start.js'
import { FakeLog } from './fixtures/bridge-fakes.js'

const API = '11111111-1111-4111-8111-111111111111'
let dir: string
let file: string

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-state-')))
  file = path.join(dir, 'window.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const read = (): unknown => JSON.parse(fs.readFileSync(file, 'utf8'))

describe('window.json', () => {
  it('remembers the selection: 0600, temp file and rename, a newline-terminated JSON object', () => {
    const s = openWindowState(file, 'test', new FakeLog())
    expect(s.read()).toEqual({ lastProjectId: null })
    s.rememberSelection(API)
    expect(read()).toEqual({ lastProjectId: API, agentCommand: [] })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(file, 'utf8').endsWith('}\n')).toBe(true)
    expect(fs.readdirSync(dir)).toEqual(['window.json'])
    const ino = fs.statSync(file).ino
    s.rememberSelection(null)
    expect(read()).toEqual({ lastProjectId: null, agentCommand: [] })
    expect(fs.statSync(file).ino).not.toBe(ino)
    expect(openWindowState(file, 'test', new FakeLog()).read()).toEqual({ lastProjectId: null })
  })

  it('reads a bad file as empty', () => {
    const cases: [string, string | Buffer][] = [
      ['not json', 'x'], ['an array', '[]'], ['a bad id', JSON.stringify({ lastProjectId: '../x' })], ['too large', ' '.repeat(64 * 1024 + 1)],
      ['a non-string id', JSON.stringify({ lastProjectId: 5 })], ['binary', Buffer.from([0xff, 0xfe])],
    ]
    for (const [what, data] of cases) {
      fs.writeFileSync(file, data)
      expect(openWindowState(file, 'dev', new FakeLog()).read(), what).toEqual({ lastProjectId: null })
    }
    fs.rmSync(file)
    fs.mkdirSync(file)
    expect(openWindowState(file, 'dev', new FakeLog()).read()).toEqual({ lastProjectId: null })
    fs.rmdirSync(file)
    const target = path.join(dir, 'elsewhere.json')
    fs.writeFileSync(target, JSON.stringify({ lastProjectId: API }))
    fs.symlinkSync(target, file)
    expect(openWindowState(file, 'dev', new FakeLog()).read()).toEqual({ lastProjectId: null })
  })

  it('never writes through a symlink planted at the temp path, and logs a failed save without content', () => {
    const log = new FakeLog()
    const s = openWindowState(file, 'test', log)
    const victim = path.join(dir, 'victim')
    fs.writeFileSync(victim, 'keep')
    fs.symlinkSync(victim, `${file}.tmp-${process.pid}`)
    s.rememberSelection(API)
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep')
    expect(fs.existsSync(file)).toBe(false)
    expect(log.lines).toEqual([JSON.stringify({ why: 'ELOOP', type: 'window_state_unsaved' })])
    expect(s.read().lastProjectId).toBe(API)
  })

  it('refuses invalid ids', () => {
    const log = new FakeLog()
    const s = openWindowState(file, 'test', log)
    s.rememberSelection('a b')
    expect(fs.existsSync(file)).toBe(false)
    expect(log.types()).toEqual(['window_state_refused'])
  })
})

describe('agentCommand', () => {
  function repo(): { exe: string; entry: string } {
    const r = path.join(dir, 'repo')
    const exe = path.join(r, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
    const entry = devEntries(r).js[0] as string
    for (const f of [exe, entry]) {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, '')
    }
    return { exe, entry }
  }

  it('is saved in dev and test builds only when the dev rule would run it', () => {
    const { exe, entry } = repo()
    const log = new FakeLog()
    const s = openWindowState(file, 'dev', log, { execPath: exe })
    s.saveAgentCommand([process.execPath, path.join(dir, 'elsewhere.js')])
    s.saveAgentCommand(['/bin/sh', entry])
    s.saveAgentCommand([])
    expect(fs.existsSync(file)).toBe(false)
    expect(log.lines.every(l => !l.includes(dir))).toBe(true)
    s.saveAgentCommand([process.execPath, entry])
    expect(read()).toEqual({ lastProjectId: null, agentCommand: [process.execPath, entry] })
    expect(openWindowState(file, 'test', log, { execPath: exe }).read().agentCommand).toEqual([process.execPath, entry])
  })

  it('release builds neither save nor read it', () => {
    const { exe, entry } = repo()
    fs.writeFileSync(file, JSON.stringify({ lastProjectId: API, agentCommand: [process.execPath, entry] }))
    const s = openWindowState(file, 'release', new FakeLog(), { execPath: exe })
    expect(s.read()).toEqual({ lastProjectId: API })
    s.saveAgentCommand([process.execPath, entry])
    s.rememberSelection(null)
    expect(read()).toEqual({ lastProjectId: null })
  })

  it('reads only a command within bounds', () => {
    fs.writeFileSync(file, JSON.stringify({ lastProjectId: API, agentCommand: Array(9).fill('/x') }))
    expect(openWindowState(file, 'dev', new FakeLog()).read()).toEqual({ lastProjectId: API })
  })
})
