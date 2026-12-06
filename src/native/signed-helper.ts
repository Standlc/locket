import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { HELPER_ID, layout } from '../bundle.js'
import { CODESIGN, codesignVerifyArgs } from './signing.js'

/** What identifies a file's bytes without reading them: a change of any field means it must be verified again. */
function fileIdentity(p: string): string | null {
  try {
    const st = fs.statSync(p, { bigint: true })
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
  } catch {
    return null
  }
}

/** The code-signing check of a bundled helper: true when `/usr/bin/codesign --verify` accepts `args`. */
export type CodesignVerify = (args: readonly string[], timeoutMs?: number) => boolean

const runCodesign: CodesignVerify = (args, timeoutMs = 15_000) => {
  try {
    execFileSync(CODESIGN, [...args], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' })
    return true
  } catch {
    return false
  }
}

/**
 * Real paths of bundled helpers verified in this process, with what verified them and the file identity they had:
 * a Helper re-checks the identity before every spawn and verifies again when it changed.
 */
const verified = new Map<string, { args: readonly string[]; verify: CodesignVerify; identity: string }>()

/** null when the verified helper at `p` may run now (verifying it again if its file changed); else why not. */
export function stillVerified(p: string, timeoutMs?: number): string | null {
  const v = verified.get(p)
  if (v === undefined) return null
  const now = fileIdentity(p)
  if (now !== null && now === v.identity) return null
  if (now === null || !v.verify(v.args, timeoutMs) || fileIdentity(p) !== now) {
    return 'the helper binary changed and no longer passes its code-signing check; refusing to run it'
  }
  v.identity = now
  return null
}

export function hasVerifiedHelper(file: string): boolean {
  return verified.has(file)
}

/** The helper must be a regular executable at its exact sealed bundle path, signed for the expected team. */
export function signedHelper(bundle: string, team: string | null, verify: CodesignVerify = runCodesign, timeoutMs?: number): string | null {
  if (team === null) return null
  const p = layout(bundle).helper
  try {
    if (fs.realpathSync.native(p) !== p || !fs.statSync(p).isFile()) return null
    fs.accessSync(p, fs.constants.X_OK)
  } catch {
    return null
  }
  const args = codesignVerifyArgs(p, HELPER_ID, team)
  if (args === null) return null
  const prior = verified.get(p)
  if (prior !== undefined && prior.args.every((v, i) => v === args[i])) return stillVerified(p, timeoutMs) === null ? p : null
  const identity = fileIdentity(p)
  if (identity === null || !verify(args, timeoutMs) || fileIdentity(p) !== identity) return null
  verified.set(p, { args, verify, identity })
  return p
}
