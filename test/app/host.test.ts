/** window.sock (src/app/main/host.ts; 0.4 Host.swift, SingleInstance.swift). Temporary homes under /tmp. */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WindowSelection } from '../../src/types.js'
import { pathsFor } from '../../src/paths.js'
import { devControls, handleMessage, MAX_MESSAGE, startHost } from '../../src/app/main/host.js'
import type { HostDeps, HostServer } from '../../src/app/main/host.js'

function deps(home = '/tmp/none', dev: HostDeps['dev'] = null) {
  const calls = { selected: [] as WindowSelection[], commands: [] as string[][], forward: [] as boolean[], events: [] as string[] }
  const d: HostDeps = {
    paths: pathsFor(home),
    bridge: { select: s => { calls.selected.push(s) }, shutdown: async () => undefined },
    state: { read: () => ({ lastProjectId: null }), rememberSelection: () => undefined, saveAgentCommand: c => { calls.commands.push(c) } },
    bringForward: a => { calls.forward.push(a) },
    isDefaultHome: false,
    log: { event: t => { calls.events.push(t) } },
    dev,
    pid: 4242,
  }
  return { d, calls }
}

const show = (selection: unknown, agentCommand: unknown = ['/usr/bin/node', '/x/dist/agent/main.js']) => ({ v: 1, type: 'show', selection, agentCommand })

describe('handleMessage', () => {
  it('show: saves the command, selects, brings the window forward', () => {
    const { d, calls } = deps()
    expect(handleMessage(show({ kind: 'project', projectId: 'abc-1' }), d)).toEqual({ type: 'ok', pid: 4242 })
    expect(calls.selected).toEqual([{ kind: 'project', projectId: 'abc-1' }])
    expect(calls.commands).toEqual([['/usr/bin/node', '/x/dist/agent/main.js']])
    expect(calls.forward).toEqual([true])
    handleMessage(show({ kind: 'last' }), { ...d, isDefaultHome: true })
    expect(calls.forward).toEqual([true, false])
  })

  it('show: rebuilds a create selection and drops extra fields', () => {
    const { d, calls } = deps()
    handleMessage(show({ kind: 'create', name: 'api', scope: { kind: 'repo', identity: 'github.com/a/api', extra: 1 }, value: 'x' }), d)
    expect(calls.selected).toEqual([{ kind: 'create', name: 'api', scope: { kind: 'repo', identity: 'github.com/a/api' } }])
  })

  it.each([
    [null, 'expected {v: 1, type}'],
    [[], 'expected {v: 1, type}'],
    [{ type: 'show' }, 'expected {v: 1, type}'],
    [{ v: '1', type: 'show' }, 'expected {v: 1, type}'],
    [{ v: true, type: 'show' }, 'expected {v: 1, type}'],
    [{ v: 1, type: 7 }, 'expected {v: 1, type}'],
    [show({ kind: 'project', projectId: 'a b' }), 'invalid selection'],
    [show({ kind: 'project', projectId: 'x'.repeat(129) }), 'invalid selection'],
    [show({ kind: 'create', name: '', scope: { kind: 'repo', identity: 'a' } }), 'invalid selection'],
    [show({ kind: 'create', name: 'a', scope: { kind: 'dir', identity: 'a' } }), 'invalid selection'],
    [show({ kind: 'other' }), 'invalid selection'],
    [show({ kind: 'last' }, []), 'invalid agentCommand'],
    [show({ kind: 'last' }, ['a', '']), 'invalid agentCommand'],
    [show({ kind: 'last' }, ['a\u0000b']), 'invalid agentCommand'],
    [show({ kind: 'last' }, Array(9).fill('a')), 'invalid agentCommand'],
    [show({ kind: 'last' }, ['x'.repeat(4097)]), 'invalid agentCommand'],
    [{ v: 1, type: 'activate' }, 'unknown message type'],
    [{ v: 1, type: 'state' }, 'unknown message type'],
    [{ v: 1, type: 'eval', js: '1' }, 'unknown message type'],
    [{ v: 1, type: 'dev-status' }, 'unknown message type'],
    [{ v: 1, type: 'dev-quit' }, 'unknown message type'],
  ])('%j → %s', (msg, message) => {
    const { d, calls } = deps()
    expect(handleMessage(msg, d)).toEqual({ type: 'error', message })
    expect(calls.selected).toEqual([])
    expect(calls.commands).toEqual([])
  })

  it('development adds dev-status, dev-quit and dev-reload', () => {
    vi.useFakeTimers()
    try {
      let quit = 0
      let reload = 0
      const { d } = deps('/tmp/none', devControls({ url: 'http://127.0.0.1:5173/dev.html', quit: () => { quit++ }, reload: () => { reload++ } }))
      expect(handleMessage({ v: 1, type: 'dev-status' }, d)).toEqual({ type: 'dev-status', pid: 4242, url: 'http://127.0.0.1:5173/dev.html' })
      expect(handleMessage({ v: 1, type: 'dev-quit' }, d)).toEqual({ type: 'ok', pid: 4242 })
      expect(handleMessage({ v: 1, type: 'dev-reload' }, d)).toEqual({ type: 'ok', pid: 4242 })
      expect(handleMessage({ v: 1, type: 'dev-other' }, d)).toEqual({ type: 'error', message: 'unknown message type' })
      vi.runAllTimers()
      expect([quit, reload]).toEqual([1, 1])
    } finally {
      vi.useRealTimers()
    }
  })
})

function roundTrip(sock: string, payload: string | Buffer, end = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock)
    let buf = ''
    c.on('connect', () => { c.write(payload); if (end) c.end() })
    c.on('data', d => { buf += String(d) })
    c.on('end', () => resolve(buf))
    c.on('close', () => resolve(buf))
    c.on('error', e => ((e as NodeJS.ErrnoException).code === 'EPIPE' || (e as NodeJS.ErrnoException).code === 'ECONNRESET' ? resolve(buf) : reject(e)))
  })
}

describe('startHost', () => {
  let home: string
  let host: HostServer | null = null

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync('/tmp/lsh'))
    fs.chmodSync(home, 0o700)
  })

  afterEach(async () => {
    await host?.close()
    host = null
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('binds 0600 over a stale socket, answers one line, and unlinks on close', async () => {
    const sock = path.join(home, 'window.sock')
    fs.writeFileSync(sock, 'stale')
    const { d, calls } = deps(home)
    host = await startHost(d)
    expect(fs.lstatSync(sock).isSocket()).toBe(true)
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(home)).toEqual(['window.sock'])
    const reply = await roundTrip(sock, JSON.stringify(show({ kind: 'last' })) + '\n{"ignored": true}\n')
    expect(reply).toBe('{"type":"ok","pid":4242}\n')
    expect(calls.selected).toHaveLength(1)
    expect(await roundTrip(sock, 'not json\n')).toBe('{"type":"error","message":"expected {v: 1, type}"}\n')
    expect(await roundTrip(sock, '{"v":1,"type":"show"', true)).toBe('{"type":"error","message":"expected {v: 1, type}"}\n')
    expect(await roundTrip(sock, Buffer.alloc(MAX_MESSAGE + 10, 0x61))).toBe('{"type":"error","message":"expected {v: 1, type}"}\n')
    await host.close()
    host = null
    expect(fs.existsSync(sock)).toBe(false)
  })

  it('refuses to start, and closes connections unread, when the home is not 0700', async () => {
    fs.chmodSync(home, 0o755)
    await expect(startHost(deps(home).d)).rejects.toThrow('the home is not a 0700 directory')
    fs.chmodSync(home, 0o700)
    const { d, calls } = deps(home)
    host = await startHost(d)
    fs.chmodSync(home, 0o711)
    expect(await roundTrip(path.join(home, 'window.sock'), JSON.stringify(show({ kind: 'last' })) + '\n')).toBe('')
    expect(calls.selected).toEqual([])
    expect(calls.events).toContain('window_sock_refused')
    fs.chmodSync(home, 0o700)
  })

  it('refuses a socket path longer than 103 bytes', async () => {
    const long = path.join(home, 'x'.repeat(100))
    fs.mkdirSync(long, { mode: 0o700 })
    await expect(startHost(deps(long).d)).rejects.toThrow('longer than 103 bytes')
  })

  it('leaves a socket another process bound since', async () => {
    const sock = path.join(home, 'window.sock')
    host = await startHost(deps(home).d)
    fs.unlinkSync(sock)
    const other = net.createServer()
    await new Promise<void>(resolve => other.listen(sock, resolve))
    await host.close()
    host = null
    expect(fs.lstatSync(sock).isSocket()).toBe(true)
    await new Promise<void>(resolve => other.close(() => resolve()))
  })
})
