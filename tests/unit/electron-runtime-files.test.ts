import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS,
  createElectronRuntimeFiles,
  redactUserDataPath,
} = require('../../electron/runtime-files.cjs') as {
  readonly FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS: readonly string[]
  readonly redactUserDataPath: (contents: string, userDataPath: string) => string
  readonly createElectronRuntimeFiles: (options: {
    readonly userDataPath: string
    readonly versions: {
      readonly electron: string
      readonly chrome: string
      readonly node: string
    }
    readonly platform: string
    readonly safeStorageBackend: () => string
    readonly readRecentCrashes?: () => Promise<readonly unknown[]>
    readonly readRecentLog?: () => Promise<readonly unknown[]>
    readonly readStorageDiagnostics?: () => Promise<Record<string, unknown>>
    readonly loadSettings: () => Promise<{
      readonly dataSource: {
        readonly baseUrl: string
        readonly authMode: string
        readonly secretPresent: boolean
      }
      readonly officialMaps?: {
        readonly status?: string
        readonly sourceType?: string
        readonly sourcePath?: string
        readonly serviceCount?: number
        readonly packages?: readonly {
          readonly sourceType: string
          readonly mapId: string
          readonly packagePath: string
          readonly status: string
          readonly bounds: readonly [number, number, number, number] | null
          readonly minZoom: number | null
          readonly maxZoom: number | null
          readonly tileCount: number
          readonly tileFormat: string
          readonly verifiedAt: string
        }[]
      }
    }>
  }) => {
    readonly readTrackingCache: () => Promise<string | null>
    readonly writeTrackingCache: (contents: string) => Promise<string>
    readonly exportDiagnosticsReport: (input: {
      readonly fileName: string
      readonly contents: string
    }) => Promise<string>
    readonly exportSupportBundle: (input: {
      readonly fileName: string
      readonly contents: string
      readonly timeFrame?: {
        readonly incidentAt: string
        readonly beforeMinutes: number
        readonly afterMinutes: number
      }
    }) => Promise<string>
  }
}

describe('electron runtime files', () => {
  let userDataPath: string | null = null

  afterEach(async () => {
    if (userDataPath !== null) {
      await rm(userDataPath, { recursive: true, force: true })
      userDataPath = null
    }
  })

  it('reads and writes tracking cache atomically under userData', async () => {
    const files = await createRuntimeFiles()

    await expect(files.readTrackingCache()).resolves.toBeNull()
    const cachePath = await files.writeTrackingCache('{"devices":[{"id":1}]}')

    expect(cachePath).toBe(path.join(userDataPath!, 'tracking-cache.json'))
    await expect(files.readTrackingCache()).resolves.toBe('{"devices":[{"id":1}]}')
    const entries = await readdir(userDataPath!)
    expect(entries).not.toContain('tracking-cache.tmp')
  })

  it('removes whole private fields from reports and both bundle types [DON-458]', async () => {
    const ts = '2026-06-09T17:12:00.000Z'
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [{ ts, summary: 'Cookie: id=Dummy Tail; sid=Second', detail: 'auth: Dummy Tail' }],
      readRecentLog: async () => [{ ts, event: 'poll_failed', cookie: ['Dummy Tail'], echo: 'Dummy Tail' }],
    })
    const contents = [
      'Diagnostics Report', 'passphrase: Dummy Tail', 'recovery code=Dummy Tail', 'auth: Dummy Tail',
      'Cookie: id=Dummy Tail; sid=Second', 'Set-Cookie: Dummy Tail', 'api key: Dummy Tail',
      'Cookie: test=Dummy;\n  second=SyntheticTail', 'layer failure: {"type":"broken',
      '[configuration]', 'status: healthy',
      'event: ' + JSON.stringify({ auth: { nested: ['Dummy Tail'] }, retry: 3, echo: 'Dummy Tail' }, null, 2),
      JSON.stringify({ payload: JSON.stringify({ cookie: ['Dummy Tail'] }) }),
      'status: healthy',
    ].join('\n')
    for (const file of [
      await files.exportDiagnosticsReport({ fileName: 'report.txt', contents }),
      await files.exportSupportBundle({ fileName: 'bundle.txt', contents }),
      await files.exportSupportBundle({ fileName: 'incident.txt', contents,
        timeFrame: { incidentAt: ts, beforeMinutes: 30, afterMinutes: 30 } }),
    ]) {
      const report = await readFile(file, 'utf8')
      expect(report).not.toMatch(/Dummy|Tail|Second/)
      expect(report).toContain('[configuration]\nstatus: healthy')
      expect(report).toContain('"retry":3')
      if (!file.endsWith('report.txt')) expect(report).toContain('poll_failed')
    }
  })

  it('exports a sanitized allow-listed diagnostics report without profile files or secrets', async () => {
    const files = await createRuntimeFiles()

    const exportPath = await files.exportDiagnosticsReport({
      fileName: '../profile/Cookies:bad.txt',
      contents: [
        'Diagnostics Report',
        'provider url: https://kmrtsar.eu',
        'password=field-secret',
        'token: field-secret',
      ].join('\n'),
    })

    expect(exportPath).toBe(path.join(userDataPath!, 'diagnostics-reports', 'Cookies-bad.txt'))
    const report = await readFile(exportPath, 'utf8')
    expect(report).toContain('[electron]')
    expect(report).toContain('electron: 40.10.0')
    expect(report).toContain('chrome: 144.0.7559.236')
    expect(report).toContain('safeStorage backend: gnome_libsecret')
    expect(report).toContain('credential storage: local-file')
    expect(report).toContain('provider url: https://kmrtsar.eu')
    expect(report).toContain('secret present: yes')
    expect(report).toContain('official maps: configured')
    expect(report).toContain('official map packages: 2')
    expect(report).toContain('official map packages ready: 1')
    expect(report).toContain(
      'official map package 1: official_discovery_topo ready mbtiles z9-z16 tiles=31729 size=1100000000 format=png bounds=-10.17,51.84,-9.40,52.38 verified=2026-06-05T10:11:12.000Z',
    )
    expect(report).toContain('official map package 2: official_discovery_topo missing mbtiles')
    expect(report).not.toContain('mountainrescue_org.txt')
    expect(report).not.toContain('reeks-standard-60km-z16.mbtiles')
    expect(report).not.toContain('field-secret')
    for (const forbidden of FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS) {
      expect(report).not.toContain(forbidden)
    }
  })

  it('states the app version first and keeps a large support report instead of dropping it [DON-308]', async () => {
    const files = await createRuntimeFiles()
    const eventLines = Array.from({ length: 2_000 }, (_, index) =>
      `event ${index}: tracking poll completed for Walker ${index % 30} password=field-secret-${index}`)
    const contents = ['Diagnostics Report', 'app version: 0.1.0-beta.13.5+sha.abc', '[environment]', ...eventLines].join('\n')
    expect(Buffer.byteLength(contents)).toBeGreaterThan(32 * 1024)

    const report = await readFile(await files.exportDiagnosticsReport({ fileName: 'big.txt', contents }), 'utf8')

    expect(report.split('\n').slice(0, 2)).toEqual(['[electron]', 'app version: 0.1.0-beta.13.5'])
    expect(report).not.toContain('[redacted-structured-value-too-large]')
    expect(report).toContain('app version: 0.1.0-beta.13.5+sha.abc')
    expect(report).toContain('event 1999: tracking poll completed for Walker 19')
    expect(report).not.toContain('field-secret')
  })

  it('still redacts secrets that span lines in a large support report [DON-308]', async () => {
    const files = await createRuntimeFiles()
    const padding = Array.from({ length: 1_500 }, (_, index) => `event ${index}: ${'y'.repeat(20)}`)
    const contents = [
      'Diagnostics Report',
      ...padding,
      '{"password":',
      '"SYNTHETIC_SECRET_A"}',
      '{',
      '  "auth": {',
      '    "token":',
      '      "SYNTHETIC_SECRET_B"',
      '  }',
      '}',
    ].join('\n')
    expect(Buffer.byteLength(contents)).toBeGreaterThan(32 * 1024)

    const report = await readFile(await files.exportDiagnosticsReport({ fileName: 'multi.txt', contents }), 'utf8')

    expect(report).toContain('event 1499:')
    expect(report).not.toContain('SYNTHETIC_SECRET_A')
    expect(report).not.toContain('SYNTHETIC_SECRET_B')
  })

  it('bounds a huge support report with a visible truncation note [DON-308]', async () => {
    const files = await createRuntimeFiles()
    const contents = ['Diagnostics Report', ...Array.from({ length: 40_000 }, (_, index) => `line ${index} ${'x'.repeat(40)}`)].join('\n')

    const report = await readFile(await files.exportDiagnosticsReport({ fileName: 'huge.txt', contents }), 'utf8')

    expect(report).toContain('line 0 ')
    expect(report).toMatch(/\[support report truncated: \d+ of 40001 lines shown\]/)
    expect(Buffer.byteLength(report)).toBeLessThan(1_100_000)
  })

  it('exports a support bundle combining environment, crash history, and recent runtime log', async () => {
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [
        { ts: '2026-06-09T21:58:00.000Z', kind: 'render-process-gone', summary: 'crashed (exit 139)' },
        { ts: '2026-06-09T22:01:00.000Z', kind: 'uncaughtException', summary: 'TypeError: boom' },
      ],
      readRecentLog: async () => [
        { ts: '2026-06-09T21:50:00.000Z', level: 'info', event: 'app_start', version: '0.1.0-beta.3' },
        { ts: '2026-06-09T21:55:00.000Z', level: 'warn', event: 'tracking_disconnected' },
      ],
      readStorageDiagnostics: async () => ({
        version: 1,
        activeOperation: null,
        previousInterruptedOperation: { type: 'backup', stage: 'validation_started' },
        lastCompletedOperation: { type: 'backup', totalDurationMs: 1200 },
        fileSizes: { databaseBytes: 100, walBytes: 20, backupBytes: 90 },
        mission: { insertedPositionCount: 42, restartCount: 2 },
        eventLoop: { latest: { maximumDelayMs: 5500 }, maximumObservedDelayMs: 5500 },
      }),
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle.txt',
      contents: ['Diagnostics Report', 'provider url: https://kmrtsar.eu'].join('\n'),
    })

    expect(exportPath).toBe(path.join(userDataPath!, 'diagnostics-reports', 'support-bundle.txt'))
    const bundle = await readFile(exportPath, 'utf8')
    // Environment snapshot section is reused from the diagnostics report.
    expect(bundle).toContain('[electron]')
    expect(bundle).toContain('electron: 40.10.0')
    expect(bundle).toContain('provider url: https://kmrtsar.eu')
    // Crash history section.
    expect(bundle).toContain('[crash-history]')
    expect(bundle).toContain('crash count: 2')
    expect(bundle).toContain('render-process-gone')
    expect(bundle).toContain('TypeError: boom')
    // Runtime log section.
    expect(bundle).toContain('[runtime-log]')
    expect(bundle).toContain('app_start')
    expect(bundle).toContain('tracking_disconnected')
    expect(bundle).toContain('[storage-diagnostics]')
    expect(bundle).toContain('previous interrupted operation: backup validation_started')
    expect(bundle).toContain('event loop peak delay ms: 5500')
  })

  it('exports startup support evidence when settings cannot be loaded [WAR04-SET-03]', async () => {
    const files = await createRuntimeFiles({
      loadSettings: async () => {
        throw new SyntaxError('corrupt settings')
      },
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'startup-fault-support.txt',
      contents: 'Startup failed while loading settings.',
    })
    const report = await readFile(exportPath, 'utf8')

    expect(report).toContain('Startup failed while loading settings.')
    expect(report).toContain('settings status: unavailable')
    expect(report).not.toContain('corrupt settings')
  })

  it('exports a time-framed support bundle around a known incident time', async () => {
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [
        { ts: '2026-06-09T16:35:00.000Z', kind: 'render-process-gone', summary: 'outside before' },
        { ts: '2026-06-09T17:12:00.000Z', kind: 'uncaughtException', summary: 'inside incident window' },
        { ts: '2026-06-09T18:05:00.000Z', kind: 'render-process-gone', summary: 'outside after' },
      ],
      readRecentLog: async () => [
        { ts: '2026-06-09T16:40:00.000Z', level: 'info', event: 'outside_before' },
        { ts: '2026-06-09T17:18:00.000Z', level: 'warn', event: 'incident_click_failed' },
        { ts: '2026-06-09T18:10:00.000Z', level: 'info', event: 'outside_after' },
      ],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle-incident.txt',
      contents: 'Diagnostics Report',
      timeFrame: {
        incidentAt: '2026-06-09T17:18:00.000Z',
        beforeMinutes: 30,
        afterMinutes: 30,
      },
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).toContain('[incident-window]')
    expect(bundle).toContain('incident time: 2026-06-09T17:18:00.000Z')
    expect(bundle).toContain('window start: 2026-06-09T16:48:00.000Z')
    expect(bundle).toContain('window end: 2026-06-09T17:48:00.000Z')
    expect(bundle).toContain('inside incident window')
    expect(bundle).toContain('incident_click_failed')
    expect(bundle).not.toContain('outside before')
    expect(bundle).not.toContain('outside_after')
  })

  it('redacts secrets, authorization headers, and private home paths across support bundle sections', async () => {
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [
        {
          ts: '2026-06-09T22:01:00.000Z',
          kind: 'uncaughtException',
          summary: 'Authorization: Bearer field-secret-token',
          detail: 'Opened /Users/donalocallaghan/SAR/mission.sqlite with password=field-secret',
        },
      ],
      readRecentLog: async () => [
        {
          ts: '2026-06-09T21:50:00.000Z',
          level: 'warn',
          event: 'request_failed',
          authorization: 'Basic ZmllbGQ6c2VjcmV0',
          path: '/home/fieldoperator/.config/sartracker/Cookies',
        },
      ],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle.txt',
      contents: [
        'Diagnostics Report',
        'Authorization: Bearer report-secret-token',
        'api_key=report-secret',
        'database path: /Users/donalocallaghan/SAR/mission.sqlite',
      ].join('\n'),
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).not.toContain('field-secret')
    expect(bundle).not.toContain('report-secret')
    expect(bundle).not.toContain('Bearer')
    expect(bundle).not.toContain('Basic')
    expect(bundle).not.toContain('donalocallaghan')
    expect(bundle).not.toContain('fieldoperator')
    expect(bundle).toContain('Authorization: [redacted]')
    expect(bundle).toContain('/Users/[redacted]/SAR/mission.sqlite')
    expect(bundle).toContain('/home/[redacted]/.config/sartracker/[redacted-path-segment]')
    expect(bundle).toContain('"event":"request_failed"')
    expect(bundle).toContain('"authorization":"[redacted]"')
  })

  it('never exports archive passphrases or recovery codes in diagnostics or support bundles [DON-248]', async () => {
    const passphraseSentinel = 'Bundle-Archive-Passphrase-Sentinel-9!'
    const recoveryCodeSentinel = 'BUNDLE-RECOVERY-SENTINEL-7Z'
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [
        {
          ts: '2026-06-09T17:12:00.000Z',
          kind: 'uncaughtException',
          summary: `Archive failed PassPhrase=${passphraseSentinel}`,
          detail: `Retry recovery_code: ${recoveryCodeSentinel}`,
        },
      ],
      readRecentLog: async () => [
        {
          ts: '2026-06-09T17:18:00.000Z',
          level: 'warn',
          event: 'archive_operation_failed',
          'pass-phrase': passphraseSentinel,
          recoveryCode: recoveryCodeSentinel,
        },
      ],
    })
    const diagnosticContents = [
      'Diagnostics Report',
      `passphrase=${passphraseSentinel}`,
      `recovery-code: ${recoveryCodeSentinel}`,
    ].join('\n')

    const diagnosticsPath = await files.exportDiagnosticsReport({
      fileName: 'archive-diagnostics.txt',
      contents: diagnosticContents,
    })
    const supportPath = await files.exportSupportBundle({
      fileName: 'archive-support-bundle.txt',
      contents: diagnosticContents,
    })
    const incidentPath = await files.exportSupportBundle({
      fileName: 'archive-incident-support-bundle.txt',
      contents: diagnosticContents,
      timeFrame: {
        incidentAt: '2026-06-09T17:18:00.000Z',
        beforeMinutes: 30,
        afterMinutes: 30,
      },
    })

    for (const exportPath of [diagnosticsPath, supportPath, incidentPath]) {
      const contents = await readFile(exportPath, 'utf8')
      expect(contents).not.toContain(passphraseSentinel)
      expect(contents).not.toContain(recoveryCodeSentinel)
      expect(contents).toContain('[redacted]')
    }
  })

  it('redacts the exact app userData path even when it is outside the operator home', async () => {
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => [
        {
          ts: '2026-06-09T22:01:00.000Z',
          kind: 'uncaughtException',
          summary: `database unavailable at ${userDataPath!}`,
          detail: `Failed to open ${userDataPath!}/mission-store.sqlite`,
        },
      ],
      readRecentLog: async () => [
        {
          ts: '2026-06-09T21:50:00.000Z',
          level: 'warn',
          event: 'storage_failed',
          path: `${userDataPath!}/logs/runtime.log`,
        },
      ],
    })

    const diagnosticsPath = await files.exportDiagnosticsReport({
      fileName: 'diagnostics-report.txt',
      contents: `database path: ${userDataPath!}/mission-store.sqlite`,
    })
    expect(diagnosticsPath).toBe(
      path.join(userDataPath!, 'diagnostics-reports', 'diagnostics-report.txt'),
    )
    const diagnostics = await readFile(diagnosticsPath, 'utf8')
    expect(diagnostics).not.toContain(userDataPath!)
    expect(diagnostics).not.toContain(path.basename(userDataPath!))
    expect(diagnostics).toContain('userData path: [redacted-user-data-path]')

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle.txt',
      contents: `database path: ${userDataPath!}/mission-store.sqlite`,
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(exportPath).toBe(
      path.join(userDataPath!, 'diagnostics-reports', 'support-bundle.txt'),
    )
    expect(bundle).not.toContain(userDataPath!)
    expect(bundle).not.toContain(path.basename(userDataPath!))
    expect(bundle).toContain('userData path: [redacted-user-data-path]')
    expect(bundle).toContain('[redacted-user-data-path]/mission-store.sqlite')
    expect(bundle).toContain('[redacted-user-data-path]/logs/runtime.log')
  })

  it('redacts Windows userData paths from raw, normalized, and JSON-escaped diagnostics', () => {
    const windowsUserDataPath =
      'C:\\Operators\\unique-field-profile\\AppData\\Roaming\\SAR Tracker'
    const slashNormalizedPath = windowsUserDataPath.replaceAll('\\', '/')
    const jsonRuntimeEntry = JSON.stringify({
      event: 'storage_failed',
      path: `${windowsUserDataPath}\\logs\\runtime.log`,
    })

    const redacted = redactUserDataPath(
      [
        `userData path: ${windowsUserDataPath}`,
        `normalized path: ${slashNormalizedPath}/mission-store.sqlite`,
        jsonRuntimeEntry,
      ].join('\n'),
      windowsUserDataPath,
    )

    expect(redacted).not.toContain('unique-field-profile')
    expect(redacted).not.toContain(windowsUserDataPath)
    expect(redacted).not.toContain(slashNormalizedPath)
    expect(redacted).toContain('userData path: [redacted-user-data-path]')
    expect(redacted).toContain('[redacted-user-data-path]/mission-store.sqlite')
    expect(redacted).toContain('[redacted-user-data-path]\\\\logs\\\\runtime.log')
  })

  it('redacts credentials embedded in provider URLs across Electron diagnostics output [DON-207]', async () => {
    const files = await createRuntimeFiles({
      baseUrl: 'https://operator:field-secret@kmrtsar.eu',
    })

    const exportPath = await files.exportDiagnosticsReport({
      fileName: 'diagnostics-report.txt',
      contents: [
        'Diagnostics Report',
        'provider url: https://operator:field-secret@kmrtsar.eu',
      ].join('\n'),
    })

    const report = await readFile(exportPath, 'utf8')
    expect(report).toContain('provider url: https://[redacted]@kmrtsar.eu')
    expect(report).not.toContain('operator')
    expect(report).not.toContain('field-secret')
  })

  it('exports a support bundle with explicit empty sections when no logs exist', async () => {
    const files = await createRuntimeFiles()

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).toContain('[crash-history]')
    expect(bundle).toContain('crash count: 0')
    expect(bundle).toContain('[runtime-log]')
    expect(bundle).toContain('no runtime log entries recorded')
  })

  it('redacts precise coordinates from previously persisted runtime-log entries during export', async () => {
    const files = await createRuntimeFiles({
      readRecentLog: async () => [{
        ts: '2026-09-17T12:00:00.000Z',
        event: 'legacy-position',
        latitude: 52.123456,
        nested: { longitude: -9.123456 },
      }],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'support-bundle.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).not.toContain('52.123456')
    expect(bundle).not.toContain('-9.123456')
    expect(bundle).toContain('[coordinate-redacted]')
  })

  it('redacts secrets inside renderer-encoded nested arrays during support export [DON-237]', async () => {
    const secret = 'C17-Nested-Array-Secret-9!'
    const compoundSecret = `${secret}-nested-array-secret`
    const files = await createRuntimeFiles({
      readRecentLog: async () => [
        {
          ts: '2026-09-20T12:00:00.000Z',
          level: 'error',
          event: 'renderer_c17_adversarial_corpus',
          nested: JSON.stringify({
            token: secret,
            arrayToken: compoundSecret,
            path: userDataPath,
            values: [compoundSecret, userDataPath],
          }),
          nestedObject: {
            token: secret,
            values: [secret],
          },
        },
      ],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'c17-support-bundle.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).not.toContain(secret)
    expect(bundle).not.toContain(compoundSecret)
    expect(bundle).not.toContain(userDataPath!)
    expect(bundle).toContain('[redacted-user-data-path]')
  })

  it('collects secrets before sanitizing legacy array-root runtime entries [DON-237]', async () => {
    const secret = 'C17-Legacy-Array-Root-Secret-9!'
    const files = await createRuntimeFiles({
      readRecentLog: async () => [[
        { token: secret, repeated: secret },
        { token: '[redacted]', repeated: secret },
      ]],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'c17-array-root-support-bundle.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).not.toContain(secret)
    expect(bundle).toContain('"repeated":"[redacted]"')
    expect(bundle).not.toContain('[redacted-structured-value-too-large]')
  })

  it('redacts private temporary and system paths from legacy runtime logs [DON-237]', async () => {
    const files = await createRuntimeFiles({
      readRecentLog: async () => [{
        ts: '2026-09-20T12:00:00.000Z',
        level: 'error',
        event: 'legacy-path-leak',
        path: '/private/var/folders/operator-private/mission.sqlite',
        cachePath: '/tmp/sartracker/operator-private/runtime.log',
        systemPath: '/var/lib/sartracker/operator-private/state.db',
      }],
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'legacy-path-support-bundle.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).not.toContain('/private/var/folders/operator-private')
    expect(bundle).not.toContain('/tmp/sartracker/operator-private')
    expect(bundle).not.toContain('/var/lib/sartracker/operator-private')
    expect(bundle).toContain('/private/[redacted]')
    expect(bundle).toContain('/tmp/[redacted]')
    expect(bundle).toContain('/var/[redacted]')
  })

  it('retains an explicit runtime-log failure instead of silently dropping the section', async () => {
    const files = await createRuntimeFiles({
      readRecentCrashes: async () => { throw new Error('private crash path') },
      readRecentLog: async () => {
        throw new Error('log read failed')
      },
    })

    const exportPath = await files.exportSupportBundle({
      fileName: 'runtime-log-failure-support.txt',
      contents: 'Diagnostics Report',
    })

    const bundle = await readFile(exportPath, 'utf8')
    expect(bundle).toContain('[runtime-log]')
    expect(bundle).toContain('runtime log unavailable')
    expect(bundle).toContain('crash history unavailable')
    expect(bundle).not.toContain('private crash path')
    expect(bundle).not.toContain('crash count: 0')
  })

  it('preserves escaped JSON quotes while redacting private paths at final write', async () => {
    const files = await createRuntimeFiles()
    const exportPath = await files.exportDiagnosticsReport({
      fileName: 'escaped-path-report.txt',
      contents: 'legacy payload: \\"/tmp/mission.db\\"',
    })

    const report = await readFile(exportPath, 'utf8')
    expect(report).toContain('legacy payload: \\"/tmp/[redacted]\\"')
  })

  async function createRuntimeFiles(
    logOverrides: {
      readonly readRecentCrashes?: () => Promise<readonly unknown[]>
      readonly readRecentLog?: () => Promise<readonly unknown[]>
      readonly readStorageDiagnostics?: () => Promise<Record<string, unknown>>
      readonly baseUrl?: string
      readonly loadSettings?: () => Promise<{
        readonly dataSource: {
          readonly baseUrl: string
          readonly authMode: string
          readonly secretPresent: boolean
        }
        readonly officialMaps?: {
          readonly status?: string
          readonly sourceType?: string
          readonly sourcePath?: string
          readonly serviceCount?: number
          readonly packages?: readonly never[]
        }
      }>
    } = {},
  ) {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-electron-runtime-'))
    return createElectronRuntimeFiles({
      readRecentCrashes: logOverrides.readRecentCrashes,
      readRecentLog: logOverrides.readRecentLog,
      readStorageDiagnostics: logOverrides.readStorageDiagnostics,
      userDataPath,
      appVersion: '0.1.0-beta.13.5',
      versions: {
        electron: '40.10.0',
        chrome: '144.0.7559.236',
        node: '24.15.0',
      },
      platform: 'linux',
      safeStorageBackend: () => 'gnome_libsecret',
      loadSettings: logOverrides.loadSettings ?? (async () => ({
        dataSource: {
          baseUrl: logOverrides.baseUrl ?? 'https://kmrtsar.eu',
          authMode: 'basic',
          secretPresent: true,
        },
        officialMaps: {
          status: 'configured',
          sourceType: 'mapgenie_file',
          sourcePath: '/private/maps/mountainrescue_org.txt',
          serviceCount: 4,
          packages: [
            {
              sourceType: 'mbtiles',
              mapId: 'official_discovery_topo',
              packagePath: '/private/maps/reeks-standard-60km-z16.mbtiles',
              status: 'ready',
              bounds: [-10.17, 51.84, -9.4, 52.38],
              minZoom: 9,
              maxZoom: 16,
              tileCount: 31_729,
              sizeBytes: 1_100_000_000,
              tileFormat: 'png',
              verifiedAt: '2026-06-05T10:11:12.000Z',
            },
            {
              sourceType: 'mbtiles',
              mapId: 'official_discovery_topo',
              packagePath: '/private/maps/missing.mbtiles',
              status: 'missing',
              bounds: null,
              minZoom: null,
              maxZoom: null,
              tileCount: 0,
              tileFormat: '',
              verifiedAt: '2026-06-05T10:11:12.000Z',
            },
          ],
        },
      })),
    })
  }
})
