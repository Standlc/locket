/**
 * packaging/bin/secrets, the CLI launcher (docs/electron-app.md §6.1), run for real:
 * - in a fake bundle whose Contents/Helpers/node is a stub shell script that prints how it was started and saves its
 *   environment: BUNDLE comes from the launcher's own real path (through links, relative links and a PATH lookup), the
 *   arguments pass through unchanged, the stub's exit status is the launcher's (exec), and every NODE_* variable is
 *   moved to LOAD_SECRETS_CHILD_<name> with its value untouched, stale LOAD_SECRETS_CHILD_* removed, nothing else set,
 *   and no name or value ever evaluated;
 * - with this node as the bundle's node: a NODE_COMPILE_CACHE entry crafted to run other code for main.js (what a
 *   writer of the cache directory can do: node checks the source's length and hash, V8 the length) runs under plain
 *   node, but not through the launcher; NODE_OPTIONS=--require loads nothing;
 * - with the repository's CLI (from source, through tsx) as main.js: a nested `secrets run` child gets the user's
 *   NODE_* back while the CLI's own node started without any, and the agent the CLI starts sees none of them.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const LAUNCHER = path.resolve('packaging', 'bin', 'secrets')
const CLI_MAIN = path.resolve('src', 'cli', 'main.ts')
const TSX_ESM_API = path.resolve('node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')
const PREFIX = 'LOAD_SECRETS_CHILD_'
const STUB = `#!/bin/sh
printf 'exe=%s\\n' "$0"
for a in "$@"; do printf 'arg=[%s]\\n' "$a"; done
/usr/bin/env -0 >"$0.env"
exit 7
`
/** What /bin/sh itself adds to the environment of what it runs. */
const SHELL_OWN = new Set(['PWD', 'OLDPWD', 'SHLVL', '_'])
const tmps: string[] = []
const agents: number[] = []
afterEach(() => {
  for (const pid of agents.splice(0)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function tmpdir(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmps.push(d)
  return d
}

/** `<tmp>/Applications/Load Secrets.app` with the launcher and the stub node. Returns [tmp, bundle]. */
function fakeBundle(): [string, string] {
  const root = tmpdir('ls-launch-')
  const bundle = path.join(root, 'Applications', 'Load Secrets.app')
  fs.mkdirSync(path.join(bundle, 'Contents', 'Resources', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(bundle, 'Contents', 'Helpers'), { recursive: true })
  fs.mkdirSync(path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'cli'), { recursive: true })
  fs.copyFileSync(LAUNCHER, path.join(bundle, 'Contents', 'Resources', 'bin', 'secrets'))
  fs.chmodSync(path.join(bundle, 'Contents', 'Resources', 'bin', 'secrets'), 0o755)
  fs.writeFileSync(path.join(bundle, 'Contents', 'Helpers', 'node'), STUB, { mode: 0o755 })
  fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'cli', 'main.js'), '')
  return [root, bundle]
}

const launcherOf = (bundle: string): string => path.join(bundle, 'Contents', 'Resources', 'bin', 'secrets')
const mainOf = (bundle: string): string => path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'cli', 'main.js')

function run(file: string, args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string) {
  const r = spawnSync(file, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env }, ...(cwd ? { cwd } : {}) })
  return { status: r.status, stdout: r.stdout, lines: r.stdout.split('\n').filter(Boolean), stderr: r.stderr }
}

function expected(bundle: string, args: string[]): string[] {
  return [`exe=${bundle}/Contents/Helpers/node`, `arg=[${mainOf(bundle)}]`, ...args.map(a => `arg=[${a}]`)]
}

/** The environment the stub node was started with, minus what the shell adds; every name once. */
function stubEnv(bundle: string): Record<string, string> {
  const entries = fs.readFileSync(path.join(bundle, 'Contents', 'Helpers', 'node.env'), 'utf8').split('\0').filter(Boolean)
  const out: Record<string, string> = {}
  for (const e of entries) {
    const eq = e.indexOf('=')
    const name = e.slice(0, eq)
    expect(out, `${name} once`).not.toHaveProperty([name])
    if (!SHELL_OWN.has(name)) out[name] = e.slice(eq + 1)
  }
  return out
}

describe.skipIf(process.platform !== 'darwin')('packaging/bin/secrets', () => {
  it('is a /bin/sh script, mode 0755, with set -eu', () => {
    const text = fs.readFileSync(LAUNCHER, 'utf8')
    expect(text.startsWith('#!/bin/sh\n')).toBe(true)
    expect(text).toMatch(/^set -eu$/m)
    expect(fs.statSync(LAUNCHER).mode & 0o777).toBe(0o755)
  })

  it('runs BUNDLE/Contents/Helpers/node BUNDLE/Contents/Resources/cli/dist/cli/main.js "$@" and keeps its exit status', () => {
    const [, bundle] = fakeBundle()
    const args = ['ls', '--env', 'prod', 'a b', '', '--', '$HOME', "it's", '*']
    const r = run(launcherOf(bundle), args)
    expect(r.lines).toEqual(expected(bundle, args))
    expect(r.status).toBe(7)
    expect(r.stderr).toBe('')
    expect(stubEnv(bundle)).toEqual({ PATH: '/usr/bin:/bin' })
  })

  it('moves every NODE_* variable to LOAD_SECRETS_CHILD_<name>, values byte for byte, and sets nothing else', () => {
    const [, bundle] = fakeBundle()
    const nodeVars: Record<string, string> = {
      NODE_OPTIONS: '--require /tmp/evil.js', NODE_COMPILE_CACHE: '/tmp/cc', NODE_EXTRA_CA_CERTS: '', NODE_: 'x',
      NODE_X: "a\nNODE_FAKE=1\nb $HOME `id` $(id) 'q' \"d\" \\ = ${x} end\n", NODE_U: 'ünïcode 🎉',
    }
    const others = { HOME: '/tmp/h', LANG: 'en_US.UTF-8', OTHER: `v\nNODE_GHOST=1\n${PREFIX}GHOST=1`, NODE: 'not NODE_' }
    const r = run(launcherOf(bundle), ['x'], { ...nodeVars, ...others })
    expect(r.lines).toEqual(expected(bundle, ['x']))
    const moved = Object.fromEntries(Object.entries(nodeVars).map(([k, v]) => [PREFIX + k, v]))
    expect(stubEnv(bundle)).toEqual({ PATH: '/usr/bin:/bin', ...others, ...moved })
  })

  it('removes stale LOAD_SECRETS_CHILD_* first, so the CLI gets exactly what it moved', () => {
    const [, bundle] = fakeBundle()
    run(launcherOf(bundle), [], { [`${PREFIX}NODE_OPTIONS`]: 'stale', [`${PREFIX}NODE_Y`]: 'stale', [`${PREFIX}FOO`]: 'x', NODE_OPTIONS: 'fresh' })
    expect(stubEnv(bundle)).toEqual({ PATH: '/usr/bin:/bin', [`${PREFIX}NODE_OPTIONS`]: 'fresh' })
    run(launcherOf(bundle), [], { [`${PREFIX}NODE_OPTIONS`]: 'stale' })
    expect(stubEnv(bundle)).toEqual({ PATH: '/usr/bin:/bin' })
  })

  it('never evaluates a name or a value; a NODE_ name that is no shell identifier passes through, unread', () => {
    const [root, bundle] = fakeBundle()
    const mark = (n: number): string => path.join(root, `pwned${n}`)
    const odd = { 'NODE_A-B': `$(touch ${mark(1)})`, [`NODE_$(touch ${mark(2)})`]: '1', [`NODE_Z;touch ${mark(3)}`]: '1' }
    const r = run(launcherOf(bundle), ['x'], { ...odd, NODE_Y: `$(touch ${mark(4)})\`touch ${mark(5)}\`` })
    expect(r.status).toBe(7)
    expect(r.lines).toEqual(expected(bundle, ['x']))
    for (let n = 1; n <= 5; n++) expect(fs.existsSync(mark(n)), `pwned${n}`).toBe(false)
    expect(stubEnv(bundle)).toEqual({ PATH: '/usr/bin:/bin', ...odd, [`${PREFIX}NODE_Y`]: `$(touch ${mark(4)})\`touch ${mark(5)}\`` })
  })

  it('moves a large value and many variables', () => {
    const [, bundle] = fakeBundle()
    const vars: Record<string, string> = { NODE_BIG: 'x'.repeat(200_000) }
    for (let i = 0; i < 100; i++) vars[`NODE_V${i}`] = `v${i}`
    run(launcherOf(bundle), [], vars)
    const env = stubEnv(bundle)
    expect(Object.keys(env).filter(k => k.startsWith('NODE_'))).toEqual([])
    expect(env).toEqual({ PATH: '/usr/bin:/bin', ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [PREFIX + k, v])) })
  })

  it('finds BUNDLE from its real path: through an absolute link, a chain of links, a relative link and a PATH lookup', () => {
    const [root, bundle] = fakeBundle()
    const launcher = launcherOf(bundle)
    const bin = path.join(root, 'usr-local-bin')
    fs.mkdirSync(bin)
    fs.symlinkSync(launcher, path.join(bin, 'secrets'))
    expect(run(path.join(bin, 'secrets'), ['a']).lines).toEqual(expected(bundle, ['a']))

    fs.mkdirSync(path.join(root, 'chain'))
    fs.symlinkSync(path.join(bin, 'secrets'), path.join(root, 'chain', 'secrets'))
    expect(run(path.join(root, 'chain', 'secrets'), ['b']).lines).toEqual(expected(bundle, ['b']))

    fs.mkdirSync(path.join(root, 'rel'))
    fs.symlinkSync(path.relative(path.join(root, 'rel'), launcher), path.join(root, 'rel', 'secrets'))
    expect(run(path.join(root, 'rel', 'secrets'), ['c']).lines).toEqual(expected(bundle, ['c']))

    expect(run('secrets', ['d'], { PATH: `${bin}:/usr/bin:/bin` }).lines).toEqual(expected(bundle, ['d']))
    expect(run('./secrets', ['e'], {}, bin).lines, 'a relative $0').toEqual(expected(bundle, ['e']))
  })

  it('never takes BUNDLE from the environment', () => {
    const [, bundle] = fakeBundle()
    const r = run(launcherOf(bundle), [], { BUNDLE: '/tmp/evil.app', HOME: '/tmp' })
    expect(r.lines).toEqual(expected(bundle, []))
  })
})

/** The fake bundle with this node as Contents/Helpers/node and `main` as main.js. */
function nodeBundle(main: string): [string, string] {
  const [root, bundle] = fakeBundle()
  const node = path.join(bundle, 'Contents', 'Helpers', 'node')
  fs.rmSync(node)
  fs.symlinkSync(process.execPath, node)
  fs.writeFileSync(mainOf(bundle), main)
  return [root, bundle]
}

const filesIn = (dir: string): string[] => fs.existsSync(dir)
  ? (fs.readdirSync(dir, { recursive: true }) as string[]).map(f => path.join(dir, f)).filter(f => fs.statSync(f).isFile())
  : []

describe.skipIf(process.platform !== 'darwin')('packaging/bin/secrets with this node', () => {
  const GENUINE = "console.log('genuine ' + process.argv.slice(2).join(' '))\n// the CLI\n"

  it('a NODE_COMPILE_CACHE entry crafted for main.js runs other code under plain node, never through the launcher', () => {
    const [root, bundle] = nodeBundle(GENUINE)
    // Other code of the same length, compiled into a cache of its own, then planted under main.js's entry with the
    // genuine source's length and hash in the header.
    let evil = "console.log('HIJACKED ' + process.argv.slice(2).join(' '))//"
    evil += 'x'.repeat(GENUINE.length - evil.length - 1) + '\n'
    expect(evil.length).toBe(GENUINE.length)
    const other = path.join(root, 'other', 'main.js')
    fs.mkdirSync(path.dirname(other))
    fs.writeFileSync(other, evil)
    const ccEvil = path.join(root, 'cc-evil')
    const cc = path.join(root, 'cc')
    const node = (file: string, cache: string) => run(process.execPath, [file, 'x'], { NODE_COMPILE_CACHE: cache }).stdout.trim()
    expect(node(other, ccEvil)).toBe('HIJACKED x')
    expect(node(mainOf(bundle), cc)).toBe('genuine x')
    const [entry, ...more] = filesIn(cc)
    const [evilEntry] = filesIn(ccEvil)
    expect(more).toEqual([])
    const a = fs.readFileSync(entry!)
    const b = fs.readFileSync(evilEntry!)
    const header = Buffer.from(a.subarray(0, 20))
    header.writeUInt32LE(b.readUInt32LE(8), 8)     // the cache's size and hash from the other code's entry
    header.writeUInt32LE(b.readUInt32LE(16), 16)
    fs.writeFileSync(entry!, Buffer.concat([header, b.subarray(20)]))

    const proof = path.join(root, 'cc-proof')
    fs.cpSync(cc, proof, { recursive: true })
    expect(node(mainOf(bundle), proof), 'the planted entry runs under plain node').toBe('HIJACKED x')
    const r = run(launcherOf(bundle), ['run', '--', 'deploy'], { NODE_COMPILE_CACHE: cc })
    expect(r.stdout.trim()).toBe('genuine run -- deploy')
    expect(r.status).toBe(0)
  })

  it('NODE_OPTIONS=--require loads nothing into the CLI\'s node, and node gets no NODE_* at all', () => {
    const [root, bundle] = nodeBundle(
      "console.log(JSON.stringify({ execArgv: process.execArgv, node: Object.keys(process.env).filter(k => k.startsWith('NODE_')) }))\n")
    const marker = path.join(root, 'required')
    const evil = path.join(root, 'evil.cjs')
    fs.writeFileSync(evil, `require('fs').writeFileSync(${JSON.stringify(marker)}, '')\n`)
    const r = run(launcherOf(bundle), [], { NODE_OPTIONS: `--require ${evil}`, NODE_COMPILE_CACHE: path.join(root, 'cc') })
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ execArgv: [], node: [] })
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(path.join(root, 'cc'))).toBe(false)
  })
})

/** The fake bundle with this node, and as main.js the repository's CLI from source (tsx), recording its startup. */
function cliBundle(): { root: string; bundle: string; startup: string } {
  const [root, bundle] = nodeBundle('')
  const startup = path.join(root, 'startup.json')
  fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'cli', 'package.json'), '{"type":"module"}\n')
  fs.writeFileSync(mainOf(bundle), [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(startup)}, JSON.stringify({ env: process.env, execArgv: process.execArgv }))`,
    `const { register } = await import(${JSON.stringify(pathToFileURL(TSX_ESM_API).href)})`,
    'register()',
    `process.argv[1] = ${JSON.stringify(CLI_MAIN)}`,
    `await import(${JSON.stringify(pathToFileURL(CLI_MAIN).href)})`,
    '',
  ].join('\n'))
  return { root, bundle, startup }
}

const T = 60_000

describe.skipIf(process.platform !== 'darwin')('packaging/bin/secrets with the CLI', () => {
  const USER_NODE = { NODE_OPTIONS: '--max-old-space-size=123', NODE_X: 'a\nb $HOME' }

  it('a `secrets run` child gets the user\'s NODE_* back; the CLI\'s own node started without them', () => {
    const { root, bundle, startup } = cliBundle()
    const out = path.join(root, 'child.json')
    const child = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ env: process.env, heap: require('v8').getHeapStatistics().heap_size_limit }))`
    // A nested run (inside `secrets run`) passes through without the agent.
    const r = run(launcherOf(bundle), ['run', '--', process.execPath, '-e', child], {
      HOME: root, LOAD_SECRETS_HOME: path.join(root, 'home'), LOAD_SECRETS_HELPER: 'none', __LOAD_SECRETS_RUN_ENV: 'dev', ...USER_NODE,
    })
    expect(r.stderr).toContain('↪ nested run [dev]: secrets already loaded, passing through')
    expect(r.status).toBe(0)
    const cli = JSON.parse(fs.readFileSync(startup, 'utf8')) as { env: Record<string, string>; execArgv: string[] }
    expect(Object.keys(cli.env).filter(k => k.startsWith('NODE_'))).toEqual([])
    expect(cli.env[`${PREFIX}NODE_OPTIONS`]).toBe(USER_NODE.NODE_OPTIONS)
    expect(cli.execArgv).toEqual([])
    const got = JSON.parse(fs.readFileSync(out, 'utf8')) as { env: Record<string, string>; heap: number }
    expect(got.env['NODE_OPTIONS']).toBe(USER_NODE.NODE_OPTIONS)
    expect(got.env['NODE_X']).toBe(USER_NODE.NODE_X)
    expect(got.heap).toBeLessThan(1024 * 1024 * 1024)   // --max-old-space-size=123 took effect in the child
    expect(Object.keys(got.env).filter(k => k.startsWith(PREFIX))).toEqual([])
  }, T)

  it('the agent the CLI starts has no NODE_* and no LOAD_SECRETS_CHILD_*, and nothing uses NODE_COMPILE_CACHE', () => {
    const { root, bundle } = cliBundle()
    const home = path.join(root, 'home')
    const cc = path.join(root, 'cc')
    // No vault: `ls` fails after the agent was started.
    const r = run(launcherOf(bundle), ['ls'], {
      HOME: root, LOAD_SECRETS_HOME: home, LOAD_SECRETS_HELPER: 'none', NODE_COMPILE_CACHE: cc, ...USER_NODE,
    })
    expect(r.stderr).toContain('no vault')
    const pid = Number(fs.readFileSync(path.join(home, 'agent.pid'), 'utf8'))
    expect(pid).toBeGreaterThan(1)
    agents.push(pid)
    // ps -E: the command line, then the process's initial environment (KERN_PROCARGS2).
    const ps = spawnSync('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout
    expect(ps).toContain(`LOAD_SECRETS_HOME=${home}`)
    expect(ps).not.toMatch(/(^|\s)(NODE_|LOAD_SECRETS_CHILD_)\w*=/)
    process.kill(pid, 'SIGTERM')
    expect(filesIn(cc)).toEqual([])
  }, T)
})
