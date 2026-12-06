/**
 * review-v2 F1: the agent, the only process that holds the vault key, must never open the V8 inspector. Node opens
 * it on SIGUSR1 by default, which any process of this user can send. These tests start the real agent entry
 * (src/agent/main.ts through tsx, in a throwaway home, helper off) and check that SIGUSR1 opens nothing, that an
 * agent started with an inspector refuses to run, and that an inspector appearing later ends the process.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const ENTRY = process.env['INSPECTOR_GUARD_ENTRY'] ?? path.join(ROOT, 'src', 'agent', 'main.ts')
const GUARD = path.join(ROOT, 'src', 'agent', 'inspector-guard.ts')

const started: ChildProcess[] = []
const homes: string[] = []

afterEach(() => {
  for (const c of started.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true })
})

function home(): string {
  const h = fs.mkdtempSync('/tmp/lsig')
  homes.push(h)
  return h
}

function start(args: string[], env: Record<string, string>): { child: ChildProcess; stderr: () => string; exited: Promise<number | null> } {
  let err = ''
  const child = spawn(process.execPath, args, {
    cwd: '/', stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir(), LOCKET_HELPER: 'none', ...env },
  })
  started.push(child)
  child.stderr!.on('data', (d: Buffer) => { err += d.toString('utf8') })
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
  return { child, stderr: () => err, exited }
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

describe('packaged CLI and agent Node arguments', () => {
  for (const role of ['CLI', 'agent']) {
    it(`starts the ${role} only with the signed launcher’s fixed Node argument`, async () => {
      const fixture = path.join(home(), 'guard.mjs')
      const loader = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')).href
      fs.writeFileSync(fixture, [
        `import { register } from ${JSON.stringify(loader)}`, 'register()',
        `const { requirePackagedNodeArgs } = await import(${JSON.stringify(pathToFileURL(GUARD).href)})`,
        `requirePackagedNodeArgs(${JSON.stringify(role)})`,
      ].join('\n'))
      expect(await start(['--disable-sigusr1', fixture], {}).exited).toBe(0)
      for (const args of [[], ['--disable-sigusr1', '--no-warnings']]) {
        const process = start([...args, fixture], {})
        expect(await process.exited).toBe(1)
        expect(process.stderr()).toContain(`Start the packaged Locket ${role} through its installed launcher.`)
      }
    })
  }
})

describe('review-v2 F1: no V8 inspector in the agent', () => {
  it('SIGUSR1 to a running agent opens no inspector; the agent keeps serving and stops cleanly', async () => {
    const h = home()
    const a = start(['--import', LOADER, ENTRY], { LOCKET_HOME: h })
    await waitFor(() => fs.existsSync(path.join(h, 'agent.sock')), 15_000, 'the agent socket')
    a.child.kill('SIGUSR1')
    a.child.kill('SIGUSR1')
    await new Promise(r => setTimeout(r, 800))
    expect(a.stderr()).not.toMatch(/Debugger listening|inspector/i)
    expect(a.child.exitCode).toBeNull()
    a.child.kill('SIGTERM')
    expect(await a.exited).toBe(0)
  })

  it('an agent started with an inspector open refuses to run (exit 1, one line, no socket)', async () => {
    const h = home()
    const a = start(['--inspect=127.0.0.1:0', '--import', LOADER, ENTRY], { LOCKET_HOME: h })
    expect(await a.exited).toBe(1)
    expect(a.stderr()).toMatch(/the V8 inspector is open in the agent \(start\); the agent refuses to run with a debugger attached/)
    expect(fs.existsSync(path.join(h, 'agent.sock'))).toBe(false)
  })

  it('an inspector that appears after the start (the signal raced the guard) ends the process', async () => {
    const script = [
      `const g = await import(${JSON.stringify(pathToFileURL(GUARD).href)})`,
      'g.ignoreInspectorSignal()',
      'g.watchInspector(50)',
      "const inspector = await import('node:inspector')",
      "setTimeout(() => { inspector.open(0, '127.0.0.1') }, 100)",
      'setInterval(() => {}, 1000)',
    ].join('\n')
    const a = start(['--import', LOADER, '--input-type=module', '-e', script], {})
    expect(await a.exited).toBe(1)
    expect(a.stderr()).toMatch(/the V8 inspector is open in the agent \(later\)/)
  })
})
