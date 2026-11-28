/**
 * src/agent/audit.ts: v2 entries (project, client, chain, agent, verified, token_id), 0.3 lines still readable, the
 * project filter, and the non-leak rules: only AuditEntry's fields are written and no token string ever is.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { appendAudit, auditLine, readAudit, redactTokens } from '../src/agent/audit.js'
import { TokenStore } from '../src/agent/tokens.js'
import { SecretsError, TOKEN_PREFIX } from '../src/types.js'
import type { AuditEntry } from '../src/types.js'

let home: string
let auditPath: string

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  auditPath = path.join(home, 'audit.jsonl')
})

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

function entry(over: Partial<AuditEntry> = {}): AuditEntry {
  return {
    ts: '2026-11-08T12:00:00.000Z',
    op: 'run',
    pid: 4242,
    client: 'cli',
    project: 'api',
    env: 'staging',
    cwd: '/work/api',
    repo: 'github.com/acme/api',
    command: ['npm', 'test'],
    names: ['PSQL_URL'],
    outcome: 'token',
    token_id: '3f8a2c1e-0000-4000-8000-000000000000',
    agent: 'claude (4242)',
    chain: 'locket ← zsh ← claude (4242) ← zsh ← iTerm2',
    verified: true,
    ...over,
  }
}

/** A 0.3.0 line: no project, client, chain, agent, verified, token_id. */
const V1_LINE = JSON.stringify({ ts: '2026-01-01T12:00:00.000Z', op: 'get', pid: 99, env: 'dev', cwd: '/w', repo: null, command: [], names: ['X'], outcome: 'prompt', detail: 'reveal' })

describe('appendAudit / readAudit', () => {
  it('reads back what was appended, newest last, byte-exact fields', async () => {
    const a = entry()
    const b = entry({ ts: '2026-11-08T12:00:01.000Z', op: 'set', outcome: 'grant', grant_id: 'g-1', token_id: undefined, agent: undefined, names: ['STRIPE_KEY'] })
    const c = entry({ ts: '2026-11-08T12:00:02.000Z', op: 'lock', outcome: 'none', detail: 'screen_locked', project: null, env: null, repo: null, names: [], command: [] })
    for (const e of [a, b, c]) await appendAudit(auditPath, e)
    const all = await readAudit(auditPath)
    const clean = (e: AuditEntry) => JSON.parse(JSON.stringify(e)) as AuditEntry
    expect(all).toEqual([a, b, c].map(clean))
    const text = await fs.readFile(auditPath, 'utf8')
    expect(text.split('\n')).toHaveLength(4)
    expect(text.endsWith('\n')).toBe(true)
  })

  it('creates the file 0600 and the parent directory when missing', async () => {
    const nested = path.join(home, 'deeper', 'audit.jsonl')
    await appendAudit(nested, entry())
    expect((await fs.stat(nested)).mode & 0o777).toBe(0o600)
    expect(await readAudit(nested)).toHaveLength(1)
  })

  it('returns [] for a missing file; an unreadable log is SecretsError(io)', async () => {
    expect(await readAudit(auditPath)).toEqual([])
    await fs.mkdir(auditPath)
    await expect(readAudit(auditPath)).rejects.toMatchObject({ code: 'io' })
  })

  it('0.3 lines still read, with project null', async () => {
    await fs.writeFile(auditPath, V1_LINE + '\n')
    await appendAudit(auditPath, entry())
    const all = await readAudit(auditPath)
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({ op: 'get', project: null, env: 'dev', detail: 'reveal' })
    expect(all[0]).not.toHaveProperty('verified')
  })

  it('filters by env, repo, outcome and project (case-insensitively); n keeps the newest after filtering', async () => {
    const entries: AuditEntry[] = [
      entry({ ts: 't1', env: 'staging', outcome: 'prompt' }),
      entry({ ts: 't2', env: 'prod', outcome: 'prompt', project: 'acme/api' }),
      entry({ ts: 't3', env: 'staging', outcome: 'grant', grant_id: 'g' }),
      entry({ ts: 't4', env: 'staging', outcome: 'denied', repo: 'github.com/acme/other', project: 'other' }),
      entry({ ts: 't5', env: null, outcome: 'error', repo: null, project: null, detail: 'no_env' }),
    ]
    for (const e of entries) await appendAudit(auditPath, e)
    await fs.appendFile(auditPath, V1_LINE + '\n')
    const ts = async (o: Parameters<typeof readAudit>[1]) => (await readAudit(auditPath, o)).map(e => e.ts)
    expect(await ts({ env: 'staging' })).toEqual(['t1', 't3', 't4'])
    expect(await ts({ outcome: 'prompt' })).toEqual(['t1', 't2', '2026-01-01T12:00:00.000Z'])
    expect(await ts({ repo: 'github.com/acme/other' })).toEqual(['t4'])
    expect(await ts({ project: 'api' })).toEqual(['t1', 't3'])
    expect(await ts({ project: 'API' })).toEqual(['t1', 't3'])
    expect(await ts({ project: 'acme/api' })).toEqual(['t2'])
    expect(await ts({ project: 'nothing' })).toEqual([])
    expect(await ts({ n: 2 })).toEqual(['t5', '2026-01-01T12:00:00.000Z'])
    expect(await ts({ env: 'staging', n: 2 })).toEqual(['t3', 't4'])
    expect(await readAudit(auditPath, { n: 0 })).toEqual([])
  })

  it('skips a partial trailing line and damaged or foreign lines', async () => {
    await appendAudit(auditPath, entry({ ts: 't1' }))
    await fs.appendFile(auditPath, 'not json at all\n{"ts":"x"}\n\n')
    await fs.appendFile(auditPath, JSON.stringify({ ...entry({ ts: 'bad' }), verified: 'yes' }) + '\n')
    await fs.appendFile(auditPath, JSON.stringify({ ...entry({ ts: 'bad2' }), client: 'browser' }) + '\n')
    await appendAudit(auditPath, entry({ ts: 't2' }))
    const full = JSON.stringify(entry({ ts: 't3' }))
    await fs.appendFile(auditPath, full)
    expect((await readAudit(auditPath)).map(e => e.ts)).toEqual(['t1', 't2'])
    await fs.appendFile(auditPath, '\n')
    expect((await readAudit(auditPath)).map(e => e.ts)).toEqual(['t1', 't2', 't3'])
  })
})

describe('non-leak rules', () => {
  it('only AuditEntry fields are written: a value, a passphrase or a token attached by mistake is dropped', async () => {
    const leaky = { ...entry(), value: 'hunter2-value', passphrase: 'correct horse', token: 'locket_x', values: [{ value: 'aGk=' }] }
    await appendAudit(auditPath, leaky as unknown as AuditEntry)
    const text = await fs.readFile(auditPath, 'utf8')
    for (const s of ['hunter2', 'correct horse', 'aGk=', '"token":', '"value":', '"passphrase":']) expect(text).not.toContain(s)
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(Object.keys(entry()).sort())
  })

  it('no token string ever reaches the log, wherever it appears (command, detail, cwd, chain)', async () => {
    const { token } = new TokenStore().issue({
      projectId: 'p', env: 'staging', names: ['A'], entryIds: ['e'], requested: ['A'], label: null,
      root: { pid: 4242, uniqueid: 1, start: 1, name: 'claude', path: null }, agent: null, until: 'session', created_at: 1, expires_at: null,
    })
    await appendAudit(auditPath, entry({
      command: ['sh', '-c', `LOCKET_TOKEN=${token} locket run -- env`],
      detail: `presented ${token}`,
      cwd: `/tmp/${token}`,
      chain: `locket ← ${token}`,
      names: [token],
    }))
    const text = await fs.readFile(auditPath, 'utf8')
    expect(text).not.toContain(token)
    expect(text).not.toContain(token.slice(TOKEN_PREFIX.length))
    expect(text).toContain('LOCKET_TOKEN=locket_[redacted] locket run -- env')
    expect(redactTokens(`a ${token} b ${token}`)).toBe('a locket_[redacted] b locket_[redacted]')
    expect(redactTokens('locket_short stays')).toBe('locket_short stays')
  })

  it('a malformed entry is refused (internal) and nothing is written', async () => {
    expect(() => auditLine({ ...entry(), outcome: 'leaked' } as unknown as AuditEntry)).toThrowError(SecretsError)
    await expect(appendAudit(auditPath, { ...entry(), names: undefined } as unknown as AuditEntry)).rejects.toMatchObject({ code: 'internal' })
    await expect(fs.stat(auditPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
