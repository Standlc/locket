// The Electron app's Playwright suite (docs/electron-app.md §10.2): `npm run test:app` builds the test-mode app code
// into .tmp-dist/app-test, then runs test/app/e2e/*.spec.ts against it with the pinned Electron, offscreen (hidden
// windows, activation policy 'prohibited'), one temporary home per launch (test/app/fixtures/app.ts). One worker: the
// specs launch real processes. snapshots.spec.ts writes its images to .tmp-dist/snapshots, for a person to look at.
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'test/app/e2e',
  outputDir: '.tmp-dist/playwright-results',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  forbidOnly: true,
  use: { trace: 'off', screenshot: 'off', video: 'off' },
})
