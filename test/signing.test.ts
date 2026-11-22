/**
 * src/native/signing.ts: TEAM as committed (null: build-app.mjs sets it only inside the bundle), the code requirement
 * of §5, and the `/usr/bin/codesign --verify` command findHelper runs (pure construction; nothing is executed here).
 */
import { describe, expect, it } from 'vitest'
import { CODESIGN, SIGNING_TEAM, TEAM_ID_RE, codeRequirement, codesignVerifyArgs } from '../src/native/signing.js'

describe('signing', () => {
  it('the committed TEAM is null and codesign is /usr/bin/codesign', () => {
    expect(SIGNING_TEAM).toBeNull()
    expect(CODESIGN).toBe('/usr/bin/codesign')
  })

  it('a Team ID is exactly 10 uppercase alphanumerics', () => {
    for (const ok of ['ABCDE12345', '0123456789', 'ZZZZZZZZZZ']) expect(TEAM_ID_RE.test(ok), ok).toBe(true)
    for (const bad of ['abcde12345', 'ABCDE1234', 'ABCDE123456', 'ABCDE 1234', 'ABCDE-1234', '', 'ABCDE12345\n', '"ABCDE1234']) {
      expect(TEAM_ID_RE.test(bad), JSON.stringify(bad)).toBe(false)
    }
  })

  it('the requirement of §5: anchor apple generic, the leaf OU and the identifier', () => {
    expect(codeRequirement('com.load-secrets.helper', 'ABCDE12345'))
      .toBe('anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" and identifier "com.load-secrets.helper"')
    expect(codeRequirement('com.load-secrets.helper', 'abcde12345')).toBeNull()
    expect(codeRequirement('com.load-secrets.helper', 'ABCDE12345" or anchor apple generic and identifier "x')).toBeNull()
    expect(codeRequirement('x" or true or identifier "y', 'ABCDE12345')).toBeNull()
    expect(codeRequirement('', 'ABCDE12345')).toBeNull()
  })

  it('codesign --verify --strict -R =REQUIREMENT FILE, for an absolute file only', () => {
    expect(codesignVerifyArgs('/Applications/Load Secrets.app/Contents/Helpers/load-secrets-helper', 'com.load-secrets.helper', 'ABCDE12345')).toEqual([
      '--verify', '--strict', '-R',
      '=anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" and identifier "com.load-secrets.helper"',
      '/Applications/Load Secrets.app/Contents/Helpers/load-secrets-helper',
    ])
    expect(codesignVerifyArgs('-R', 'com.load-secrets.helper', 'ABCDE12345'), 'never an option in the file slot').toBeNull()
    expect(codesignVerifyArgs('relative/helper', 'com.load-secrets.helper', 'ABCDE12345')).toBeNull()
    expect(codesignVerifyArgs('/x', 'com.load-secrets.helper', 'nope')).toBeNull()
  })
})
