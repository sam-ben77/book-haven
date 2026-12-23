import { defineConfig } from '@playwright/test'

// Playwright drives the built Electron app itself via the `_electron`
// API — there is no `webServer`/base URL here; each spec calls
// `electron.launch({ args: ['.'] })` directly. See tests/e2e/.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  use: {
    trace: 'retain-on-failure'
  }
})
