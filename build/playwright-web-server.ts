/** Resolve the test origin and wait for the Vite process that bound its port. */
export function playwrightWebServer(defaultPort: number) {
  const override = process.env.SAR_PLAYWRIGHT_PORT
  if (override !== undefined && (!/^[1-9][0-9]{0,4}$/u.test(override) || Number(override) > 65535)) {
    throw new Error('SAR_PLAYWRIGHT_PORT must be an integer from 1 to 65535.')
  }

  const port = override === undefined ? defaultPort : Number(override)
  const baseURL = `http://127.0.0.1:${port}`
  const command = `npm run dev -- --host 127.0.0.1 --port ${port} --strictPort`
  const timeout = 120_000

  return {
    baseURL,
    webServer: {
      command,
      timeout,
      reuseExistingServer: false,
      // Playwright strips ANSI per chunk. An escape split across reads can hide the listen line.
      env: { NO_COLOR: '1', FORCE_COLOR: '0' },
      // Vite prints this only after listen succeeds. URL polling can pick up
      // another server that binds the port while our child is starting.
      wait: { stdout: new RegExp(String.raw`^[ \t]*➜[ \t]+Local:[ \t]+http://127\.0\.0\.1:${port}/[ \t]*\r?$`, 'mu') },
    },
  }
}
