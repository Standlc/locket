/**
 * import-file.ts against ImportFile.swift and SelfTest import.picker-refuses-unsafe-files: a regular file only,
 * outside the app-private directories, at most 1 MiB and 1,000 secrets, UTF-8 without NUL; errors name neither the
 * path nor the contents.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ImportFileError, readImportFile } from '../../src/app/main/import-file.js'
import { importEntries } from '../../src/import-file.js'

const SOURCE = 'IMPORT_TEST=FAKE-IMPORTED-DRAFT-51c2\nEMPTY=\n'
let root: string
let home: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-import-')))
  home = path.join(root, 'home')
  fs.mkdirSync(home, { mode: 0o700 })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

async function message(file: string, dirs: string[] = [home]): Promise<string> {
  try {
    await readImportFile(file, dirs)
  } catch (e) {
    expect(e).toBeInstanceOf(ImportFileError)
    const m = (e as Error).message
    expect(m).not.toContain(root)
    expect(m).not.toContain('FAKE-IMPORTED')
    return m
  }
  throw new Error('read')
}

describe('readImportFile', () => {
  it('returns the exact text and the picked name', async () => {
    const file = path.join(root, '.env')
    fs.writeFileSync(file, SOURCE)
    expect(await readImportFile(file, [home])).toEqual({ name: '.env', text: SOURCE })
    fs.symlinkSync(file, path.join(root, 'link.env'))
    expect(await readImportFile(path.join(root, 'link.env'), [home])).toEqual({ name: 'link.env', text: SOURCE })
    fs.writeFileSync(file, '﻿A=1\n')
    expect((await readImportFile(file, [home])).text).toBe('A=1\n')
  })

  it('refuses a file naming a denied variable with the message the CLI prints, which says how to keep a setting', async () => {
    const file = path.join(root, '.env')
    const text = 'A=1\nNODE_OPTIONS=FAKE-IMPORTED-setting\n'
    fs.writeFileSync(file, text)
    let cli = ''
    try { importEntries(text, '.env') } catch (e) { cli = (e as Error).message }
    const m = await message(file)
    expect(m).toBe(cli)
    expect(m.split('\n').slice(-3)).toEqual([
      "keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env NODE_OPTIONS='VALUE' CMD",
      'other processes can see command lines: give a secret another name instead',
      'the file may hold the only copy of a setting: save it before you remove that line, then import again',
    ])
  })

  it('refuses unsafe files', async () => {
    const bad = path.join(root, 'bad.env')
    fs.writeFileSync(bad, Buffer.from([0xff, 0xfe, 0xfd]))
    expect(await message(bad)).toBe('Choose a UTF-8 .env text file.')
    const nul = path.join(root, 'nul.env')
    fs.writeFileSync(nul, 'A=one\u0000two')
    expect(await message(nul)).toBe('Choose a UTF-8 .env text file.')
    const big = path.join(root, 'large.env')
    fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 0x41))
    expect(await message(big)).toBe('The import file is larger than 1 MiB.')
    expect(await message(root)).toBe('Choose a regular .env file.')
    const fifo = path.join(root, 'pipe.env')
    execFileSync('/usr/bin/mkfifo', [fifo])
    expect(await message(fifo)).toBe('Choose a regular .env file.')
    expect(await message('/dev/zero', [])).toBe('Choose a regular .env file.')
    expect(await message(path.join(root, 'missing.env'))).toBe('The selected file could not be read.')
    expect(await message('relative.env')).toBe('The selected file could not be read.')
    expect(await message(path.join(root, 'a\0b'))).toBe('The selected file could not be read.')
  })

  it('refuses the app-private directories, through links too', async () => {
    const priv = path.join(home, 'private-import.env')
    fs.writeFileSync(priv, SOURCE)
    const outside = 'Choose a .env file outside the app’s private data folder.'
    expect(await message(priv)).toBe(outside)
    fs.symlinkSync(priv, path.join(root, 'private.env'))
    expect(await message(path.join(root, 'private.env'))).toBe(outside)
    fs.linkSync(priv, path.join(root, 'private-hardlink.env'))
    expect(await message(path.join(root, 'private-hardlink.env'))).toBe('Choose a .env file that is not a hard link.')
    fs.symlinkSync(home, path.join(root, 'home-link'))
    expect(await message(path.join(root, 'home-link', 'private-import.env'))).toBe(outside)
    // The protected directory itself named through a link is resolved too.
    expect(await message(priv, [path.join(root, 'home-link')])).toBe(outside)
  })

  it('refuses what the page would refuse: more than 1,000 secrets, malformed lines, names only by line', async () => {
    const many = path.join(root, 'many.env')
    fs.writeFileSync(many, Array.from({ length: 1001 }, (_, i) => `A${i}=x`).join('\n'))
    expect(await message(many)).toBe('Import at most 1000 secrets at a time.')
    const malformed = path.join(root, 'malformed.env')
    fs.writeFileSync(malformed, 'FAKE-IMPORTED-DRAFT\n')
    expect(await message(malformed)).toBe('expected NAME=value on line 1; nothing was imported')
    const empty = path.join(root, 'empty.env')
    fs.writeFileSync(empty, '# nothing\n')
    expect(await message(empty)).toBe('nothing to import: the file has no NAME=value lines')
  })
})
