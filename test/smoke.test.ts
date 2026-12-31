/**
 * Smoke checks of the v2 build: versions (with the version gates of native/helper/build.sh and native/window/build.sh,
 * README.md's list of the files they read, and the pins in packages/README.md), the TUI gone for good, and the command
 * surface of ARCHITECTURE §16 exactly (the trimmed surface: no notes flags, no --all-envs, no --delete-entries, no
 * --json, no grant alias).
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Command } from 'commander'
import { createProgram } from '../src/cli/main.js'
import type { CliDeps } from '../src/cli/main.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import { EXIT, VAULT_FORMAT } from '../src/types.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function filesUnder(dir: string): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...filesUnder(p))
    else if (/\.(ts|tsx|mts|mjs)$/.test(e.name)) out.push(p)
  }
  return out
}

function surface(cmd: Command, prefix = ''): string[] {
  const out: string[] = []
  for (const c of cmd.commands) {
    const name = `${prefix}${c.name()}`
    const opts = c.options.map(o => o.long ?? o.short ?? '').filter(o => o !== '--help').sort()
    out.push(`${name}${opts.length > 0 ? ' ' + opts.join(' ') : ''}`)
    out.push(...surface(c, `${name} `))
  }
  return out
}

/** The files the version gate of native/<dir>/build.sh reads, relative to the repository root. */
const GATE_FILES = {
  helper: ['package.json', 'native/helper/Info.plist', 'native/helper/Sources/Protocol.swift'],
  window: ['package.json', 'native/window/Info.plist', 'native/window/Sources/Options.swift', 'packages/darwin-arm64/package.json', 'packages/darwin-x64/package.json'],
}

/** Runs the version gate of native/<dir>/build.sh as written (no compile) against the repository at `root`. */
function versionGate(dir: keyof typeof GATE_FILES, root: string): { status: number | null; stderr: string } {
  const script = fs.readFileSync(path.join(ROOT, 'native', dir, 'build.sh'), 'utf8')
  const start = script.indexOf('# One version everywhere')
  const end = script.indexOf('\nfi\n', start)
  expect(start, 'the gate in build.sh').toBeGreaterThan(0)
  expect(end, 'the end of the gate in build.sh').toBeGreaterThan(start)
  const gate = `set -euo pipefail\n${script.slice(start, end + '\nfi\n'.length)}`
  const r = spawnSync('/bin/bash', ['-c', gate], { env: { PATH: '/usr/bin:/bin', HERE: path.join(root, 'native', dir), ROOT: root }, encoding: 'utf8' })
  return { status: r.status, stderr: r.stderr }
}

/** Copies only the files the version gate of native/<dir>/build.sh reads into a new temporary directory. */
function gateCopy(dir: keyof typeof GATE_FILES): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `locket-${dir}-gate-`))
  for (const f of GATE_FILES[dir]) {
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true })
    fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f))
  }
  return tmp
}

/** Sets the version in the package.json at `file`. */
function setPackageVersion(file: string, version: string): void {
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')) as object, version }))
}

describe('smoke', () => {
  it('versions: package 0.5.1, protocol 2, vault format 2', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string; dependencies: Record<string, string>; devDependencies: Record<string, string> }
    expect(pkg.version).toBe('0.5.1')
    expect(PROTOCOL_VERSION).toBe(2)
    expect(VAULT_FORMAT).toBe(2)
    expect(EXIT.token_invalid).toBe(7)
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain('ink')
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain('ink-testing-library')
  })

  it('native/helper/build.sh accepts the versions: the Swift helper and its Info.plist match package.json', () => {
    expect(versionGate('helper', ROOT)).toEqual({ status: 0, stderr: '' })
    // The same gate passes on a copy of only the files it reads, and refuses it once package.json differs.
    const tmp = gateCopy('helper')
    try {
      expect(versionGate('helper', tmp)).toEqual({ status: 0, stderr: '' })
      setPackageVersion(path.join(tmp, 'package.json'), '0.0.1')
      const refused = versionGate('helper', tmp)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('version mismatch')
      expect(refused.stderr).toContain('package.json=0.0.1')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('native/window/build.sh accepts the versions: the Swift window, its Info.plist and both npm packages match package.json', () => {
    expect(versionGate('window', ROOT)).toEqual({ status: 0, stderr: '' })
    // The same gate passes on a copy of only the files it reads, and refuses it once one npm package kept an older version.
    const tmp = gateCopy('window')
    try {
      expect(versionGate('window', tmp)).toEqual({ status: 0, stderr: '' })
      setPackageVersion(path.join(tmp, 'packages', 'darwin-x64', 'package.json'), '0.0.1')
      const refused = versionGate('window', tmp)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('version mismatch')
      expect(refused.stderr).toContain('packages/darwin-x64=0.0.1')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("README.md's 'Publishing an update' names every file the version gates read, and packages/README.md pins package.json's version", () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const start = readme.indexOf('\n## Publishing an update\n')
    const end = readme.indexOf('\n## ', start + 1)
    expect(start, 'the Publishing an update section').toBeGreaterThan(0)
    expect(end, 'the end of the Publishing an update section').toBeGreaterThan(start)
    const section = readme.slice(start, end)
    for (const f of new Set([...GATE_FILES.helper, ...GATE_FILES.window])) expect(section, f).toContain(`\`${f}\``)
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }
    const guide = fs.readFileSync(path.join(ROOT, 'packages', 'README.md'), 'utf8')
    expect(guide).toContain(`"optionalDependencies": { "@locket/darwin-arm64": "${version}", "@locket/darwin-x64": "${version}" }`)
  })

  it('the lockfile, the README download link, the cask and the helper guide carry the version of package.json', () => {
    const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), 'utf8')
    const { version } = JSON.parse(read('package.json')) as { version: string }
    const lock = JSON.parse(read('package-lock.json')) as { version: string; packages: Record<string, { version?: string }> }
    expect([lock.version, lock.packages['']?.version]).toEqual([version, version])
    const readme = read('README.md')
    expect(readme).toContain(`Locket ${version} is available for `)
    expect(readme).toContain(`https://github.com/Standlc/locket/releases/download/v${version}/Locket-${version}-arm64.dmg`)
    expect(read('packaging/homebrew/locket.rb')).toContain(`\n  version "${version}"\n`)
    // Every x.y.z in these files is Locket's own version (not part of an address such as 127.0.0.1).
    for (const f of ['native/helper/README.md', 'native/helper/test.sh', 'packages/README.md']) {
      expect([...new Set(read(f).match(/(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)/g))], f).toEqual([version])
    }
  })

  it('the TUI is gone: no src/tui, no test/tui, nothing imports it or Ink', () => {
    expect(fs.existsSync(path.join(ROOT, 'src', 'tui'))).toBe(false)
    expect(fs.existsSync(path.join(ROOT, 'test', 'tui'))).toBe(false)
    const offenders = filesUnder(path.join(ROOT, 'src')).filter(f => /from '(\.\.?\/)*(\.\.\/)*tui|from 'ink'|import\('ink'\)/.test(fs.readFileSync(f, 'utf8')))
    expect(offenders).toEqual([])
  })

  it('the command surface is exactly ARCHITECTURE §16', () => {
    const program = createProgram({ tail: null } as unknown as CliDeps)
    expect(surface(program)).toEqual([
      'window',
      'setup',
      'enroll-touch-id --remove',
      'passphrase',
      'add --env --project',
      'edit --env --project',
      'rm --env --project --yes',
      'mv --env --project',
      'cp --from --project --replace --to --to-project',
      'ls --all --env --project',
      'get --copy --env --project --reveal',
      'import --dry-run --env --project',
      'export --env --i-know --project',
      'run --env --no-mask --only --project --quiet --strict',
      'request --as --env --for --only --project',
      'project',
      'project ls',
      'project add',
      'project rename',
      'project rm --yes',
      'env',
      'env ls --project',
      'env add --inject-as --no-inject-as --project',
      'env rename --project',
      'env rm --project --yes',
      'env default --project',
      'grants',
      'grants ls',
      'grants revoke --all',
      'lock',
      'log --env --lines --project',
      'agent',
      'agent status',
      'agent stop',
      'settings --agent-markers --agents --clipboard-seconds --idle-minutes --lock-on-sleep',
      'doctor',
      'skill',
      'skill install',
    ])
  })
})
