import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { copyToClipboard } from '../src/clipboard.js'
import { NESTED_MARKER, SecretsError } from '../src/types.js'

const FAKE_HELPER = fileURLToPath(new URL('./fixtures/fake-helper', import.meta.url))

/**
 * Nothing here touches the real clipboard: PATH is pointed at a temp dir that is either empty or holds fake
 * `pbcopy` / `sh` scripts that record what they receive. The fakes call tools by absolute path because PATH
 * is ours.
 */
let dir: string
let bin: string
const origPath = process.env['PATH']

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  bin = path.join(dir, 'bin')
  await fs.mkdir(bin)
  process.env['PATH'] = bin
})

afterEach(async () => {
  process.env['PATH'] = origPath
  await fs.rm(dir, { recursive: true, force: true })
})

async function fakeBin(name: string, body: string): Promise<void> {
  await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const b = await fs.readFile(file)
      if (b.length > 0) return b
    } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`)
    await new Promise(r => setTimeout(r, 15))
  }
}

async function failure(p: Promise<unknown>): Promise<SecretsError> {
  try { await p } catch (e) { return e as SecretsError }
  throw new Error('expected rejection')
}

describe('copyToClipboard', () => {
  it.each([0, -1, 3601, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e12])(
    'rejects clear delay %s with invalid_request before touching pbcopy',
    async (seconds) => {
      // PATH has no pbcopy: if validation did not come first this would surface as `io` instead.
      const err = await failure(copyToClipboard(Buffer.from('x'), seconds))
      expect(err).toBeInstanceOf(SecretsError)
      expect(err.code).toBe('invalid_request')
      expect(err.message).toMatch(/between 1 and 3600/)
    },
  )

  it('throws io with the pinned message when pbcopy is missing from PATH', async () => {
    const err = await failure(copyToClipboard(Buffer.from('x'), 30))
    expect(err).toBeInstanceOf(SecretsError)
    expect(err.code).toBe('io')
    expect(err.message).toBe('no clipboard in this session (SSH?)')
    expect(err.hints).toEqual(['secrets get NAME --env E --reveal'])
  })

  it('throws io when pbcopy exits non-zero', async () => {
    await fakeBin('pbcopy', '/bin/cat >/dev/null; exit 1')
    const err = await failure(copyToClipboard(Buffer.from('x'), 30))
    expect(err.code).toBe('io')
    expect(err.message).toBe('no clipboard in this session (SSH?)')
  })

  it('pipes the exact bytes to pbcopy on stdin and hands the clearer the sha256 on stdin, never on argv', async () => {
    const pbcopyIn = path.join(dir, 'pbcopy.in')
    const shArgv = path.join(dir, 'sh.argv')
    const shIn = path.join(dir, 'sh.in')
    await fakeBin('pbcopy', `/bin/cat > '${pbcopyIn}'`)
    await fakeBin('sh', `printf '%s\\0' "$@" > '${shArgv}'; /bin/cat > '${shIn}'`)

    const value = Buffer.from('s3cret\nwith newline, "quotes" and ünïcode 🎉')
    const hash = createHash('sha256').update(value).digest('hex')
    await copyToClipboard(value, 30)

    const copied = await fs.readFile(pbcopyIn)
    expect(copied.equals(value)).toBe(true)

    const stdin = (await waitForFile(shIn)).toString('utf8')
    expect(stdin).toBe(hash + '\n')

    const argv = (await waitForFile(shArgv)).toString('utf8').split('\0').slice(0, -1)
    expect(argv).toHaveLength(4)
    expect(argv[0]).toBe('-c')
    expect(argv[1]).toContain('read -r h')
    expect(argv[1]).toContain('sleep "$1"')
    expect(argv[1]).toContain('pbpaste | shasum -a 256')
    expect(argv[1]).toContain('pbcopy </dev/null')
    expect(argv[2]).toBe('sh')
    expect(argv[3]).toBe('30')
    const joined = argv.join('\n')
    expect(joined).not.toContain(hash)
    expect(joined).not.toContain('s3cret')
  })

  it.each([1, 3600])('accepts the boundary delay %s', async (seconds) => {
    const shArgv = path.join(dir, 'sh.argv')
    await fakeBin('pbcopy', '/bin/cat >/dev/null')
    await fakeBin('sh', `printf '%s\\0' "$@" > '${shArgv}'; /bin/cat >/dev/null`)
    await copyToClipboard(Buffer.from('x'), seconds)
    const argv = (await waitForFile(shArgv)).toString('utf8').split('\0').slice(0, -1)
    expect(argv[3]).toBe(String(seconds))
  })

  it('pbcopy and the detached clearer get an allow-listed environment, never a planted secret or NESTED_MARKER', async () => {
    // R-1 / S-5: `get --copy` typed inside `secrets run -- zsh` must not hand the injected values to a sleeping `sh`.
    const pbcopyEnv = path.join(dir, 'pbcopy.env')
    const shEnv = path.join(dir, 'sh.env')
    await fakeBin('pbcopy', `/usr/bin/env > '${pbcopyEnv}'; /bin/cat >/dev/null`)
    await fakeBin('sh', `/usr/bin/env > '${shEnv}'; /bin/cat >/dev/null`)
    const planted: Record<string, string> = {
      LS_CANARY_SECRET: 'planted-value-must-not-leak', [NESTED_MARKER]: 'dev', NODE_OPTIONS: '--no-warnings',
      LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8',
    }
    const saved = Object.fromEntries(Object.keys(planted).map(k => [k, process.env[k]]))
    Object.assign(process.env, planted)
    try {
      await copyToClipboard(Buffer.from('x'), 30)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    for (const file of [pbcopyEnv, shEnv]) {
      const text = (await waitForFile(file)).toString('utf8')
      const names = text.split('\n').filter(l => l.includes('=')).map(l => l.slice(0, l.indexOf('=')))
      // `sh` itself may add PWD/SHLVL/_ before running env; everything else must come from the allow-list.
      const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|PWD|OLDPWD|SHLVL|_)$/
      expect(names.filter(n => !allowed.test(n)), file).toEqual([])
      expect(text).toContain(`PATH=${bin}\n`)
      expect(text).toContain('LANG=en_US.UTF-8\n')
      expect(text).toContain('LC_CTYPE=en_US.UTF-8\n')
      expect(text).not.toContain('planted-value-must-not-leak')
      expect(text).not.toContain(`${NESTED_MARKER}=`)
      expect(text).not.toContain('NODE_OPTIONS=')
    }
  })

  it('copies an empty value and binary bytes without alteration', async () => {
    const pbcopyIn = path.join(dir, 'pbcopy.in')
    await fakeBin('pbcopy', `/bin/cat > '${pbcopyIn}'`)
    await fakeBin('sh', '/bin/cat >/dev/null')
    const value = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0])
    await copyToClipboard(value, 5)
    expect((await fs.readFile(pbcopyIn)).equals(value)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Milestone 2: the helper's concealed + transient write, with pbcopy as the fallback. The fake helper's
// FAKE_HELPER_CLIPBOARD file stands in for the pasteboard; fake pbcopy/sh scripts are always first on PATH, so even
// a fallback never reaches the real pasteboard.

describe('copyToClipboard through the helper', () => {
  let board: string
  let log: string
  let pbcopyIn: string

  beforeEach(async () => {
    board = path.join(dir, 'pasteboard')
    log = path.join(dir, 'helper.log')
    pbcopyIn = path.join(dir, 'pbcopy.in')
    // `node` and `dirname` for the fake helper's wrapper; pbcopy and sh are fakes in `bin`, which comes first, so the
    // real /usr/bin/pbcopy is never reached.
    process.env['PATH'] = `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`
    await fakeBin('pbcopy', `/bin/cat > '${pbcopyIn}'`)
    await fakeBin('sh', '/bin/cat >/dev/null')
  })

  const helperOpts = (extra: Record<string, string> = {}) => ({
    helper: FAKE_HELPER,
    helperOptions: { extraEnv: { FAKE_HELPER_CLIPBOARD: board, FAKE_HELPER_LOG: log, ...extra } },
  })
  const logged = async (): Promise<{ sub: string; request: Record<string, unknown>; env: string[]; outcome: string }[]> =>
    (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l))
  const pbcopyRan = () => fs.access(pbcopyIn).then(() => true, () => false)

  it('writes the value with the helper, not pbcopy, and the helper clears it after the delay', async () => {
    const value = Buffer.from('s3cret ünïcode 🎉')
    expect(await copyToClipboard(value, 1, helperOpts())).toBe('helper')
    expect((await fs.readFile(board)).equals(value)).toBe(true)
    expect(await pbcopyRan()).toBe(false)
    const entries = await logged()
    expect(entries.map(e => [e.sub, e.outcome])).toEqual([['copy', 'ok']])
    expect(entries[0]!.request).toEqual({ value_bytes: value.length, clear_after_s: 1, pasteboard: null })
    await new Promise(r => setTimeout(r, 1500))
    expect((await fs.readFile(board)).length).toBe(0)
  })

  it('the helper gets the allow-listed environment, never a planted secret or NESTED_MARKER', async () => {
    const planted: Record<string, string> = { LS_CANARY_SECRET: 'planted-value-must-not-leak', [NESTED_MARKER]: 'dev' }
    const saved = Object.fromEntries(Object.keys(planted).map(k => [k, process.env[k]]))
    Object.assign(process.env, planted)
    try {
      expect(await copyToClipboard(Buffer.from('x'), 1, helperOpts())).toBe('helper')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    const names = (await logged())[0]!.env.filter(n => !n.startsWith('FAKE_HELPER_'))
    // node and sh add a few of their own (PWD, SHLVL, _, __CF_*); everything else comes from the allow-list
    expect(names.filter(n => !/^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|PWD|OLDPWD|SHLVL|_|__CF_[A-Z_]+)$/.test(n))).toEqual([])
    expect(names).not.toContain('LS_CANARY_SECRET')
    expect(names).not.toContain(NESTED_MARKER)
  })

  it('a value that is not UTF-8 skips the helper and goes through pbcopy', async () => {
    const value = Buffer.from([0, 1, 2, 255, 254, 10])
    expect(await copyToClipboard(value, 5, helperOpts())).toBe('pbcopy')
    expect((await fs.readFile(pbcopyIn)).equals(value)).toBe(true)
    expect(await logged()).toEqual([])
  })

  it.each([
    ['an error answer', { FAKE_HELPER_OVERRIDES: JSON.stringify({ copy: 'error:pasteboard_failed' }) }],
    ['a crash', { FAKE_HELPER_OVERRIDES: JSON.stringify({ copy: 'crash' }) }],
    ['a malformed answer', { FAKE_HELPER_OVERRIDES: JSON.stringify({ copy: 'raw:not json' }) }],
  ])('falls back to pbcopy after %s from the helper', async (_what, extra) => {
    const value = Buffer.from('fallback-value')
    expect(await copyToClipboard(value, 5, helperOpts(extra))).toBe('pbcopy')
    expect((await fs.readFile(pbcopyIn)).equals(value)).toBe(true)
    expect(await fs.readFile(board).catch(() => null)).toBeNull()
  })

  it('a helper that cannot be spawned, or none at all, means pbcopy', async () => {
    expect(await copyToClipboard(Buffer.from('a'), 5, { helper: path.join(dir, 'missing-helper') })).toBe('pbcopy')
    expect(await copyToClipboard(Buffer.from('b'), 5, { helper: null })).toBe('pbcopy')
    // the default resolution honours LOAD_SECRETS_HELPER=none (test/setup.ts)
    expect(await copyToClipboard(Buffer.from('c'), 5)).toBe('pbcopy')
    expect((await fs.readFile(pbcopyIn)).toString()).toBe('c')
  })

  it('the delay is validated before the helper is ever run', async () => {
    const e = await failure(copyToClipboard(Buffer.from('x'), 0, helperOpts()))
    expect(e.code).toBe('invalid_request')
    expect(await logged()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Over SSH the clipboard is the Mac's (review #5)

describe('copyToClipboard over SSH', () => {
  it('gui false → io with a --reveal hint, before pbcopy or the helper runs', async () => {
    await fakeBin('pbcopy', `/bin/cat > ${JSON.stringify(path.join(dir, 'copied'))}`)
    const err = await failure(copyToClipboard(Buffer.from('s3cret'), 30, { gui: false, helper: FAKE_HELPER }))
    expect(err.code).toBe('io')
    expect(err.message).toBe("no clipboard over SSH: the clipboard is the Mac's, not this terminal's")
    expect(err.hints).toEqual(['secrets get NAME --env E --reveal'])
    await new Promise(r => setTimeout(r, 100))
    await expect(fs.access(path.join(dir, 'copied'))).rejects.toThrow()
  })
})
