import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useMeasurementStore } from '../features/measurements/measurement-store'
import { formatNumberedMeasurementLabel } from '../features/measurements/start-measurement-runtime'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { getEffectiveMeasurementsVisible } from '../features/layers/effective-overlay-visibility'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { useMissionStore } from '../features/mission/mission-store'

type MeasurementPanelProps = {
  readonly className?: string
  readonly showArmControl?: boolean
}

/**
 * Renders the measurement tool controls and active measurement summaries.
 */
export function MeasurementPanel({
  className = '',
  showArmControl = true,
}: MeasurementPanelProps = {}) {
  const controller = useMeasurementStore((state) => state.controller)
  const mode = useMeasurementStore((state) => state.mode)
  const measurements = useMeasurementStore((state) => state.measurements)
  const draftStart = useMeasurementStore((state) => state.draftStart)
  const error = useMeasurementStore((state) => state.error)
  const drawingController = useDrawingStore((state) => state.controller)
  const drawingTool = useDrawingStore((state) => state.activeTool)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const missionPhase = useMissionStore((state) => state.phase)
  // Measuring changes nothing in Layers. With Measurements off there, lines show
  // only while Measure is armed, so say so plainly rather than switch them on [DON-406].
  const measurementsDrawn = useLayerVisibilityStore((state) => getEffectiveMeasurementsVisible(state.groupVisibility, state.measurementsVisible))

  // Clear all asks about the exact set of measurements on screen when it was
  // pressed. Any change to that set (one removed, one finished) closes the
  // question, so it never clears something the operator was not asked about.
  const measurementSetKey = measurements.map((measurement) => measurement.id).join('|')
  const [clearConfirmationFor, setClearConfirmationFor] = useState<string | null>(null)
  const [pendingRemovalId, setPendingRemovalId] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  // The control to focus once the list has re-rendered, by its test id, so
  // focus never drops to the page when a row changes or disappears (DON-407).
  const focusAfterRender = useRef<string | null>(null)
  const clearConfirmationWasVisible = useRef(false)

  const clearConfirmationVisible =
    measurements.length > 0 && clearConfirmationFor === measurementSetKey

  useEffect(() => {
    const target = focusAfterRender.current
    focusAfterRender.current = null
    if (target !== null) {
      panel.current?.querySelector<HTMLElement>(`[data-testid="${target}"]`)?.focus()
    } else if (
      clearConfirmationWasVisible.current &&
      !clearConfirmationVisible &&
      (document.activeElement === null || document.activeElement === document.body)
    ) {
      // The Clear all question closed under the operator's focus.
      panel.current?.querySelector<HTMLElement>('[data-testid="measurement-clear-btn"]')?.focus()
    }
    clearConfirmationWasVisible.current = clearConfirmationVisible
  })

  // Clicking anywhere outside an open question closes it (DON-407).
  const openQuestionTestId = pendingRemovalId !== null
    ? `measurement-remove-confirmation-${pendingRemovalId}`
    : clearConfirmationVisible
      ? 'measurement-clear-confirmation'
      : null
  useEffect(() => {
    if (openQuestionTestId === null) {
      return
    }
    const handlePointerDown = (event: PointerEvent) => {
      const question = panel.current?.querySelector(`[data-testid="${openQuestionTestId}"]`)
      if (question !== null && question !== undefined && event.target instanceof Node && question.contains(event.target)) {
        return
      }
      setPendingRemovalId(null)
      setClearConfirmationFor(null)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [openQuestionTestId])

  const disabled = controller === null || missionId === null || missionPhase === 'recovery'
  const statusMessage =
    mode === 'armed'
      ? draftStart === null
        ? 'Click the first point on the map.'
        : 'Click the second point to complete the measurement.'
      : 'Ready to measure distance and bearing.'

  return (
    <section
      className={`sar-module p-4 text-sm ${className}`}
      data-testid="measurement-panel"
      ref={panel}
    >
      <div className="mb-4 flex items-center justify-between">
        <span className="text-[13px] font-semibold uppercase tracking-wider text-stone-100">
          Measurement
        </span>
        <span
          className={`text-[11px] font-bold uppercase ${
            mode === 'armed' ? 'text-cyan-200' : 'text-stone-300'
          }`}
          data-testid="measurement-mode"
        >
          {mode}
        </span>
      </div>

      <p
        className="sar-readout px-3 py-2 text-[13px] text-stone-100"
        data-testid="measurement-status"
      >
        {statusMessage}
      </p>

      {measurementsDrawn ? null : (
        <p
          className="sar-inline-alert mt-3 p-2 text-[13px] text-amber-100"
          data-testid="measurement-hidden-hint"
          role="status"
        >
          Measurements are switched off in Layers. A measurement shows while you measure, then leaves the map; its distance and bearing stay here. Tick Measurements in Layers to keep the lines on the map.
        </p>
      )}

      {error !== null ? (
        <p
          className="mt-3 rounded-xl border border-rose-400/40 bg-rose-950/40 px-3 py-2 text-sm text-rose-200"
          data-testid="measurement-error"
          role="alert"
        >
          Measurement was not created: {error}
        </p>
      ) : null}

      <div className={`mt-4 grid gap-2 ${showArmControl ? 'sm:grid-cols-2' : ''}`}>
        {showArmControl ? (
          <button
            className="rounded-lg border border-cyan-400/55 bg-cyan-700 px-3 py-2.5 text-[13px] font-bold uppercase tracking-[0.08em] text-white transition hover:bg-cyan-600 disabled:cursor-not-allowed disabled:opacity-45 disabled:saturate-50"
            data-testid="measurement-arm-btn"
            disabled={disabled}
            onClick={() => {
              if (controller === null) {
                return
              }

              if (mode === 'armed') {
                controller.cancelMeasurement()
                return
              }

              if (drawingController !== null && drawingTool !== 'select') {
                drawingController.cancelActiveTool()
              }

              controller.armMeasurement()
            }}
            type="button"
          >
            {mode === 'armed' ? 'Cancel Measure' : 'Measure'}
          </button>
        ) : null}
        {clearConfirmationVisible ? (
          <div
            className="col-span-full rounded-xl border border-rose-400/40 bg-rose-950/40 p-3 text-sm text-rose-100"
            data-testid="measurement-clear-confirmation"
            onKeyDown={(event) => {
              if (claimEscape(event)) {
                focusAfterRender.current = 'measurement-clear-btn'
                setClearConfirmationFor(null)
              }
            }}
          >
            <p className="font-semibold text-xs">Clear all {measurements.length} measurement{measurements.length !== 1 ? 's' : ''}?</p>
            <div className="mt-2 flex gap-2">
              <button
                className="rounded-lg border border-rose-300/50 bg-rose-400/20 px-3 py-1.5 text-xs font-semibold text-rose-50"
                data-testid="measurement-clear-confirm-btn"
                onClick={() => {
                  focusAfterRender.current = 'measurement-list-heading'
                  controller?.clearMeasurements()
                  setClearConfirmationFor(null)
                  setPendingRemovalId(null)
                }}
                type="button"
              >
                Clear All
              </button>
              <button
                className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-1.5 text-xs font-semibold text-stone-200"
                data-testid="measurement-clear-keep-btn"
                onClick={() => {
                  focusAfterRender.current = 'measurement-clear-btn'
                  setClearConfirmationFor(null)
                }}
                type="button"
              >
                Keep
              </button>
            </div>
          </div>
        ) : (
          <button
            className="sar-button px-3 py-2.5 text-[13px] font-bold uppercase tracking-[0.08em]"
            data-testid="measurement-clear-btn"
            disabled={controller === null || measurements.length === 0}
            onClick={() => setClearConfirmationFor(measurementSetKey)}
            type="button"
          >
            Clear Measurements
          </button>
        )}
      </div>

      <div className="mt-4 border-t border-[var(--sar-line)] pt-4">
        <div className="mb-2 flex items-center justify-between text-[13px] font-semibold uppercase tracking-wider text-stone-200">
          <span
            className="outline-none focus-visible:ring-2 focus-visible:ring-cyan-300"
            data-testid="measurement-list-heading"
            tabIndex={-1}
          >
            Active Measurements
          </span>
          <span data-testid="measurement-count">{measurements.length}</span>
        </div>
        <div className="space-y-2" data-testid="measurement-list">
          {measurements.length === 0 ? (
            <div className="rounded-xl border border-dashed border-stone-600 bg-stone-950/30 px-3 py-2 text-xs font-medium italic text-stone-300">
              {showArmControl
                ? 'No active measurements. Click Measure above to start.'
                : 'No active measurements. Use Measure in Map Tools to start.'}
            </div>
          ) : (
            measurements.map((measurement, index) => {
              const name = formatNumberedMeasurementLabel(measurement)
              const number = `#${measurement.number}`
              if (pendingRemovalId === measurement.id) {
                return (
                  <div
                    className="rounded-xl border border-rose-400/40 bg-rose-950/40 px-3 py-2 text-rose-100"
                    data-testid={`measurement-remove-confirmation-${measurement.id}`}
                    key={measurement.id}
                    onKeyDown={(event) => {
                      if (claimEscape(event)) {
                        focusAfterRender.current = `measurement-remove-btn-${measurement.id}`
                        setPendingRemovalId(null)
                      }
                    }}
                    role="group"
                    aria-label={`Remove measurement ${number}?`}
                  >
                    <p className="text-xs font-semibold">
                      Remove measurement {number} ({measurement.label})?
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        aria-label={`Yes, remove measurement ${number}`}
                        className="rounded-lg border border-rose-300/50 bg-rose-400/20 px-3 py-1.5 text-xs font-semibold text-rose-50"
                        data-testid={`measurement-remove-confirm-btn-${measurement.id}`}
                        disabled={controller === null}
                        onClick={() => {
                          const survivor = measurements[index + 1] ?? measurements[index - 1] ?? null
                          focusAfterRender.current = survivor === null
                            ? 'measurement-list-heading'
                            : `measurement-remove-btn-${survivor.id}`
                          setPendingRemovalId(null)
                          controller?.removeMeasurement(measurement.id)
                        }}
                        type="button"
                      >
                        Remove
                      </button>
                      <button
                        aria-label={`Keep measurement ${number}`}
                        className="rounded-lg border border-stone-600 bg-stone-950 px-3 py-1.5 text-xs font-semibold text-stone-200"
                        data-testid={`measurement-remove-keep-btn-${measurement.id}`}
                        onClick={() => {
                          focusAfterRender.current = `measurement-remove-btn-${measurement.id}`
                          setPendingRemovalId(null)
                        }}
                        type="button"
                      >
                        Keep
                      </button>
                    </div>
                  </div>
                )
              }

              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-xl border border-stone-700 bg-stone-900/40 px-3 py-2"
                  data-testid={`measurement-item-${measurement.id}`}
                  key={measurement.id}
                >
                  <p
                    className="font-mono text-[12px] font-semibold text-cyan-100"
                    data-testid={`measurement-readout-${measurement.id}`}
                  >
                    {name}
                  </p>
                  <button
                    aria-label={`Remove measurement ${number}, ${measurement.label}`}
                    className="shrink-0 rounded-lg border border-rose-300/50 bg-rose-400/15 px-2.5 py-1 text-xs font-semibold text-rose-50 transition hover:bg-rose-400/30 disabled:cursor-not-allowed disabled:opacity-45"
                    data-testid={`measurement-remove-btn-${measurement.id}`}
                    disabled={controller === null}
                    onClick={() => {
                      // The question opens on Keep, the safe choice.
                      focusAfterRender.current = `measurement-remove-keep-btn-${measurement.id}`
                      setPendingRemovalId(measurement.id)
                    }}
                    type="button"
                  >
                    Remove
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </section>
  )
}

/**
 * Claims Escape for an open panel question so it closes only the question:
 * the map's Escape handler sees it handled and keeps a measurement in
 * progress (DON-407). Returns true when the key was Escape.
 */
function claimEscape(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape') {
    return false
  }
  event.preventDefault()
  event.stopPropagation()
  return true
}
