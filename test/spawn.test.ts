import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import { existsSync, fstatSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  runWithSecrets, nestedEnv, passThrough, helperEnv, shouldForwardSigint, maskedStreams, takeLauncherEnv, LAUNCHER_ENV_PREFIX,
  type RunOptions, type RunStdio,
} from '../src/run/spawn.js'
import { agentEnv } from '../src/agent/client.js'
import { NESTED_MARKER, SecretsError, TOKEN_ENV } from '../src/types.js'
import type { Environment, InjectedValue } from '../src/types.js'
import { ui } from '../src/ui.js'
import { deniedRunError, shellJoin } from '../src/resolve.js'

const node = process.execPath
const dev: Environment = { name: 'dev' }
const api = { id: '0b5c6f7e-1111-4222-8333-444455556666', name: 'api' }
const TOKEN = 'locket_' + 'A'.repeat(43)

let tmp: string
let stderr: string[]
let origWrite: typeof process.stderr.write
const envKeys = ['NODE_OPTIONS', 'FROM_PARENT', 'OVERRIDE', 'APP_ENV', 'PLAIN', 'SA_JSON', 'F', 'A', NESTED_MARKER, TOKEN_ENV]
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  stderr = []
  origWrite = process.stderr.write
  process.stderr.write = ((chunk: unknown) => { stderr.push(String(chunk)); return true }) as typeof process.stderr.write
  for (const k of envKeys) { savedEnv[k] = process.env[k]; delete process.env[k] }
})

afterEach(async () => {
  process.stderr.write = origWrite
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await fs.rm(tmp, { recursive: true, force: true })
})

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')
const lines = (): string[] => stripAnsi(stderr.join('')).split('\n').filter(l => l.length > 0)

/** `node -e script args…`: inside the script, process.argv[1] is the first extra arg. */
const nodeCmd = (script: string, ...args: string[]): string[] => [node, '-e', script, ...args]
const value = (name: string, v: string): InjectedValue => ({ name, value: Buffer.from(v) })
/** Defaults: quiet, and both fds reported as terminals with no agent, so nothing is masked unless a test says so. */
const opts = (over: Partial<RunOptions> = {}): RunOptions => ({
  project: api, env: 'dev', environment: dev, quiet: true, stdio: { isatty: () => true }, ...over,
})
const isZeroed = (b: Buffer): boolean => b.every(x => x === 0)

const DUMP_ENV = `require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))`
/** Writes argv[1], then blocks until argv[2] exists. */
const WRITE_THEN_WAIT = `
  const fs = require('fs');
  fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, F: process.env.F ?? null, SA_JSON: process.env.SA_JSON ?? null }));
  const a = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(process.argv[2])) Atomics.wait(a, 0, 0, 20);
`

async function waitForFile(file: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const s = await fs.readFile(file, 'utf8')
      if (s.length > 0) return s
    } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

async function readJson(file: string): Promise<Record<string, string>> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, string>
}

const exists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false)

async function failure(p: Promise<unknown>): Promise<SecretsError> {
  try { await p } catch (e) { return e as SecretsError }
  throw new Error('expected rejection')
}

describe('runWithSecrets: exit status', () => {
  it('mirrors the child exit code', async () => {
    expect(await runWithSecrets(nodeCmd('process.exit(3)'), [], opts())).toBe(3)
    expect(await runWithSecrets(nodeCmd('process.exit(0)'), [], opts())).toBe(0)
  })

  it('returns 128 + signal number when the child dies from a signal', async () => {
    expect(await runWithSecrets(nodeCmd(`process.kill(process.pid, 'SIGTERM')`), [], opts())).toBe(143)
    expect(await runWithSecrets(nodeCmd(`process.kill(process.pid, 'SIGKILL')`), [], opts())).toBe(137)
  })

  it('rejects an empty command with invalid_request', async () => {
    const err = await failure(runWithSecrets([], [value('A', 'x')], opts()))
    expect(err).toBeInstanceOf(SecretsError)
    expect(err.code).toBe('invalid_request')
    expect(err.message).toBe('no command given')
  })

  it('rejects an unknown command with io and zeroes the injected buffers', async () => {
    const inj = value('A', 'secret-a')
    const err = await failure(runWithSecrets(['definitely-not-a-command-xyz'], [inj], opts()))
    expect(err.code).toBe('io')
    expect(err.message).toBe('command not found: definitely-not-a-command-xyz')
    expect(isZeroed(inj.value)).toBe(true)
  })
})

describe('runWithSecrets: denied variables (§3) are never set', () => {
  it('an injected entry with a denied name: refused before anything is printed or spawned; the buffers are zeroed', async () => {
    const marker = path.join(tmp, 'ran')
    const inj = [value('DB_URL', 'postgres://x'), value('NODE_OPTIONS', '--require /tmp/evil.js')]
    const err = await failure(runWithSecrets(nodeCmd(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`), inj, opts()))
    expect(err).toBeInstanceOf(SecretsError)
    expect(err.code).toBe('invalid_name')
    expect(err.message.split('\n')[0]).toBe('NODE_OPTIONS in api [dev] cannot be injected by locket run (nothing was run)')
    // The agent's own error (deniedRunError), with the project always named.
    expect(err).toEqual(deniedRunError({ project: 'api', env: 'dev', flag: ' --project api', names: ['NODE_OPTIONS'], injectAs: undefined }))
    expect(err.hints[0]).toBe('locket get NODE_OPTIONS --env dev --project api --reveal  # for a setting: save the value it prints')
    expect(JSON.stringify([err.message, err.hints])).not.toContain('evil')
    expect(await exists(marker)).toBe(false)
    expect(lines()).toEqual([])
    expect(inj.every(i => isZeroed(i.value))).toBe(true)
  })

  it('a denied inject_as: refused the same way; an ordinary one (NODE_ENV) is set', async () => {
    const marker = path.join(tmp, 'ran2')
    const err = await failure(runWithSecrets(nodeCmd(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`), [],
      opts({ environment: { name: 'dev', inject_as: 'BASH_ENV' } })))
    expect(err.code).toBe('invalid_request')
    expect(err.message.split('\n')[0]).toBe('environment dev of api sets BASH_ENV (inject_as), which locket run does not set (nothing was run)')
    expect(err.hints).toEqual(['locket env add dev --inject-as APP_ENV --project api  # another variable', 'locket env add dev --no-inject-as --project api'])
    expect(await exists(marker)).toBe(false)
    const out = path.join(tmp, 'env-node-env.json')
    expect(await runWithSecrets(nodeCmd(DUMP_ENV, out), [], opts({ environment: { name: 'dev', inject_as: 'NODE_ENV' } }))).toBe(0)
    expect((await readJson(out))['NODE_ENV']).toBe('dev')
  })

  it('what the refusals advise works: a setting from the shell, or set with env on the command, reaches the child', async () => {
    const setting = '--max-old-space-size=4096'
    const show = nodeCmd('process.exit(process.env.NODE_OPTIONS === "--max-old-space-size=4096" && process.env.DB_URL === "postgres://x" ? 0 : 1)')
    expect(await runWithSecrets(['env', `NODE_OPTIONS=${setting}`, ...show], [value('DB_URL', 'postgres://x')], opts())).toBe(0)
    process.env['NODE_OPTIONS'] = setting
    expect(await runWithSecrets(show, [value('DB_URL', 'postgres://x')], opts())).toBe(0)
  })
})

describe('runWithSecrets: environment', () => {
  it('merges process.env < injected < inject_as < NESTED_MARKER', async () => {
    process.env['FROM_PARENT'] = 'parent'
    process.env['OVERRIDE'] = 'parent'
    process.env[NESTED_MARKER] = 'forged'
    const out = path.join(tmp, 'env.json')
    const staging: Environment = { name: 'staging', inject_as: 'APP_ENV' }
    const injected = [value('OVERRIDE', 'injected'), value('APP_ENV', 'injected-too'), value('PLAIN', 'v')]
    const code = await runWithSecrets(nodeCmd(DUMP_ENV, out), injected, opts({ env: 'staging', environment: staging }))
    expect(code).toBe(0)
    const env = await readJson(out)
    expect(env['FROM_PARENT']).toBe('parent')
    expect(env['OVERRIDE']).toBe('injected')
    expect(env['APP_ENV']).toBe('staging')
    expect(env['PLAIN']).toBe('v')
    expect(env[NESTED_MARKER]).toBe('staging')
    expect(process.env['OVERRIDE']).toBe('parent')          // parent env untouched
    expect(process.env[NESTED_MARKER]).toBe('forged')
  })

  it('removes LOCKET_TOKEN from the child environment, leaving the parent untouched', async () => {
    process.env[TOKEN_ENV] = TOKEN
    process.env['FROM_PARENT'] = 'parent'
    const out = path.join(tmp, 'env.json')
    expect(await runWithSecrets(nodeCmd(DUMP_ENV, out), [value('PLAIN', 'v')], opts())).toBe(0)
    const env = await readJson(out)
    expect(env[TOKEN_ENV]).toBeUndefined()
    expect(Object.values(env)).not.toContain(TOKEN)
    expect(env['FROM_PARENT']).toBe('parent')
    expect(env['PLAIN']).toBe('v')
    expect(process.env[TOKEN_ENV]).toBe(TOKEN)
  })

  it('sets NESTED_MARKER even without inject_as and passes UTF-8 values through', async () => {
    const out = path.join(tmp, 'env.json')
    await runWithSecrets(nodeCmd(DUMP_ENV, out), [value('PLAIN', 'ünïcode 🎉')], opts())
    const env = await readJson(out)
    expect(env[NESTED_MARKER]).toBe('dev')
    expect(env['APP_ENV']).toBeUndefined()
    expect(env['PLAIN']).toBe('ünïcode 🎉')
  })

  it('zeroes every injected Buffer right after spawn, while the child is still running', async () => {
    const started = path.join(tmp, 'started.json')
    const go = path.join(tmp, 'go')
    const injected = [value('A', 'secret-a'), value('F', 'another-secret')]
    const p = runWithSecrets(nodeCmd(WRITE_THEN_WAIT, started, go), injected, opts())
    await waitForFile(started)
    expect(injected.every(i => isZeroed(i.value))).toBe(true)
    expect(injected[0]!.value.length).toBe('secret-a'.length)      // zeroed in place, not replaced
    await fs.writeFile(go, '')
    expect(await p).toBe(0)
  })
})

describe('runWithSecrets: signals', () => {
  it('listens for SIGINT/SIGTERM/SIGHUP only while the child runs', async () => {
    const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM'), hup: process.listenerCount('SIGHUP') }
    const started = path.join(tmp, 'started.json')
    const go = path.join(tmp, 'go')
    const p = runWithSecrets(nodeCmd(WRITE_THEN_WAIT, started, go), [], opts())
    await waitForFile(started)
    expect(process.listenerCount('SIGINT')).toBe(before.int + 1)
    expect(process.listenerCount('SIGTERM')).toBe(before.term + 1)
    expect(process.listenerCount('SIGHUP')).toBe(before.hup + 1)
    await fs.writeFile(go, '')
    await p
    expect(process.listenerCount('SIGINT')).toBe(before.int)
    expect(process.listenerCount('SIGTERM')).toBe(before.term)
    expect(process.listenerCount('SIGHUP')).toBe(before.hup)
  })

  it('forwards SIGTERM to the child and reports 143', async () => {
    const started = path.join(tmp, 'started.json')
    const go = path.join(tmp, 'never')
    const p = runWithSecrets(nodeCmd(WRITE_THEN_WAIT, started, go), [value('F', 'x')], opts())
    await waitForFile(started)
    process.kill(process.pid, 'SIGTERM')
    expect(await p).toBe(143)
  })
})

describe('shouldForwardSigint', () => {
  it('ignores SIGINT in the foreground group of a terminal (the child got its own copy) and forwards it otherwise', () => {
    expect(shouldForwardSigint({ tpgid: 500, pgid: 500 }, true, true)).toBe(false)     // interactive terminal
    expect(shouldForwardSigint({ tpgid: 500, pgid: 500 }, false, false)).toBe(false)   // piped in a terminal (concurrently, | tee)
    expect(shouldForwardSigint({ tpgid: 600, pgid: 500 }, true, true)).toBe(true)      // background job: kill -INT <pid>
    expect(shouldForwardSigint({ tpgid: 0, pgid: 500 }, false, false)).toBe(true)      // no controlling terminal (macOS ps)
    expect(shouldForwardSigint({ tpgid: -1, pgid: 500 }, true, false)).toBe(true)      // no controlling terminal (procps)
  })

  it('falls back to the TTY check when ps cannot tell: forward only when neither stdin nor stdout is a TTY', () => {
    expect(shouldForwardSigint(null, false, false)).toBe(true)
    expect(shouldForwardSigint(null, true, false)).toBe(false)
    expect(shouldForwardSigint(null, false, true)).toBe(false)
    expect(shouldForwardSigint(null, true, true)).toBe(false)
  })
})

/**
 * SIGINT end to end, in a separate parent process (runWithSecrets loaded through the tsx loader) so the outcome does
 * not depend on the terminal vitest runs in. The child traps SIGINT and appends one line per signal it receives.
 */
describe('runWithSecrets: SIGINT in a real parent process', () => {
  const TSX_LOADER = pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href
  const SPAWN_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'run', 'spawn.ts')).href
  const PARENT = `
    import { runWithSecrets } from ${JSON.stringify(SPAWN_URL)}
    const [child, ...rest] = process.argv.slice(2)
    const code = await runWithSecrets([process.execPath, child, ...rest], [], { project: { id: 'p', name: 'api' }, env: 'dev', environment: { name: 'dev' }, quiet: true })
    process.exit(code)
  `
  const CHILD = `
    const fs = require('fs')
    const [log, ready, stop] = process.argv.slice(2)
    process.on('SIGINT', () => fs.appendFileSync(log, 'INT\\n'))
    fs.writeFileSync(ready, JSON.stringify({ pid: process.pid, ppid: process.ppid }))
    setInterval(() => { if (fs.existsSync(stop)) process.exit(0) }, 20)
  `
  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
  const procs: ChildProcess[] = []

  afterEach(() => {
    for (const p of procs.splice(0)) {
      if (p.pid !== undefined) { try { process.kill(-p.pid, 'SIGKILL') } catch { /* gone */ } }
    }
  })

  async function fixture(): Promise<{ argv: string[]; log: string; ready: string; stop: string }> {
    const parent = path.join(tmp, 'parent.mjs')
    const child = path.join(tmp, 'child.cjs')
    await fs.writeFile(parent, PARENT)
    await fs.writeFile(child, CHILD)
    const log = path.join(tmp, 'sigint.log')
    const ready = path.join(tmp, 'ready.json')
    const stop = path.join(tmp, 'stop')
    return { argv: [node, '--import', TSX_LOADER, parent, child, log, ready, stop], log, ready, stop }
  }

  it('no terminal (own session, piped stdio): a SIGINT sent to the parent alone is forwarded to the child once', async () => {
    const f = await fixture()
    const [file, ...args] = f.argv
    const parent = spawn(file!, args, { cwd: tmp, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    procs.push(parent)
    const exited = new Promise<number | null>(resolve => parent.once('exit', code => resolve(code)))
    const info = JSON.parse(await waitForFile(f.ready)) as { pid: number; ppid: number }
    expect(info.ppid).toBe(parent.pid)

    process.kill(parent.pid!, 'SIGINT')
    expect(await waitForFile(f.log, 5000)).toBe('INT\n')
    await sleep(300)
    expect(await fs.readFile(f.log, 'utf8')).toBe('INT\n')
    expect(alive(parent.pid!)).toBe(true)          // the parent itself survives and keeps waiting for the child

    await fs.writeFile(f.stop, '')
    expect(await exited).toBe(0)
  }, 15_000)

  // The second case is a runner such as `concurrently` started from a terminal: pipes for stdio, but still in the
  // terminal's foreground group, so Ctrl-C reaches the child directly and forwarding would deliver it twice.
  it.skipIf(!existsSync('/usr/bin/script')).each([
    ['stdin/stdout on the pty', 'exec "$@"'],
    ['stdin/stdout redirected away from the pty', 'exec "$@" </dev/null >/dev/null'],
  ])('terminal foreground, %s: kill -INT on the parent alone is ignored, a Ctrl-C reaches the child exactly once', async (_label, inner) => {
    const f = await fixture()
    // `script` gives the parent a pty as controlling terminal; `cat |` hands script a real pipe (it refuses a socket).
    const outerScript = 'cat | /usr/bin/script -q /dev/null /bin/sh -c "$0" sh "$@"'
    const outer = spawn('/bin/sh', ['-c', outerScript, inner, ...f.argv], { cwd: tmp, detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
    procs.push(outer)
    outer.stdin!.on('error', () => undefined)
    const closed = new Promise<void>(resolve => outer.once('close', () => resolve()))
    const info = JSON.parse(await waitForFile(f.ready)) as { pid: number; ppid: number }

    process.kill(info.ppid, 'SIGINT')               // not from the terminal, but the parent shares one with the child
    await sleep(500)
    expect(await exists(f.log)).toBe(false)

    outer.stdin!.write('\x03')                     // Ctrl-C typed at the pty: the line discipline signals the foreground group
    expect(await waitForFile(f.log, 5000)).toBe('INT\n')
    await sleep(300)
    expect(await fs.readFile(f.log, 'utf8')).toBe('INT\n')   // not forwarded a second time

    await fs.writeFile(f.stop, '')
    const deadline = Date.now() + 5000
    while (alive(info.ppid) && Date.now() < deadline) await sleep(20)
    expect(alive(info.ppid)).toBe(false)
    outer.stdin!.end()
    await closed
  }, 15_000)
})

describe('helperEnv', () => {
  const planted: Record<string, string> = {
    LS_CANARY_SECRET: 'planted-value', [NESTED_MARKER]: 'dev', NODE_OPTIONS: '--no-warnings', TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', LCX: 'no', AWS_SECRET_ACCESS_KEY: 'nope',
  }
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => { for (const k of Object.keys(planted)) { saved[k] = process.env[k]; process.env[k] = planted[k] } })
  afterEach(() => {
    for (const k of Object.keys(planted)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('copies only PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG and LC_* from process.env, then the extras', () => {
    const env = helperEnv({ LOCKET_HOME: '/tmp/ls-x' })
    const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|LOCKET_HOME)$/
    expect(Object.keys(env).filter(k => !allowed.test(k))).toEqual([])
    expect(env['PATH']).toBe(process.env['PATH'])
    expect(env['LANG']).toBe('en_US.UTF-8')
    expect(env['LC_ALL']).toBe('en_US.UTF-8')
    expect(env['LC_CTYPE']).toBe('UTF-8')
    expect(env['LOCKET_HOME']).toBe('/tmp/ls-x')
    for (const k of ['LS_CANARY_SECRET', NESTED_MARKER, 'NODE_OPTIONS', 'TERM', 'LCX', 'AWS_SECRET_ACCESS_KEY']) expect(env[k]).toBeUndefined()
    env['PATH'] = '/changed'
    expect(process.env['PATH']).not.toBe('/changed')   // a fresh object, never process.env itself
  })
})

describe('the launcher\'s runtime environment hand-over (takeLauncherEnv)', () => {
  // packaging/bin/locket moves runtime settings to LOCKET_CHILD_<name>; the CLI takes them out at startup.
  const names = ['NODE_OPTIONS', 'NODE_X', 'NODE_COMPILE_CACHE', 'ICU_DATA', 'OPENSSL_TEST', 'DYLD_TEST']
  const saved: Record<string, string | undefined> = {}
  const planted = (): string[] => Object.keys(process.env).filter(k => k.startsWith(LAUNCHER_ENV_PREFIX))
  beforeEach(() => {
    for (const k of [...names, ...names.map(n => LAUNCHER_ENV_PREFIX + n)]) { saved[k] = process.env[k]; delete process.env[k] }
  })
  afterEach(() => {
    takeLauncherEnv({})
    for (const k of planted()) delete process.env[k]
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  /** What a launcher-started CLI has in process.env, then its startup call. */
  const handOver = (vars: Record<string, string>): string[] => {
    for (const [k, v] of Object.entries(vars)) process.env[LAUNCHER_ENV_PREFIX + k] = v
    return takeLauncherEnv()
  }

  it('removes every LOCKET_CHILD_* from the environment and keeps only supported runtime settings', () => {
    const env: NodeJS.ProcessEnv = {
      [`${LAUNCHER_ENV_PREFIX}NODE_OPTIONS`]: '--max-old-space-size=123', [`${LAUNCHER_ENV_PREFIX}NODE_X`]: 'a\nb',
      [`${LAUNCHER_ENV_PREFIX}ICU_DATA`]: 'fixture', [`${LAUNCHER_ENV_PREFIX}ICU_DATA_EXTRA`]: 'drop',
      [`${LAUNCHER_ENV_PREFIX}OPENSSL_TEST`]: 'fixture', [`${LAUNCHER_ENV_PREFIX}DYLD_TEST`]: 'fixture',
      [`${LAUNCHER_ENV_PREFIX}PATH`]: '/evil', [LAUNCHER_ENV_PREFIX]: 'x', [`${LAUNCHER_ENV_PREFIX}NODE_A-B`]: 'y', OTHER: 'o',
    }
    expect(takeLauncherEnv(env)).toEqual(['NODE_OPTIONS', 'NODE_X', 'ICU_DATA', 'OPENSSL_TEST', 'DYLD_TEST'])
    expect(env).toEqual({ OTHER: 'o' })
  })

  it('gives them back, under their own names, to the command `locket run` starts: NODE_OPTIONS takes effect there', async () => {
    expect(handOver({ NODE_OPTIONS: '--max-old-space-size=123', NODE_X: 'multi\nline $HOME' })).toEqual(['NODE_OPTIONS', 'NODE_X'])
    expect(planted()).toEqual([])
    expect(process.env['NODE_OPTIONS']).toBeUndefined()   // never in the CLI's own environment
    const out = path.join(tmp, 'env.json')
    const script = `require('fs').writeFileSync(process.argv[1], JSON.stringify({ env: process.env, heap: require('v8').getHeapStatistics().heap_size_limit }))`
    expect(await runWithSecrets(nodeCmd(script, out), [value('PLAIN', 'v')], opts())).toBe(0)
    const r = JSON.parse(await fs.readFile(out, 'utf8')) as { env: Record<string, string>; heap: number }
    expect(r.env['NODE_OPTIONS']).toBe('--max-old-space-size=123')
    expect(r.env['NODE_X']).toBe('multi\nline $HOME')
    expect(r.heap).toBeLessThan(1024 * 1024 * 1024)      // about 315 MiB with 123 MiB of old space; 4 GiB without
    expect(Object.keys(r.env).filter(k => k.startsWith(LAUNCHER_ENV_PREFIX))).toEqual([])
    expect(r.env['PLAIN']).toBe('v')
  })

  it('an injected secret of the same name still wins (injected values come after)', async () => {
    handOver({ NODE_X: 'handed-over' })
    const out = path.join(tmp, 'env.json')
    await runWithSecrets(nodeCmd(DUMP_ENV, out), [value('NODE_X', 'injected')], opts())
    expect((await readJson(out))['NODE_X']).toBe('injected')
  })

  it('a nested run passes them through too', async () => {
    handOver({ NODE_X: 'nested' })
    const out = path.join(tmp, 'env.json')
    await passThrough(nodeCmd(DUMP_ENV, out), 'dev', false)
    const env = await readJson(out)
    expect(env['NODE_X']).toBe('nested')
    expect(Object.keys(env).filter(k => k.startsWith(LAUNCHER_ENV_PREFIX))).toEqual([])
  })

  it('never reaches a helper process or the agent: helperEnv and agentEnv have neither name', () => {
    process.env[`${LAUNCHER_ENV_PREFIX}NODE_OPTIONS`] = '--require /tmp/evil.js'
    const before = [helperEnv(), agentEnv('/tmp/ls-h', process.env, () => null)]
    takeLauncherEnv()
    const after = [helperEnv(), agentEnv('/tmp/ls-h', process.env, () => null)]
    for (const env of [...before, ...after]) {
      expect(Object.keys(env).filter(k => k.startsWith('NODE_') || k.startsWith(LAUNCHER_ENV_PREFIX))).toEqual([])
    }
  })

  it('without the launcher (the dev CLI) nothing is handed over and process.env is used as before', async () => {
    expect(takeLauncherEnv()).toEqual([])
    process.env['NODE_X'] = 'from-the-shell'
    const out = path.join(tmp, 'env.json')
    await runWithSecrets(nodeCmd(DUMP_ENV, out), [], opts())
    expect((await readJson(out))['NODE_X']).toBe('from-the-shell')
  })
})

describe('runWithSecrets: stderr output', () => {
  const cmd = nodeCmd('process.exit(0)')

  it('prints the plural banner with the project, the environment and the shell-joined command', async () => {
    await runWithSecrets(cmd, [value('A', 'value-must-not-print'), value('PLAIN', 'nor-this-one')], opts({ quiet: false }))
    expect(lines()).toEqual([`→ 2 secrets from api [dev] into ${shellJoin(cmd)}`])
    expect(stderr.join('')).toContain(`[${ui.envLabel('dev')}]`)
    expect(stderr.join('')).not.toContain('value-must-not-print')
    expect(stderr.join('')).not.toContain('nor-this-one')
  })

  it('uses the singular for one secret', async () => {
    await runWithSecrets(cmd, [value('A', 'x')], opts({ quiet: false }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)}`])
  })

  it('ends with (token) when a token covered the run', async () => {
    await runWithSecrets(cmd, [value('A', 'x')], opts({ quiet: false, outcome: 'token' }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)} (token)`])
    stderr.length = 0
    await runWithSecrets(cmd, [value('A', 'x')], opts({ quiet: false, outcome: 'grant' }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)}`])
  })

  it('says (output masked: AI agent) only when an agent forces masking onto a terminal', async () => {
    const sinks = sinkPair()
    const secret = (): InjectedValue => value('A', 'long-enough-secret')
    await runWithSecrets(cmd, [secret()], opts({ quiet: false, outcome: 'token', agent: 'claude (4242)', stdio: sinks.stdio(() => true) }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)} (token) (output masked: AI agent)`])
    stderr.length = 0
    // Both fds are pipes: masked anyway, nothing forced.
    await runWithSecrets(cmd, [secret()], opts({ quiet: false, agent: 'claude (4242)', stdio: sinks.stdio(() => false) }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)}`])
    stderr.length = 0
    // --no-mask, or nothing long enough to mask: nothing is masked, nothing to say.
    await runWithSecrets(cmd, [secret()], opts({ quiet: false, agent: 'claude (4242)', mask: false }))
    await runWithSecrets(cmd, [value('A', 'short')], opts({ quiet: false, agent: 'claude (4242)' }))
    expect(lines()).toEqual([`→ 1 secret from api [dev] into ${shellJoin(cmd)}`, `→ 1 secret from api [dev] into ${shellJoin(cmd)}`])
  })

  it('quotes command words that need it', async () => {
    const c = [node, '-e', 'process.exit(0)', 'two words', "it's"]
    await runWithSecrets(c, [value('A', 'x')], opts({ quiet: false }))
    const line = lines()[0]!
    expect(line).toBe(`→ 1 secret from api [dev] into ${shellJoin(c)}`)
    expect(line).toContain("'two words'")
  })

  it('prints the command as given, control characters included (the caller\'s own argv; README)', async () => {
    const c = [node, '-e', 'process.exit(0)', 'a\x1b[2Jb']
    await runWithSecrets(c, [value('A', 'x')], opts({ quiet: false }))
    expect(lines()[0]).toBe(`→ 1 secret from api [dev] into ${shellJoin(c)}`)
    expect(lines()[0]).toContain('a\x1b[2Jb')
  })

  it('warns about each missing entry before the banner, omitting (has:) when empty', async () => {
    await runWithSecrets(cmd, [value('A', 'x')], opts({
      quiet: false, env: 'staging', environment: { name: 'staging' },
      missing: [{ name: 'REDIS_URL', has: ['dev', 'prod'] }, { name: 'ONLY_NOWHERE', has: [] }],
    }))
    expect(lines()).toEqual([
      '! REDIS_URL has no staging entry (has: dev, prod)',
      '! ONLY_NOWHERE has no staging entry',
      `→ 1 secret from api [staging] into ${shellJoin(cmd)}`,
    ])
  })

  it('warns when nothing is injected and prints no banner, still running the command', async () => {
    const code = await runWithSecrets(nodeCmd('process.exit(4)'), [], opts({ quiet: false }))
    expect(code).toBe(4)
    expect(lines()).toEqual(['! no secrets in api [dev]  (locket ls)'])
  })

  it('missing warnings precede the no-secrets warning', async () => {
    await runWithSecrets(cmd, [], opts({ quiet: false, missing: [{ name: 'X', has: ['prod'] }] }))
    expect(lines()).toEqual([
      '! X has no dev entry (has: prod)',
      '! no secrets in api [dev]  (locket ls)',
    ])
  })

  it('quiet suppresses banner and all warnings', async () => {
    await runWithSecrets(cmd, [value('A', 'x')], opts({ quiet: true, missing: [{ name: 'X', has: [] }] }))
    await runWithSecrets(cmd, [], opts({ quiet: true, missing: [{ name: 'X', has: [] }] }))
    expect(stderr).toEqual([])
  })

  it('prints nothing when the command is empty', async () => {
    await failure(runWithSecrets([], [value('A', 'x')], opts({ quiet: false })))
    expect(stderr).toEqual([])
  })
})

describe('maskedStreams (the per-stream decision)', () => {
  const base = { mask: true, agent: null, patterns: 3, stdoutIsTty: false, stderrIsTty: false }

  it('masks a stream that is not a terminal, leaves a terminal alone, decided per stream', () => {
    expect(maskedStreams(base)).toEqual({ stdout: true, stderr: true, agentOnTty: false })
    expect(maskedStreams({ ...base, stdoutIsTty: true, stderrIsTty: true })).toEqual({ stdout: false, stderr: false, agentOnTty: false })
    expect(maskedStreams({ ...base, stdoutIsTty: true })).toEqual({ stdout: false, stderr: true, agentOnTty: false })
    expect(maskedStreams({ ...base, stderrIsTty: true })).toEqual({ stdout: true, stderr: false, agentOnTty: false })
  })

  it('an agent in the chain masks terminal streams too', () => {
    const agent = 'claude (4242)'
    expect(maskedStreams({ ...base, agent, stdoutIsTty: true, stderrIsTty: true })).toEqual({ stdout: true, stderr: true, agentOnTty: true })
    expect(maskedStreams({ ...base, agent, stdoutIsTty: true })).toEqual({ stdout: true, stderr: true, agentOnTty: true })
    expect(maskedStreams({ ...base, agent })).toEqual({ stdout: true, stderr: true, agentOnTty: false })
  })

  it('--no-mask, or no pattern at all, masks nothing', () => {
    for (const stdoutIsTty of [false, true]) {
      for (const agent of [null, 'claude (4242)']) {
        expect(maskedStreams({ ...base, mask: false, agent, stdoutIsTty })).toEqual({ stdout: false, stderr: false, agentOnTty: false })
        expect(maskedStreams({ ...base, patterns: 0, agent, stdoutIsTty })).toEqual({ stdout: false, stderr: false, agentOnTty: false })
      }
    }
  })
})

describe('runWithSecrets: masking', () => {
  const SECRET = 'sk_live_51HxYzAbCdEfGhIjKlMnOpQr'
  const key = (): InjectedValue => value('API_KEY', SECRET)
  /** The child's fd 1 and 2: device and inode, TTY or not. */
  const FSTAT = `
    const fs = require('fs')
    const st = fd => { const s = fs.fstatSync(fd); return { dev: s.dev, ino: s.ino, pipe: s.isFIFO() || s.isSocket(), tty: require('tty').isatty(fd) } }
    fs.writeFileSync(process.argv[1], JSON.stringify({ 1: st(1), 2: st(2) }))
  `
  type Fd = { dev: number; ino: number; pipe: boolean; tty: boolean }
  const parentFd = (fd: number): { dev: number; ino: number } => { const s = fstatSync(fd); return { dev: s.dev, ino: s.ino } }
  const sameFile = (a: Fd, b: { dev: number; ino: number }): boolean => a.dev === b.dev && a.ino === b.ino

  it('replaces the value with [NAME] on masked stdout and stderr, each through its own masker', async () => {
    const sinks = sinkPair()
    const script = `process.stdout.write('token=' + process.env.API_KEY + '\\n'); process.stderr.write('error: bad key ' + encodeURIComponent(process.env.API_KEY) + '\\n')`
    const code = await runWithSecrets(nodeCmd(script), [key()], opts({ stdio: sinks.stdio(() => false) }))
    expect(code).toBe(0)
    expect(sinks.out()).toBe('token=[API_KEY]\n')
    expect(sinks.err()).toBe('error: bad key [API_KEY]\n')
  })

  it('a masked stream is a pipe from the child; an unmasked one is the parent fd itself (inherited)', async () => {
    const sinks = sinkPair()
    const out = path.join(tmp, 'fds.json')
    await runWithSecrets(nodeCmd(FSTAT, out), [key()], opts({ stdio: sinks.stdio(fd => fd === 2) }))
    const fds = JSON.parse(await fs.readFile(out, 'utf8')) as Record<'1' | '2', Fd>
    expect(fds[1].pipe).toBe(true)                                 // libuv: a socketpair
    expect(fds[1].tty).toBe(false)
    expect(sameFile(fds[1], parentFd(1))).toBe(false)              // stdout: piped through the masker
    expect(sameFile(fds[2], parentFd(2))).toBe(true)               // stderr: "a terminal" here, inherited
  })

  it('--no-mask and runs with nothing to mask inherit both streams', async () => {
    for (const o of [{ mask: false }, { mask: true }]) {
      const out = path.join(tmp, `fds-${String(o.mask)}.json`)
      const injected = o.mask ? [value('A', 'short')] : [key()]
      await runWithSecrets(nodeCmd(FSTAT, out), injected, opts({ ...o, agent: 'claude (4242)', stdio: { isatty: () => false } }))
      const fds = JSON.parse(await fs.readFile(out, 'utf8')) as Record<'1' | '2', Fd>
      expect(sameFile(fds[1], parentFd(1))).toBe(true)
      expect(sameFile(fds[2], parentFd(2))).toBe(true)
    }
  })

  it('an agent in the chain pipes and masks streams that are terminals', async () => {
    const sinks = sinkPair()
    const script = `process.stdout.write(String(process.stdout.isTTY) + ' ' + process.env.API_KEY)`
    await runWithSecrets(nodeCmd(script), [key()], opts({ agent: 'claude (4242)', stdio: sinks.stdio(() => true) }))
    expect(sinks.out()).toBe('undefined [API_KEY]')                // the child sees a pipe, not a terminal
  })

  it('masks structured and multi-line values as a whole, base64-encoded and line by line', async () => {
    const sinks = sinkPair()
    const pem = ['-----BEGIN KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END KEY-----'].join('\n')
    const script = `
      const c = Buffer.from(process.env.SA_JSON)
      process.stdout.write('value:' + c + '|b64:' + c.toString('base64') + '|line:' + process.env.PEM.split('\\n')[1] + '|')
    `
    const sa = '{"private_key":"0123456789abcdef0123456789abcdef"}\n'
    await runWithSecrets(nodeCmd(script), [value('SA_JSON', sa), value('PEM', pem)], opts({ stdio: sinks.stdio(() => false) }))
    expect(sinks.out()).toBe('value:[SA_JSON]|b64:[SA_JSON]|line:[PEM]|')
  })

  it('passes other output through byte for byte, binary included, and waits for it all before resolving', async () => {
    const sinks = sinkPair()
    const script = `
      const b = Buffer.alloc(1 << 20); for (let i = 0; i < b.length; i++) b[i] = (i * 31 + 7) & 0xff
      process.stdout.write(b); process.stdout.write(process.env.API_KEY); process.exitCode = 5
    `
    const code = await runWithSecrets(nodeCmd(script), [key()], opts({ stdio: sinks.stdio(() => false) }))
    expect(code).toBe(5)
    const got = sinks.outBytes()
    const want = Buffer.alloc(1 << 20)
    for (let i = 0; i < want.length; i++) want[i] = (i * 31 + 7) & 0xff
    expect(got.subarray(0, want.length).equals(want)).toBe(true)
    expect(got.subarray(want.length).toString()).toBe('[API_KEY]')
  })

  it('respects backpressure from a slow reader and keeps the order', async () => {
    const chunks: Buffer[] = []
    const slow = new Writable({
      highWaterMark: 1024,
      write(chunk: Buffer, _enc, cb) { chunks.push(Buffer.from(chunk)); setTimeout(cb, 1) },
    })
    const script = `for (let i = 0; i < 200; i++) process.stdout.write('line ' + i + ' ' + process.env.API_KEY + '\\n')`
    const code = await runWithSecrets(nodeCmd(script), [key()], opts({ stdio: { isatty: () => false, stdout: slow, stderr: new PassThrough() } }))
    expect(code).toBe(0)
    const want = Array.from({ length: 200 }, (_, i) => `line ${i} [API_KEY]\n`).join('')
    expect(Buffer.concat(chunks).toString()).toBe(want)
  })

  it('a prompt that ends like the start of the value shows within a second, its last 7 bytes as the label', async () => {
    const sinks = sinkPair()
    const go = path.join(tmp, 'go')
    const script = `
      const fs = require('fs')
      process.stdout.write('Paste the key [sk_live')
      const t = setInterval(() => { if (fs.existsSync(process.argv[1])) { clearInterval(t); process.stdout.write('_51HxYzAbCdEfGhIjKlMnOpQr]\\n') } }, 20)
    `
    const p = runWithSecrets(nodeCmd(script, go), [key()], opts({ stdio: sinks.stdio(() => false) }))
    const t0 = Date.now()
    while (!sinks.out().includes('[[API_KEY]') && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 20))
    const waited = Date.now() - t0
    expect(sinks.out()).toBe('Paste the key [[API_KEY]')                // never the 7 bytes of the key
    expect(waited).toBeLessThan(2500)
    await fs.writeFile(go, '')
    expect(await p).toBe(0)
    expect(sinks.out()).toBe('Paste the key [[API_KEY]]\n')             // the rest of the key adds nothing
  })

  it('waits for a background process that still holds the pipe (shell-pipeline semantics)', async () => {
    const sinks = sinkPair()
    const t0 = Date.now()
    const code = await runWithSecrets(['/bin/sh', '-c', '(sleep 0.5; echo "late $API_KEY") & echo early; exit 3'], [key()], opts({ stdio: sinks.stdio(() => false) }))
    expect(code).toBe(3)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400)
    expect(sinks.out()).toBe('early\nlate [API_KEY]\n')
  })

  it('when the child exits, signal handlers go at once, before a held pipe is drained', async () => {
    const sinks = sinkPair()
    const before = process.listenerCount('SIGTERM')
    const info = path.join(tmp, 'started.txt')
    const go = path.join(tmp, 'go')
    const script = `printf started > "$1"; (while [ ! -e "$2" ]; do sleep 0.05; done; echo "late $API_KEY") & exit 0`
    const p = runWithSecrets(['/bin/sh', '-c', script, 'sh', info, go], [key()], opts({ stdio: sinks.stdio(() => false) }))
    await waitForFile(info)
    const deadline = Date.now() + 5000
    while (process.listenerCount('SIGTERM') !== before && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    expect(process.listenerCount('SIGTERM')).toBe(before)
    await fs.writeFile(go, '')
    expect(await p).toBe(0)
    expect(sinks.out()).toBe('late [API_KEY]\n')
  })

  it('forwards SIGTERM to a child whose streams are masked and reports 143', async () => {
    const sinks = sinkPair()
    const started = path.join(tmp, 'started.json')
    const p = runWithSecrets(nodeCmd(WRITE_THEN_WAIT, started, path.join(tmp, 'never')), [key()], opts({ stdio: sinks.stdio(() => false) }))
    await waitForFile(started)
    process.kill(process.pid, 'SIGTERM')
    expect(await p).toBe(143)
  })

  it('EPIPE on the parent side stops the relay: the child gets SIGPIPE and its status is mirrored', async () => {
    let writes = 0
    const gone = new Writable({
      write(_chunk, _enc, cb) { writes++; cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })) },
    })
    const code = await runWithSecrets(['/usr/bin/yes'], [key()], opts({ stdio: { isatty: () => false, stdout: gone, stderr: new PassThrough() } }))
    expect(code).toBe(128 + os.constants.signals.SIGPIPE)
    expect(writes).toBe(1)
  })

  it('zeroes the injected values (the patterns are copies) and still masks', async () => {
    const sinks = sinkPair()
    const inj = key()
    await runWithSecrets(nodeCmd('process.stdout.write(process.env.API_KEY)'), [inj], opts({ stdio: sinks.stdio(() => false) }))
    expect(isZeroed(inj.value)).toBe(true)
    expect(sinks.out()).toBe('[API_KEY]')
  })
})

/** Collecting sinks for stdout and stderr, plus a RunStdio that reports `tty(fd)` for both fds. */
function sinkPair() {
  const outChunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let stdout = new PassThrough()
  let stderr = new PassThrough()
  const wire = (): void => {
    stdout = new PassThrough()
    stderr = new PassThrough()
    stdout.on('data', (c: Buffer) => { outChunks.push(c) })
    stderr.on('data', (c: Buffer) => { errChunks.push(c) })
  }
  wire()
  return {
    stdio: (tty: (fd: 1 | 2) => boolean): RunStdio => { wire(); return { isatty: tty, stdout, stderr } },
    out: () => Buffer.concat(outChunks).toString(),
    outBytes: () => Buffer.concat(outChunks),
    err: () => Buffer.concat(errChunks).toString(),
  }
}

describe('nestedEnv', () => {
  it('returns null when the marker is unset or empty, even with an explicit env', () => {
    expect(nestedEnv()).toBeNull()
    expect(nestedEnv('prod')).toBeNull()
    process.env[NESTED_MARKER] = ''
    expect(nestedEnv()).toBeNull()
    expect(nestedEnv('dev')).toBeNull()
  })

  it('returns the marker env when set and no or the same explicit env is given', () => {
    process.env[NESTED_MARKER] = 'dev'
    expect(nestedEnv()).toBe('dev')
    expect(nestedEnv('dev')).toBe('dev')
  })

  it('throws nested_env_mismatch with the pinned message when the explicit env differs', () => {
    process.env[NESTED_MARKER] = 'dev'
    let err: SecretsError | null = null
    try { nestedEnv('prod') } catch (e) { err = e as SecretsError }
    expect(err).toBeInstanceOf(SecretsError)
    expect(err!.code).toBe('nested_env_mismatch')
    expect(err!.message).toBe('nested run with a different environment (running inside dev, --env prod requested)')
  })
})

describe('passThrough', () => {
  it('always prints the ↪ line, injects nothing and mirrors the exit code', async () => {
    const out = path.join(tmp, 'env.json')
    const code = await passThrough(nodeCmd(`${DUMP_ENV}; process.exit(7)`, out), 'dev', false)
    expect(code).toBe(7)
    expect(lines()).toEqual(['↪ nested run [dev]: secrets already loaded, passing through'])
    const env = await readJson(out)
    expect(env[NESTED_MARKER]).toBeUndefined()      // environment untouched: no marker added
    expect(env['A']).toBeUndefined()
  })

  it('removes LOCKET_TOKEN from the passed-through environment', async () => {
    process.env[TOKEN_ENV] = TOKEN
    process.env['FROM_PARENT'] = 'parent'
    const out = path.join(tmp, 'env.json')
    await passThrough(nodeCmd(DUMP_ENV, out), 'dev', false)
    const env = await readJson(out)
    expect(env[TOKEN_ENV]).toBeUndefined()
    expect(env['FROM_PARENT']).toBe('parent')
  })

  it('leaves an existing marker untouched', async () => {
    process.env[NESTED_MARKER] = 'staging'
    const out = path.join(tmp, 'env.json')
    await passThrough(nodeCmd(DUMP_ENV, out), 'staging', false)
    expect((await readJson(out))[NESTED_MARKER]).toBe('staging')
  })

  it('adds the ignored-flags warning when asked', async () => {
    await passThrough(nodeCmd('process.exit(0)'), 'prod', true)
    expect(lines()).toEqual([
      '↪ nested run [prod]: secrets already loaded, passing through',
      '! --only/--strict are ignored in a nested run',
    ])
  })

  it('reports signals like runWithSecrets and rejects an empty command', async () => {
    expect(await passThrough(nodeCmd(`process.kill(process.pid, 'SIGTERM')`), 'dev', false)).toBe(143)
    const err = await failure(passThrough([], 'dev', false))
    expect(err.code).toBe('invalid_request')
  })
})
