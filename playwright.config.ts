import { defineConfig, devices } from '@playwright/test'
import { playwrightWebServer } from './build/playwright-web-server'

const { baseURL, webServer: ownedWebServer } = playwrightWebServer(1420)
export { ownedWebServer }

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  // Shared CI runners are heavily contended: the full suite takes 6-8min there
  // vs ~2min locally, and running heavy map/tracking specs concurrently starves
  // them enough to flake on timing (not on correctness — they pass in isolation
  // and locally). Serialize to one worker on CI to remove cross-spec contention,
  // and keep two workers locally for speed.
  workers: process.env.CI ? 1 : 2,
  // Retries are a backstop for transient CI infrastructure races (e.g. a
  // navigation destroying an evaluate context under load); a genuinely broken
  // test still fails all attempts. Local runs stay strict at zero retries.
  // `trace: 'on-first-retry'` below captures a trace when a retry happens.
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  webServer: process.env.SAR_PLAYWRIGHT_REUSE_SERVER === '1'
    ? { command: ownedWebServer.command, timeout: ownedWebServer.timeout, url: baseURL, reuseExistingServer: true }
    : ownedWebServer,
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: ['**/visual/**', '**/electron/**'],
    },
    {
      name: 'electron-controls',
      testMatch: '**/electron/**/*.spec.ts',
      workers: 1,
      retries: 0,
    },
    {
      name: 'visual',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        screenshot: 'on',
      },
      testMatch: ['**/visual/**/*.spec.ts', '**/gpx-import.spec.ts'],
    },
  ],
})
