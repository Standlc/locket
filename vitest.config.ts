import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
export default defineConfig({
  resolve: { alias: [
    { find: '@', replacement: fileURLToPath(new URL('./src/window/ui', import.meta.url)) },
    { find: /^react-remove-scroll-bar$/, replacement: fileURLToPath(new URL('./src/window/ui/lib/scroll-lock.tsx', import.meta.url)) },
  ] },
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
})
