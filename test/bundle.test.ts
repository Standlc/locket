/**
 * src/bundle.ts: the layout of `Load Secrets.app` (docs/electron-app.md §3) and BUNDLE from a real path. Pure path
 * arithmetic: BUNDLE is found only at the exact place below Contents, in a directory named `Load Secrets.app`.
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_BUNDLE_ID, APP_EXECUTABLE, APP_NAME, DEV_APP_BUNDLE_ID, DEV_APP_EXECUTABLE, DEV_APP_NAME, DEV_APP_REL, DEV_BUILD_REL,
  HELPER_ID, HELPER_NAME, NODE_ID, bundleOfCliModule, bundleOfMainExecutable, bundleOfNode, layout,
} from '../src/bundle.js'

const B = '/Applications/Load Secrets.app'

describe('bundle layout (§3)', () => {
  it('names and identifiers', () => {
    expect([APP_NAME, APP_EXECUTABLE, APP_BUNDLE_ID]).toEqual(['Load Secrets.app', 'Load Secrets', 'com.load-secrets.app'])
    expect([NODE_ID, HELPER_ID, HELPER_NAME]).toEqual(['com.load-secrets.node', 'com.load-secrets.helper', 'load-secrets-helper'])
    expect([DEV_APP_NAME, DEV_APP_BUNDLE_ID, DEV_APP_EXECUTABLE]).toEqual(['Load Secrets Dev.app', 'com.load-secrets.app.dev', 'Electron'])
    expect(DEV_APP_REL).toBe(path.join('.tmp-dist', 'electron-dev', 'Load Secrets Dev.app'))
    expect(DEV_BUILD_REL).toBe(path.join('.tmp-dist', 'electron-dev', 'build'))
  })

  it('layout(BUNDLE): every path of §3', () => {
    expect(layout(B)).toEqual({
      bundle: B,
      mainExecutable: `${B}/Contents/MacOS/Load Secrets`,
      node: `${B}/Contents/Helpers/node`,
      helper: `${B}/Contents/Helpers/load-secrets-helper`,
      cliRoot: `${B}/Contents/Resources/cli`,
      agentEntry: `${B}/Contents/Resources/cli/dist/agent/main.js`,
      cliEntry: `${B}/Contents/Resources/cli/dist/cli/main.js`,
      launcher: `${B}/Contents/Resources/bin/secrets`,
      asar: `${B}/Contents/Resources/app.asar`,
    })
  })

  it('BUNDLE from the main executable, the bundled node and a CLI module', () => {
    expect(bundleOfMainExecutable(`${B}/Contents/MacOS/Load Secrets`)).toBe(B)
    expect(bundleOfNode(`${B}/Contents/Helpers/node`)).toBe(B)
    expect(bundleOfCliModule(`${B}/Contents/Resources/cli/dist/native/helper.js`, 'native', 'helper.js')).toBe(B)
    expect(bundleOfCliModule(`${B}/Contents/Resources/cli/dist/window/launch.js`, 'window', 'launch.js')).toBe(B)
    expect(bundleOfNode('/Load Secrets.app/Contents/Helpers/node')).toBe('/Load Secrets.app')
    const round = layout('/Users/me/Applications/Load Secrets.app')
    expect(bundleOfMainExecutable(round.mainExecutable)).toBe(round.bundle)
    expect(bundleOfNode(round.node)).toBe(round.bundle)
  })

  it('null anywhere else: another bundle name, another place, a relative path, the wrong module', () => {
    for (const p of [
      '/Applications/Load Secrets 2.app/Contents/Helpers/node',
      '/Applications/Electron.app/Contents/Helpers/node',
      '/Applications/Load Secrets.app/Contents/MacOS/node',
      '/Applications/Load Secrets.app/Helpers/node',
      '/Applications/Load Secrets.app/Contents/Helpers/node/x',
      'Load Secrets.app/Contents/Helpers/node',
      '/usr/local/bin/node',
      '/Contents/Helpers/node',
    ]) expect(bundleOfNode(p), p).toBeNull()
    expect(bundleOfMainExecutable(`${B}/Contents/MacOS/Electron`)).toBeNull()
    expect(bundleOfMainExecutable(`${B}/Contents/Frameworks/Load Secrets Helper.app/Contents/MacOS/Load Secrets`)).toBeNull()
    expect(bundleOfCliModule(`${B}/Contents/Resources/cli/dist/native/helper.js`, 'window', 'launch.js')).toBeNull()
    expect(bundleOfCliModule(`${B}/Contents/Resources/cli/src/native/helper.js`, 'native', 'helper.js')).toBeNull()
    expect(bundleOfCliModule('/repo/dist/native/helper.js', 'native', 'helper.js')).toBeNull()
  })

  it('dot segments are normalized before matching, never trusted to climb out', () => {
    expect(bundleOfNode(`${B}/Contents/Helpers/../Helpers/node`)).toBe(B)
    expect(bundleOfNode('/x/Load Secrets.app/Contents/../../Load Secrets.app/Contents/Helpers/node')).toBe('/x/Load Secrets.app')
    expect(bundleOfNode('/x/Load Secrets.app/Contents/Helpers/node/..')).toBeNull()
  })
})
