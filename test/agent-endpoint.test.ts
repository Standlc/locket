import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultVaultHome, pathsFor } from '../src/paths.js'
import { AgentClient } from '../src/agent/client.js'
import { AGENT_TRUST_FAILURE, releaseAgentAuthenticator, stopAgentHint, type AgentAuthenticator } from '../src/native/agent-auth.js'
import { signedHelper } from '../src/native/signed-helper.js'
import { AGENT_PREFACE, PROTOCOL_VERSION } from '../src/protocol.js'
import { createAgentLink } from '../src/app/main/agent.js'
import { FakeLog, FakeState } from './app/fixtures/bridge-fakes.js'

vi.mock('../src/native/signed-helper.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/native/signed-helper.js')>(),
  signedHelper: vi.fn(),
}))

let home: string
let server: net.Server
let connections: net.Socket[]
let received: string[]
let preface: string | null
let verifier: string

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp('/tmp/la'))
  verifier = path.join(home, 'verify')
  vi.mocked(signedHelper).mockReturnValue(verifier)
  connections = []
  received = []
  preface = String.fromCharCode(AGENT_PREFACE)
  server = net.createServer(conn => {
    connections.push(conn)
    conn.on('error', () => undefined)
    conn.on('data', data => {
      received.push(data.toString('utf8'))
      conn.end('{"type":"ok"}\n')
    })
    if (preface !== null) conn.write(preface)
  })
  await listen()
})

function listen(): Promise<void> {
  return new Promise<void>((resolve, reject) => server.once('error', reject).listen(pathsFor(home).socket, resolve))
}

afterEach(async () => {
  for (const conn of connections) conn.destroy()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await fs.rm(home, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function app(authenticate = releaseAgentAuthenticator('/Locket.app', '0123456789', home), execPath = '/test') {
  return createAgentLink({
    paths: pathsFor(home), build: 'test', log: new FakeLog(), state: new FakeState(), execPath, authenticate,
  })
}

async function helper(answer: string): Promise<void> {
  const script = `#!${process.execPath}
const fs = require('node:fs')
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
if (process.argv[2] !== 'verify-agent' || !fs.fstatSync(3).isSocket() || request.home !== ${JSON.stringify(home)}) process.exit(1)
process.stdout.write(${JSON.stringify(answer)} + '\\n')
`
  await fs.writeFile(verifier, script, { mode: 0o700 })
}

it('authenticates the CLI probe and every request on its own connected descriptor', async () => {
  await helper('{"type":"ok"}')
  const client = await AgentClient.connect({ home, autoStart: false,
    authenticate: releaseAgentAuthenticator('/Locket.app', '0123456789', home) })
  expect(await client.request({ type: 'status', v: PROTOCOL_VERSION })).toEqual({ type: 'ok' })
  await helper('{"type":"error"}')
  await expect(client.request({ type: 'status', v: PROTOCOL_VERSION })).rejects.toThrow('authenticate')
  expect(received).toHaveLength(1)
  expect(connections).toHaveLength(3)
})

it('only sends an Electron request after verification, and rechecks before shutdown', async () => {
  await helper('{"type":"ok"}')
  const link = app()
  expect(await link.send({ type: 'test', value: 'synthetic' })).toMatchObject({ ok: true })
  expect(received).toHaveLength(1)
  await helper('{"type":"error"}')
  expect(await link.stopForUpdate(1_000)).toBe(false)
  expect(received).toHaveLength(1)
})

it.each(['X', ' ok', null])('refuses incorrect or missing preface %s within the request deadline', async value => {
  preface = value
  const link = app()
  expect(await link.send({ type: 'test', value: 'synthetic' }, 100)).toMatchObject({ ok: false })
  expect(received).toEqual([])
})

it.each([null, 'X'])('an agent from another version (preface %s) is unauthenticated, not absent, and gets only the shutdown', async value => {
  preface = value
  const authenticate = releaseAgentAuthenticator('/Locket.app', '0123456789', home)
  const quick: AgentAuthenticator = (socket, timeoutMs) => authenticate(socket, Math.min(timeoutMs, 100))
  expect(await AgentClient.presence({ home, authenticate: quick })).toBe('unauthenticated')
  await expect(AgentClient.connect({ home, authenticate: quick, startAgent: () => { throw new Error('started a second agent') } })).rejects.toMatchObject({
    code: 'agent_unavailable', message: AGENT_TRUST_FAILURE, hints: [`LOCKET_HOME=${home} locket agent stop`, 'locket doctor'],
  })
  expect(await app(quick).send({ type: 'test', value: 'synthetic' }, 5_000)).toEqual({ ok: false, failure: {
    code: 'agent_unavailable', message: AGENT_TRUST_FAILURE, hints: [`LOCKET_HOME=${home} locket agent stop`],
  } })
  // An agent that took the socket while this client was starting its own gets the same answer.
  let starts = 0
  await new Promise<void>(resolve => server.close(() => resolve()))
  await expect(AgentClient.connect({ home, authenticate: quick, startAgent: () => { starts++; return listen() } })).rejects.toMatchObject({
    code: 'agent_unavailable', message: AGENT_TRUST_FAILURE, hints: [`LOCKET_HOME=${home} locket agent stop`, 'locket doctor'],
  })
  expect(starts).toBe(1)
  expect(received).toEqual([])
  await AgentClient.stopUnauthenticated(home).catch(() => undefined)
  expect(received).toEqual([JSON.stringify({ type: 'shutdown', v: PROTOCOL_VERSION }) + '\n'])
})

it('the app names its own copy of the command, and always the vault', async () => {
  const refuse: AgentAuthenticator = async () => { throw new Error('no') }
  const r = await app(refuse, '/Applications/My Apps/Locket.app/Contents/MacOS/Locket').send({ type: 'test' })
  expect(r).toMatchObject({ ok: false, failure: { hints: [`LOCKET_HOME=${home} '/Applications/My Apps/Locket.app/Contents/Resources/bin/locket' agent stop`] } })
  expect(stopAgentHint(defaultVaultHome('/Users/ana'), '/Applications/Locket.app/Contents/Resources/bin/locket'))
    .toBe("LOCKET_HOME='/Users/ana/Library/Application Support/locket' /Applications/Locket.app/Contents/Resources/bin/locket agent stop")
})

it('with nothing listening an authenticating client still reports no agent', async () => {
  const empty = path.join(home, 'empty')
  await fs.mkdir(empty)
  expect(await AgentClient.presence({ home: empty, authenticate: releaseAgentAuthenticator('/Locket.app', '0123456789', empty) })).toBe('none')
})

it('stopAgentHint names LOCKET_HOME only for a separate vault, quoted for the shell', () => {
  expect(stopAgentHint(defaultVaultHome(os.homedir()))).toBe('locket agent stop')
  expect(stopAgentHint("/Volumes/My vault's home")).toBe("LOCKET_HOME='/Volumes/My vault'\\''s home' locket agent stop")
})

it('ignores helper opt-out in release builds and refuses a missing signing identity', async () => {
  vi.stubEnv('LOCKET_HELPER', 'none')
  const link = createAgentLink({ paths: pathsFor(home), build: 'release', execPath: '/not-installed',
    log: new FakeLog(), state: new FakeState(), authenticate: async () => {} })
  expect(await link.send({ type: 'test', value: 'synthetic' })).toMatchObject({ ok: false })
  expect(received).toEqual([])
})

it('a packaged CLI cannot fall back to a checkout verifier when its release identity is missing', async () => {
  vi.stubEnv('LOCKET_HELPER', 'none')
  vi.resetModules()
  vi.doMock('../src/native/signing.js', async importOriginal => ({
    ...await importOriginal<typeof import('../src/native/signing.js')>(), PACKAGED: true, SIGNING_TEAM: null,
  }))
  try {
    const { AgentClient: PackagedClient } = await import('../src/agent/client.js')
    await expect(PackagedClient.connect({ home, autoStart: false, authenticate: async () => {} })).rejects.toThrow('authenticate')
    expect(received).toEqual([])
  } finally {
    vi.doUnmock('../src/native/signing.js')
    vi.resetModules()
  }
})
