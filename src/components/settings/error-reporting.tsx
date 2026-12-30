import { useEffect, useState } from 'react'
import { SettingsGroup } from './settings-fields'

/** Reporting permission is per desktop profile and independent of mission settings. */
export function ErrorReporting() {
  const request = window.sartrackerElectron?.errorReporting
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    if (!request) return
    let current = true
    void request().then(value => { if (current) setEnabled(value) })
      .catch(() => { if (current) setEnabled(null) })
      .finally(() => { if (current) setBusy(false) })
    return () => { current = false }
  }, [request])
  if (!request) return null

  async function change() {
    if (!request || busy) return
    setBusy(true)
    try { setEnabled(await request(enabled === false)) }
    catch { setEnabled(null) }
    finally { setBusy(false) }
  }

  return (
    <SettingsGroup title="Share error reports" description="Optional. Off by default. This choice applies immediately to everyone using this SAR Tracker profile, even if you discard other settings.">
      <p className="text-sm">SAR Tracker support receives selected error codes, times, app version and operating system through Sentry in the EU. Reports exclude mission details, locations, passwords and log files.</p>
      <p className="text-sm">Up to 30 reports can wait offline for 48 hours. Turning this off clears unsent reports. Reports already received cannot be recalled here.</p>
      <p role="status" data-testid="reporting-status" className="text-sm font-bold">
        {busy ? 'Checking reporting choice…' : enabled === null ?
          'Could not verify the saved choice. Try turning reporting off again before restarting.' :
          enabled ? 'Error reporting is on' : 'Error reporting is off'}
      </p>
      <button type="button" className="sar-button px-4 py-3 text-sm font-bold"
        data-testid="reporting-toggle" onClick={() => void change()} disabled={busy}>
        {enabled === false ? 'Turn on error reporting…' : 'Turn off and clear unsent reports'}
      </button>
    </SettingsGroup>
  )
}
