import { defineConfig } from '@playwright/test'
import { playwrightWebServer } from './build/playwright-web-server'
import base from './playwright.config'

const { baseURL, webServer } = playwrightWebServer(1435)

/** Isolates the map repair regressions from other local validation servers. */
export default defineConfig({
  ...base, // Use one config object so Playwright replaces the inherited webServer.
  testMatch: ['**/map-idle-redraw.spec.ts', '**/map-navigation-recovery.spec.ts'],
  outputDir: 'test-results/train-c',
  retries: 0,
  use: { ...base.use, baseURL, trace: 'on' },
  webServer,
})
