/** Synthetic people for packaged checks. These protect nothing real. */
const SHARED = 'synthetic qualification settings words'
const ADMINS = [
  { adminName: 'Qualification Admin One', passphrase: 'synthetic qualification passphrase one' },
  { adminName: 'Qualification Admin Two', passphrase: 'synthetic qualification passphrase two' },
]

/**
 * Sets up two synthetic admins in the packaged app through the same bridge its
 * Settings screen uses, unless they are there already [DON-220].
 *
 * @param {import('playwright').Page} page
 */
export async function setUpTwoAdmins(page) {
  await page.evaluate(async ({ shared, admins }) => {
    const bridge = window.sartrackerElectron
    const need = (reply, code) => {
      if (reply.code !== code) throw new Error(`Admin set-up answered ${reply.code} instead of ${code}.`)
      return reply
    }
    if ((await bridge.adminAccess({ action: 'status' })).ready) return
    if ((await bridge.loadSettingsAccess()).state === 'unconfigured') {
      const begun = need(await bridge.settingsAccess({ action: 'beginSetup', passphrase: shared }), 'confirm')
      need(await bridge.settingsAccess({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }), 'done')
    } else need(await bridge.settingsAccess({ action: 'unlock', passphrase: shared }), 'done')
    for (const admin of admins) {
      const begun = need(await bridge.adminAccess({ action: 'beginEnrolment', ...admin }), 'confirm')
      need(await bridge.adminAccess({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }), 'done')
    }
    await bridge.settingsAccess({ action: 'lock' })
  }, { shared: SHARED, admins: ADMINS })
}

/**
 * Sends one mission store request for a closed search, has both admins approve
 * it, and sends the same request again. Fails if it was allowed without them.
 *
 * @param {import('playwright').Page} page
 * @param {string} method
 * @param {Record<string, unknown>} input
 */
export async function callWithTwoAdmins(page, method, input) {
  await setUpTwoAdmins(page)
  return page.evaluate(async ({ method, input, admins }) => {
    const bridge = window.sartrackerElectron
    const call = () => bridge.missionStore[method](input)
    const refusal = await call().then(() => null, (error) => error)
    const approvalId = /\[admin-approval:([0-9a-f-]{36})\]/u.exec(refusal?.message ?? '')?.[1]
    if (approvalId === undefined) throw refusal ?? new Error(`${method} changed a closed search without approval.`)
    const { admins: enrolled } = await bridge.adminAccess({ action: 'status' })
    for (const { adminName, passphrase } of admins) {
      const { adminId } = enrolled.find((admin) => admin.adminName === adminName)
      const reply = await bridge.adminAccess({ action: 'approve', approvalId, adminId, passphrase, reason: 'Synthetic qualification.' })
      if (reply.code !== 'done') throw new Error(`Approval answered ${reply.code}.`)
    }
    return call()
  }, { method, input, admins: ADMINS })
}
