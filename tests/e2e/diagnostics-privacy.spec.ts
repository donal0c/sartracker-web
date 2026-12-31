import { expect, test } from '@playwright/test'
import { openDiagnostics } from './helpers/workspace-panels'

test('keeps private event values out of the preview, copy and export [DON-458]', async ({ page, baseURL }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === baseURL
    ? route.continue() : route.abort())
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => sessionStorage.setItem('test-copy', text) },
    })
    sessionStorage.setItem('sartracker:diagnostic-events', JSON.stringify([{
      ts: new Date().toISOString(), category: 'runtime', level: 'warn', event: 'synthetic_retry',
      fields: {
        detail: 'passphrase: Dummy\n  Tail',
        warning: 'bad input: {"type":"broken\nstatus: healthy',
        cookie: ['Private Second'], retries: 3,
      },
    }]))
  })
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toBeVisible()
  await openDiagnostics(page)
  const preview = page.getByTestId('diagnostics-workspace').locator('pre')
  await expect(preview).toContainText('synthetic_retry')
  await expect(preview).toContainText('status: healthy')
  await expect(preview).not.toContainText(/Dummy|Tail|Private Second/)
  await page.getByTestId('diagnostics-copy-report').click()
  await expect(page.getByTestId('diagnostics-feedback')).toContainText('copied')
  await page.getByTestId('diagnostics-export-report').click()
  await expect(page.getByTestId('diagnostics-feedback')).toContainText('Exported')
  for (const key of ['test-copy', 'sartracker:diagnostics-reports']) {
    const text = await page.evaluate(name => sessionStorage.getItem(name), key)
    expect(text).toContain('synthetic_retry')
    expect(text).toContain('status: healthy')
    expect(text).not.toMatch(/Dummy|Tail|Private Second/)
  }
})
