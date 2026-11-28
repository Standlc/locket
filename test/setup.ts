/**
 * Global guard for every test file: no test may touch the user's real state directory, show a real Touch ID panel
 * or open the window. LOCKET_HELPER=none disables the helper and the window alike (findHelper and findWindow
 * return null). Tests that need a specific home still set LOCKET_HOME / pass `home` themselves; this only
 * replaces the default so a forgotten override lands in a throwaway sandbox.
 *
 * A suite started from inside `locket run` (or by an agent holding a token) must behave like one started from a
 * plain shell: the nested-run marker and LOCKET_TOKEN are removed, so no test passes through or presents a token
 * it did not set itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll } from 'vitest'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-guard-'))
process.env['LOCKET_HOME'] = sandbox
process.env['LOCKET_HELPER'] = 'none'
delete process.env['__LOAD_SECRETS_RUN_ENV']   // NESTED_MARKER
delete process.env['LOCKET_TOKEN']
delete process.env['SECRETS_TOKEN']            // TOKEN_ENV

afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true })
})
