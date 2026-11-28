import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import tailwindConfig from './tailwind.config.js'
import { radixCspPlugin } from './scripts/radix-csp.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const UI = path.join(ROOT, 'src/window/ui')
const nonce = randomBytes(18).toString('base64')

// Development only. The packaged app keeps build-window.mjs and its sealed,
// network-free locket:// resources. A nonce permits Vite's preamble and CSS updates.
export default defineConfig({
  root: UI,
  publicDir: false,
  cacheDir: path.join(ROOT, 'node_modules/.vite-window'),
  plugins: [react()],
  resolve: { alias: [
    { find: '@', replacement: UI },
    { find: /^react-remove-scroll-bar$/, replacement: path.join(UI, 'lib/scroll-lock.tsx') },
  ] },
  optimizeDeps: { esbuildOptions: { plugins: [radixCspPlugin()] } },
  html: { cspNonce: nonce },
  css: {
    postcss: {
      plugins: [
        tailwindcss({ ...tailwindConfig, content: [path.join(UI, '**/*.{html,ts,tsx}')] }),
        autoprefixer({ overrideBrowserslist: ['Safari >= 15'] }),
      ],
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    fs: { strict: true, allow: [UI, path.join(ROOT, 'src/types.ts'), path.join(ROOT, 'src/protocol.ts'), path.join(ROOT, 'node_modules')] },
    headers: {
      'Content-Security-Policy': [
        "default-src 'none'", `script-src 'self' 'nonce-${nonce}'`, `style-src 'self' 'nonce-${nonce}'`,
        "connect-src 'self' ws://127.0.0.1:*", "img-src 'self' data:", "font-src 'self'", "object-src 'none'",
        "frame-src 'none'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'",
      ].join('; '),
      'Cache-Control': 'no-store',
    },
  },
})
