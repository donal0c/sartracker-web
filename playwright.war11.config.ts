import { defineConfig } from '@playwright/test'
import { playwrightWebServer } from './build/playwright-web-server'
import base from './playwright.config'

const { baseURL, webServer } = playwrightWebServer(1433)

/** Runs deterministic offline-map regressions on an isolated browser server. */
export default defineConfig({
  ...base,
  testMatch: ['**/official-map-qualification.spec.ts', '**/official-map-raster-freshness.spec.ts'],
  outputDir: 'test-results/war11-map-freshness',
  retries: 0,
  use: { ...base.use, baseURL, trace: 'on' },
  webServer,
})
