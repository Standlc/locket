/**
 * The packaged helper starts Node with --disable-sigusr1 to close the signal path before JavaScript runs.
 * Both packaged entries reject other Node arguments before handling commands. The source agent also guards
 * SIGUSR1 in JavaScript, and both credential-bearing release processes monitor for an open inspector.
 */
import inspector from 'node:inspector'

const inspectorUrl: () => string | undefined = inspector.url.bind(inspector)
const exitNow: (code: number) => never = process.exit.bind(process)
const writeErr = process.stderr.write.bind(process.stderr)

type GuardedProcess = 'agent' | 'CLI'

/** Enforce the fixed arguments supplied by the signed packaged launcher. */
export function requirePackagedNodeArgs(role: GuardedProcess): void {
  if (process.execArgv.length === 1 && process.execArgv[0] === '--disable-sigusr1') return
  writeErr(`Start the packaged Locket ${role} through its installed launcher.\n`)
  exitNow(1)
}

/** Replaces Node's default SIGUSR1 action (open the inspector) with nothing. */
export function ignoreInspectorSignal(): void {
  process.on('SIGUSR1', () => { /* never the inspector */ })
}

/** An inspector (debugger) is listening in this process. */
export function inspectorIsOpen(): boolean {
  return inspectorUrl() !== undefined
}

/** End the process at once (no cleanup that could run attacker code), logging one line. */
export function refuseInspector(when: 'start' | 'later', role: GuardedProcess = 'agent'): never {
  writeErr(`${new Date().toISOString()} the V8 inspector is open in the ${role} (${when}); the ${role} refuses to run with a debugger attached\n`)
  return exitNow(1)
}

/** Check now and every `intervalMs`; the timer never keeps the process alive. */
export function watchInspector(intervalMs = 250, role: GuardedProcess = 'agent'): NodeJS.Timeout {
  if (inspectorIsOpen()) refuseInspector('start', role)
  const t = setInterval(() => { if (inspectorIsOpen()) refuseInspector('later', role) }, intervalMs)
  t.unref()
  return t
}
