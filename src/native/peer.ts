/**
 * Kernel peer identity and session-root exits (ARCHITECTURE §8.1, §8.2). Owner: daemon (workflow B) → helper
 * (workflow C: defaultPeerIdentityProvider returns the kernel provider whenever a helper is found).
 *
 * - validatePeerAnswer is the daemon's check of a `peer` answer: bounds (helper.ts parsePeerAnswer), then the §8.1
 *   rules: chain[0] is the audited peer (same pid and pidversion, link `peer`); every `parent` link has
 *   child.ppid = parent.pid and child.puniqueid = parent.uniqueid; every `adopted` link has parent.pid = 1 and
 *   child.ppid = 1; the last item is launchd; markers are specs that were sent, never duplicated, and only on a
 *   readable environment; the peer's euid is ours. Anything else fails closed (`helper_failed`).
 * - Fail closed everywhere: no helper → no provider (every identified request is `no_helper`); a helper error, the
 *   deadline, a crash, a malformed or failed answer → `helper_failed`; an incomplete chain → its reason. Only a
 *   client that left before the capture (`peer_gone`) resolves null (the request is skipped as client_gone).
 * - There is no `ps` path anywhere: a pid a client reports about itself never decides anything.
 */
import type net from 'node:net'
import type { PeerIdentity, PeerIdentityProvider, ProcessExitWatcher, ProcessRef, UnverifiedReason } from '../types.js'
import { unverifiedText } from '../agent/detect.js'
import type { Helper, HelperWatch, ProcExitWhy } from './helper.js'
import { newWatchId, parsePeerAnswer } from './helper.js'

/** `{verified: false, reason, detail: unverifiedText(reason)}`. */
export function unverifiedIdentity(reason: UnverifiedReason): Extract<PeerIdentity, { verified: false }> {
  return { verified: false, reason, detail: unverifiedText(reason) }
}

export type PeerAnswerCheck =
  | { kind: 'verified'; identity: Extract<PeerIdentity, { verified: true }> }
  | { kind: 'peer_gone' }
  | { kind: 'incomplete'; reason: 'pid_reused' | 'link_broken' | 'too_deep' }
  /** `why` names the failed check, for the agent log and tests (never shown as a panel line). */
  | { kind: 'invalid'; why: string }

/** Every check of §8.1, saying which one failed. Pure. */
export function inspectPeerAnswer(raw: unknown, sent: { markers: readonly string[]; uid: number }): PeerAnswerCheck {
  const parsed = parsePeerAnswer(raw)
  if (!parsed.ok) return { kind: 'invalid', why: parsed.why }
  const a = parsed.answer
  if (!a.complete) return a.reason === 'peer_gone' ? { kind: 'peer_gone' } : { kind: 'incomplete', reason: a.reason }
  const chain = a.chain
  const first = chain[0]!
  if (first.pid !== a.peer.pid || first.pidversion !== a.peer.pidversion) return { kind: 'invalid', why: 'chain[0] is not the audited peer' }
  if (first.link !== 'peer') return { kind: 'invalid', why: 'chain[0].link' }
  for (let i = 1; i < chain.length; i++) {
    const child = chain[i - 1]!
    const parent = chain[i]!
    if (parent.link === 'parent') {
      if (child.ppid !== parent.pid || child.puniqueid !== parent.uniqueid) return { kind: 'invalid', why: `chain[${i}] is not the parent of chain[${i - 1}]` }
    } else if (parent.link === 'adopted') {
      if (parent.pid !== 1 || child.ppid !== 1) return { kind: 'invalid', why: `chain[${i}] is an adoption by a process other than launchd` }
    } else {
      return { kind: 'invalid', why: `chain[${i}].link` }
    }
    if (parent.pid === 1 && i !== chain.length - 1) return { kind: 'invalid', why: 'launchd is not the last item' }
  }
  if (chain[chain.length - 1]!.pid !== 1) return { kind: 'invalid', why: 'the chain does not end at launchd' }
  const allowed = new Set(sent.markers)
  for (const [i, p] of chain.entries()) {
    if (p.markers.length > 0 && p.env !== 'read') return { kind: 'invalid', why: `chain[${i}] has markers without a readable environment` }
    if (new Set(p.markers).size !== p.markers.length) return { kind: 'invalid', why: `chain[${i}].markers repeats a spec` }
    if (!p.markers.every(m => allowed.has(m))) return { kind: 'invalid', why: `chain[${i}].markers has a spec that was not sent` }
  }
  if (a.peer.euid !== sent.uid) return { kind: 'invalid', why: 'the peer runs as another user' }
  return { kind: 'verified', identity: { verified: true, peer: { pid: a.peer.pid, pidversion: a.peer.pidversion, uid: a.peer.euid }, chain,
    ...(a.trustedCLI === true ? { trustedCLI: true } : {}),
    ...(a.nativeWindow === true ? { nativeWindow: true } : {}) } }
}

/**
 * The full §8.1 mapping of a helper answer onto what the provider resolves: verified; null for `peer_gone`;
 * `{verified: false}` with the incomplete reason; `helper_failed` for an error answer, a malformed answer or a
 * failed check.
 */
export function identityFromPeerAnswer(raw: unknown, sent: { markers: readonly string[]; uid: number }): PeerIdentity | null {
  const c = inspectPeerAnswer(raw, sent)
  switch (c.kind) {
    case 'verified': return c.identity
    case 'peer_gone': return null
    case 'incomplete': return unverifiedIdentity(c.reason)
    default: return unverifiedIdentity('helper_failed')
  }
}

/**
 * ARCHITECTURE §7's pure check, as a PeerIdentity: identityFromPeerAnswer, except that `peer_gone` (which has no
 * PeerIdentity form) is `helper_failed`. A provider uses identityFromPeerAnswer so a client that left is skipped.
 */
export function validatePeerAnswer(raw: unknown, sent: { markers: readonly string[]; uid: number }): PeerIdentity {
  return identityFromPeerAnswer(raw, sent) ?? unverifiedIdentity('helper_failed')
}

export interface HelperPeerOptions {
  /** Our uid (default process.getuid()); the peer must run as it. */
  uid?: number
  /** Told the helper failure code or the failed check of each `helper_failed` (the agent log: never a body). */
  onFailure?: (why: string) => void
}

/**
 * The provider over the helper's `peer` subcommand (§8.1): one helper process per identified request, the accepted
 * socket as its fd 3, resumed afterwards (helper.ts). Never rejects. close() kills every call still running (they
 * resolve `helper_failed`) and makes later calls `helper_failed` at once.
 */
export function helperPeerIdentityProvider(helper: Helper, opts: HelperPeerOptions = {}): PeerIdentityProvider<net.Socket> {
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1)
  const running = new Set<AbortController>()
  let closed = false
  const failed = (why: string): PeerIdentity => {
    try {
      opts.onFailure?.(why)
    } catch {
      // A logging problem never changes the answer.
    }
    return unverifiedIdentity('helper_failed')
  }
  return {
    kind: 'kernel',
    async identify(conn: net.Socket, { markers }: { markers: readonly string[] }): Promise<PeerIdentity | null> {
      if (closed) return failed('the peer identity provider is closed')
      const ac = new AbortController()
      running.add(ac)
      try {
        const sent = [...markers]
        const answer = await helper.peer(conn, sent, { signal: ac.signal })
        if (answer.type === 'error') return failed(answer.code)
        const c = inspectPeerAnswer(answer, { markers: sent, uid })
        switch (c.kind) {
          case 'verified': return c.identity
          case 'peer_gone': return null
          case 'incomplete': return unverifiedIdentity(c.reason)
          default: return failed(c.why)
        }
      } catch {
        return failed('internal')
      } finally {
        running.delete(ac)
      }
    },
    async close(): Promise<void> {
      closed = true
      for (const ac of running) ac.abort()
      running.clear()
    },
  }
}

/**
 * The provider the agent uses by default (§8.1): the kernel provider over the helper's `peer` subcommand when a
 * helper was found (findHelper: pinned, never named by the environment), else null. Fail closed either way: null
 * makes every identified request `{verified: false, reason: 'no_helper'}` (status.peerIdentity `none`), and a helper
 * that cannot answer `peer` (an old build, a crash, the deadline) makes each such request `helper_failed`.
 */
export function defaultPeerIdentityProvider(opts: { helper: Helper | null }): PeerIdentityProvider<net.Socket> | null {
  return opts.helper === null || opts.helper === undefined ? null : helperPeerIdentityProvider(opts.helper)
}

/** The watcher the agent builds over its own lock watch, with what it needs beyond ProcessExitWatcher. */
export interface HelperExitWatcher extends ProcessExitWatcher {
  /** Re-reads the current HelperWatch and, once it is ready, (re)sends every live watch. The agent may call it after
   *  it (re)started its watch; a poll does the same every RESYNC_MS while watches wait for a running one. */
  sync(): void
  /** Number of live watches (not yet fired or stopped). */
  readonly size: number
  /** Stops polling and forgets every watch (agent shutdown). Nothing fires afterwards. */
  close(): void
}

/** How often watches waiting for a running `watch` look for one. */
export const RESYNC_MS = 500

/**
 * §8.2: session-root exits through the helper's long-running `watch` (`watch_pid` / `unwatch_pid` / `proc_exit`).
 * `watch()` is the agent's current HelperWatch, or null while none runs (K not held, the helper missing or failed).
 * Each ProcessExitWatcher.watch() gets its own id; `onExit` fires once, on `exit` or `gone` (a reused pid or a process
 * already gone is `gone` at once: the helper arms the event and then checks uniqueid). When the watch ends, every
 * live watch is sent again to the next one once it is ready. Timeliness only: the authority is insideSession().
 */
export function helperExitWatcher(watch: () => HelperWatch | null): HelperExitWatcher {
  interface Entry { ref: ProcessRef; onExit: () => void; sentTo: HelperWatch | null }
  const entries = new Map<string, Entry>()
  let current: HelperWatch | null = null
  let currentReady = false
  let poll: NodeJS.Timeout | null = null
  let closed = false

  const fire = (id: string, why: ProcExitWhy): void => {
    void why
    const e = entries.get(id)
    if (e === undefined) return
    entries.delete(id)
    if (entries.size === 0) stopPolling()
    try {
      e.onExit()
    } catch {
      // The agent's handler must not break the watcher.
    }
  }
  const send = (w: HelperWatch): void => {
    for (const [id, e] of entries) {
      if (e.sentTo === w) continue
      if (w.watchPid(id, e.ref.pid, e.ref.uniqueid)) e.sentTo = w
    }
  }
  const stopPolling = (): void => {
    if (poll !== null) clearInterval(poll)
    poll = null
  }
  const startPolling = (): void => {
    if (poll !== null || closed || entries.size === 0) return
    poll = setInterval(sync, RESYNC_MS)
    poll.unref()
  }
  function adopt(w: HelperWatch): void {
    current = w
    currentReady = false
    w.onProcExit = fire
    void w.ready.then(ok => {
      if (closed || current !== w) return
      if (!ok) {
        current = null
        startPolling()
        return
      }
      currentReady = true
      send(w)
      stopPolling()
    })
    void w.exited.then(() => {
      if (closed || current !== w) return
      current = null
      currentReady = false
      for (const e of entries.values()) if (e.sentTo === w) e.sentTo = null
      startPolling()
    })
  }
  function sync(): void {
    if (closed) return
    let w: HelperWatch | null = null
    try {
      w = watch()
    } catch {
      w = null
    }
    if (w !== null && w !== current) adopt(w)
    else if (w !== null && currentReady) send(w)
    if (w === null || !currentReady) startPolling()
  }

  return {
    watch(ref: ProcessRef, onExit: () => void): { stop(): void } {
      if (closed) return { stop: () => undefined }
      const id = newWatchId()
      entries.set(id, { ref: { pid: ref.pid, uniqueid: ref.uniqueid, start: ref.start }, onExit, sentTo: null })
      sync()
      return {
        stop(): void {
          const e = entries.get(id)
          if (e === undefined) return
          entries.delete(id)
          if (e.sentTo !== null) e.sentTo.unwatchPid(id)
          if (entries.size === 0) stopPolling()
        },
      }
    },
    sync,
    get size(): number {
      return entries.size
    },
    close(): void {
      closed = true
      stopPolling()
      if (current !== null && current.onProcExit === fire) current.onProcExit = null
      entries.clear()
    },
  }
}
