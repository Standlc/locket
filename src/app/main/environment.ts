/**
 * The window attestation's environment rule as the app sees it (docs/electron-app.md §5.2;
 * native/helper/Sources/EnvironmentRules.swift, rule `.window`). No `electron` import: unit-tested under vitest.
 *
 * The helper attests no app whose initial environment has a NODE_*, ELECTRON_* or DYLD_* variable, except exactly
 * `NODE_DISABLE_COMPILE_CACHE=1` (the Info.plist's LSEnvironment sets it) and NODE_EXTRA_CA_CERTS (additional CAs
 * for Node TLS). Squirrel.Mac uses the native macOS network stack for updates. A LaunchServices launch inherits
 * launchd's environment, including a managed Mac's `launchctl setenv` settings. LSEnvironment can add to it but
 * not remove from it, so a refused variable means
 * no edit session: every edit then asks for approval. main.ts logs the names at startup (`window_env`), never a value.
 * DYLD_* variables rarely show here: dyld removes them from a hardened process's own environment, while the kernel's
 * copy, which the helper reads, keeps them.
 */

const REFUSED = /^(NODE|ELECTRON|DYLD)_/

/** The names in `env` that make the helper refuse to attest this app, sorted. */
export function windowEnvironmentRefusals(env: Readonly<Record<string, string | undefined>>): string[] {
  const names: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !REFUSED.test(name)) continue
    if (name === 'NODE_DISABLE_COMPILE_CACHE' && value === '1') continue
    if (name === 'NODE_EXTRA_CA_CERTS') continue
    names.push(name)
  }
  return names.sort()
}
