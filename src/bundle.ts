/**
 * The layout of `Locket.app` (docs/electron-app.md §3) and of the development app (§8.2). Pure path arithmetic,
 * shared by the CLI and agent (findHelper, launch.ts) and the Electron main process. Every BUNDLE is derived from the
 * real path of the running code, never from input or the environment.
 */
import path from 'node:path'

export function nativePartsDisabled(env: NodeJS.ProcessEnv): boolean {
  return env['LOCKET_HELPER'] === 'none' || env['LOAD_SECRETS_HELPER'] === 'none'
}

export const APP_NAME = 'Locket.app'
export const APP_EXECUTABLE = 'Locket'
export const APP_BUNDLE_ID = 'com.locket.app'
export const DEV_APP_NAME = 'Locket Dev.app'
export const DEV_APP_BUNDLE_ID = 'com.locket.app.dev'
/** The dev app is a renamed copy of Electron.app, so its executable keeps Electron's name. */
export const DEV_APP_EXECUTABLE = 'Electron'
export const NODE_ID = 'com.locket.node'
export const HELPER_ID = 'com.locket.helper'
export const HELPER_NAME = 'locket-helper'

/** Inside the repository: the dev app and the app code it runs (§8.2). */
export const DEV_APP_DIR = path.join('.tmp-dist', 'electron-dev')
export const DEV_APP_REL = path.join(DEV_APP_DIR, DEV_APP_NAME)
export const DEV_BUILD_REL = path.join(DEV_APP_DIR, 'build')

export interface BundleLayout {
  /** BUNDLE: the `Locket.app` directory. */
  bundle: string
  /** BUNDLE/Contents/MacOS/Locket: the window host. */
  mainExecutable: string
  /** BUNDLE/Contents/Helpers/node: the agent's and the CLI's Node. */
  node: string
  /** BUNDLE/Contents/Helpers/locket-helper. */
  helper: string
  /** BUNDLE/Contents/Resources/cli: the CLI package root (its dist/ and production node_modules). */
  cliRoot: string
  /** BUNDLE/Contents/Resources/cli/dist/agent/main.js. */
  agentEntry: string
  /** BUNDLE/Contents/Resources/cli/dist/cli/main.js. */
  cliEntry: string
  /** BUNDLE/Contents/Resources/bin/locket: the /bin/sh launcher (§6.1). */
  launcher: string
  /** BUNDLE/Contents/Resources/app.asar. */
  asar: string
}

export function layout(bundle: string): BundleLayout {
  const contents = path.join(bundle, 'Contents')
  const cliRoot = path.join(contents, 'Resources', 'cli')
  return {
    bundle,
    mainExecutable: path.join(contents, 'MacOS', APP_EXECUTABLE),
    node: path.join(contents, 'Helpers', 'node'),
    helper: path.join(contents, 'Helpers', HELPER_NAME),
    cliRoot,
    agentEntry: path.join(cliRoot, 'dist', 'agent', 'main.js'),
    cliEntry: path.join(cliRoot, 'dist', 'cli', 'main.js'),
    launcher: path.join(contents, 'Resources', 'bin', 'locket'),
    asar: path.join(contents, 'Resources', 'app.asar'),
  }
}

/**
 * BUNDLE when `file` (already a real path) lies at `BUNDLE/Contents/<rel...>` with BUNDLE named `Locket.app`;
 * else null. `rel` is the expected path below Contents, e.g. ['MacOS', 'Locket'].
 */
function bundleAbove(file: string, rel: readonly string[]): string | null {
  if (!path.isAbsolute(file)) return null
  const parts = path.normalize(file).split(path.sep)
  const n = rel.length
  if (parts.length < n + 3) return null
  for (let i = 0; i < n; i++) if (parts[parts.length - n + i] !== rel[i]) return null
  if (parts[parts.length - n - 1] !== 'Contents') return null
  if (parts[parts.length - n - 2] !== APP_NAME) return null
  return parts.slice(0, parts.length - n - 1).join(path.sep) || null
}

/** BUNDLE for the app's own main executable (Electron's process.execPath, real path), or null. */
export function bundleOfMainExecutable(realExecutable: string): string | null {
  return bundleAbove(realExecutable, ['MacOS', APP_EXECUTABLE])
}

/** BUNDLE for the bundled Node (the CLI's and agent's process.execPath, real path), or null. */
export function bundleOfNode(realNode: string): string | null {
  return bundleAbove(realNode, ['Helpers', 'node'])
}

/**
 * BUNDLE for a module of the bundled CLI: `realFile` is `BUNDLE/Contents/Resources/cli/dist/<dir>/<name>.js`
 * (e.g. dist/window/launch.js, dist/native/helper.js), or null.
 */
export function bundleOfCliModule(realFile: string, dir: string, name: string): string | null {
  return bundleAbove(realFile, ['Resources', 'cli', 'dist', dir, name])
}
