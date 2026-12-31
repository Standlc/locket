/**
 * Smoke checks of the v2 build: versions, the TUI gone for good, and the command surface of ARCHITECTURE §16 exactly
 * (the trimmed surface: no notes flags, no --all-envs, no --delete-entries, no --json, no grant alias).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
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

describe('smoke', () => {
  it('versions: package 0.5.0, protocol 2, vault format 2', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string; dependencies: Record<string, string>; devDependencies: Record<string, string> }
    expect(pkg.version).toBe('0.5.0')
    expect(PROTOCOL_VERSION).toBe(2)
    expect(VAULT_FORMAT).toBe(2)
    expect(EXIT.token_invalid).toBe(7)
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain('ink')
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain('ink-testing-library')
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
      'skill show',
      'skill install',
    ])
  })
})
