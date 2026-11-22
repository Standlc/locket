/**
 * JSON events on stdout for the tests (0.4 Log.swift): one line each, `{"type": …, …fields}`. Never a value, a
 * passphrase or a token: fields under those names (and `values`, `entries`, `editValue`, `revealedValue`, `auth`) are
 * dropped here as a backstop, at any depth.
 */
import type { Logger } from '../contracts.js'

const SECRET_KEYS = new Set(['value', 'values', 'entries', 'token', 'passphrase', 'editValue', 'revealedValue', 'auth', 'text'])

function scrub(v: unknown, depth: number): unknown {
  if (depth > 6) return '…'
  if (Array.isArray(v)) return v.map(x => scrub(x, depth + 1))
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!SECRET_KEYS.has(k)) out[k] = scrub(x, depth + 1)
    }
    return out
  }
  return v
}

export function createLogger(write: ((line: string) => void) | null = line => process.stdout.write(line + '\n')): Logger {
  return {
    event(type, fields = {}) {
      if (write === null) return
      try {
        write(JSON.stringify({ ...(scrub(fields, 0) as Record<string, unknown>), type }))
      } catch {
        // stdout closed: logging never takes the host down
      }
    },
  }
}
