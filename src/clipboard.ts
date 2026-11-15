/**
 * macOS clipboard. Owner: cli. Two callers: `secrets get --copy` (the CLI writes the value it received) and the agent
 * for `get` with `deliver: 'clipboard'` (the window's Copy: the value never leaves the agent; ARCHITECTURE "Request
 * handling"). Unchanged from v1.
 *
 * copyToClipboard(value, seconds): `seconds` validated as an integer in [1, 3600] first; then, over SSH (guiSession()
 * false: SSH variables, or a tmux session attached over SSH) → SecretsError('io', 'no clipboard over SSH: …') with a
 * `--reveal` hint, since the pasteboard is the Mac's, not the remote user's. Then:
 *
 * 1. The native helper (docs/m2-design.md §3/§5/§8.11; `copy` is unchanged in helper protocol 2), when findHelper()
 *    finds one (the same resolution as the agent: LOAD_SECRETS_HELPER=none disables it, no variable can name a binary,
 *    a package binary must match its recorded SHA-256) and the value is valid UTF-8 text: `load-secrets-helper copy`
 *    writes it for this Mac only (`.currentHostOnly`: Universal Clipboard does not carry it to other devices) with
 *    the `org.nspasteboard.ConcealedType` and `org.nspasteboard.TransientType` markers (clipboard managers that honour
 *    them do not record it), answers `ok` and clears the pasteboard itself after `seconds` unless something else was
 *    copied meanwhile. It runs detached with helperEnv() and survives the CLI exiting. Any helper failure (spawn
 *    error, crash, timeout, an `error` answer such as no GUI session) falls through to 2.
 * 2. pbcopy: pipe the value into `pbcopy`; non-zero exit → SecretsError('io', 'no clipboard in this session (SSH?)',
 *    ['secrets get NAME --env E --reveal']). Then spawn a detached clearer that receives the hex sha256 of the exact
 *    bytes on STDIN (never argv/env):
 *      spawn('sh', ['-c', 'read -r h; sleep "$1"; [ "$(pbpaste | shasum -a 256 | cut -d" " -f1)" = "$h" ] && pbcopy </dev/null', 'sh', String(seconds)],
 *            { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: helperEnv() })  → write hash + "\n", end stdin, unref.
 *    Binary (non-UTF-8) values always take this path: the helper refuses them (`bad_utf8`).
 *
 * The helper, pbcopy and the clearer get helperEnv() (run/spawn.ts: PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG,
 * LC_*), never process.env: `get --copy` typed inside `secrets run -- zsh` would otherwise hand every injected value
 * and NESTED_MARKER to a detached process that sleeps up to an hour. pbcopy and the clearer get the same LANG/LC_*,
 * which pbcopy and pbpaste use for the text encoding, so the clearer's hash compares like with like.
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

const CLEARER_SCRIPT = 'read -r h; sleep "$1"; [ "$(pbpaste | shasum -a 256 | cut -d" " -f1)" = "$h" ] && pbcopy </dev/null'
const MIN_SECONDS = 1
const MAX_SECONDS = 3600

function noClipboard(): SecretsError {
  return new SecretsError('io', 'no clipboard in this session (SSH?)', ['secrets get NAME --env E --reveal'])
}

/** Pipe `value` into pbcopy and wait for it to exit 0. A missing or failing pbcopy rejects with `io`. */
function pbcopy(value: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const settle = (fn: () => void): void => { if (!settled) { settled = true; fn() } }
    const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'], env: helperEnv() })
    child.once('error', () => settle(() => reject(noClipboard())))
    child.once('exit', code => settle(() => (code === 0 ? resolve() : reject(noClipboard()))))
    // EPIPE when pbcopy dies before reading: the exit handler reports the failure.
    child.stdin.once('error', () => { /* reported via exit/error */ })
    child.stdin.end(value)
  })
}

/** Detached clearer: restores an empty clipboard after `seconds` if the clipboard still holds exactly this value. */
function spawnClearer(hashHex: string, seconds: number): void {
  const clearer = spawn('sh', ['-c', CLEARER_SCRIPT, 'sh', String(seconds)], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: helperEnv(),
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
    throw new SecretsError('io', "no clipboard over SSH: the clipboard is the Mac's, not this terminal's", ['secrets get NAME --env E --reveal'])
  }
  if (await helperCopy(value, clearAfterSeconds, opts)) return 'helper'
  await pbcopy(value)
  const hashHex = createHash('sha256').update(value).digest('hex')
  spawnClearer(hashHex, clearAfterSeconds)
  return 'pbcopy'
}
