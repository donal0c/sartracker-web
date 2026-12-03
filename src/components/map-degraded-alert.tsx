import { useRef } from 'react'

import type { MapHealth } from '../lib/map-health'
import type { OfflineMapReadiness } from '../features/map/offline-map-readiness'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { clearDrawingFailure, describeDrawingFailure, type DrawingFailure, useLayerVisibilitySaveStore } from '../features/layers/layer-visibility-save-store'
import { useMissionStore } from '../features/mission/mission-store'
import { MAP_ALERTS_HEIGHT_VAR, usePublishMapOverlayHeight } from './map-overlay-space'

type MapDegradedAlertProps = {
  readonly mapHealth: MapHealth
  readonly offlineReadiness: OfflineMapReadiness
}

/**
 * Shows map-surface alerts for degraded basemap/offline readiness and persistent
 * overlay synchronization failures. Overlay warnings remain independent of
 * basemap state; successful and loading basemap states stay suppressed (DON-95).
 */
export function MapDegradedAlert({ mapHealth, offlineReadiness }: MapDegradedAlertProps) {
  const regionRef = useRef<HTMLDivElement>(null)
  // Map Tools stops above the warnings, so neither is drawn over the other (DON-369).
  usePublishMapOverlayHeight(regionRef, MAP_ALERTS_HEIGHT_VAR)
  const showMapDegraded = mapHealth.status === 'degraded'
  const showOfflineWarning = offlineReadiness.tone === 'danger' || offlineReadiness.tone === 'warning'
  const overlayWarnings = mapHealth.overlayWarnings ?? []
  const startupMapNotice = mapHealth.startupMapNotice ?? null
  // A drawing or validation error from Map Tools, shown here so it is never covered or clipped (DON-381).
  const drawingError = useDrawingStore((state) => state.error)
  // Drawing changes that could not be saved, one note each, shown here for the same reason [DON-406].
  const drawingFailures = useLayerVisibilitySaveStore((state) => state.drawingFailures)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const overlayWarningCountLabel = overlayWarnings.length === 1
    ? '1 overlay warning'
    : `${overlayWarnings.length} overlay warnings`

  const onlyDrawingFailure = drawingFailures.length === 1 ? drawingFailures[0] : undefined
  /** One drawing change that could not be saved; it stays until that drawing saves or it is dismissed [DON-406]. */
  const drawingFailureNote = (failure: DrawingFailure) => (
    <div
      className="pointer-events-auto shrink-0 border border-amber-300/80 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-amber-100 shadow-lg shadow-black/40"
      data-testid="map-tools-drawing-failure"
      key={failure.key}
      role="alert"
    >
      <p>{describeDrawingFailure(failure, missionId)}</p>
      <button
        className="sar-button mt-1.5 px-2 py-1 text-[11px] font-semibold"
        data-testid="map-tools-drawing-failure-dismiss"
        onClick={() => clearDrawingFailure(failure.key)}
        type="button"
      >
        Dismiss
      </button>
    </div>
  )

  if (!showMapDegraded && !showOfflineWarning && overlayWarnings.length === 0
    && startupMapNotice === null && drawingError === null && drawingFailures.length === 0) {
    return null
  }

  return (
    <div
      aria-label={`Active map alerts${overlayWarnings.length > 0 ? `, ${overlayWarningCountLabel}` : ''}`}
      className="pointer-events-none absolute bottom-[calc(var(--sar-coordinate-bar-height,72px)+var(--sar-map-scale-gap)+var(--sar-map-scale-height)+var(--sar-gpx-notice-reserve,0px)+0.5rem)] right-3 z-[15] flex max-h-[min(50%,calc(100%-var(--sar-coordinate-bar-height,72px)-var(--sar-map-scale-gap)-var(--sar-map-scale-height)-var(--sar-gpx-notice-reserve,0px)-1.5rem))] max-w-[min(22rem,calc(100%-2rem))] flex-col items-end gap-2 overflow-y-auto"
      data-testid="map-degraded-alert"
      ref={regionRef}
      role="region"
      tabIndex={0}
    >
      {drawingError === null && drawingFailures.length === 0 ? null : (
        // Pinned at the top of the list, so Map Tools errors are in view however far the warnings have been
        // scrolled (DON-381). It holds at most the drawing error and one line about failed drawing changes,
        // so it never grows to cover the warnings beneath it [DON-406]. Its lines touch, so nothing scrolling
        // underneath shows between them.
        <div className="sticky top-0 z-10 flex shrink-0 flex-col items-end" data-testid="map-tools-alerts">
          {drawingError === null ? null : (
            <p
              className="pointer-events-auto shrink-0 border border-rose-300/75 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-rose-50 shadow-lg shadow-black/40"
              data-testid="drawing-error"
              role="alert"
            >
              Map Tools error: {drawingError}
            </p>
          )}
          {/* One failed change is pinned as it is. Several are counted here and listed below, where they scroll with the other warnings. */}
          {onlyDrawingFailure === undefined ? null : drawingFailureNote(onlyDrawingFailure)}
          {drawingFailures.length > 1 ? (
            <div
              className="pointer-events-auto flex shrink-0 items-center gap-2 border border-amber-300/80 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-amber-100 shadow-lg shadow-black/40"
              data-testid="map-tools-drawing-failures-summary"
              role="alert"
            >
              <p>{drawingFailures.length} drawing changes were not saved. Scroll down for each.</p>
              <button
                className="sar-button shrink-0 px-2 py-1 text-[11px] font-semibold"
                data-testid="map-tools-drawing-failures-dismiss-all"
                onClick={() => drawingFailures.forEach((failure) => clearDrawingFailure(failure.key))}
                type="button"
              >
                Dismiss all
              </button>
            </div>
          ) : null}
        </div>
      )}
      {drawingFailures.length > 1 ? drawingFailures.map(drawingFailureNote) : null}
      {startupMapNotice === null ? null : (
        <div
          aria-live="assertive"
          className="pointer-events-auto border border-amber-300/80 bg-stone-950/95 px-3 py-1.5 text-left text-[11px] font-bold text-amber-100 shadow-lg shadow-black/40"
          data-testid="map-startup-notice"
          role="alert"
        >
          {startupMapNotice}
        </div>
      )}
      {showMapDegraded ? (
        <div
          aria-live="assertive"
          className="pointer-events-auto border border-rose-300/75 bg-stone-950/95 px-3 py-1.5 text-[11px] font-bold text-rose-50 shadow-lg shadow-black/40"
          data-testid="map-health-degraded"
          role="alert"
        >
          {mapHealth.message}
        </div>
      ) : null}
      {showOfflineWarning ? (
        <div
          aria-live="polite"
          className={`pointer-events-auto border px-3 py-1.5 text-[11px] font-bold shadow-lg shadow-black/40 ${
            offlineReadiness.tone === 'danger'
              ? 'border-rose-300/75 bg-stone-950/95 text-rose-50'
              : 'border-amber-300/70 bg-stone-950/95 text-amber-100'
          }`}
          data-testid="map-offline-warning"
        >
          {offlineReadiness.label}
        </div>
      ) : null}
      {overlayWarnings.map((warning) => (
        <div
          key={warning.registrationId}
          aria-live="assertive"
          className="pointer-events-auto border-2 border-rose-200 bg-rose-950 px-3 py-2 text-left text-xs font-semibold text-rose-50 shadow-xl shadow-black/60 ring-1 ring-rose-200/70"
          data-testid={`map-overlay-warning-${warning.registrationId}`}
          role="alert"
        >
          <div className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-5 shrink-0 items-center justify-center border border-rose-100 bg-rose-100 text-sm font-black leading-none text-rose-950"
            >
              !
            </span>
            <div>
              <p className="mb-1 text-[10px] font-black uppercase tracking-[0.14em] text-rose-100">
                Map overlay warning
              </p>
              <p>{warning.message}</p>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}
