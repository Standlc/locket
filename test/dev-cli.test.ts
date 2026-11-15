// Exercise the real dev CLI against two isolated vaults, never the owner's regular or dev data.
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Vault } from '../src/vault/index.js'
import { SCRYPT_TEST } from '../src/crypto/index.js'
import { startAgent, type AgentHandle } from '../src/agent/server.js'
import { FakePeerProvider } from './fixtures/fake-peer.js'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
let checkout: string
let devHome: string
let regularHome: string
const agents: AgentHandle[] = []

beforeAll(async () => {
  checkout = await fs.realpath(await fs.mkdtemp('/tmp/ls-devcli-'))
  devHome = path.join(checkout, '.tmp-dist/window-dev')
  regularHome = path.join(checkout, 'Library/Application Support/load-secrets')
  await fs.mkdir(path.join(checkout, 'scripts'))
  for (const file of ['dev-cli.mjs', 'dev-paths.mjs']) {
    await fs.copyFile(path.join(root, 'scripts', file), path.join(checkout, 'scripts', file))
  }
  for (const dir of ['node_modules', 'src']) await fs.symlink(path.join(root, dir), path.join(checkout, dir))
  for (const [home, name] of [[devHome, 'dev-only'], [regularHome, 'regular-only']] as const) {
    await fs.mkdir(home, { recursive: true, mode: 0o700 })
    const { vault, key } = await Vault.create(Buffer.from('test passphrase'), { scrypt: SCRYPT_TEST, now: Date.now })
    try {
      vault.addProject(name, [{ kind: 'repo', identity: `dir:${home}/project/.git` }])
      await vault.save(path.join(home, 'vault.json'), path.join(home, 'backups'))
    } finally { vault.lock(); key.fill(0) }
    agents.push(await startAgent({ home, helper: null, peerIdentity: new FakePeerProvider() as never, exitWatcher: null }))
  }
})

afterAll(async () => {
  for (const agent of agents) await agent.close()
  if (checkout) await fs.rm(checkout, { recursive: true, force: true })
})

function cli(override: string | undefined, args = ['project', 'ls']) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: checkout, LOAD_SECRETS_HELPER: 'none' }
  delete env.LOAD_SECRETS_HOME
  if (override !== undefined) env.LOAD_SECRETS_HOME = override
  // Run from outside the checkout: the dev home is relative to the launcher, not the caller's cwd.
  return exec(process.execPath, [path.join(checkout, 'scripts/dev-cli.mjs'), ...args], { cwd: '/tmp', env, timeout: 10000 })
}

describe('dev CLI vault selection', () => {
  it.each([undefined, ''])('uses the dev vault when LOAD_SECRETS_HOME is %s', async override => {
    const result = await cli(override)
    expect(result.stdout).toContain('dev-only')
    expect(result.stdout).not.toContain('regular-only')
    expect(result.stderr).toContain(`CLI vault: ${devHome}`)
  })

  it('honours an explicit home and shows the selected path', async () => {
    const result = await cli(regularHome)
    expect(result.stdout).toContain('regular-only')
    expect(result.stdout).not.toContain('dev-only')
    expect(result.stderr).toContain(`CLI vault: ${regularHome}`)
  })

  it('preserves CLI error exit codes', async () => {
    await expect(cli(undefined, ['--unknown-option'])).rejects.toMatchObject({ code: 2 })
  })
})
