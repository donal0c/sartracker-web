import { sanitizeReportText } from '../../shared/diagnostic-sanitizer.mjs'
import { useEffect, useMemo, useState } from 'react'

import { useDiagnosticsStore } from '../features/diagnostics/diagnostics-store'
import { useDiagnosticsWorkspaceStore } from '../features/diagnostics/diagnostics-workspace-store'
import { readCrashRecoveryState } from '../infrastructure/support-report/tauri-support-report-store'
import type { CrashRecoveryState } from '../types/electron-bridge'
import { WorkspaceOverlay, WorkspaceHeader } from './workspace-overlay'

const DIAGNOSTICS_WORKSPACE_TITLE_ID = 'diagnostics-workspace-title'

/**
 * Renders the operator diagnostics workspace and repair/export actions.
 */
export function DiagnosticsWorkspace() {
  const open = useDiagnosticsWorkspaceStore((state) => state.open)
  const closeWorkspace = useDiagnosticsWorkspaceStore((state) => state.closeWorkspace)
  const controller = useDiagnosticsStore((state) => state.controller)
  const snapshot = useDiagnosticsStore((state) => state.snapshot)
  const selectedMissionId = useDiagnosticsStore((state) => state.selectedMissionId)
  const loading = useDiagnosticsStore((state) => state.loading)
  const repairing = useDiagnosticsStore((state) => state.repairing)
  const exporting = useDiagnosticsStore((state) => state.exporting)
  const error = useDiagnosticsStore((state) => state.error)
  const runtimeFeedback = useDiagnosticsStore((state) => state.feedback)
  const exportPath = useDiagnosticsStore((state) => state.exportPath)
  const [localFeedback, setLocalFeedback] = useState<string | null>(null)
  const [crashRecovery, setCrashRecovery] = useState<CrashRecoveryState | null>(null)
  const [incidentTime, setIncidentTime] = useState('')

  useEffect(() => {
    if (!open || controller === null) {
      return
    }

    setLocalFeedback(null)
    void controller.load()

    let cancelled = false
    void readCrashRecoveryState().then((state) => {
      if (!cancelled) {
        setCrashRecovery(state)
      }
    })
    return () => {
      cancelled = true
    }
  }, [controller, open])

  const feedback = localFeedback ?? runtimeFeedback
  const missionOptions = useMemo(() => snapshot?.missionOptions ?? [], [snapshot])

  return (
    <WorkspaceOverlay
      labelledBy={DIAGNOSTICS_WORKSPACE_TITLE_ID}
      open={open}
      onClose={closeWorkspace}
    >
      <WorkspaceHeader
        subtitle="Diagnostics"
        subtitleColor="text-amber-300"
        titleId={DIAGNOSTICS_WORKSPACE_TITLE_ID}
        title="Operational Diagnostics"
        onClose={closeWorkspace}
      />

      <div className="flex-1 overflow-y-auto px-6 py-6" data-testid="diagnostics-workspace">
          {crashRecovery?.uncleanShutdown === true ? (
            <section
              className="mb-6 border border-amber-400/40 bg-amber-400/10 p-4"
              data-testid="diagnostics-crash-recovery-notice"
            >
              <p className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
                {crashRecovery.rendererRecovered ? 'Map window recovered' : 'Unexpected Shutdown Detected'}
              </p>
              <p className="mt-2 text-sm text-amber-100">
                {crashRecovery.rendererRecovered
                  ? 'The map window reopened after a crash. SAR Tracker later closed normally. Check the trails and notes from around the crash.'
                  : 'SAR Tracker did not close normally last time. Saved mission data is intact; anything still being written in the last moments may be missing. Check the most recent trails and notes.'}
              </p>
              <p className="mt-2 text-xs text-amber-200/80">
                {crashRecovery.lastCrash !== null
                  ? `Most recent recorded fault: ${crashRecovery.lastCrash.summary}. `
                  : ''}
                Export a support bundle to help us investigate.
              </p>
              <button
                className="sar-button mt-3 px-4 py-2 text-sm font-semibold disabled:opacity-50"
                data-testid="diagnostics-crash-recovery-export"
                disabled={exporting || snapshot === null}
                onClick={() => {
                  setLocalFeedback(null)
                  void controller?.exportSupportBundle()
                }}
                type="button"
              >
                {exporting ? 'Exporting...' : 'Export Support Bundle'}
              </button>
            </section>
          ) : null}
          {loading || snapshot === null ? (
            <div className="sar-module p-5 text-sm text-stone-200">
              Loading diagnostics…
            </div>
          ) : (
            <div className="space-y-6">
              <section className="grid gap-4 lg:grid-cols-2">
                <DiagnosticsSection rows={snapshot.summaryRows} title="Summary" />
                <DiagnosticsSection rows={snapshot.storageRows} title="Storage Health" />
                <DiagnosticsSection rows={snapshot.trackingRows} title="Tracking Snapshot" />
                <DiagnosticsSection rows={snapshot.configurationRows} title="Configuration" />
              </section>

              <section className="sar-module p-5">
                <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
                  <div className="space-y-2">
                    <p className="sar-section-label">
                      Repair Tooling
                    </p>
                    <p className="text-sm text-stone-100">{snapshot.repair.targetMissionLabel}</p>
                    <p className="sar-helper-text">
                      Cached controller snapshots are used here. No live network probes run from diagnostics.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-3">
                    <button
                      className="sar-button-focus px-4 py-2 text-sm font-semibold disabled:opacity-50"
                      data-testid="diagnostics-copy-report"
                      disabled={snapshot === null}
                      onClick={() => void handleCopy(snapshot.supportReport)}
                      type="button"
                    >
                      Copy Report
                    </button>
                    <button
                      className="sar-button px-4 py-2 text-sm font-semibold disabled:opacity-50"
                      data-testid="diagnostics-export-report"
                      disabled={exporting || snapshot === null}
                      onClick={() => {
                        setLocalFeedback(null)
                        void controller?.exportSupportReport()
                      }}
                      type="button"
                    >
                      {exporting ? 'Exporting...' : 'Export Report'}
                    </button>
                    <button
                      className="sar-button px-4 py-2 text-sm font-semibold disabled:opacity-50"
                      data-testid="diagnostics-export-support-bundle"
                      disabled={exporting || snapshot === null}
                      onClick={() => {
                        setLocalFeedback(null)
                        void controller?.exportSupportBundle()
                      }}
                      type="button"
                    >
                      {exporting ? 'Exporting...' : 'Export Support Bundle'}
                    </button>
                    <label className="flex flex-col gap-1 text-xs font-semibold uppercase tracking-[0.08em] text-stone-300">
                      Incident time
                      <input
                        className="sar-input px-3 py-2 text-sm normal-case tracking-normal"
                        data-testid="diagnostics-incident-time-input"
                        onChange={(event) => setIncidentTime(event.target.value)}
                        type="datetime-local"
                        value={incidentTime}
                      />
                    </label>
                    <button
                      className="sar-button px-4 py-2 text-sm font-semibold disabled:opacity-50"
                      data-testid="diagnostics-export-time-framed-support-bundle"
                      disabled={exporting || snapshot === null || incidentTime === ''}
                      onClick={() => {
                        setLocalFeedback(null)
                        void controller?.exportTimeFramedSupportBundle(toIncidentIso(incidentTime))
                      }}
                      type="button"
                    >
                      {exporting ? 'Exporting...' : 'Export Incident Bundle'}
                    </button>
                    <button
                      className="border border-amber-400/40 bg-amber-400/10 px-4 py-2 text-sm font-semibold text-amber-100 transition hover:bg-amber-400/20 disabled:opacity-50"
                      data-testid="diagnostics-repair-layer-catalog"
                      disabled={!snapshot.repair.available || repairing}
                      onClick={() => {
                        setLocalFeedback(null)
                        void controller?.repairLayerCatalog()
                      }}
                      type="button"
                    >
                      {repairing ? 'Repairing...' : 'Reset Layer Catalog Metadata'}
                    </button>
                  </div>
                </div>

                {feedback !== null ? (
                  <p className="mt-4 text-sm text-emerald-300" data-testid="diagnostics-feedback">
                    {feedback}
                  </p>
                ) : null}
                {error !== null ? (
                  <p className="mt-4 text-sm text-rose-300" data-testid="diagnostics-error">
                    {error}
                  </p>
                ) : null}
                {exportPath !== null ? (
                  <p className="mt-3 break-all text-xs text-stone-200" data-testid="diagnostics-export-path">
                    {exportPath}
                  </p>
                ) : null}
              </section>

              <section className="sar-module p-5">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div>
                    <p className="sar-section-label">
                      Repair Target
                    </p>
                    <p className="mt-1 text-sm text-stone-300">
                      Select the mission whose saved layer metadata should be reset and rebuilt from canonical state.
                    </p>
                  </div>
                  <select
                    className="sar-input px-3 py-2 text-sm"
                    data-testid="diagnostics-mission-select"
                    disabled={loading || controller === null}
                    onChange={(event) => {
                      setLocalFeedback(null)
                      void controller?.selectMission(event.target.value)
                    }}
                    value={selectedMissionId ?? ''}
                  >
                    {missionOptions.length === 0 ? (
                      <option value="">No missions available</option>
                    ) : (
                      missionOptions.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </section>

              {snapshot.warnings.length > 0 ? (
                <section className="border border-amber-400/30 bg-amber-400/10 p-5">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
                    Warnings
                  </p>
                  <ul className="mt-3 space-y-2 text-sm text-amber-100">
                    {snapshot.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </section>
              ) : null}

              <section className="sar-module p-5">
                <p className="sar-section-label">
                  Support Report Preview
                </p>
                <pre className="sar-readout mt-4 overflow-x-auto whitespace-pre-wrap break-words p-4 text-xs text-stone-300">
                  {snapshot.supportReport}
                </pre>
              </section>
            </div>
          )}
        </div>
    </WorkspaceOverlay>
  )

  async function handleCopy(report: string): Promise<void> {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      setLocalFeedback('Clipboard is unavailable in this environment.')
      return
    }

    await navigator.clipboard.writeText(sanitizeReportText(report))
    setLocalFeedback('Diagnostics report copied to clipboard.')
    controller?.clearFeedback()
  }
}

function toIncidentIso(value: string): string {
  return new Date(value).toISOString()
}

function DiagnosticsSection(props: {
  readonly title: string
  readonly rows: readonly {
    readonly label: string
    readonly value: string
    readonly tone?: 'default' | 'success' | 'warning' | 'danger'
  }[]
}) {
  return (
    <section className="sar-module p-5">
      <p className="sar-section-label">{props.title}</p>
      <div className="mt-4 space-y-3">
        {props.rows.map((row) => (
          <div className="sar-status-row flex items-start justify-between gap-4 pt-3 text-sm first:border-t-0 first:pt-0" key={`${props.title}-${row.label}`}>
            <span className="shrink-0 text-stone-200">{row.label}</span>
            {/* Long values (app version, paths) wrap inside the panel [DON-300]. */}
            <span className={`min-w-0 break-all text-right ${rowToneClassName(row.tone)}`}>{row.value}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

function rowToneClassName(tone: 'default' | 'success' | 'warning' | 'danger' = 'default'): string {
  switch (tone) {
    case 'success':
      return 'text-emerald-300 text-right'
    case 'warning':
      return 'text-amber-200 text-right'
    case 'danger':
      return 'text-rose-300 text-right'
    default:
      return 'text-stone-100 text-right'
  }
}
