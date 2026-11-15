import { describe, it, expect } from 'vitest'
import { parseDotenv, parseDotenvLines, formatDotenv, type DotenvEntry } from '../src/dotenv.js'
import { SecretsError } from '../src/types.js'

const e = (name: string, value: string): DotenvEntry => ({ name, value })

describe('parseDotenv', () => {
  const table: [string, string, DotenvEntry[]][] = [
    ['plain assignment', 'FOO=bar', [e('FOO', 'bar')]],
    ['export prefix', 'export FOO=bar', [e('FOO', 'bar')]],
    ['export prefix with several spaces', 'export   FOO=bar', [e('FOO', 'bar')]],
    ['export as a name is not a prefix', 'export=bar', [e('export', 'bar')]],
    ['whitespace around = and value is trimmed', '  FOO =  bar  ', [e('FOO', 'bar')]],
    ['empty value', 'FOO=', [e('FOO', '')]],
    ['whitespace-only value', 'FOO=\t ', [e('FOO', '')]],
    ['empty double quotes', 'FOO=""', [e('FOO', '')]],
    ['empty single quotes', "FOO=''", [e('FOO', '')]],
    ['double quotes keep padding', 'FOO="  padded  "', [e('FOO', '  padded  ')]],
    ['single quotes are literal', "FOO='a # b $c \\n \"q\"'", [e('FOO', 'a # b $c \\n "q"')]],
    ['double-quote escapes \\n \\r \\t', 'FOO="l1\\nl2\\tT\\rR"', [e('FOO', 'l1\nl2\tT\rR')]],
    ['escaped quotes and backslashes', 'FOO="say \\"hi\\" \\\\ ok"', [e('FOO', 'say "hi" \\ ok')]],
    ['escaped quote does not close the value', 'FOO="a\\"b"\nBAR=1', [e('FOO', 'a"b'), e('BAR', '1')]],
    ['escaped backslash before the closing quote', 'FOO="a\\\\"\nBAR=1', [e('FOO', 'a\\'), e('BAR', '1')]],
    ['unknown escape is kept verbatim', 'FOO="a\\qb"', [e('FOO', 'a\\qb')]],
    ['inline comment after a space', 'FOO=bar # comment', [e('FOO', 'bar')]],
    ['inline comment after a tab', 'FOO=bar\t# comment', [e('FOO', 'bar')]],
    ['hash without preceding whitespace is part of the value', 'FOO=bar#baz', [e('FOO', 'bar#baz')]],
    ['hash right after = is a comment', 'FOO=#comment', [e('FOO', '')]],
    ['hash inside double quotes is kept', 'FOO="a #b"', [e('FOO', 'a #b')]],
    ['hash inside single quotes is kept', "FOO='a #b'", [e('FOO', 'a #b')]],
    ['trailing comment after a closing quote', 'FOO="q" # c', [e('FOO', 'q')]],
    ['no variable expansion', 'FOO=$HOME/${X}', [e('FOO', '$HOME/${X}')]],
    ['no expansion inside double quotes', 'FOO="${VAR}"', [e('FOO', '${VAR}')]],
    ['value containing equals signs', 'FOO=a=b=c', [e('FOO', 'a=b=c')]],
    ['url with query string', 'DATABASE_URL=postgres://u:p@h:5432/db?sslmode=require', [e('DATABASE_URL', 'postgres://u:p@h:5432/db?sslmode=require')]],
    ['unquoted backslashes are literal', 'FOO=C:\\path\\to', [e('FOO', 'C:\\path\\to')]],
    ['single quote inside an unquoted value', "FOO=it's", [e('FOO', "it's")]],
    ['unicode value', 'FOO=héllo 🎉', [e('FOO', 'héllo 🎉')]],
    ['full-line comments and blank lines', '# c\n\n   # indented\nFOO=bar\n\n', [e('FOO', 'bar')]],
    ['line without = is skipped', 'JUSTAWORD\nFOO=bar', [e('FOO', 'bar')]],
    ['empty name is skipped', '=bar\nFOO=bar', [e('FOO', 'bar')]],
    ['CRLF line endings', 'FOO=bar\r\nBAR=baz\r\n', [e('FOO', 'bar'), e('BAR', 'baz')]],
    ['leading BOM', '\ufeffFOO=bar', [e('FOO', 'bar')]],
    ['multi-line double-quoted value', 'FOO="a\nb\nc"\nBAR=1', [e('FOO', 'a\nb\nc'), e('BAR', '1')]],
    ['multi-line single-quoted value with a # line', "FOO='a\n# not a comment\nc'\nBAR=1", [e('FOO', 'a\n# not a comment\nc'), e('BAR', '1')]],
    ['multi-line value with CRLF joins with \\n', 'FOO="a\r\nb"\r\nBAR=1', [e('FOO', 'a\nb'), e('BAR', '1')]],
    ['multi-line value followed by a comment', 'FOO="a\nb" # c\nBAR=1', [e('FOO', 'a\nb'), e('BAR', '1')]],
    ['a PEM block on one unquoted line is a value like any other', 'K=-----BEGIN X----- abc -----END X-----', [e('K', '-----BEGIN X----- abc -----END X-----')]],
    ['duplicate names are all returned in order', 'A=1\nA=2', [e('A', '1'), e('A', '2')]],
    ['names are not validated here', 'FOO BAR=1\n1BAD=2\nlower.case=3', [e('FOO BAR', '1'), e('1BAD', '2'), e('lower.case', '3')]],
    ['empty input', '', []],
    ['only comments', '# a\n# b\n', []],
    ['realistic file', [
      '# Database',
      'export DATABASE_URL="postgres://u:p@localhost/db"  # local',
      'REDIS_URL=redis://localhost:6379',
      '',
      "PRIVATE_KEY='-----BEGIN KEY-----",
      'abc',
      "-----END KEY-----'",
      'EMPTY=',
      'FLAG=true # enabled',
    ].join('\n'), [
      e('DATABASE_URL', 'postgres://u:p@localhost/db'),
      e('REDIS_URL', 'redis://localhost:6379'),
      e('PRIVATE_KEY', '-----BEGIN KEY-----\nabc\n-----END KEY-----'),
      e('EMPTY', ''),
      e('FLAG', 'true'),
    ]],
  ]

  it.each(table)('%s', (_label, text, expected) => {
    expect(parseDotenv(text)).toEqual(expected)
  })

  it('parseDotenvLines gives the line each NAME= is on (multi-line values count their lines)', () => {
    expect(parseDotenvLines('# c\nA=1\nB="x\ny"\n\nC=3').map(x => [x.name, x.line])).toEqual([['A', 2], ['B', 3], ['C', 6]])
  })
})

/** The SecretsError a parse throws (its message never quotes the file). */
function parseError(text: string): SecretsError {
  try {
    parseDotenv(text)
  } catch (err) {
    if (err instanceof SecretsError) return err
    throw err
  }
  throw new Error('expected parseDotenv to throw')
}

describe('parseDotenv refuses what would turn part of a value into a name (final review #1)', () => {
  const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7SECRETBODY='

  it('an unquoted PEM block: refused with the line number only (dotenv would make the base64 line a NAME)', () => {
    const err = parseError(`OTHER=1\nPRIVATE_KEY=-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----\n`)
    expect(err.code).toBe('invalid_request')
    expect(err.message.split('\n')[0]).toBe('the value on line 2 starts a multi-line block (-----BEGIN …) without quotes')
    expect(err.message).not.toContain('MIIE')
    expect(err.message).not.toContain('PRIVATE KEY')
  })

  it('a double or single quote that never closes: refused with the line it starts on, nothing of the text', () => {
    const d = parseError('A=1\nDB_PASSWORD="hunter2-secret\nOTHER=1\nX=y=z\n')
    expect(d.code).toBe('invalid_request')
    expect(d.message).toBe('the quoted value that starts on line 2 never closes\nnothing was imported; add the closing double quote')
    const q = parseError("FOO='abc # c\nBAR=1")
    expect(q.message.split('\n')[0]).toBe('the quoted value that starts on line 1 never closes')
    expect(q.message).toContain('single quote')
    for (const m of [d.message, q.message]) {
      expect(m).not.toContain('hunter2')
      expect(m).not.toContain('abc')
    }
  })

  it('the same PEM, quoted, is one value', () => {
    expect(parseDotenv(`PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----"\nOTHER=1`)).toEqual([
      e('PRIVATE_KEY', `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`),
      e('OTHER', '1'),
    ])
  })
})

describe('formatDotenv', () => {
  const table: [string, DotenvEntry[], string][] = [
    ['plain value is bare', [e('FOO', 'bar')], 'FOO=bar\n'],
    ['empty value is bare', [e('FOO', '')], 'FOO=\n'],
    ['empty list', [], ''],
    ['space forces quotes', [e('FOO', 'a b')], 'FOO="a b"\n'],
    ['hash forces quotes', [e('FOO', 'a#b')], 'FOO="a#b"\n'],
    ['dollar forces quotes', [e('FOO', '$HOME')], 'FOO="$HOME"\n'],
    ['backslash is quoted and escaped', [e('FOO', 'a\\b')], 'FOO="a\\\\b"\n'],
    ['newline is quoted and escaped', [e('FOO', 'a\nb')], 'FOO="a\\nb"\n'],
    ['carriage return is escaped', [e('FOO', 'a\rb')], 'FOO="a\\rb"\n'],
    ['tab is escaped', [e('FOO', 'a\tb')], 'FOO="a\\tb"\n'],
    ['double quote is quoted and escaped', [e('FOO', 'say "hi"')], 'FOO="say \\"hi\\""\n'],
    ['single quote forces double quotes', [e('FOO', "it's")], 'FOO="it\'s"\n'],
    ['url stays bare', [e('URL', 'postgres://u:p@h/db?x=1&y=2')], 'URL=postgres://u:p@h/db?x=1&y=2\n'],
    ['unicode without whitespace stays bare', [e('FOO', 'héllo')], 'FOO=héllo\n'],
    ['order is preserved', [e('B', '1'), e('A', '2')], 'B=1\nA=2\n'],
  ]

  it.each(table)('%s', (_label, entries, expected) => {
    expect(formatDotenv(entries)).toBe(expected)
  })
})

describe('format → parse round trip', () => {
  const values = [
    'plain',
    '',
    'a b',
    ' leading and trailing ',
    'a#b',
    '#lead',
    '$HOME and ${VAR}',
    'back\\slash',
    'ends with backslash\\',
    '\\n is two chars here',
    'line1\nline2\n',
    'tab\there',
    'cr\rhere',
    'say "hi"',
    "it's",
    '"quoted"',
    "'single'",
    'mixed "q" \\ \n # $ \t end',
    '=equals=',
    'héllo 🎉 wörld',
    'a=b # not a comment',
    '  # looks like a comment',
    '\\"',
    'trailing space ',
    'newline at end\n',
    '\n',
  ]

  it('every tricky value survives', () => {
    const entries = values.map((v, i) => e(`V${i}`, v))
    const text = formatDotenv(entries)
    expect(parseDotenv(text)).toEqual(entries)
  })

  it.each(values.map(v => [JSON.stringify(v), v] as const))('value %s', (_label, v) => {
    expect(parseDotenv(formatDotenv([e('X', v)]))).toEqual([e('X', v)])
  })

  it('formatted output never contains a raw newline inside a value', () => {
    const text = formatDotenv([e('A', 'x\ny'), e('B', 'z')])
    expect(text.split('\n')).toEqual(['A="x\\ny"', 'B=z', ''])
  })
})
