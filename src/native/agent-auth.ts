import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import type net from 'node:net'
import os from 'node:os'
import { defaultVaultHome } from '../paths.js'
import { AGENT_PREFACE } from '../protocol.js'
import { shellJoin } from '../resolve.js'
import { signedHelper } from './signed-helper.js'

const MAX_VERIFY_MS = 5_000
export const AGENT_TRUST_FAILURE = 'Locket could not authenticate the agent for this vault. An agent from another version of Locket may still be running. Stop it from a terminal, then try again.'

/**
 * The command that stops the agent of `home`, ready to paste. The CLI's reader is in the shell that ran it, so the default
 * vault needs no LOCKET_HOME. The app passes its own `launcher`: its reader may never have installed the command, and
 * their terminal may export the LOCKET_HOME of another vault.
 */
export function stopAgentHint(home: string, launcher?: string): string {
  if (launcher === undefined && home === defaultVaultHome(os.homedir())) return 'locket agent stop'
  return `LOCKET_HOME=${shellJoin([home])} ${shellJoin([launcher ?? 'locket'])} agent stop`
}

export type AgentAuthenticator = (socket: net.Socket, timeoutMs: number) => Promise<void>

function refuse(): Error {
  return Object.assign(new Error(AGENT_TRUST_FAILURE), { code: 'EAGENTTRUST' })
}

async function readPreface(socket: net.Socket, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && !socket.destroyed) {
    const byte = socket.read(1) as Buffer | null
    if (byte !== null) {
      if (byte[0] !== AGENT_PREFACE || socket.readableLength !== 0) throw refuse()
      return
    }
    await once(socket, 'readable', { signal })
    if (socket.readableEnded) break
  }
  throw refuse()
}

/** fd 3 is the connected socket. Only the canonical expected vault directory goes to the verifier's stdin. */
function verifyAgent(helper: string, socket: net.Socket, home: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(helper, ['verify-agent'], {
      stdio: ['pipe', 'pipe', 'ignore', socket], env: { PATH: '/usr/bin:/bin' },
      signal, killSignal: 'SIGKILL',
    })
    let text = ''
    child.stdin!.on('error', () => undefined)
    child.on('error', () => resolve(false))
    child.stdout!.setEncoding('utf8').on('data', (part: string) => {
      if (text.length + part.length > 1024) { child.kill('SIGKILL'); resolve(false); return }
      text += part
    })
    child.on('close', code => {
      try { resolve(code === 0 && JSON.parse(text)?.type === 'ok') } catch { resolve(false) }
    })
    child.stdin!.end(JSON.stringify({ home }) + '\n')
  })
}

/** Only the calling build decides whether authentication is mandatory. Missing release inputs always refuse. */
export function releaseAgentAuthenticator(bundle: string | null, team: string | null, home: string): AgentAuthenticator {
  return async (socket, timeoutMs) => {
    const deadline = performance.now() + Math.min(timeoutMs, MAX_VERIFY_MS)
    const remaining = () => Math.ceil(deadline - performance.now())
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    socket.once('close', abort)
    const timer = setTimeout(abort, Math.max(1, remaining()))
    try {
      if (bundle === null || team === null || remaining() <= 0) throw refuse()
      await readPreface(socket, controller.signal)
      if (remaining() <= 0) throw refuse()
      const expectedHome = fs.realpathSync.native(home)
      const helper = signedHelper(bundle, team, undefined, remaining())
      if (helper === null || remaining() <= 0) throw refuse()
      if (!await verifyAgent(helper, socket, expectedHome, controller.signal)) throw refuse()
      if (remaining() <= 0 || socket.destroyed || socket.readableLength !== 0) throw refuse()
    } catch {
      socket.destroy()
      throw refuse()
    } finally {
      clearTimeout(timer)
      socket.removeListener('close', abort)
    }
  }
}
