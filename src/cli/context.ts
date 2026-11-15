/**
 * Per-command bootstrap shared by every CLI command. Owner: CLI (with unlock.ts).
 * cliContext(command): home = homeDir(); caller = currentCaller(command) with `client: 'cli'`; client =
 * AgentClient.connect({home}) (auto-starts the agent). Also exposes `status()` (cached per process) so commands can
 * read settings (clipboard seconds), vaultExists and the helper's state.
 *
 * The cache lives on the context (one context per CLI process); a failed fetch is not cached, so the next call
 * asks the agent again.
 *
 * agentCommand(): the argv the window host saves to start the agent when it finds none (WindowLaunch.agentCommand,
 * ARCHITECTURE "The window"): node's execPath and the agent entry next to this file (dist/agent/main.js), or, when the
 * CLI runs from source through tsx, `--import <tsx loader URL> <repo>/src/agent/main.ts` (the only dev form the host
 * accepts). The entry is realpath'd: the host compares it with the agent entry of its own installation.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AgentClient, currentCaller } from '../agent/client.js'
import { PROTOCOL_VERSION } from '../protocol.js'
import type { StatusResponse } from '../protocol.js'
import type { CallerContext } from '../types.js'
import { homeDir } from '../paths.js'
import { expect } from './unlock.js'

export interface CliContext {
  home: string
  caller: CallerContext
  client: AgentClient
  /** `status` response, fetched once and cached. */
  status(): Promise<StatusResponse>
}

export async function cliContext(command?: string[]): Promise<CliContext> {
  const home = homeDir()
  const [reported, client] = await Promise.all([currentCaller(command), AgentClient.connect({ home })])
  // Protocol 2: every caller says which client it is (the window host sends 'window').
  const caller: CallerContext = { ...reported, client: 'cli' }
  let cached: Promise<StatusResponse> | null = null
  return {
    home,
    caller,
    client,
    status(): Promise<StatusResponse> {
      if (cached === null) {
        const p = client.request({ type: 'status', v: PROTOCOL_VERSION }).then(r => expect(r, 'status'))
        p.catch(() => { if (cached === p) cached = null })
        cached = p
      }
      return cached
    },
  }
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

/** WindowLaunch.agentCommand for this installation (see the module header). */
export function agentCommand(): string[] {
  const here = fileURLToPath(import.meta.url)   // …/dist/cli/context.js | …/src/cli/context.ts
  const isTs = here.endsWith('.ts')
  const entry = realpathOr(path.join(path.dirname(here), '..', 'agent', isTs ? 'main.ts' : 'main.js'))
  if (!isTs) return [process.execPath, entry]
  let loader: string
  try {
    loader = pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href
  } catch {
    return [process.execPath, entry]
  }
  return [process.execPath, '--import', loader, entry]
}
