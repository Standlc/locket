/**
 * The activation hand-off (docs/electron-app.md §7.4 fallback (a)): native/app-addon's yieldActivation and activate,
 * the two AppKit calls 0.4 made and Electron lacks, and onScreensSleep, the display-sleep notification 0.4 observed
 * (Electron's powerMonitor has no such event, and the helper's `watch` does not report it). No `electron` import.
 *
 * - The addon is the only native module the app loads, by absolute path derived from the running code: a release
 *   loads `<Resources>/addon/activation.node` next to app.asar (process.resourcesPath); a dev build loads
 *   `<repo>/native/app-addon/bin/activation-<arch>.node`, the repo being the parent of the build directory the argv
 *   check pinned (`<repo>/.tmp-dist/electron-dev/build`). Test builds load nothing (they never yield or activate).
 * - Missing or failing (load error, wrong exports) → every call is a no-op returning false, logged once. An addon
 *   without onScreensSleep (an older build) still activates; display sleep is then logged as not watched.
 * - The sleep callback runs from the event loop; its exceptions stay here (none reaches the process).
 */
import path from 'node:path'
import type { BuildKind, Logger } from '../contracts.js'
import { DEV_BUILD_REL } from '../../bundle.js'

export interface Activation {
  /** macOS 14 cooperative activation: let `bundleId` take focus. False when not done. */
  yieldActivation(bundleId: string): boolean
  /** Activate this app (when an approval ends and the window is not active). False when not done. */
  activate(): boolean
  /** Another process from the same installed bundle, including a standalone approval panel. */
  otherInstancesRunning(): boolean | null
  /** Calls `fn` each time the displays go to sleep (once per process). False when not watched. */
  onScreensSleep(fn: () => void): boolean
}

interface AddonExports {
  yieldActivation(bundleId: string): boolean
  activate(): boolean
  otherInstancesRunning?: () => boolean | null
  onScreensSleep?: (callback: () => void) => boolean
}

const ARCH: Readonly<Record<string, string>> = { arm64: 'arm64', x64: 'x86_64' }

/** Where the addon is for this build, or null (test builds, an unknown layout or arch). */
export function addonPath(build: BuildKind, o: { resourcesPath: string; appPath: string; arch: string }): string | null {
  if (build === 'release') return path.join(o.resourcesPath, 'addon', 'activation.node')
  if (build !== 'dev') return null
  const arch = ARCH[o.arch]
  const suffix = path.sep + DEV_BUILD_REL
  if (arch === undefined || !path.isAbsolute(o.appPath) || !o.appPath.endsWith(suffix)) return null
  const repo = o.appPath.slice(0, -suffix.length)
  return path.join(repo, 'native', 'app-addon', 'bin', `activation-${arch}.node`)
}

function isAddon(x: unknown): x is AddonExports {
  const o = x as Partial<AddonExports> | null
  return typeof o === 'object' && o !== null && typeof o.yieldActivation === 'function' && typeof o.activate === 'function'
}

const NONE: Activation = { yieldActivation: () => false, activate: () => false, otherInstancesRunning: () => null, onScreensSleep: () => false }

/** Loads the addon once. `dlopen` is process.dlopen (a fake in tests). */
export function loadActivation(file: string | null, log: Logger, dlopen: (module: { exports: unknown }, file: string) => void = (m, f) => process.dlopen(m, f)): Activation {
  if (file === null) return NONE
  const module: { exports: unknown } = { exports: {} }
  try {
    dlopen(module, file)
  } catch (e) {
    log.event('activation_unavailable', { why: (e as NodeJS.ErrnoException).code ?? 'load failed' })
    return NONE
  }
  const addon = module.exports
  if (!isAddon(addon)) {
    log.event('activation_unavailable', { why: 'unexpected exports' })
    return NONE
  }
  let failed = false
  const guarded = (fn: () => boolean): boolean => {
    if (failed) return false
    try {
      return fn() === true
    } catch {
      failed = true
      log.event('activation_unavailable', { why: 'call failed' })
      return false
    }
  }
  return {
    yieldActivation: bundleId => guarded(() => addon.yieldActivation(bundleId)),
    activate: () => guarded(() => addon.activate()),
    otherInstancesRunning: () => {
      try { return addon.otherInstancesRunning?.() ?? null } catch { return null }
    },
    onScreensSleep: fn => {
      const watch = addon.onScreensSleep
      let ok = false
      try {
        ok = typeof watch === 'function' && watch.call(addon, () => {
          try {
            fn()
          } catch {
            // the bridge's own failure; never an uncaught exception in the main process
          }
        }) === true
      } catch {
        ok = false
      }
      if (!ok) log.event('screens_sleep_unwatched')
      return ok
    },
  }
}
