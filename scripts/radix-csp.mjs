import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Radix Select's viewport injects a fixed scrollbar stylesheet. Ship that rule in app.css instead of loosening
// the native host's CSP. This exact match deliberately fails closed if an upgrade changes the upstream code.
const viewportStyle = '/* @__PURE__ */ jsx(\n        "style",\n        {\n          dangerouslySetInnerHTML: {\n            __html: `[data-radix-select-viewport]{scrollbar-width:none;-ms-overflow-style:none;-webkit-overflow-scrolling:touch;}[data-radix-select-viewport]::-webkit-scrollbar{display:none}`\n          },\n          nonce\n        }\n      ),'

// Vite hashes optimizer plugin names, not their implementation. Invalidate previously optimized code when
// this adapter changes, otherwise a cached dependency can retain a removed runtime stylesheet injection.
const adapterHash = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex').slice(0, 12)

export function radixCspPlugin() {
  return {
    name: `ui-external-styles-${adapterHash}`,
    setup(build) {
      build.onResolve({ filter: /^react-remove-scroll-bar$/ }, () => ({
        path: fileURLToPath(new URL('../src/window/ui/lib/scroll-lock.tsx', import.meta.url)),
      }))
      build.onLoad({ filter: /@radix-ui\/react-select\/dist\/index\.mjs$/ }, async ({ path }) => {
        const source = await fs.readFile(path, 'utf8')
        if (source.split(viewportStyle).length !== 2) {
          throw new Error('Radix Select viewport stylesheet changed; review the CSP adapter before upgrading.')
        }
        return { contents: source.replace(viewportStyle, ''), loader: 'js' }
      })
      // Sonner also exports this stylesheet as a file; app.css imports it. Remove the redundant runtime
      // injection so both Vite and the sealed app keep style-src self. Review both copies on upgrades.
      build.onLoad({ filter: /sonner\/dist\/index\.mjs$/ }, async ({ path: modulePath }) => {
        const source = await fs.readFile(modulePath, 'utf8')
        const injections = source.match(/^__insertCSS\(".*"\);$/gm)
        const css = await fs.readFile(path.join(path.dirname(modulePath), 'styles.css'), 'utf8')
        const digest = createHash('sha256').update((injections?.[0] ?? '') + css).digest('hex')
        if (injections?.length !== 1 || digest !== '66b55f81e203a8bf52a0fd38b8131a012d8e2fa3c7b3c1e93873facb7619c48f') {
          throw new Error('Sonner stylesheet changed; review the CSP adapter before upgrading.')
        }
        return { contents: source.replace(injections[0], ''), loader: 'js' }
      })
    },
  }
}
