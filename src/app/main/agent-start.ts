/**
 * Which agent the app may start when agent.sock does not answer (docs/electron-app.md §4, §7.3 agent.ts, §8.2;
 * 0.4 AgentStart.swift). Everything is derived from the real path of the running executable, never from input.
 *
 * Rules enforced here:
 * - Release builds: only the signed helper in the running app bundle can start the agent, via its fixed launch-agent command.
 * - Development and test builds: only the `agentCommand` saved in window.json, and only when it is exactly 0.4's dev
 *   form for the repository holding this executable (`<repo>/.tmp-dist/electron-dev/Locket Dev.app/Contents/
 *   MacOS/Electron`, or `<repo>/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron` as Playwright runs
 *   it): `NODE <repo>/dist/agent/main.js`, or `NODE --import <repo>/node_modules/tsx/dist/loader.mjs
 *   <repo>/src/agent/main.ts` (the loader as a path or a file: URL). NODE is an absolute executable regular file whose
 *   real name is `node` or `nodejs`. Paths are compared by realpath; the argv run carries the verified real paths.
 * - The environment is helperEnv() (PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, LC_*) plus LOCKET_HOME,
 *   LOCKET_AGENT_ORIGIN=gui and, only when it is `none`, LOCKET_HELPER: never NODE_OPTIONS, a DYLD_
 *   variable or anything else of the app's environment.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEV_APP_DIR, DEV_APP_EXECUTABLE, DEV_APP_NAME, bundleOfMainExecutable, layout, nativePartsDisabled } from '../../bundle.js'
import { signedHelper, type CodesignVerify } from '../../native/signed-helper.js'
import { helperEnv } from '../../run/spawn.js'
import type { BuildKind } from '../contracts.js'

export type Decision = { kind: 'run'; argv: string[] } | { kind: 'refuse'; why: string }

export interface DevEntries {
  js: string[]
  ts: string
  loader: string
}

export function realPath(p: string): string | null {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** The two executables a non-release build runs as, below `<repo>`. */
const DEV_EXECUTABLES: readonly string[][] = [
  [...DEV_APP_DIR.split(path.sep), DEV_APP_NAME, 'Contents', 'MacOS', DEV_APP_EXECUTABLE],
  ['node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'],
]

/** `<repo>` when `realExecutable` is one of the development executables of a repository, else null. */
export function devRepoOf(realExecutable: string): string | null {
  if (!path.isAbsolute(realExecutable)) return null
  const parts = path.normalize(realExecutable).split(path.sep)
  for (const rel of DEV_EXECUTABLES) {
    if (parts.length <= rel.length + 1) continue
    const tail = parts.slice(parts.length - rel.length)
    if (tail.every((p, i) => p === rel[i])) return parts.slice(0, parts.length - rel.length).join(path.sep) || null
  }
  return null
}

export function devEntries(repo: string): DevEntries {
  return {
    js: [path.join(repo, 'dist', 'agent', 'main.js')],
    ts: path.join(repo, 'src', 'agent', 'main.ts'),
    loader: path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  }
}

/** `arg` is absolute and has the realpath of one of `candidates`: that realpath, else null. */
function sameFile(arg: string, candidates: readonly string[]): string | null {
  if (!arg.startsWith('/')) return null
  const real = realPath(arg)
  if (real === null) return null
  return candidates.some(c => realPath(c) === real) ? real : null
}

/** `--import`'s argument as a path: absolute, or a `file:` URL (as `pathToFileURL(…).href` writes it). */
export function loaderPath(s: string): string | null {
  if (s.startsWith('file:')) {
    let u: URL
    try {
      u = new URL(s)
    } catch {
      return null
    }
    // The URL parser already turns a `localhost` host into the empty one.
    if (u.protocol !== 'file:' || u.hostname !== '') return null
    let p: string
    try {
      p = fileURLToPath(u)
    } catch {
      return null
    }
    return p.startsWith('/') ? p : null
  }
  return s.startsWith('/') ? s : null
}

/** AgentStart.decide: the argv for a saved command, or why it is refused. */
export function decideDev(command: readonly string[], entries: DevEntries | null): Decision {
  if (command.length === 0) return { kind: 'refuse', why: 'no agent command saved (run locket window once from a terminal)' }
  if (entries === null) return { kind: 'refuse', why: 'this window is not inside a Locket installation' }
  const node = command[0] as string
  if (!node.startsWith('/') || !isExecutableFile(node)) return { kind: 'refuse', why: 'the saved node is not an executable file' }
  // node's execPath, as the CLI saves it (process.execPath): never another interpreter given the entry.
  const base = path.basename(realPath(node) ?? node)
  if (base !== 'node' && base !== 'nodejs') return { kind: 'refuse', why: 'the saved command does not start node' }
  if (command.length === 2) {
    const entry = sameFile(command[1] as string, entries.js)
    if (entry === null) return { kind: 'refuse', why: 'the saved command does not run the agent of this installation' }
    return { kind: 'run', argv: [node, entry] }
  }
  if (command.length === 4 && command[1] === '--import') {
    const lp = loaderPath(command[2] as string)
    const realLoader = lp === null ? null : sameFile(lp, [entries.loader])
    if (realLoader === null) return { kind: 'refuse', why: 'the saved command imports a loader other than this repository\'s tsx' }
    const realTs = sameFile(command[3] as string, [entries.ts])
    if (realTs === null) return { kind: 'refuse', why: 'the saved command does not run the agent of this installation' }
    return { kind: 'run', argv: [node, '--import', realLoader, realTs] }
  }
  return { kind: 'refuse', why: 'the saved command is not `node <agent entry>`' }
}

/** Release builds: the bundle's own Node and agent entry. */
export function decideRelease(realExecutable: string | null,
  team = typeof __LOCKET_SIGNING_TEAM__ === 'string' ? __LOCKET_SIGNING_TEAM__ : null,
  verify?: CodesignVerify): Decision {
  const bundle = realExecutable === null ? null : bundleOfMainExecutable(realExecutable)
  if (bundle === null) return { kind: 'refuse', why: 'this app is not inside a Locket bundle' }
  const l = layout(bundle)
  if (!isExecutableFile(l.node) || !isRegularFile(l.agentEntry)) return { kind: 'refuse', why: 'the bundle has no agent to start' }
  const helper = signedHelper(bundle, team, verify)
  if (helper === null) return { kind: 'refuse', why: 'the bundled agent launcher could not be verified' }
  return { kind: 'run', argv: [helper, 'launch-agent'] }
}

/** What this build may start, from the executable's real path and (non-release builds only) the saved command. */
export function decide(build: BuildKind, execPath: string, savedCommand: readonly string[] | undefined): Decision {
  const real = realPath(execPath)
  if (build === 'release') return decideRelease(real)
  const repo = real === null ? null : devRepoOf(real)
  return decideDev(savedCommand ?? [], repo === null ? null : devEntries(repo))
}

/** helperEnv() of src/run/spawn.ts, plus the agent's variables (AgentStart.environment). */
export function agentEnvironment(home: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const extra: Record<string, string> = { LOCKET_HOME: home, LOCKET_AGENT_ORIGIN: 'gui' }
  if (nativePartsDisabled(env)) extra['LOCKET_HELPER'] = 'none'
  return helperEnv(extra)
}
