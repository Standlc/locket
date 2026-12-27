/**
 * macOS clipboard. Owner: cli. Two callers: `locket get --copy` (the CLI writes the value it received) and the agent
 * for `get` with `deliver: 'clipboard'` (the window's Copy: the value never leaves the agent; ARCHITECTURE "Request
 * handling").
 *
 * copyToClipboard(value, seconds): `seconds` validated as an integer in [1, 3600] first; then, over SSH (guiSession()
 * false: SSH variables, or a tmux session attached over SSH) → SecretsError('io', 'no clipboard over SSH: …') with a
 * `--reveal` hint, since the pasteboard is the Mac's, not the remote user's. Then:
 *
 * 1. The native helper (docs/m2-design.md §3/§5/§8.11; `copy` is unchanged in helper protocol 2), when there is one
 *    and the value is valid UTF-8 text. The CLI's is findHelper()'s (LOCKET_HELPER=none disables it, no variable can
 *    name a binary, a bundled helper must pass its code-signing check); the agent passes its own (server.ts
 *    clipboardHelperPath: a packaged agent always passes the bundle's signed helper, even under LOCKET_HELPER=none,
 *    which whoever starts the agent can set). `locket-helper copy` writes it for this Mac only (`.currentHostOnly`:
 *    Universal Clipboard does not carry it to other devices) with the `org.nspasteboard.ConcealedType` and
 *    `org.nspasteboard.TransientType` markers (clipboard managers that honour them do not record it), answers `ok` and
 *    clears the pasteboard itself after `seconds` unless something else was copied meanwhile. It runs detached with helperEnv() and survives the CLI exiting. Any helper failure (spawn
 *    error, crash, timeout, an `error` answer such as no GUI session) falls through to 2.
 * 2. pbcopy: pipe the value into /usr/bin/pbcopy; non-zero exit → SecretsError('io', 'no clipboard in this session
 *    (SSH?)', ['locket get NAME --env E --reveal']). Then spawn a detached clearer that receives the hex sha256 of
 *    the exact bytes on STDIN (never argv/env):
 *      spawn('/bin/sh', ['-c', CLEARER_SCRIPT, 'sh', String(seconds)],
 *            { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: fallbackEnv(value) })  → write hash + "\n", end stdin, unref.
 *    CLEARER_SCRIPT = 'read -r h; /bin/sleep "$1"; [ "$(/usr/bin/pbpaste | /usr/bin/shasum -a 256 | /usr/bin/cut -d" " -f1)" = "$h" ] && /usr/bin/pbcopy </dev/null'
 *    Binary (non-UTF-8) values always take this path: the helper refuses them (`bad_utf8`). This path writes none of
 *    the helper's markers: clipboard managers may record the value and Universal Clipboard may carry it.
 *
 * Every program of the pbcopy path is named by its absolute path, and runs with PATH=/usr/bin:/bin (FALLBACK_PATH):
 * the agent's PATH is whatever its starter had, and any process of the user can stop the agent (`locket agent stop`)
 * and start it again with a PATH whose first `pbcopy` receives the next value the window copies.
 *
 * The helper gets helperEnv() (run/spawn.ts: PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, LC_*), pbcopy and the
 * clearer fallbackEnv() (the same with PATH replaced), never process.env: `get --copy` typed inside `locket run -- zsh`
 * would otherwise hand every injected value and NESTED_MARKER to a detached process that sleeps up to an hour.
 * pbcopy and the clearer get the same LANG/LC_*, which pbcopy and pbpaste use for the text encoding, so the clearer's
 * hash compares like with like. Bytes that are not valid in the locale's encoding do not round-trip, though: under a
 * UTF-8 locale pbcopy reads them as Mac OS Roman and pbpaste writes that text back as UTF-8, other bytes, so the
 * clearer never cleared a binary value (observed on macOS 26). A value that is not UTF-8 therefore gets LC_ALL=C for
 * both: pbcopy stores the same text as under a UTF-8 locale, and pbpaste gives back each of the 256 byte values.
 * Nothing else is interpolated. Best effort either way: clipboard managers that ignore the markers may retain a copy,
 * and so may Universal Clipboard on the pbcopy path.
 */
import { isUtf8 } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { SecretsError } from './types.js'
import { helperEnv } from './run/spawn.js'
import { guiSession } from './agent/client.js'
import { Helper, findHelper } from './native/helper.js'
import type { HelperOptions } from './native/helper.js'

/** The pbcopy path's programs, by absolute path (see the header). */
export const PBCOPY = '/usr/bin/pbcopy'
export const SH = '/bin/sh'
/** `read` and `[` are sh builtins; every other command is absolute. `$1` is the delay, the hash comes on stdin. */
export const CLEARER_SCRIPT =
  'read -r h; /bin/sleep "$1"; [ "$(/usr/bin/pbpaste | /usr/bin/shasum -a 256 | /usr/bin/cut -d" " -f1)" = "$h" ] && /usr/bin/pbcopy </dev/null'
/** PATH for pbcopy and the clearer, whatever PATH started this process. */
export const FALLBACK_PATH = '/usr/bin:/bin'
const MIN_SECONDS = 1
const MAX_SECONDS = 3600

/** The environment of pbcopy and the clearer: helperEnv() with FALLBACK_PATH, plus LC_ALL=C for a value that is not UTF-8 (see the header). */
export function fallbackEnv(value: Buffer): Record<string, string> {
  return helperEnv({ PATH: FALLBACK_PATH, ...(isUtf8(value) ? {} : { LC_ALL: 'C' }) })
}

function noClipboard(): SecretsError {
  return new SecretsError('io', 'no clipboard in this session (SSH?)', ['locket get NAME --env E --reveal'])
}

/** Pipe `value` into pbcopy and wait for it to exit 0. A missing or failing pbcopy rejects with `io`. */
function pbcopy(file: string, value: Buffer, env: Record<string, string>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const settle = (fn: () => void): void => { if (!settled) { settled = true; fn() } }
    const child = spawn(file, [], { stdio: ['pipe', 'ignore', 'ignore'], env })
    child.once('error', () => settle(() => reject(noClipboard())))
    child.once('exit', code => settle(() => (code === 0 ? resolve() : reject(noClipboard()))))
    // EPIPE when pbcopy dies before reading: the exit handler reports the failure.
    child.stdin.once('error', () => { /* reported via exit/error */ })
    child.stdin.end(value)
  })
}

/** Detached clearer: restores an empty clipboard after `seconds` if the clipboard still holds exactly this value. */
function spawnClearer(file: string, hashHex: string, seconds: number, env: Record<string, string>): void {
  const clearer = spawn(file, ['-c', CLEARER_SCRIPT, 'sh', String(seconds)], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env,
  })
  clearer.once('error', () => { /* best effort */ })
  clearer.stdin.once('error', () => { /* best effort */ })
  clearer.stdin.end(hashHex + '\n')
  clearer.unref()
}

/** Which path wrote the clipboard. */
export type ClipboardMethod = 'helper' | 'pbcopy'

export interface ClipboardOptions {
  /** Whether this process sits at the Mac's screen. Default guiSession(); false → refused (SSH). */
  gui?: boolean
  /** Extra (tests): the helper binary; null = no helper. Default: findHelper(). */
  helper?: string | null
  /** Extra (tests): Helper options (FAKE_HELPER_* variables for the fake helper). */
  helperOptions?: HelperOptions
  /** Extra (tests): the pbcopy path's pbcopy and sh. Default PBCOPY and SH; the clearer's own commands stay absolute. */
  fallback?: { pbcopy: string; sh: string }
}

/** The helper's concealed + transient write; false when there is no usable helper or it failed. */
async function helperCopy(value: Buffer, seconds: number, opts: ClipboardOptions): Promise<boolean> {
  const helperPath = opts.helper !== undefined ? opts.helper : findHelper()
  if (helperPath === null || !isUtf8(value)) return false
  let helper: Helper
  try {
    helper = new Helper(helperPath, opts.helperOptions)
  } catch {
    return false
  }
  const r = await helper.copy(value, seconds)
  return r.type === 'ok'
}

export async function copyToClipboard(value: Buffer, clearAfterSeconds: number, opts: ClipboardOptions = {}): Promise<ClipboardMethod> {
  if (!Number.isInteger(clearAfterSeconds) || clearAfterSeconds < MIN_SECONDS || clearAfterSeconds > MAX_SECONDS) {
    throw new SecretsError(
      'invalid_request',
      `clipboard clear delay must be an integer between ${MIN_SECONDS} and ${MAX_SECONDS} seconds (got ${String(clearAfterSeconds)})`,
    )
  }
  if (!(opts.gui ?? guiSession())) {
    throw new SecretsError('io', "no clipboard over SSH: the clipboard is the Mac's, not this terminal's", ['locket get NAME --env E --reveal'])
  }
  if (await helperCopy(value, clearAfterSeconds, opts)) return 'helper'
  const env = fallbackEnv(value)
  await pbcopy(opts.fallback?.pbcopy ?? PBCOPY, value, env)
  const hashHex = createHash('sha256').update(value).digest('hex')
  spawnClearer(opts.fallback?.sh ?? SH, hashHex, clearAfterSeconds, env)
  return 'pbcopy'
}
