/**
 * `locket setup`, `locket passphrase` and `locket enroll-touch-id [--remove]`. Owner: CLI.
 * All need a terminal: the passphrase is typed on /dev/tty, never taken from argv or stdin.
 *
 * Touch ID: `setup` and `enroll-touch-id` get a `setup` response whose `touch_id` says what happened (the agent
 * creates a Secure Enclave key, wraps the vault key to it and verifies it once through its panel, "Confirm Touch ID",
 * and the system sheet). Printed as `touch id    enrolled` / `unavailable (WHY)` / `declined` / `failed (DETAIL)`.
 * `enroll-touch-id` reports `unavailable` before asking for the passphrase when the agent's status already says so,
 * and exits 1; `declined` exits 4, `failed` exits 1. `--remove` says the backups were purged and warns that removal is
 * not revocation.
 */
import { nativePartsDisabled } from '../../bundle.js'
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { HelperStatus, Response, TouchIdOutcome } from '../../protocol.js'
import { PROTOCOL_VERSION } from '../../protocol.js'
import type { CallerContext } from '../../types.js'
import { EXIT, MIN_PASSPHRASE_CHARS, SecretsError, passphraseChars } from '../../types.js'
import { pathsFor } from '../../paths.js'
import { displayPath } from '../../scopes.js'
import { ui } from '../../ui.js'
import { pad } from '../format.js'

const MAX_ATTEMPTS = 3
const LABEL_WIDTH = 12

/** `vault       ~/…` : the setup report's label column. */
export function labelLine(label: string, text: string): string {
  return pad(label, LABEL_WIDTH) + text
}

/** Decode a prompt Buffer as NFC text and zero the Buffer. Secret material leaves Buffer form only here. */
function takePassphrase(buf: Buffer): string {
  const s = buf.toString('utf8').normalize('NFC')
  buf.fill(0)
  return s
}

function noTerminal(what: string): SecretsError {
  return new SecretsError('no_auth_method', `cannot ${what}: no terminal for the passphrase prompt`, ['run from an interactive shell'])
}

/**
 * Ask for a new passphrase twice; too short (passphraseChars, the agent's own count, which it enforces too) or
 * mismatching → warn and retry, up to three times. NFC-normalized.
 */
async function readNewPassphrase(deps: CliDeps, label: string): Promise<string> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const first = takePassphrase(await deps.readSecret(label))
    if (passphraseChars(first) < MIN_PASSPHRASE_CHARS) {
      ui.warn(`passphrase must be at least ${MIN_PASSPHRASE_CHARS} characters`)
      continue
    }
    const second = takePassphrase(await deps.readSecret(`Repeat ${label.charAt(0).toLowerCase()}${label.slice(1)}`))
    if (first === second) return first
    ui.warn('passphrases do not match' + (attempt < MAX_ATTEMPTS ? ', try again' : ''))
  }
  throw new SecretsError('invalid_request', `passphrases did not match (${MAX_ATTEMPTS} attempts)`)
}

/** `touch id    enrolled` / `touch id    unavailable (why)` / `touch id    declined` / `touch id    failed (detail)`. */
export function touchIdLine(outcome: TouchIdOutcome, detail?: string): string {
  const d = detail !== undefined && detail.trim() !== '' ? ` (${detail.trim()})` : ''
  return labelLine('touch id', `${outcome}${outcome === 'unavailable' || outcome === 'failed' ? d : ''}`)
}

/**
 * Why Touch ID cannot be enrolled from here, judged from the agent's status (a helper with `se && gui`, and a caller
 * that is not an SSH session), or null when it may work.
 */
export function touchIdUnavailable(caller: CallerContext, helper: HelperStatus | null | undefined): string | null {
  if (caller.gui !== true) return 'SSH session: run it at the Mac itself'
  if (helper === null || helper === undefined) {
    return nativePartsDisabled(process.env) ? 'helper disabled by LOCKET_HELPER=none' : 'no helper found'
  }
  if (helper.why !== undefined && helper.why !== '') return helper.why
  if (!helper.se) return 'no Secure Enclave on this Mac'
  if (!helper.gui) return 'no GUI session on the console'
  return null
}

/** The hint printed under a touch id line that did not say `enrolled`, or null. */
function touchIdHint(outcome: TouchIdOutcome, caller: CallerContext): string | null {
  if (outcome === 'declined' || outcome === 'failed') return '  locket enroll-touch-id   # try again'
  if (outcome === 'unavailable' && caller.gui !== true) return '  locket enroll-touch-id   # later, at the Mac itself'
  return null
}

function setupOutcome(deps: CliDeps, res: Response): { touch_id: TouchIdOutcome; detail?: string } {
  const out = deps.expect(res, 'setup')
  return out.detail !== undefined ? { touch_id: out.touch_id, detail: out.detail } : { touch_id: out.touch_id }
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('setup')
    .description('create the vault: choose a passphrase (typed, never on argv), then Touch ID when this Mac has it')
    .action(async () => {
      const ctx = await deps.cliContext()
      const status = await ctx.status()
      if (status.vaultExists) {
        throw new SecretsError('vault_exists', 'a vault already exists', [
          'locket agent status',
          'locket passphrase  # change the passphrase',
        ])
      }
      if (!deps.hasTty()) throw noTerminal('set up')

      const passphrase = await readNewPassphrase(deps, 'New passphrase')
      // The agent shows its panel only with a usable helper; otherwise a slow scrypt must not announce one.
      const panel = touchIdUnavailable(ctx.caller, status.helper) === null
      const res = await deps.send(ctx.client, { type: 'setup', v: PROTOCOL_VERSION, caller: ctx.caller, passphrase }, { waiting: panel })
      const touch = setupOutcome(deps, res)

      const vaultPath = pathsFor(ctx.home).vault
      ui.info(labelLine('vault', displayPath(vaultPath)))
      ui.info(labelLine('passphrase', touch.touch_id === 'enrolled' ? 'set (recovery and SSH only)' : 'set (asked at every approval)'))
      ui.info(touchIdLine(touch.touch_id, touch.detail))
      const hint = touchIdHint(touch.touch_id, ctx.caller)
      if (hint !== null) ui.info(hint)
      const read = await deps.readVaultFile(vaultPath).catch(() => null)
      if (read !== null) ui.info(labelLine('identity', `x25519:${read.identity.public_key.slice(0, 8)}…`))
      ui.info(labelLine('next', 'cd into a repository and run: locket add NAME --env ENV'))
    })

  program
    .command('enroll-touch-id')
    .description('approve with Touch ID: wrap the vault key to a Secure Enclave key (asks for the current passphrase); --remove takes it off')
    .option('--remove', 'remove the Touch ID protector; the passphrase keeps working')
    .action(async (opts: { remove?: boolean }) => {
      const ctx = await deps.cliContext()
      const status = await ctx.status()
      if (!status.vaultExists) throw new SecretsError('no_vault', 'no vault; run locket setup', ['locket setup'])
      const enrolled = status.protectors.includes('se')

      if (opts.remove === true) {
        if (!enrolled) {
          ui.info(labelLine('touch id', 'not enrolled (nothing to remove)'))
          return
        }
        if (!deps.hasTty()) throw noTerminal('remove Touch ID')
        const current = takePassphrase(await deps.readSecret('Current passphrase'))
        deps.expect(await deps.send(ctx.client, { type: 'protector_remove', v: PROTOCOL_VERSION, caller: ctx.caller, kind: 'se', current }), 'ok')
        ui.info(labelLine('touch id', 'removed (the passphrase approves; backups purged)'))
        ui.warn("removal is not revocation: a copy of the vault file made while Touch ID was enrolled still opens with this Mac's Touch ID or login password; rotate the secrets themselves if that matters")
        return
      }

      const why = touchIdUnavailable(ctx.caller, status.helper)
      if (why !== null) {
        ui.info(touchIdLine('unavailable', why))
        deps.exit(EXIT.error)
      }
      if (!deps.hasTty()) throw noTerminal('enroll Touch ID')
      if (enrolled) ui.info(labelLine('touch id', 'already enrolled; enrolling again replaces its key'))
      const current = takePassphrase(await deps.readSecret('Current passphrase'))
      const out = deps.expect(await deps.send(ctx.client, { type: 'protector_enroll', v: PROTOCOL_VERSION, caller: ctx.caller, current }), 'setup')
      ui.info(touchIdLine(out.touch_id, out.detail))
      const hint = touchIdHint(out.touch_id, ctx.caller)
      if (hint !== null) ui.info(hint)
      if (out.touch_id === 'declined') deps.exit(EXIT.denied)
      if (out.touch_id !== 'enrolled') deps.exit(EXIT.error)
    })

  program
    .command('passphrase')
    .description('change the vault passphrase (purges the backups, which wrap the same key, the 0.3 one included)')
    .action(async () => {
      const ctx = await deps.cliContext()
      if (!deps.hasTty()) throw noTerminal('change the passphrase')
      const current = takePassphrase(await deps.readSecret('Current passphrase'))
      const next = await readNewPassphrase(deps, 'New passphrase')
      deps.expect(await deps.send(ctx.client, { type: 'passphrase_change', v: PROTOCOL_VERSION, caller: ctx.caller, current, next }), 'ok')
      ui.info('passphrase changed; older backups were purged')
      ui.warn('changing the passphrase does not revoke anyone who already copied the file and knows the old one; rotate the secrets themselves if it leaked')
    })
}
