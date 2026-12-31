import { beforeEach, describe, expect, it, vi } from 'vitest'

import { exportDiagnosticsReport } from '../../src/infrastructure/support-report/tauri-support-report-store'

describe('support report store in Electron', () => {
  beforeEach(() => {
    Reflect.deleteProperty(window, 'sartrackerElectron')
    window.sessionStorage.clear()
  })

  it('filters browser fallback reports before storage [DON-458]', async () => {
    await exportDiagnosticsReport('example.txt', 'status: healthy\nCookie: Dummy Tail')
    const stored = window.sessionStorage.getItem('sartracker:diagnostics-reports')
    expect(stored).toContain('status: healthy')
    expect(stored).not.toMatch(/Dummy|Tail/)
  })

  it('exports diagnostics through the Electron preload bridge instead of browser session storage', async () => {
    const exportDiagnosticsReportBridge = vi
      .fn()
      .mockResolvedValue('/home/user/.config/sartracker/diagnostics-reports/report.txt')
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true,
      value: {
        exportDiagnosticsReport: exportDiagnosticsReportBridge,
      },
    })

    await expect(
      exportDiagnosticsReport('diagnostics-report.txt', 'Diagnostics Report\nsecret present: yes'),
    ).resolves.toBe('/home/user/.config/sartracker/diagnostics-reports/report.txt')

    expect(exportDiagnosticsReportBridge).toHaveBeenCalledWith({
      fileName: 'diagnostics-report.txt',
      contents: 'Diagnostics Report\nsecret present: yes',
    })
    expect(window.sessionStorage.getItem('sartracker:diagnostics-reports')).toBeNull()
  })
})
