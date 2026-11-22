/**
 * The command line the app accepts (docs/electron-app.md §5.2, §7.2, §7.3 main.ts). Pure: main.ts runs it on
 * process.argv.slice(1) before anything else and exits 64 on a refusal, logging the flag name only (never a value).
 *
 * - release: `--home ABS` and a `-psn_` serial (digits and underscores), each at most once, in any order; nothing else,
 *   so every Chromium and Node switch (`--remote-debugging-port`, `--inspect`, `--js-flags`, …) is refused. Without
 *   --home, the default home. The helper's release argv rule (WindowTrust.swift) is the same.
 * - dev: exactly `<build> --home ABS [--dev-url URL]` (the helper's dev form): <build> equals app.getAppPath(), URL
 *   passes parseDevUrl, and the home is not the default one (§8.2 refuses it with --dev-url; this refuses it always).
 * - test: `<build>`, then `--home ABS` and `--offscreen` (both required) and `--dev-url URL`, each once, in any order.
 *   Refused for the default home (0.4: test modes would answer native sheets with canned input). Playwright's
 *   _electron.launch starts Electron with `-r <playwright-core>/lib/server/electron/loader.js --inspect=0
 *   --remote-debugging-port=0` before the app path; its loader removes exactly those from process.argv before the
 *   app's main module runs, so they are accepted only in that form and position, and only in test builds.
 */
import { parseDevUrl } from '../contracts.js'

export interface AppArgs {
  /** --home as given (absolute), or null for the default home. */
  home: string | null
  devUrl: { url: string; origin: string } | null
  /** Test builds only: hidden windows, activation policy 'prohibited', no dialogs. */
  offscreen: boolean
}

export type ArgsResult = { ok: true; args: AppArgs } | { ok: false; flag: string; reason: string }

export interface ArgsContext {
  /** app.getAppPath(): the build directory a dev or test build was started with. */
  appPath: string
  /** True when `home` (as given) is the default home (home.ts isDefaultHome). */
  isDefaultHome(home: string): boolean
}

const PLAYWRIGHT_LOADER = '/playwright-core/lib/server/electron/loader.js'

/** LaunchServices' legacy process serial number. */
export function isSerial(arg: string): boolean {
  return /^-psn_[0-9_]+$/.test(arg)
}

/** What a refusal logs: the switch name without its value, or `<positional>`. */
export function flagName(arg: string | undefined): string {
  if (arg === undefined) return '<missing>'
  if (arg.startsWith('-psn_')) return '-psn_'
  if (!arg.startsWith('-')) return '<positional>'
  const eq = arg.indexOf('=')
  const name = eq > 0 ? arg.slice(0, eq) : arg
  return /^-{1,2}[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : '<unprintable>'
}

function refuse(arg: string | undefined, reason: string): ArgsResult {
  return { ok: false, flag: flagName(arg), reason }
}

function absolute(v: string | undefined): v is string {
  return v !== undefined && v.startsWith('/')
}

export function parseReleaseArgs(argv: readonly string[]): ArgsResult {
  let home: string | null = null
  let serial = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--home' && home === null) {
      const v = argv[i + 1]
      if (!absolute(v)) return refuse(a, '--home needs an absolute path')
      home = v
      i++
    } else if (a !== undefined && isSerial(a) && !serial) {
      serial = true
    } else {
      return refuse(a, 'this switch is not accepted')
    }
  }
  return { ok: true, args: { home, devUrl: null, offscreen: false } }
}

export function parseDevArgs(argv: readonly string[], ctx: ArgsContext): ArgsResult {
  if (argv[0] !== ctx.appPath) return refuse(argv[0], 'the first argument must be this build directory')
  if (argv[1] !== '--home') return refuse(argv[1], 'expected --home')
  const home = argv[2]
  if (!absolute(home)) return refuse('--home', '--home needs an absolute path')
  let devUrl: AppArgs['devUrl'] = null
  if (argv.length === 5 && argv[3] === '--dev-url') {
    devUrl = parseDevUrl(argv[4] ?? '')
    if (devUrl === null) return refuse('--dev-url', '--dev-url must be http://127.0.0.1:<port>/dev.html')
  } else if (argv.length !== 3) {
    return refuse(argv[3], 'this switch is not accepted')
  }
  if (ctx.isDefaultHome(home)) return refuse('--home', 'development builds need a separate --home; the default vault is refused')
  return { ok: true, args: { home, devUrl, offscreen: false } }
}

/** True when argv starts with exactly Playwright's launcher prefix. */
function playwrightPrefix(argv: readonly string[]): boolean {
  const loader = argv[1]
  return argv[0] === '-r' && loader !== undefined && loader.startsWith('/') && loader.endsWith(PLAYWRIGHT_LOADER)
    && argv[2] === '--inspect=0' && argv[3] === '--remote-debugging-port=0'
}

export function parseTestArgs(argv: readonly string[], ctx: ArgsContext): ArgsResult {
  const rest = playwrightPrefix(argv) ? argv.slice(4) : argv
  if (rest[0] !== ctx.appPath) return refuse(rest[0], 'the first argument must be this build directory')
  let home: string | null = null
  let devUrl: AppArgs['devUrl'] = null
  let offscreen = false
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--home' && home === null) {
      const v = rest[i + 1]
      if (!absolute(v)) return refuse(a, '--home needs an absolute path')
      home = v
      i++
    } else if (a === '--offscreen' && !offscreen) {
      offscreen = true
    } else if (a === '--dev-url' && devUrl === null) {
      devUrl = parseDevUrl(rest[i + 1] ?? '')
      if (devUrl === null) return refuse(a, '--dev-url must be http://127.0.0.1:<port>/dev.html')
      i++
    } else {
      return refuse(a, 'this switch is not accepted')
    }
  }
  if (home === null) return refuse('--home', 'test builds need --home')
  if (!offscreen) return refuse('--offscreen', 'test builds run only with --offscreen')
  if (ctx.isDefaultHome(home)) return refuse('--home', 'test modes are refused for the default home')
  return { ok: true, args: { home, devUrl, offscreen } }
}
