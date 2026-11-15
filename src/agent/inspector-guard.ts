/**
 * Keeps the V8 inspector out of the agent (review-v2 F1). Owner: daemon. Imported first by main.ts, before any other
 * module of the agent is loaded or evaluated.
 *
 * The agent is the only process that ever holds the vault key K. Node opens its inspector (ws://127.0.0.1:9229) on
 * SIGUSR1 by default, and any process of this user may send that signal: without this guard, one `kill -USR1` from
 * code an agent was tricked into running gives a debugger INSIDE the key holder (evaluate code, read K and every
 * decrypted value, patch the authorization), with no panel, no Touch ID and no audit line.
 *
 * - A SIGUSR1 listener replaces Node's default action, so the signal no longer opens the inspector.
 * - The agent refuses to start when an inspector is already open (`--inspect`, NODE_OPTIONS, a signal that arrived
 *   before this module ran), and ends itself when one appears later: `watchInspector` checks every 250 ms. The
 *   references it uses are taken when this module is evaluated, before anything else of the agent runs.
 *
 * The flag that removes the signal path at the native level (`--disable-sigusr1`, Node ≥ 22.14) is not used: the
 * helper's launcher check accepts exactly `node <entry>` (ARCHITECTURE §12.1) and `engines` still allows Node 22.0.
 * What is left is a window of a few milliseconds while node starts, before this module runs; a signal that lands in
 * it opens an inspector that the startup check or the watch then finds, before any request is served (K is never
 * held then). See SPEC §3 for what same-user code can still do.
 */
import inspector from 'node:inspector'

const inspectorUrl: () => string | undefined = inspector.url.bind(inspector)
const exitNow: (code: number) => never = process.exit.bind(process)
const writeErr = process.stderr.write.bind(process.stderr)

/** Replaces Node's default SIGUSR1 action (open the inspector) with nothing. */
export function ignoreInspectorSignal(): void {
  process.on('SIGUSR1', () => { /* never the inspector */ })
}

/** An inspector (debugger) is listening in this process. */
export function inspectorIsOpen(): boolean {
  return inspectorUrl() !== undefined
}

/** End the process at once (no cleanup that could run attacker code), logging one line. */
export function refuseInspector(when: 'start' | 'later'): never {
  writeErr(`${new Date().toISOString()} the V8 inspector is open in the agent (${when}); the agent refuses to run with a debugger attached\n`)
  return exitNow(1)
}

/** Check now and every `intervalMs`; the timer never keeps the process alive. */
export function watchInspector(intervalMs = 250): NodeJS.Timeout {
  if (inspectorIsOpen()) refuseInspector('start')
  const t = setInterval(() => { if (inspectorIsOpen()) refuseInspector('later') }, intervalMs)
  t.unref()
  return t
}
