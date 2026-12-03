import { useEffect, useRef, useState } from 'react'

import { MarkerAtGridPanel } from './marker-at-grid-panel'
import { MeasurementPanel } from './measurement-panel'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { LPB_CATEGORIES } from '../features/drawings/lpb-data'
import { clearDrawingFailure, describeDrawingFailure, useLayerVisibilitySaveStore } from '../features/layers/layer-visibility-save-store'
import { toggleMapMenu, useMapMenuStore } from '../features/map/map-menu-store'
import { useMeasurementStore } from '../features/measurements/measurement-store'
import { useMissionStore } from '../features/mission/mission-store'

// "Select" is intentionally absent from the operator-facing tool list: it is
// the internal default/fallback mode the editor returns to after a tool
// completes or is cancelled (DON-72). Existing drawings stay editable via a
// normal map click in that fallback mode or through the Layers panel.
const DRAWING_TOOL_OPTIONS = [
  { value: 'line', label: 'Line', hint: 'Click points, double-click or right-click to finish' },
  { value: 'search_area', label: 'Search Area', hint: 'Click the corners, then double-click or right-click to finish and add the search details' },
  { value: 'range_ring', label: 'Range Rings', hint: 'Click a centre point, then configure rings' },
  { value: 'bearing_line', label: 'Bearing', hint: 'Click an origin, then enter bearing and distance' },
  { value: 'search_sector', label: 'Sector', hint: 'Click a centre point, then set bearings and radius' },
  { value: 'text_label', label: 'Text Label', hint: 'Click a point, then enter label text and style' },
] as const

type MapToolsPanel = 'measurements' | 'marker_at_grid' | null

/**
 * Renders the map-local tool toolbar with one active tool at a time.
 */
export function DrawingToolbar() {
  const controller = useDrawingStore((state) => state.controller)
  const activeTool = useDrawingStore((state) => state.activeTool)
  const dialog = useDrawingStore((state) => state.dialog)
  const measurementController = useMeasurementStore((state) => state.controller)
  const measurementMode = useMeasurementStore((state) => state.mode)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const visibilityError = useLayerVisibilitySaveStore((state) => state.error !== null && state.error.missionId === missionId ? state.error.message : null)
  const drawingFailures = useLayerVisibilitySaveStore((state) => state.drawingFailures)
  const missionPhase = useMissionStore((state) => state.phase)

  const disabled = controller === null || missionId === null || missionPhase === 'recovery'
  const activeDefinition =
    measurementMode === 'armed'
      ? { label: 'Measure' }
      : DRAWING_TOOL_OPTIONS.find((option) => option.value === activeTool)
  // One menu open at a time: opening Map Tools closes Maps (DON-381).
  const expanded = useMapMenuStore((state) => state.open === 'map_tools')
  const [activePanel, setActivePanel] = useState<MapToolsPanel>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const paneRef = useRef<HTMLDivElement>(null)

  // A pane that opens below the tool list on a narrow map is scrolled into view
  // inside Map Tools, and focus moves to its first field, or the pane itself
  // when it has none (Measure), so it is never left out of sight. The same
  // happens when Map Tools reopens with a pane still selected (DON-381).
  useEffect(() => {
    const body = bodyRef.current
    const pane = paneRef.current
    if (activePanel === null || body === null || pane === null) return
    const paneTop = pane.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop
    if (paneTop < body.scrollTop || paneTop + pane.offsetHeight > body.scrollTop + body.clientHeight) {
      body.scrollTop = paneTop
    }
    const field = pane.querySelector<HTMLElement>('input:enabled, select:enabled, textarea:enabled')
    ;(field ?? pane).focus({ preventScroll: true })
  }, [activePanel, expanded])

  // One chip in both states, like the Maps toggle: the active tool, or why the tools are off.
  const chipLabel = disabled ? 'Mission required' : activeDefinition?.label ?? null

  return (
    <div
      className="sar-control-dock absolute left-4 top-24 z-20 rounded px-2 py-2"
      data-map-interaction-boundary="true"
      data-testid="drawing-toolbar"
    >
      {/* Opens and closes like Maps (DON-381): one toggle that stays in place, its chevron flips, and the tools open beneath it. */}
      <button
        aria-expanded={expanded}
        className="flex items-center gap-2 px-2 py-1.5 text-left"
        data-testid={expanded ? 'drawing-toolbar-collapse' : 'drawing-toolbar-expand'}
        onClick={() => toggleMapMenu('map_tools')}
        type="button"
      >
        <span className="text-[12px] font-black uppercase tracking-[0.2em] text-amber-200">Map Tools</span>
        {/* The team asked three times for "Select" to go; the chip shows only an active tool. */}
        {chipLabel === null ? null : (
          <span
            className="border border-stone-500 bg-[var(--sar-panel-raised)] px-2 py-1 text-[12px] font-bold text-stone-50"
            data-testid="drawing-toolbar-active-mode"
          >
            {chipLabel}
          </span>
        )}
        <span aria-hidden="true" className="text-stone-200" data-menu-chevron="">
          {expanded ? '^' : 'v'}
        </span>
      </button>
      {/* Drawing errors show in the map alerts, which nothing covers or clips, however far Map Tools has shrunk (DON-381). */}
      {visibilityError !== null ? (
        <p className="sar-inline-alert mb-2 w-72 max-w-full p-2 text-[13px] text-amber-100" data-testid="map-tools-visibility-error" role="alert">
          {visibilityError}
        </p>
      ) : null}
      {/* One note per drawing that could not be saved; each stays until that drawing saves or it is dismissed [DON-406]. */}
      {drawingFailures.map((failure) => (
        <div className="sar-inline-alert mb-2 w-72 max-w-full p-2 text-[13px] text-amber-100" data-testid="map-tools-drawing-failure" key={failure.key} role="alert">
          <p>{describeDrawingFailure(failure, missionId)}</p>
          <button
            className="sar-button mt-2 px-2 py-1 text-[11px] font-semibold"
            data-testid="map-tools-drawing-failure-dismiss"
            onClick={() => clearDrawingFailure(failure.key)}
            type="button"
          >
            Dismiss
          </button>
        </div>
      ))}
      {activeDefinition !== undefined && 'hint' in activeDefinition && !disabled ? (
        <p className="mt-2 w-72 max-w-full border-t border-stone-700 px-2 py-2 text-xs text-amber-100" data-testid="drawing-tool-hint" role="status">
          {activeDefinition.hint}
        </p>
      ) : null}
      {expanded ? (
        <div ref={bodyRef} className="sar-map-tools-body mt-2 max-h-[calc(100vh-12rem)] w-72 overflow-y-auto border-t border-[var(--sar-line)] px-1 pt-2 data-[panel-open=true]:w-[34rem]" data-panel-open={activePanel === null ? 'false' : 'true'}>
          {/* The side pane sits beside the tool list, or below it where the map leaves too little room (DON-381). */}
          <div className={activePanel === null ? 'grid grid-cols-1 gap-3' : 'flex flex-wrap items-start gap-3'}>
            <div className="grid shrink-0 grow-0 basis-36 gap-2">
              {DRAWING_TOOL_OPTIONS.map((option) => {
                const isActive = activeTool === option.value

                return (
                  <button
                    className={`min-h-14 border px-2 py-2 text-center text-[13px] uppercase tracking-[0.03em] transition ${
                      isActive
                        ? 'border-amber-300 bg-amber-300/22 text-amber-50 shadow-[inset_0_0_0_1px_rgba(244,183,74,0.4)]'
                        : 'border-stone-500 bg-[var(--sar-panel-raised)] text-stone-100 hover:border-amber-300 hover:bg-stone-800'
                    } disabled:cursor-not-allowed disabled:opacity-50`}
                    data-testid={`drawing-tool-${option.value}`}
                    disabled={disabled}
                    key={option.value}
                    onClick={() => {
                      if (controller === null) {
                        return
                      }

                      if (measurementController !== null && measurementMode === 'armed') {
                        measurementController.cancelMeasurement()
                      }

                      setActivePanel(null)
                      if (activeTool === option.value && dialog === null) {
                        controller.cancelActiveTool()
                        return
                      }

                      // Arming changes nothing that is shown. The sketch draws on its
                      // own overlay, and saving the drawing shows its layer [DON-406].
                      controller.setActiveTool(option.value)
                    }}
                    type="button"
                  >
                    <span className="block font-black">{option.label}</span>
                  </button>
                )
              })}
              <button
                className={`min-h-14 border px-2 py-2 text-center text-[13px] uppercase tracking-[0.03em] transition ${
                  measurementMode === 'armed'
                    ? 'border-cyan-300 bg-cyan-300/22 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(103,232,249,0.4)]'
                    : 'border-stone-500 bg-[var(--sar-panel-raised)] text-stone-100 hover:border-cyan-300 hover:bg-stone-800'
                } disabled:cursor-not-allowed disabled:opacity-50`}
                data-testid="drawing-tool-measure"
                disabled={disabled || measurementController === null}
                onClick={() => {
                  if (controller === null || measurementController === null) {
                    return
                  }

                  setActivePanel('measurements')
                  if (measurementMode === 'armed') {
                    measurementController.cancelMeasurement()
                    return
                  }

                  controller.cancelActiveTool()
                  measurementController.armMeasurement()
                }}
                type="button"
              >
                <span className="block font-black">Measure</span>
              </button>
              <button
                className={`min-h-14 border px-2 py-2 text-center text-[13px] uppercase tracking-[0.03em] transition ${
                  activePanel === 'marker_at_grid'
                    ? 'border-amber-300 bg-amber-300/22 text-amber-50 shadow-[inset_0_0_0_1px_rgba(244,183,74,0.4)]'
                    : 'border-stone-500 bg-[var(--sar-panel-raised)] text-stone-100 hover:border-amber-300 hover:bg-stone-800'
                } disabled:cursor-not-allowed disabled:opacity-50`}
                data-testid="drawing-tool-marker_at_grid"
                disabled={disabled}
                onClick={() => {
                  if (controller === null) {
                    return
                  }

                  if (measurementController !== null && measurementMode === 'armed') {
                    measurementController.cancelMeasurement()
                  }

                  if (activeTool !== 'select' || dialog !== null) {
                    controller.cancelActiveTool()
                  }

                  setActivePanel((currentPanel) =>
                    currentPanel === 'marker_at_grid' ? null : 'marker_at_grid',
                  )
                }}
                type="button"
              >
                <span className="block font-black">Marker at GR</span>
              </button>
            </div>
            {activePanel === null ? null : (
              <div className="min-w-[12rem] flex-1 outline-none" ref={paneRef} tabIndex={-1}>
                {activePanel === 'measurements' ? <MeasurementPanel showArmControl={false} /> : <MarkerAtGridPanel />}
              </div>
            )}
          </div>
          <p className="mt-3 border-t border-[var(--sar-line)] pt-2 text-[12px] font-bold uppercase tracking-[0.1em] text-stone-300">
            LPB {Object.values(LPB_CATEGORIES).length} categories
          </p>
        </div>
      ) : null}
    </div>
  )
}
