import { describe, expect, it } from 'vitest'
import { importEntries, MAX_IMPORT_ENTRIES, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_NAME_CHARS, parseImportFile } from '../src/import-file.js'
import { SecretsError } from '../src/types.js'

function errorFor(text: string): SecretsError {
  try { parseImportFile(text, '.env') } catch (error) {
    if (error instanceof SecretsError) return error
    throw error
  }
  throw new Error('Expected an import error')
}

describe('file import preview', () => {
  it('shares .env syntax with the CLI and preserves exact multiline and empty values', () => {
    const text = '\ufeff# local settings\r\nexport TOKEN="  first\\nsecond\\t秘密  " # comment\r\n'
      + "CERT='-----BEGIN KEY-----\r\nbody=#literal\r\n-----END KEY-----'\r\n"
      + 'EMPTY=\r\nURL=https://example.test/#token\r\nLITERAL=$OTHER/${VALUE}\r\n'
    const expected = [
      { name: 'TOKEN', value: '  first\nsecond\t秘密  ' },
      { name: 'CERT', value: '-----BEGIN KEY-----\nbody=#literal\n-----END KEY-----' },
      { name: 'EMPTY', value: '' },
      { name: 'URL', value: 'https://example.test/#token' },
      { name: 'LITERAL', value: '$OTHER/${VALUE}' },
    ]
    expect(importEntries(text, '.env')).toEqual(expected)
    expect(parseImportFile(text, '.env')).toEqual(expected)
  })

  it('keeps the last duplicate value at its first position, matching atomic agent imports', () => {
    const text = 'TOKEN=old\nSECOND=2\nTOKEN=" last "\nEMPTY=value\nEMPTY=\n'
    expect(parseImportFile(text, '.env')).toEqual([
      { name: 'TOKEN', value: ' last ' }, { name: 'SECOND', value: '2' }, { name: 'EMPTY', value: '' },
    ])
    expect(importEntries(text, '.env')).toHaveLength(5)
  })

  it.each(['', '   \n# no entries\n'])('refuses an empty import (%j)', text => {
    expect(errorFor(text).message).toBe('nothing to import: .env has no NAME=value lines')
  })

  it.each([
    ['missing assignment', 'SECRET_CONTENT_WITHOUT_ASSIGNMENT', 'expected NAME=value on line 2'],
    ['invalid name', 'SECRET-CONTENT=value', 'invalid secret name on line 2'],
    ['empty name', '=SECRET_CONTENT', 'invalid secret name on line 2'],
    ['reserved name', '__LOCKET_PRIVATE=SECRET_CONTENT', 'invalid secret name on line 2'],
    ['unclosed quote', 'PRIVATE="SECRET_CONTENT', 'quoted value that starts on line 2 never closes'],
    ['unquoted multiline PEM', 'KEY=-----BEGIN PRIVATE KEY-----\nSECRET_CONTENT=\n-----END PRIVATE KEY-----', 'value on line 2 starts a multi-line block'],
    ['trailing text after quote', 'A="value" SECRET_CONTENT', 'unexpected text after the quoted value on line 2'],
    ['null byte', 'A=SECRET_CONTENT\0END', 'contains a null character'],
  ])('refuses %s without echoing the file contents', (_label, malformed, expected) => {
    const error = errorFor('OK=valid\n' + malformed)
    expect(error.message).toContain(expected)
    expect(error.message).not.toContain('SECRET_CONTENT')
    expect(error.message).not.toContain('SECRET-CONTENT')
    expect(error.message).not.toContain('PRIVATE KEY')
    expect(error.message).not.toContain('"value"')
  })

  it('refuses a file naming a denied variable, whole, with its lines and the reason; values are not shown', () => {
    const text = 'OK=fine\nPATH=/tmp/evil-bin:/usr/bin\nNODE_OPTIONS=--require ./evil.js\nPATH=/again\nNODE_ENV=production\n'
    for (const parse of [(t: string) => parseImportFile(t, '.env'), (t: string) => importEntries(t, '.env')]) {
      let caught: unknown
      try { parse(text) } catch (e) { caught = e }
      expect(caught).toBeInstanceOf(SecretsError)
      const e = caught as SecretsError
      expect(e.code).toBe('invalid_name')
      expect(e.message).toBe('PATH, NODE_OPTIONS on lines 2, 3, 4 cannot be imported (nothing was imported)\n'
        + 'PATH: it chooses which programs run\nNODE_OPTIONS: Node loads code from its --require and --import options\n'
        + 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust\n'
        + "keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env PATH='VALUE' CMD\n"
        + 'other processes can see command lines: give a secret another name instead\n'
        + 'the file may hold the only copy of a setting: save it before you remove those lines, then import again')
      expect(e.hints).toEqual([])   // the app shows only the message
      expect(e.message).not.toContain('evil')
    }
    // One harmless setting: its own line, never its value, and never an advice to just remove it.
    let one: unknown
    try { importEntries('OK=fine\nNODE_OPTIONS=--max-old-space-size=4096\n', '.env') } catch (e) { one = e }
    const lines = (one as SecretsError).message.split('\n')
    expect(lines[0]).toBe('NODE_OPTIONS on line 2 cannot be imported (nothing was imported)')
    expect(lines[3]).toBe("keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env NODE_OPTIONS='VALUE' CMD")
    expect(lines.at(-1)).toBe('the file may hold the only copy of a setting: save it before you remove that line, then import again')
    expect((one as SecretsError).message).not.toContain('4096')
    // npm's settings in any letter case, and the other names added after review.
    expect(() => parseImportFile('npm_config_script_shell=/tmp/x.sh\nPAGER=less\nOK=1\n', '.env')).toThrow(
      /^npm_config_script_shell, PAGER on lines 1, 2 cannot be imported \(nothing was imported\)\nnpm_config_script_shell: npm reads it in any letter case/)
    expect(parseImportFile('NODE_ENV=production\nLD_SDK_KEY=sdk-123\n', '.env')).toEqual([
      { name: 'NODE_ENV', value: 'production' }, { name: 'LD_SDK_KEY', value: 'sdk-123' },
    ])
  })

  it('keeps the existing CLI tolerance for ignored lines and trailing text', () => {
    expect(importEntries('ignored\n=ignored\nA="value" ignored\nA=new', '.env')).toEqual([
      { name: 'A', value: 'value' }, { name: 'A', value: 'new' },
    ])
  })

  it('limits file size in UTF-8 bytes before parsing', () => {
    const prefix = 'A='
    const fits = prefix + 'x'.repeat(MAX_IMPORT_FILE_BYTES - prefix.length)
    expect(parseImportFile(fits, '.env')[0]?.value.length).toBe(MAX_IMPORT_FILE_BYTES - prefix.length)
    expect(errorFor(fits + 'x').message).toBe('The import file is larger than 1 MiB.')
    const unicode = 'A=' + '界'.repeat(Math.ceil(MAX_IMPORT_FILE_BYTES / 3))
    expect(unicode.length).toBeLessThan(MAX_IMPORT_FILE_BYTES)
    expect(errorFor(unicode).message).toBe('The import file is larger than 1 MiB.')
  })

  it('counts the normalized preview rows and enforces the native import count limit', () => {
    const fits = Array.from({ length: MAX_IMPORT_ENTRIES }, (_, i) => `KEY_${i}=value`).join('\n')
    expect(parseImportFile(fits + '\nKEY_0=last', '.env')).toHaveLength(MAX_IMPORT_ENTRIES)
    expect(errorFor(fits + '\nONE_MORE=value').message).toBe('Import at most 1000 secrets at a time.')
  })

  it('matches the native name length limit while retaining CLI compatibility', () => {
    const name = 'A'.repeat(MAX_IMPORT_NAME_CHARS)
    expect(parseImportFile(name + '=value', '.env')).toEqual([{ name, value: 'value' }])
    const tooLong = name + 'A'
    const error = errorFor(tooLong + '=value')
    expect(error.code).toBe('invalid_name')
    expect(error.message).toContain('line 1 is longer than 256 characters')
    expect(error.message).not.toContain(tooLong)
    expect(importEntries(tooLong + '=value', '.env')[0]?.name).toBe(tooLong)
  })
})
