import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'src', 'window', 'ui')

export default defineConfig({
  // The window UI's `@/` imports (as vite.config.mjs and the page builds resolve them), for tests that render it.
  resolve: { alias: [{ find: /^@\//, replacement: `${UI}/` }] },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
})
