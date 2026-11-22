/**
 * validate.ts against Validate.swift, Bridge.swift's call parsing and the SelfTest checks (bridge.refuses,
 * bridge.response-filter, set_value.validates-text-before-write, edit.rejects-invalid-calls-before-writing,
 * import.validates-entire-batch-before-write, copy_name.rejects-invalid-names).
 */
import { describe, expect, it } from 'vitest'
import {
  Refusal, classify, copyName, editEntry, entryRef, hasDeepKey, importValues, pageError, parseSelection, projectDirectory,
  rememberedId, requestBody, sessionMetadata, setValue, validCommand, validId,
} from '../../src/app/main/validate.js'

const API = '11111111-1111-4111-8111-111111111111'

function refused(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    if (e instanceof Refusal) return e.message
    throw e
  }
  throw new Error('not refused')
}

describe('request bodies', () => {
  it('rebuilds the body: v, caller, auth, grant, value and unknown keys never pass', () => {
    const out = requestBody({
      type: 'status', v: 1, caller: { pid: 1, cwd: '/spoofed-by-page', client: 'cli' },
      auth: { passphrase: 'typed-into-the-page' }, grant: { type: 'until-lock' }, value: 'eA==', extra: 1,
    })
    expect(out).toEqual({ type: 'status' })
    expect(requestBody({ type: 'status', whoami: true })).toEqual({ type: 'status', whoami: true })
    expect(requestBody({ type: 'status', whoami: null })).toEqual({ type: 'status' })
  })

  it('refuses everything bridge.refuses refuses', () => {
    const bad: unknown[] = [
      { type: 'get', project: { id: API }, env: 'prod', name: 'PSQL_URL', purpose: 'reveal' },
      { type: 'export', project: { id: API }, env: 'prod' },
      { type: 'set', project: { id: API }, env: 'prod', name: 'X', value: 'eA==' },
      { type: 'setup', passphrase: 'typed-into-the-page' },
      { type: 'run', project: { id: API }, env: 'prod' },
      { type: 'token_request', env: 'prod', names: ['A'], duration: { type: 'session' } },
      { type: 'migrate', dryRun: false },
      { type: 'passphrase_change', current: 'a', next: 'b' },
      { type: 'protector_remove', kind: 'se', current: 'a' },
      { type: 'import', entries: [] },
      { type: 'settings_update', settings: { agent_executables: [] } },
      { type: 'shutdown' },
      { type: 'window_session' },
      { type: 'project_directory', project: { id: API } },
      { type: 'remove', project: { name: 'api' }, env: 'prod', name: 'X' },
      { type: 'remove', env: 'prod', name: 'X' },
      { type: 'remove', project: { id: API, name: 'api' }, env: 'prod', name: 'X' },
      { type: 'rename', project: { id: API }, from: 'A', to: 'B' },
      { type: 'env_add', create: { project: true }, name: 'x' },
      { type: 'env_add', project: { id: API }, create: { project: { name: 'x', scopes: [{ kind: 'repo', identity: 'g/a' }] } }, name: 'x' },
      { type: 'project_add', name: 'x' },
      { type: 'project_add', name: 'x', scopes: [{ kind: 'any' }] },
      { type: 'project_add', name: 'x', scopes: [{ kind: 'path', dir: '/tmp/project' }] },
      { type: 'project_add', name: 'x', scopes: [{ kind: 'glob', pattern: '/tmp/*' }] },
      { type: 'project_add', name: 'x', scopes: [{ kind: 'repo', identity: 'github.com/acme/one' }, { kind: 'repo', identity: 'github.com/acme/two' }] },
      { type: 'scope_add', project: { id: API }, rule: { kind: 'repo', identity: 'github.com/acme/other' } },
      { type: 'env_add', name: 'dev', create: { project: { name: 'x', scopes: [{ kind: 'path', dir: '/tmp/project' }] } } },
      { type: 'describe_dir', dir: 'relative/dir' },
      { type: 'describe_dir', dir: '/a\0b' },
      { type: 'update_entry', project: { id: API }, env: 'prod', name: 'N'.repeat(300) },
      { type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', toName: null },
      { type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', kind: 'file' },
      { type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', notes: 'n'.repeat(16 * 1024 + 1) },
      { type: 'project_remove', project: { id: API }, deleteEntries: 1 },
      { type: 'project_rename', project: { id: '../x' }, to: 'y' },
      { type: 'project_rename', project: { id: 'é' }, to: 'y' },
      { type: 'env_update', project: { id: API }, name: 'prod' },
      { type: 'env_default', project: { id: API } },
      { type: 'grant_revoke', id: 'a b' },
      { type: 'grant_revoke' },
      { type: 'status', whoami: 'yes' },
      { type: 'copy_value', project: { id: API }, name: 'A', from: 'prod', to: 'dev', toProject: { name: 'web' } },
      JSON.parse('{"__proto__": {"type": "list"}}'),
      Object.create({ type: 'list' }),
      {}, { type: 1 }, 'a string', null, 42, [],
    ]
    for (const b of bad) expect(() => requestBody(b), JSON.stringify(b)).toThrow(Refusal)
    expect(refused(() => requestBody({ type: 'get' }))).toBe('request type get is not available to the window')
  })

  it('keeps the fields each type allows, exactly', () => {
    expect(requestBody({ type: 'project_add', name: 'x', scopes: [{ kind: 'repo', identity: 'github.com/acme/x', extra: 1 }], grant: 1 }))
      .toEqual({ type: 'project_add', name: 'x', scopes: [{ kind: 'repo', identity: 'github.com/acme/x' }] })
    expect(requestBody({ type: 'env_add', name: 'dev', inject_as: null, create: { project: { name: 'x', scopes: [{ kind: 'repo', identity: 'g/x' }] } } }))
      .toEqual({ type: 'env_add', name: 'dev', create: { project: { name: 'x', scopes: [{ kind: 'repo', identity: 'g/x' }] } } })
    expect(requestBody({ type: 'env_update', project: { id: API }, name: 'prod', inject_as: null }))
      .toEqual({ type: 'env_update', project: { id: API }, name: 'prod', inject_as: null })
    expect(requestBody({ type: 'env_default', project: { id: API }, env: null })).toEqual({ type: 'env_default', project: { id: API }, env: null })
    expect(requestBody({ type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', notes: null, kind: 'value', value: 'eA==' }))
      .toEqual({ type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', notes: null, kind: 'value' })
    expect(requestBody({ type: 'grant_revoke', id: 'all' })).toEqual({ type: 'grant_revoke', id: 'all' })
    expect(requestBody({ type: 'copy_value', project: { id: API }, name: 'A', from: 'prod', to: 'dev', toProject: { id: API }, replace: false }))
      .toEqual({ type: 'copy_value', project: { id: API }, name: 'A', from: 'prod', to: 'dev', toProject: { id: API }, replace: false })
    expect(requestBody({ type: 'describe_dir', dir: '/tmp/x' })).toEqual({ type: 'describe_dir', dir: '/tmp/x' })
  })
})

describe('the other calls', () => {
  it('reveal/copy need projectId, env and name', () => {
    expect(entryRef({ projectId: API, env: 'prod', name: 'A' }, 'reveal')).toEqual({ projectId: API, env: 'prod', name: 'A' })
    for (const b of [{ projectId: '../x', env: 'prod', name: 'A' }, { projectId: API, env: 'prod', name: '' }, { projectId: API, env: '', name: 'A' }, { projectId: API, env: 'p\0', name: 'A' }]) {
      expect(refused(() => entryRef(b, 'reveal'))).toBe('reveal needs projectId, env and name')
    }
  })

  it('set_value: SetValueCall and set_value.validates-text-before-write', () => {
    const base = { project: { id: API }, env: 'prod', name: 'FOURTH', kind: 'value', replace: false }
    expect(setValue({ ...base, value: '  alpha\nbeta\t  ', notes: 'n', createEnv: true })).toEqual({
      projectId: API, create: null, env: 'prod', createEnv: true, name: 'FOURTH', kind: 'value', replace: false, notes: 'n', value: '  alpha\nbeta\t  ',
    })
    for (const value of ['', null, 42, 'é'.repeat(524_289)]) expect(() => setValue({ ...base, value })).toThrow(Refusal)
    const bad: unknown[] = [
      { ...base, kind: 'secret', value: 'x' },
      { ...base, project: { create: { name: 'x', scopes: [] } }, value: 'x' },
      { ...base, project: { create: { name: 'x', scopes: [{ kind: 'any' }] } }, value: 'x' },
      { ...base, project: { create: { name: 'x', scopes: [{ kind: 'repo', identity: 'a' }, { kind: 'repo', identity: 'b' }] } }, value: 'x' },
      { ...base, replace: 'no', value: 'x' },
      { ...base, project: { create: { name: 'x', scopes: [{ kind: 'repo', identity: 'a' }] } }, replace: true, value: 'x' },
      { ...base, project: { id: API, create: {} }, value: 'x' },
      { ...base, createEnv: 'yes', value: 'x' },
      { ...base, notes: 'a\0b', value: 'x' },
    ]
    for (const b of bad) expect(() => setValue(b as Record<string, unknown>), JSON.stringify(b).slice(0, 80)).toThrow(Refusal)
    expect(setValue({ ...base, project: { create: { name: 'x', scopes: [{ kind: 'repo', identity: 'g/x' }] } }, value: 'v' }).create)
      .toEqual({ name: 'x', scopes: [{ kind: 'repo', identity: 'g/x' }] })
  })

  it('edit_entry: edit.rejects-invalid-calls-before-writing', () => {
    const invalid: Record<string, unknown>[] = [
      { projectId: API, env: 'prod', name: 'STRIPE_KEY' },
      { projectId: API, env: 'prod', name: 'STRIPE_KEY', value: 42 },
      { projectId: API, env: 'prod', name: 'STRIPE_KEY', value: null },
      { projectId: API, env: 'prod', name: 'STRIPE_KEY', toEnv: '' },
      { projectId: '', env: 'prod', name: 'STRIPE_KEY', toName: 'RENAMED' },
      { projectId: API, env: 'prod', name: 'STRIPE_KEY', value: 'x'.repeat(1_048_577) },
    ]
    for (const b of invalid) expect(() => editEntry(b)).toThrow(Refusal)
    expect(editEntry({ call: 'edit_entry', documentId: 'd', projectId: API, env: 'prod', name: 'A', toName: 'B', value: 'v', auth: { passphrase: 'x' } })).toEqual({
      request: { type: 'update_entry', project: { id: API }, env: 'prod', name: 'A', toName: 'B' }, value: 'v',
    })
  })

  it('import_values: import.validates-entire-batch-before-write', () => {
    const invalid: unknown[] = [
      [], [{ name: 'SAME', value: 'a' }, { name: 'SAME', value: 'b' }], [{ name: 'INVALID-NAME', value: 'a' }],
      [{ name: '__LOAD_SECRETS_PRIVATE', value: 'a' }], [{ name: 'A', value: null }], [{ name: 'A', value: 'a\0b' }],
      [{ name: 'A', value: 'é'.repeat(524_289) }], Array.from({ length: 1001 }, (_, i) => ({ name: `A${i}`, value: '' })), ['A=b'], 'A=b',
    ]
    for (const entries of invalid) expect(() => importValues({ projectId: API, env: 'prod', entries })).toThrow(Refusal)
    for (const env of ['all', 'Prod', '', 'x'.repeat(33)]) expect(() => importValues({ projectId: API, env, entries: [{ name: 'A', value: '' }] })).toThrow(Refusal)
    expect(importValues({ projectId: API, env: 'prod', entries: [{ name: 'A', value: '  x\n ' }, { name: 'B', value: '' }] }))
      .toEqual({ projectId: API, env: 'prod', entries: [{ name: 'A', value: '  x\n ' }, { name: 'B', value: '' }] })
  })

  it('copy_name: copy_name.rejects-invalid-names', () => {
    for (const name of ['', 'NOT A NAME', 'API_KEY\n', 'API_KEY=value', 'A'.repeat(257), 42]) expect(() => copyName({ name })).toThrow(Refusal)
    expect(copyName({ name: 'PSQL_URL' })).toBe('PSQL_URL')
  })

  it('remember_selection, ids and commands', () => {
    expect(rememberedId({})).toBeNull()
    expect(rememberedId({ projectId: null })).toBeNull()
    expect(rememberedId({ projectId: API })).toBe(API)
    expect(() => rememberedId({ projectId: 'a b' })).toThrow(Refusal)
    expect(validId('a'.repeat(128))).not.toBeNull()
    expect(validId('a'.repeat(129))).toBeNull()
    expect(validId('١٢٣')).toBeNull()
    expect(validCommand(['/usr/bin/node', '/x/main.js'])).toEqual(['/usr/bin/node', '/x/main.js'])
    for (const c of [[], ['a', ''], Array(9).fill('a'), ['a'.repeat(4097)], ['a\0'], [1], 'node']) expect(validCommand(c)).toBeNull()
  })

  it('selections (0.4 Host.selection)', () => {
    expect(parseSelection({ kind: 'project', projectId: API, extra: 1 })).toEqual({ kind: 'project', projectId: API })
    expect(parseSelection({ kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } }))
      .toEqual({ kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } })
    expect(parseSelection({ kind: 'last' })).toEqual({ kind: 'last' })
    for (const s of [{ kind: 'project', projectId: '../x' }, { kind: 'create', name: '', scope: { kind: 'repo', identity: 'a' } }, { kind: 'create', name: 'x', scope: { kind: 'path' } }, { kind: 'other' }, null]) {
      expect(parseSelection(s)).toBeNull()
    }
  })
})

describe('the response filter', () => {
  it('passes the allowed types and drops values, tokens, passphrases and other types', () => {
    expect(classify({ type: 'status', version: 2 })).toEqual({ kind: 'page', response: { type: 'status', version: 2 } })
    expect(classify({ type: 'project', project: { entries: [{ name: 'A' }] } }).kind).toBe('page')
    for (const res of [
      { type: 'value', value: 'x' }, { type: 'run', values: [] }, { type: 'export', entries: [] }, { type: 'token', token: 'lst_x' },
      { type: 'project', project: { entries: [{ name: 'A', value: 'x' }] } }, { type: 'project', entries: [] },
      { type: 'grants', grants: [{ token: 'x' }] }, { type: 'list', projects: [], passphrase: 'x' }, { type: 'window_session' },
      { type: 'project_directory', directory: null }, { noType: true },
    ]) expect(classify(res).kind, JSON.stringify(res)).toBe('dropped')
    expect(classify({ type: 'needs_unlock', op: 'get' }).kind).toBe('needs_unlock')
  })

  it('treats nesting deeper than 40 as forbidden', () => {
    let deep: unknown = 'leaf'
    for (let i = 0; i < 45; i++) deep = { x: deep }
    expect(hasDeepKey(deep)).toBe(true)
    expect(classify({ type: 'ok', deep }).kind).toBe('dropped')
    let shallow: unknown = 'leaf'
    for (let i = 0; i < 30; i++) shallow = [shallow]
    expect(classify({ type: 'ok', shallow }).kind).toBe('page')
  })

  it('bounds errors: known codes, 2000 characters, 16 hints of 4096', () => {
    const e = pageError({ type: 'error', code: 'weird', message: 'm'.repeat(2500), hints: [...Array(20).fill('h'), 'x'.repeat(4097), 3] })
    expect(e.code).toBe('internal')
    expect(Array.from(e.message)).toHaveLength(2001)
    expect(e.hints).toHaveLength(16)
    expect(pageError({ type: 'error', code: 'denied' })).toEqual({ code: 'denied', message: 'denied', hints: [] })
    expect(pageError({ type: 'error', code: 'denied', message: 'm', hints: ['a'.repeat(4097), 'b'] }).hints).toEqual(['b'])
  })

  it('rebuilds window_session metadata exactly', () => {
    expect(sessionMetadata({ type: 'window_session', unlocked: true, available: true, expiresAt: 5, reason: 'r' }))
      .toEqual({ unlocked: true, available: true, expiresAt: 5, reason: 'r' })
    for (const res of [
      { type: 'window_session', unlocked: true, available: true, expiresAt: null, token: 'x' },
      { type: 'window_session', unlocked: 1, available: true, expiresAt: null },
      { type: 'window_session', unlocked: true, available: false, expiresAt: null },
      { type: 'window_session', unlocked: false, available: true },
      { type: 'window_session', unlocked: false, available: true, expiresAt: -1 },
      { type: 'window_session', unlocked: false, available: true, expiresAt: 1.5 },
      { type: 'window_session', unlocked: false, available: true, expiresAt: null, reason: null },
      { type: 'window_session', unlocked: false, available: true, expiresAt: null, reason: 'r'.repeat(513) },
      { type: 'status', unlocked: false, available: true, expiresAt: null },
    ]) expect(sessionMetadata(res), JSON.stringify(res)).toBeNull()
  })

  it('reads project_directory exactly', () => {
    expect(projectDirectory({ type: 'project_directory', directory: null })).toEqual({ directory: null })
    expect(projectDirectory({ type: 'project_directory', directory: '/repo' })).toEqual({ directory: '/repo' })
    for (const res of [{ type: 'project_directory', directory: 'rel' }, { type: 'project_directory', directory: '/r', value: 'x' }, { type: 'project_directory' }, { type: 'dir', directory: '/r' }]) {
      expect(projectDirectory(res)).toBeNull()
    }
  })
})
