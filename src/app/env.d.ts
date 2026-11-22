/**
 * Build-time constants, replaced by esbuild (scripts/build-app-code.mjs). A release build has no test or dev code:
 * every `__LS_BUILD__ === 'test'` / `=== 'dev'` branch is dead code there and is dropped by minification.
 */
declare const __LS_BUILD__: 'release' | 'dev' | 'test'
/** package.json version. */
declare const __LS_VERSION__: string
/** The update feed URL (docs/electron-app.md §9.2, §12.1); '' turns updates off. */
declare const __LS_UPDATE_FEED__: string
