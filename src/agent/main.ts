/**
 * Agent entrypoint: `node dist/agent/main.js` (dev: `node --import <tsx loader> src/agent/main.ts`). Owner: daemon.
 * Starts the server on paths.home() (LOCKET_HOME, else the default home); exits when the server stops (a
 * `shutdown` request, the idle timeout, SIGTERM or SIGINT). Every grant and token lives in this process's memory and
 * ends with it. The umask makes every file it creates 0600 and every directory 0700. An uncaught exception is logged
 * by its code only (never a message, which could carry a value) and ends the process.
 *
 * The inspector guard comes first (review-v2 F1): its static import is evaluated before anything else, so
 * SIGUSR1 stops opening the V8 inspector as early as possible; the rest of the agent is loaded afterwards.
 */
import { ignoreInspectorSignal, requirePackagedNodeArgs, watchInspector } from './inspector-guard.js'

import { PACKAGED } from '../native/signing.js'

if (PACKAGED) requirePackagedNodeArgs('agent')
ignoreInspectorSignal()
watchInspector()

process.umask(0o077)
process.on('uncaughtException', (e: unknown) => {
  const code = (e as { code?: string; name?: string }).code ?? (e as { name?: string }).name ?? 'error'
  process.stderr.write(`${new Date().toISOString()} uncaught ${code}\n`)
  process.exit(1)
})
process.on('unhandledRejection', (e: unknown) => {
  const code = (e as { code?: string; name?: string } | null)?.code ?? (e as { name?: string } | null)?.name ?? 'error'
  process.stderr.write(`${new Date().toISOString()} unhandled rejection ${code}\n`)
  process.exit(1)
})

const { startAgent } = await import('./server.js')
const { paths } = await import('../paths.js')

const handle = await startAgent({ home: paths.home() })
const stop = () => { void handle.close() }
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.on('SIGHUP', stop)
await handle.closed
process.exit(0)
