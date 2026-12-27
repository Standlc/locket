/** Validate approval replies at the main-process boundary. */
import { describe, expect, it } from 'vitest'
import type { PassphraseAsk } from '../../src/app/contracts.js'
import { MIN_NEW_PASSPHRASE, checkAnswer, graphemes } from '../../src/app/sheets/model.js'
import { MIN_PASSPHRASE_CHARS, passphraseChars } from '../../src/types.js'
import { validRunAnswer } from '../../src/app/sheets/run-model.js'
import { validAnswer as validTokenAnswer } from '../../src/app/sheets/token-model.js'

const ASK: PassphraseAsk = {
  title: 'Change X in api [prod]', lines: [], canGrant: true, grantLabel: 'Remember for api [prod] (writes):', untilLock: true,
  maxMinutes: 720, attemptsLeft: 3, wrong: false,
}

it('the sheets ask for at least the agent\'s minimum: the same number, and graphemes never exceed code points', () => {
  expect(MIN_NEW_PASSPHRASE).toBe(MIN_PASSPHRASE_CHARS)
  for (const s of ['correct horse', 'cafe\u0301 au lait', '\u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} family', '\u{1F1EB}\u{1F1F7}\u{1F1EB}\u{1F1F7}\u{1F1EB}\u{1F1F7}\u{1F1EB}\u{1F1F7}', 'e\u0301\u0301\u0301x']) {
    expect(graphemes(s.normalize('NFC'))).toBeLessThanOrEqual(passphraseChars(s))
  }
})

it('accepts only one invocation when approving a run', () => {
  const answer = { duration: 'once', amount: '30', unit: 'minutes' }
  expect(validRunAnswer(answer)).toBe(true)
  expect(validRunAnswer({ ...answer, duration: 'minutes:60' })).toBe(false)
})

it('a token approval can narrow the requested secrets and choose a duration up to 30 days', () => {
  const answer = { selected: [1], duration: 'custom', amount: '30', unit: 'days' }
  expect(validTokenAnswer(answer, 2)).toBe(true)
  expect(validTokenAnswer({ ...answer, amount: '31' }, 2)).toBe(false)
  expect(validTokenAnswer({ ...answer, selected: [] }, 2)).toBe(false)
  expect(validTokenAnswer({ ...answer, selected: [2] }, 2)).toBe(false)
})

describe('checkAnswer (what the main process accepts from the sheet page)', () => {
  const pass = { kind: 'passphrase' as const, ask: ASK }

  it('rebuilds a valid answer field by field', () => {
    expect(checkAnswer(pass, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15, extra: 1 }, more: 2 }))
      .toEqual({ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15 } })
    expect(checkAnswer(pass, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock', minutes: null } }))
      .toEqual({ kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock' } })
    expect(checkAnswer({ kind: 'setup' }, { kind: 'setup', passphrase: 'long enough' })).toEqual({ kind: 'setup', passphrase: 'long enough' })
    expect(checkAnswer(pass, { kind: 'cancel', passphrase: 'ignored' })).toEqual({ kind: 'cancel' })
  })

  it.each([
    [null],
    ['passphrase'],
    [{ kind: 'setup', passphrase: 'long enough' }],
    [{ kind: 'passphrase', passphrase: '' }],
    [{ kind: 'passphrase', passphrase: 7 }],
    [{ kind: 'passphrase', passphrase: 'a\u0000b' }],
    [{ kind: 'passphrase', passphrase: 'x'.repeat(4097) }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 721 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 0 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 1.5 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'forever' } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: 'until-lock' }],
  ])('refuses %j for a passphrase sheet', raw => {
    expect(checkAnswer(pass, raw)).toBeNull()
  })

  it('refuses a grant when none is offered, until-lock when not offered, and a short setup passphrase', () => {
    expect(checkAnswer({ kind: 'passphrase', ask: { ...ASK, canGrant: false } }, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15 } })).toBeNull()
    expect(checkAnswer({ kind: 'passphrase', ask: { ...ASK, untilLock: false } }, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock' } })).toBeNull()
    expect(checkAnswer({ kind: 'setup' }, { kind: 'setup', passphrase: 'short' })).toBeNull()
    expect(checkAnswer({ kind: 'setup' }, { kind: 'passphrase', passphrase: 'long enough' })).toBeNull()
  })
})
