import { useLayoutEffect, useRef, useState } from 'react'

import type { MapHealth } from '../lib/map-health'
import type { OfflineMapReadiness } from '../features/map/offline-map-readiness'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { useHelicopterStore } from '../features/helicopters/helicopter-store'
import { clearDrawingFailure, describeDrawingFailure, describeDrawingFailureParts, describeFailureCount, type DrawingFailure, useLayerVisibilitySaveStore } from '../features/layers/layer-visibility-save-store'
import { useMissionStore } from '../features/mission/mission-store'
import { MAP_ALERTS_HEIGHT_VAR, usePublishMapOverlayHeight } from './map-overlay-space'
import { MapWarningPlacement } from './workspace/map-warning-placement'

type MapDegradedAlertProps = {
  readonly discoveryDetail?: string
  readonly gridStatus?: string
  readonly mapHealth: MapHealth
  readonly offlineReadiness: OfflineMapReadiness
}

/**
 * Shows map-surface alerts for degraded basemap/offline readiness and persistent
 * overlay synchronization failures. Overlay warnings remain independent of
 * basemap state; successful and loading basemap states stay suppressed (DON-95).
 */
export function MapDegradedAlert({ mapHealth, offlineReadiness, discoveryDetail, gridStatus }: MapDegradedAlertProps) {
  const regionRef = useRef<HTMLDivElement>(null)
  // Map Tools stops above the warnings, so neither is drawn over the other (DON-369).
  const publishedRegionRef = usePublishMapOverlayHeight(regionRef, MAP_ALERTS_HEIGHT_VAR)
  const showMapDegraded = mapHealth.status === 'degraded'
  const showOfflineWarning = offlineReadiness.tone === 'danger' || offlineReadiness.tone === 'warning'
  const overlayWarnings = mapHealth.overlayWarnings ?? []
  const startupMapNotice = mapHealth.startupMapNotice ?? null
  // A drawing or validation error from Map Tools, shown here so it is never covered or clipped (DON-381).
  const drawingError = useDrawingStore((state) => state.error)
  // Saved drawings missing from the map: apart from tool errors, so using a tool never clears it [DON-493].
  const drawingLoadError = useDrawingStore((state) => state.loadError)
  const drawingsLoading = useDrawingStore((state) => state.loading)
  const drawingController = useDrawingStore((state) => state.controller)
  const aircraftMissing = useHelicopterStore((state) => state.loadError != null)
  // Drawing and helicopter changes that could not be saved, one note each, shown here for the same reason [DON-406].
  const drawingFailures = useLayerVisibilitySaveStore((state) => state.drawingFailures)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const announcement = useNewDrawingFailureInView(regionRef, drawingFailures, missionId)
  const overlayWarningCountLabel = overlayWarnings.length === 1
    ? '1 overlay warning'
    : `${overlayWarnings.length} overlay warnings`

  /**
   * One drawing change that could not be saved; it stays until that drawing saves or it is dismissed.
   * It opens with what failed ("Not moved:"), then the drawing's name cut to one line, so the failure
   * itself is always on the first line in view however long the name is; the reason follows [DON-406].
   */
  const drawingFailureNote = (failure: DrawingFailure) => {
    const parts = describeDrawingFailureParts(failure, missionId)
    return (
    <div
      // Never wider than the list, so a long name is cut short rather than stretching the note.
      className="pointer-events-auto max-w-full shrink-0 border border-amber-300/80 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-amber-100 shadow-lg shadow-black/40"
      data-failure-key={failure.key}
      data-testid="map-tools-drawing-failure"
      key={failure.key}
      role="alert"
    >
      {parts.headline === null ? null : (
        <p className="flex min-w-0 gap-1" data-testid="map-tools-drawing-failure-headline">
          <span className="shrink-0">{parts.headline}{parts.subject === null ? '.' : ': '}</span>
          {parts.subject === null ? null : (
            <span className="min-w-0 truncate" data-testid="map-tools-drawing-failure-subject" title={parts.subject}>{parts.subject}</span>
          )}
        </p>
      )}
      <p className={parts.headline === null ? undefined : 'font-semibold'} data-testid="map-tools-drawing-failure-detail">{parts.detail}</p>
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
  }

  // Always mounted, so a screen reader hears a new failure as soon as it arrives [DON-406].
  const announcer = (
    <div aria-live="assertive" className="sr-only" data-testid="map-drawing-failure-announcer">
      {/* Keyed by arrival, so even the same words make a new node and are announced again. */}
      {announcement === null ? null : <span key={announcement.id}>{announcement.text}</span>}
    </div>
  )

  if (!aircraftMissing && !showMapDegraded && !showOfflineWarning && !discoveryDetail && !gridStatus && overlayWarnings.length === 0
    && startupMapNotice === null && drawingError === null && drawingLoadError === null && drawingFailures.length === 0) {
    return announcer
  }

  return (
    <>
    {announcer}
    <MapWarningPlacement>
    <div
      aria-label={`Active map alerts${overlayWarnings.length > 0 ? `, ${overlayWarningCountLabel}` : ''}`}
      className="pointer-events-none absolute bottom-[calc(var(--sar-coordinate-bar-height,72px)+var(--sar-map-scale-gap)+var(--sar-map-scale-height)+var(--sar-gpx-notice-reserve,0px)+0.5rem)] right-3 z-[15] flex max-h-[min(50%,calc(100%-var(--sar-coordinate-bar-height,72px)-var(--sar-map-scale-gap)-var(--sar-map-scale-height)-var(--sar-gpx-notice-reserve,0px)-1.5rem))] max-w-[min(22rem,calc(100%-2rem))] flex-col items-end gap-2 overflow-y-auto"
      data-testid="map-degraded-alert"
      ref={publishedRegionRef}
      role="region"
      tabIndex={0}
    >
      {drawingError === null && drawingLoadError === null && !aircraftMissing ? null : (
        // Sticky at the top of the list, so it is in view however far the warnings have been scrolled (DON-381).
        // It is the only pinned alert (DON-406). Missing drawings are named in it in three words, on the same
        // line, so a later failure that scrolls the list cannot hide them; the note below says the rest [DON-493].
        <p
          className="pointer-events-auto sticky top-0 z-10 shrink-0 border border-rose-300/75 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-rose-50 shadow-lg shadow-black/40"
          data-testid={drawingError !== null ? 'drawing-error' : drawingLoadError !== null ? 'drawings-missing-pinned' : 'aircraft-missing-pinned'}
          role="alert"
        >
          {aircraftMissing ? <span>Aircraft list unavailable. Map may be incomplete. Retry in Layers → Add GPX, helicopters. </span> : null}
          {drawingLoadError === null ? null : <span data-testid="drawings-missing">Saved drawings missing. </span>}
          {drawingError === null ? null : `Map Tools error: ${drawingError}`}
        </p>
      )}
      {drawingLoadError === null ? null : (
        <div
          className="pointer-events-auto max-w-full shrink-0 break-words border border-rose-300/75 bg-stone-950 px-3 py-1.5 text-left text-xs font-bold text-rose-50 shadow-lg shadow-black/40"
          data-testid="drawing-load-error"
          role="alert"
        >
          <p>Saved drawings did not load. Search areas, lines and labels may be missing from this map.</p>
          <p className="font-semibold">Reason: {drawingLoadError}</p>
          <button
            className="sar-button mt-1.5 px-2 py-1 text-[11px] font-semibold"
            data-testid="drawing-load-retry"
            disabled={drawingsLoading}
            // A Retry that fails again is shown as the reason above, so its rejection ends here.
            onClick={() => void drawingController?.retryLoad().catch(() => undefined)}
            type="button"
          >
            {drawingsLoading ? 'Loading drawings...' : 'Retry'}
          </button>
        </div>
      )}
      {drawingFailures.length === 0 ? null : (
        // Drawing changes that were not saved lead the scrolling list, above the other warnings, so they
        // are the first thing seen when the alerts open. They are not pinned: pinning anything more than
        // the Map Tools error left the warnings unreadable in the smallest pane [DON-406].
        <div
          className="pointer-events-auto flex shrink-0 items-center gap-2 border border-amber-300/80 bg-stone-950 px-2 py-1 text-left text-[11px] font-bold leading-tight text-amber-100 shadow-lg shadow-black/40"
          data-testid="map-tools-drawing-failures-summary"
          role="alert"
        >
          <p>{describeFailureCount(drawingFailures)}</p>
          <button
            className="sar-button shrink-0 px-1.5 py-0.5 text-[11px] font-semibold"
            data-testid="map-tools-drawing-failures-dismiss-all"
            onClick={() => drawingFailures.forEach((failure) => clearDrawingFailure(failure.key))}
            type="button"
          >
            Dismiss all
          </button>
        </div>
      )}
      {drawingFailures.map(drawingFailureNote)}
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
      {gridStatus && <p role="status" data-testid="irish-grid-status"
        className="shrink-0 border border-amber-300 bg-stone-950 px-3 py-1.5 text-xs font-bold text-amber-100">{gridStatus}</p>}
      {discoveryDetail || showOfflineWarning ? (
        <div
          aria-live="polite"
          className={`pointer-events-auto shrink-0 border px-3 py-1.5 text-[11px] font-bold shadow-lg shadow-black/40 ${
            offlineReadiness.tone === 'danger'
              ? 'border-rose-300/75 bg-stone-950/95 text-rose-50'
              : 'border-amber-300/70 bg-stone-950/95 text-amber-100'
          }`}
          data-testid="map-coverage-notice"
        >
          {discoveryDetail && <span data-testid="discovery-detail-notice">Discovery · {discoveryDetail}</span>}
          {discoveryDetail && showOfflineWarning && ' '}
          {showOfflineWarning && <span data-testid="map-offline-warning">
            {offlineReadiness.label.replace(/^Offline map installed · /u, '')}
          </span>}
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
    </MapWarningPlacement>
    </>
  )
}

/**
 * When a drawing change newly fails, scrolls the alert list (and only it) so
 * the new note is in view below anything pinned, and returns its words for the
 * assertive announcer. The notes lead the list, so a list the operator had
 * scrolled down would otherwise hide a new refusal [DON-406]. Nothing else
 * scrolls the list, and focus is never moved.
 */
function useNewDrawingFailureInView(
  regionRef: React.RefObject<HTMLDivElement | null>,
  failures: readonly DrawingFailure[],
  missionId: string | null,
): { readonly id: number; readonly text: string } | null {
  const seen = useRef<ReadonlySet<DrawingFailure> | null>(null)
  const arrivals = useRef(0)
  const [announcement, setAnnouncement] = useState<{ readonly id: number; readonly text: string } | null>(null)
  useLayoutEffect(() => {
    // Failures already there when the alerts first appear are not new.
    if (seen.current === null) { seen.current = new Set(failures); return }
    const previous = seen.current
    seen.current = new Set(failures)
    // A failure reported again, even with the same words, is a new entry, so it is announced again.
    const arrived = failures.filter((failure) => !previous.has(failure))
    if (arrived.length === 0) return
    arrivals.current += 1
    setAnnouncement({ id: arrivals.current, text: arrived.map((failure) => describeDrawingFailure(failure, missionId)).join(' ') })
    const region = regionRef.current
    if (region === null) return
    const note = [...region.querySelectorAll<HTMLElement>('[data-failure-key]')]
      .find((element) => element.dataset.failureKey === arrived[0]!.key)
    if (note === undefined) return
    const pinned = [...region.children].find((child) => getComputedStyle(child).position === 'sticky')
    const clearTop = pinned === undefined ? region.getBoundingClientRect().top : pinned.getBoundingClientRect().bottom
    const box = note.getBoundingClientRect()
    if (box.top >= clearTop && box.bottom <= region.getBoundingClientRect().bottom) return
    // Its top aligned to the top of the clear area, just below anything pinned, with no margin: a note
    // nearly as tall as the pane (Linux fonts) must not lose its foot. Rounded down, because the list
    // scrolls in whole pixels and rounding up would tuck its first line under the pinned part. A note
    // taller than the clear area shows its first line, which says what failed [DON-406].
    region.scrollTop = Math.max(0, Math.floor(region.scrollTop + box.top - clearTop))
  }, [failures, missionId, regionRef])
  // Nothing left to report (the last note dismissed or saved): the live region goes quiet.
  return failures.length === 0 ? null : announcement
}
