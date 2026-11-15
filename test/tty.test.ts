import { describe, it, expect, afterEach } from 'vitest'
import { PassThrough, Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  hasTty, readSecretFrom, readLineFrom, confirmFrom, askGrantFrom, grantPromptLabel, customMinutesLabel, readStdin,
  type PromptIO, type GrantTarget,
} from '../src/prompt/tty.js'
import { SecretsError } from '../src/types.js'

const ROOT = path.resolve(__dirname, '..')

/** A fake terminal: a PassThrough for keys, captured output, recorded raw-mode and close calls. */
function fakeTerminal() {
  const input = new PassThrough() as PassThrough & { setRawMode: (m: boolean) => void }
  const raw: boolean[] = []
  input.setRawMode = (m: boolean) => { raw.push(m) }
  const out: string[] = []
  let closed = 0
  const io: PromptIO = { input, write: t => { out.push(t) }, close: () => { closed++ } }
  const type = (...parts: (string | Buffer)[]): void => {
    for (const p of parts) input.write(typeof p === 'string' ? Buffer.from(p) : p)
  }
  return { io, type, out: () => out.join(''), raw, closed: () => closed }
}

async function failure(p: Promise<unknown>): Promise<SecretsError> {
  try { await p } catch (e) { return e as SecretsError }
  throw new Error('expected rejection')
}

describe('hasTty', () => {
  it('returns a boolean without throwing, consistently', () => {
    const a = hasTty()
    expect(typeof a).toBe('boolean')
    expect(hasTty()).toBe(a)
  })
})

describe('readSecret (via readSecretFrom)', () => {
  it('prints the label, enters raw mode, masks input with • and returns the bytes without the newline', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'Passphrase')
    t.type('h', 'u', 'nter2', '\r')
    const buf = await p
    expect(Buffer.isBuffer(buf)).toBe(true)
    expect(buf.toString()).toBe('hunter2')
    expect(t.out()).toBe('Passphrase: ' + '•'.repeat(7) + '\n')
    expect(t.out()).not.toContain('hunter2')
    expect(t.raw).toEqual([true])
    expect(t.closed()).toBe(1)
  })

  it('handles backspace: removes the last character and erases one bullet', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('ab', '\x7f', 'c', '\r')
    expect((await p).toString()).toBe('ac')
    expect(t.out()).toBe('P: ••\b \b•\n')
  })

  it('treats Ctrl-H as backspace too and ignores backspace on empty input', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('\x7f', '\x08', 'x', '\x08', 'y', '\r')
    expect((await p).toString()).toBe('y')
    expect(t.out()).toBe('P: •\b \b•\n')
  })

  it('backspace removes a whole multi-byte character', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('é', '\x7f', '🎉', '\x7f', 'a', '\r')
    expect((await p).toString()).toBe('a')
    expect(t.out()).toBe('P: •\b \b•\b \b•\n')
  })

  it('returns exact UTF-8 bytes', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('pässwörd 🎉', '\n')
    expect((await p).equals(Buffer.from('pässwörd 🎉'))).toBe(true)
  })

  it('accepts a pasted chunk with the newline included', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('whole-line\r')
    expect((await p).toString()).toBe('whole-line')
  })

  it('ignores bytes after Enter in the same chunk', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('abc\rdef')
    expect((await p).toString()).toBe('abc')
  })

  it('Ctrl-C rejects with cancelled and closes the terminal', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('ab', '\x03')
    const err = await failure(p)
    expect(err).toBeInstanceOf(SecretsError)
    expect(err.code).toBe('cancelled')
    expect(t.closed()).toBe(1)
    expect(t.out()).not.toContain('ab')
  })

  it('a lone Escape rejects with cancelled', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('\x1b')
    expect((await failure(p)).code).toBe('cancelled')
  })

  it('escape sequences (arrow keys) and other control bytes are ignored', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('\x1b[A', 'a', '\x1bOB', '\x01', 'b', '\x1bx', '\r')
    expect((await p).toString()).toBe('ab')
    expect(t.out()).toBe('P: ••\n')
  })

  it('an empty line is allowed', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('\r')
    expect((await p).length).toBe(0)
  })

  it('rejects with io when the terminal stream errors', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.io.input.emit('error', new Error('boom'))
    expect((await failure(p)).code).toBe('io')
    expect(t.closed()).toBe(1)
  })

  it('rejects with cancelled when the terminal closes mid-prompt', async () => {
    const t = fakeTerminal()
    const p = readSecretFrom(t.io, 'P')
    t.type('ab')
    ;(t.io.input as unknown as PassThrough).end()
    expect((await failure(p)).code).toBe('cancelled')
  })
})

describe('readLine (via readLineFrom)', () => {
  it('echoes the characters and returns a string', async () => {
    const t = fakeTerminal()
    const p = readLineFrom(t.io, 'Name')
    t.type('ab', '\x7f', 'cé', '\r')
    expect(await p).toBe('acé')
    expect(t.out()).toBe('Name: ab\b \bcé\n')
  })
})

describe('confirm (via confirmFrom)', () => {
  it('prints [y/N] by default and Enter means no', async () => {
    const t = fakeTerminal()
    const p = confirmFrom(t.io, 'Remove it?')
    t.type('\r')
    expect(await p).toBe(false)
    expect(t.out()).toBe('Remove it? [y/N] \n')
  })

  it('prints [Y/n] when the default is yes and Enter means yes', async () => {
    const t = fakeTerminal()
    const p = confirmFrom(t.io, 'Continue?', true)
    t.type('\n')
    expect(await p).toBe(true)
    expect(t.out()).toBe('Continue? [Y/n] \n')
  })

  it.each([['y', true], ['Y', true], ['n', false], ['N', false]] as const)('key %s → %s', async (key, expected) => {
    const t = fakeTerminal()
    const p = confirmFrom(t.io, 'Q', true)
    t.type(key)
    expect(await p).toBe(expected)
    expect(t.out()).toBe(`Q [Y/n] ${key.toLowerCase()}\n`)
  })

  it('ignores other keys until a valid one', async () => {
    const t = fakeTerminal()
    const p = confirmFrom(t.io, 'Q')
    t.type('x', '7', 'y')
    expect(await p).toBe(true)
  })

  it('Ctrl-C and Escape cancel', async () => {
    const a = fakeTerminal()
    const pa = confirmFrom(a.io, 'Q')
    a.type('\x03')
    expect((await failure(pa)).code).toBe('cancelled')
    const b = fakeTerminal()
    const pb = confirmFrom(b.io, 'Q')
    b.type('\x1b')
    expect((await failure(pb)).code).toBe('cancelled')
  })
})

describe('askGrant (via askGrantFrom)', () => {
  const runs: GrantTarget = { project: 'api', env: 'staging', kind: 'run' }
  const writes: GrantTarget = { project: 'acme/api', env: 'prod', kind: 'write' }
  const LABEL = 'Remember for api [staging] (runs)? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [l] until lock (max 12h)  [c] custom  (Enter = once)'

  /** Resolves once the terminal output contains `text` (the next prompt has attached to the input). */
  async function shown(t: ReturnType<typeof fakeTerminal>, text: string): Promise<void> {
    const deadline = Date.now() + 2000
    while (!t.out().includes(text)) {
      if (Date.now() > deadline) throw new Error(`prompt never showed ${JSON.stringify(text)}: ${JSON.stringify(t.out())}`)
      await new Promise(r => setTimeout(r, 5))
    }
  }

  it('prints the pinned label (ARCHITECTURE "Client")', async () => {
    expect(grantPromptLabel(runs)).toBe(LABEL)
    expect(grantPromptLabel(writes)).toBe(
      'Remember for acme/api [prod] (writes)? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [l] until lock (max 12h)  [c] custom  (Enter = once)',
    )
    expect(grantPromptLabel({ project: 'api', env: null, kind: 'write' })).toBe(
      'Remember for api (writes)? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [l] until lock (max 12h)  [c] custom  (Enter = once)',
    )
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type('o')
    await p
    expect(t.out()).toBe(LABEL + ' o\n')
  })

  it.each([
    ['o', { type: 'once' }],
    ['O', { type: 'once' }],
    ['\r', { type: 'once' }],
    ['\n', { type: 'once' }],
    ['f', { type: 'minutes', minutes: 15 }],
    ['F', { type: 'minutes', minutes: 15 }],
    ['h', { type: 'minutes', minutes: 60 }],
    ['4', { type: 'minutes', minutes: 240 }],
    ['l', { type: 'until-lock' }],
    ['L', { type: 'until-lock' }],
  ] as const)('key %j → %j', async (key, expected) => {
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type(key)
    expect(await p).toEqual(expected)
    expect(t.closed()).toBe(1)
  })

  it('untilLock: false (the agent has no lock notifications) drops [l] from the label and ignores l/L', async () => {
    expect(grantPromptLabel(runs, { untilLock: false })).toBe(
      'Remember for api [staging] (runs)? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [c] custom  (Enter = once)',
    )
    expect(grantPromptLabel(runs, { untilLock: true })).toBe(LABEL)
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs, { untilLock: false })
    t.type('l', 'L', 'h')
    expect(await p).toEqual({ type: 'minutes', minutes: 60 })
    expect(t.out()).toBe(grantPromptLabel(runs, { untilLock: false }) + ' h\n')
  })

  it('c asks for minutes on a new prompt and accepts an integer from 1 to 720', async () => {
    expect(customMinutesLabel()).toBe('Minutes (1-720)')
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type('c')
    await shown(t, 'Minutes (1-720): ')
    t.type('90', '\r')
    expect(await p).toEqual({ type: 'minutes', minutes: 90 })
    expect(t.out()).toBe(LABEL + ' c\nMinutes (1-720): 90\n')
    expect(t.closed()).toBe(2)
    for (const [typed, minutes] of [['1', 1], ['720', 720], [' 45 ', 45]] as const) {
      const u = fakeTerminal()
      const q = askGrantFrom(() => u.io, runs)
      u.type('C')
      await shown(u, 'Minutes (1-720): ')
      u.type(typed, '\r')
      expect(await q).toEqual({ type: 'minutes', minutes })
    }
  })

  it('c asks again after an answer out of range or not an integer, and gives up with cancelled after three', async () => {
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type('c')
    await shown(t, 'Minutes (1-720): ')
    t.type('0\r')
    await shown(t, 'Minutes (1-720): 0\nMinutes (1-720): ')
    t.type('721\r')
    await shown(t, '721\nMinutes (1-720): ')
    t.type('15\r')
    expect(await p).toEqual({ type: 'minutes', minutes: 15 })

    const u = fakeTerminal()
    const q = askGrantFrom(() => u.io, runs)
    const asked = (): number => u.out().split('Minutes (1-720): ').length - 1
    u.type('c')
    for (const [i, bad] of ['1.5', 'ten', ''].entries()) {
      const deadline = Date.now() + 2000
      while (asked() < i + 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
      expect(asked()).toBe(i + 1)
      u.type(bad, '\r')
    }
    expect((await failure(q)).code).toBe('cancelled')
    expect(asked()).toBe(3)
  })

  it('maxMinutes narrows the custom range (never above 720)', async () => {
    expect(customMinutesLabel({ maxMinutes: 60 })).toBe('Minutes (1-60)')
    expect(customMinutesLabel({ maxMinutes: 5000 })).toBe('Minutes (1-720)')
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs, { maxMinutes: 60 })
    t.type('c')
    await shown(t, 'Minutes (1-60): ')
    t.type('61\r')
    await shown(t, '61\nMinutes (1-60): ')
    t.type('60\r')
    expect(await p).toEqual({ type: 'minutes', minutes: 60 })
  })

  it('Ctrl-C at the minutes prompt cancels', async () => {
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type('c')
    await shown(t, 'Minutes (1-720): ')
    t.type('\x03')
    expect((await failure(p)).code).toBe('cancelled')
  })

  it('ignores unmapped keys and escape sequences', async () => {
    const t = fakeTerminal()
    const p = askGrantFrom(() => t.io, runs)
    t.type('z', '1', '8', '\x1b[C', '4')
    expect(await p).toEqual({ type: 'minutes', minutes: 240 })
  })

  it('Ctrl-C and a lone Escape cancel', async () => {
    const a = fakeTerminal()
    const pa = askGrantFrom(() => a.io, runs)
    a.type('\x03')
    expect((await failure(pa)).code).toBe('cancelled')
    const b = fakeTerminal()
    const pb = askGrantFrom(() => b.io, runs)
    b.type('\x1b')
    expect((await failure(pb)).code).toBe('cancelled')
  })
})

describe('readStdin', () => {
  describe('with a stubbed process.stdin', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')!
    afterEach(() => { Object.defineProperty(process, 'stdin', original) })

    function stubStdin(chunks: (Buffer | string)[]): void {
      const stream = Readable.from(chunks.map(c => (typeof c === 'string' ? Buffer.from(c) : c)))
      Object.defineProperty(process, 'stdin', { value: stream, configurable: true, writable: true })
    }

    it.each([
      ['abc\n', 'abc'],
      ['abc\r\n', 'abc'],
      ['abc\n\n', 'abc\n'],
      ['abc\r\n\r\n', 'abc\r\n'],
      ['abc', 'abc'],
      ['abc\r', 'abc\r'],
      ['\n', ''],
      ['', ''],
      ['a\nb\n', 'a\nb'],
    ])('strips exactly one trailing newline: %j → %j', async (input, expected) => {
      stubStdin([input])
      expect((await readStdin()).toString()).toBe(expected)
    })

    it('concatenates chunks and preserves binary bytes', async () => {
      stubStdin([Buffer.from([0, 1, 255]), Buffer.from([254, 0x0a])])
      expect([...(await readStdin())]).toEqual([0, 1, 255, 254])
    })

    it('rejects with io when stdin errors', async () => {
      const stream = new PassThrough()
      Object.defineProperty(process, 'stdin', { value: stream, configurable: true, writable: true })
      const p = readStdin()
      stream.emit('error', new Error('closed'))
      const err = await failure(p)
      expect(err.code).toBe('io')
    })
  })

  describe('with a real piped child process', () => {
    let dir: string
    afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }) })

    async function runChild(input: Buffer): Promise<Buffer> {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
      const script = path.join(dir, 'child.mts')
      const ttyModule = pathToFileURL(path.join(ROOT, 'src', 'prompt', 'tty.ts')).href
      await fs.writeFile(script, [
        `import { readStdin } from ${JSON.stringify(ttyModule)}`,
        `const buf = await readStdin()`,
        `process.stdout.write(buf.toString('hex'))`,
      ].join('\n'))
      const tsx = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
      return new Promise<Buffer>((resolve, reject) => {
        const child = spawn(process.execPath, [tsx, script], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] })
        const out: Buffer[] = []
        const err: Buffer[] = []
        child.stdout.on('data', c => out.push(c))
        child.stderr.on('data', c => err.push(c))
        child.on('error', reject)
        child.on('close', code => {
          if (code !== 0) reject(new Error(`child exited ${code}: ${Buffer.concat(err).toString()}`))
          else resolve(Buffer.from(Buffer.concat(out).toString(), 'hex'))
        })
        child.stdin.end(input)
      })
    }

    it('strips one trailing newline from piped input', async () => {
      const got = await runChild(Buffer.from('value from pipe\n'))
      expect(got.toString()).toBe('value from pipe')
    })
  })
})
