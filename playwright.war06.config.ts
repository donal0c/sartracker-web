import { defineConfig } from '@playwright/test'
import { playwrightWebServer } from './build/playwright-web-server'
import base from './playwright.config'

const { baseURL, webServer } = playwrightWebServer(1437)

/** Isolates this repair's browser server from other active SAR worktrees. */
export default defineConfig({
  ...base,
  testMatch: '**/war06-mission-scope.spec.ts',
  outputDir: 'test-results/war06-mission-scope',
  retries: 0,
  use: { ...base.use, baseURL },
  webServer,
})
