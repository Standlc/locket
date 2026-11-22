/** The window rule's environment check as the app sees it (src/app/main/environment.ts; docs/electron-app.md §5.2). */
import { describe, expect, it } from 'vitest'
import { windowEnvironmentRefusals } from '../../src/app/main/environment.js'

describe('windowEnvironmentRefusals', () => {
  it('passes launchd’s environment with the Info.plist’s LSEnvironment, and NODE_EXTRA_CA_CERTS', () => {
    expect(windowEnvironmentRefusals({})).toEqual([])
    expect(windowEnvironmentRefusals({
      PATH: '/usr/bin:/bin', HOME: '/Users/me', TMPDIR: '/var/folders/x/T/', MallocNanoZone: '0', NODE_DISABLE_COMPILE_CACHE: '1',
      __CFBundleIdentifier: 'com.load-secrets.app', XPC_SERVICE_NAME: '0', NODE_EXTRA_CA_CERTS: '/Library/corp.pem', node_options: 'x',
    })).toEqual([])
  })

  it('names, sorted and without values, every NODE_, ELECTRON_ and DYLD_ variable the helper refuses', () => {
    expect(windowEnvironmentRefusals({
      NODE_OPTIONS: '--require /tmp/x.js', NODE_COMPILE_CACHE: '/tmp/cache', ELECTRON_RUN_AS_NODE: '1', DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
      NODE_DISABLE_COMPILE_CACHE: '0', NODE_: '', ELECTRON_ENABLE_LOGGING: 'secret-looking', PATH: '/usr/bin', MISSING: undefined,
    })).toEqual(['DYLD_INSERT_LIBRARIES', 'ELECTRON_ENABLE_LOGGING', 'ELECTRON_RUN_AS_NODE', 'NODE_', 'NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_OPTIONS'])
  })
})
