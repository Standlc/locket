/**
 * Build-time constants, replaced by esbuild (scripts/build-app-code.mjs). A release build has no test or dev code:
 * every `__LOCKET_BUILD__ === 'test'` / `=== 'dev'` branch is dead code there and is dropped by minification.
 */
declare const __LOCKET_BUILD__: 'release' | 'dev' | 'test'
/** package.json version. */
declare const __LOCKET_VERSION__: string
/** Optional Squirrel.Mac feed URL. An empty value selects the public Electron update service. */
declare const __LOCKET_UPDATE_FEED__: string

/** The release helper's compiled Apple Team ID. Ad hoc builds have no release identity. */
declare const __LOCKET_SIGNING_TEAM__: string | null
