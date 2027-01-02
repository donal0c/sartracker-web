import { expect, type Page } from '@playwright/test'

import { BROWSER_ADMIN_PASSPHRASE } from '../../../src/features/browser-validation/browser-admin-access'

/** Sets up two synthetic admins without the screens. A reload forgets them. */
export async function setUpTwoAdmins(page: Page): Promise<void> {
  await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.setAdmins(['Ops Lead', 'Duty Admin']))
}

/** Has one admin approve what is on screen, as they would at the computer. */
export async function approveAs(page: Page, name: string, passphrase = BROWSER_ADMIN_PASSPHRASE): Promise<void> {
  await page.getByTestId('admin-approval-admin').selectOption({ label: name })
  await page.getByTestId('admin-approval-passphrase').fill(passphrase)
  await page.getByTestId('admin-approval-submit').click()
}

/** Has both synthetic admins approve the change on screen. */
export async function approveAsBoth(page: Page, reason?: string): Promise<void> {
  const dialog = page.getByTestId('admin-approval')
  await expect(dialog).toBeVisible()
  if (reason !== undefined) await page.getByTestId('admin-approval-reason').fill(reason)
  await approveAs(page, 'Ops Lead')
  await expect(page.getByTestId('admin-approval-progress')).toContainText('Ops Lead approved')
  await approveAs(page, 'Duty Admin')
  await expect(dialog).toHaveCount(0)
}
