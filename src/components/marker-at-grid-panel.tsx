import { useState } from 'react'

import type { MarkerType } from '../infrastructure/mission-store/tauri-mission-store'
import { createMarkerDraftFromIrishGridReference } from '../features/markers/marker-draft'
import { useMarkerStore } from '../features/markers/marker-store'
import { useMissionStore } from '../features/mission/mission-store'

const MARKER_TYPE_OPTIONS: readonly { readonly value: MarkerType; readonly label: string }[] = [
  { value: 'ipp_lkp', label: 'IPP/LKP' },
  { value: 'clue', label: 'Clue' },
  { value: 'hazard', label: 'Hazard' },
  { value: 'casualty', label: 'Casualty' },
]

type MarkerAtGridPanelProps = {
  readonly className?: string
}

/**
 * Opens the normal marker form from an operator-entered TM65 grid reference.
 */
export function MarkerAtGridPanel(props: MarkerAtGridPanelProps = {}) {
  const missionId = useMissionStore((state) =>
    state.phase === 'recovery' ? null : state.currentMission?.id ?? null,
  )
  return <GridEntry key={missionId} missionId={missionId} {...props} />
}

/** Scope the entered grid, type and validation to one editable mission. */
function GridEntry({ className = '', missionId }: MarkerAtGridPanelProps & { missionId: string | null }) {
  const markerController = useMarkerStore((state) => state.controller)
  const waiting = useMarkerStore((state) => state.loading || state.activeMissionId !== missionId)
  const failed = useMarkerStore((state) => state.loadError !== null)
  const busy = useMarkerStore((state) => state.saving || state.dialog !== null)
  const [markerType, setMarkerType] = useState<MarkerType>('ipp_lkp')
  const [gridReference, setGridReference] = useState('')
  const [error, setError] = useState<string | null>(null)
  const disabled = markerController === null || missionId === null

  return (
    <section className={`sar-module p-4 ${className}`} data-testid="marker-at-grid-panel">
      <div>
        <h3 className="sar-section-label text-amber-300">
          Marker At GR
        </h3>
        <p className="mt-1 text-[11px] uppercase tracking-[0.12em] text-stone-300">
          TM65 entry into marker form
        </p>
      </div>

      <div className="mt-4 grid gap-3">
        <label className="block text-sm text-stone-200">
          <span className="text-xs uppercase tracking-[0.2em] text-stone-300">
            Marker Type
          </span>
          <select
            className="sar-input mt-2 w-full px-3 py-2 text-sm"
            data-testid="marker-at-grid-type-input"
            disabled={disabled}
            onChange={(event) => setMarkerType(event.target.value as MarkerType)}
            value={markerType}
          >
            {MARKER_TYPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="block text-sm text-stone-200">
          <span className="text-xs uppercase tracking-[0.2em] text-stone-300">
            TM65 Grid Reference
          </span>
          <input
            className="sar-input mt-2 w-full px-3 py-2 font-mono text-sm"
            data-testid="marker-at-grid-reference-input"
            disabled={disabled}
            onChange={(event) => {
              setGridReference(event.target.value.toUpperCase())
              setError(null)
            }}
            placeholder="Q 99842 04015"
            value={gridReference}
          />
        </label>

        {error !== null ? (
          <p
            className="sar-inline-critical px-3 py-2 text-xs"
            data-testid="marker-at-grid-error"
          >
            {error}
          </p>
        ) : null}

        {!disabled && (waiting || failed) ? (
          <p role="status" className="text-sm text-amber-300">
            {waiting ? 'Loading mission markers…' : 'Mission markers failed to load. Press Retry above, then check the grid.'}
          </p>
        ) : null}
        <button
          className="sar-button px-3 py-2 text-xs font-bold uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="marker-at-grid-create-btn"
          disabled={disabled || waiting || failed || busy}
          onClick={() => {
            // The stores can change before React disables this button.
            const mission = useMissionStore.getState()
            const markers = useMarkerStore.getState()
            if (
              missionId === null || mission.phase === 'recovery' || mission.currentMission?.id !== missionId ||
              markerController === null || markers.controller !== markerController ||
              markers.activeMissionId !== missionId || markers.loading || markers.loadError !== null ||
              markers.saving || markers.dialog !== null
            ) {
              return
            }
            try {
              // The mission bridge owns loading. A second read here could outlive
              // a correction or the entire pane and replace a newer dialog.
              const draft = createMarkerDraftFromIrishGridReference(gridReference, markerType)
              markerController.beginCreateFromDraft(draft)
              setError(null)
            } catch (runtimeError) {
              setError(runtimeError instanceof Error ? runtimeError.message : 'Invalid grid reference.')
            }
          }}
          type="button"
        >
          Create Marker
        </button>
      </div>
    </section>
  )
}
