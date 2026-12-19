import { useEffect, useState } from 'react'
import type { CoordinateConversionResult } from '../features/coordinates/coordinate-tool'
import { useMapTargetStore } from '../features/map/map-target-store'
import { useMarkerStore } from '../features/markers/marker-store'
import { useMissionStore } from '../features/mission/mission-store'
import { DialogOverlay } from './dialog-overlay'

type PositionProps = {
  position: CoordinateConversionResult
  missionId: string | null
  onClose: () => void
}

/** Receives only a confirmed position. No address enters the map or marker runtime. */
export function What3wordsPosition({ position, missionId, onClose }: PositionProps) {
  const [targetId, setTargetId] = useState<number | null>(null)
  const [verified, setVerified] = useState(false)
  const [failed, setFailed] = useState(false)
  const active = useMissionStore(state => missionId !== null && state.phase === 'active' &&
    state.currentMission?.id === missionId && state.currentMission.status === 'active')
  const ready = useMarkerStore(state => state.activeMissionId === missionId && state.controller !== null &&
    !state.loading && !state.saving && !state.dialog && !state.loadError)
  const target = useMapTargetStore(state => state.activeTarget)
  const preview = targetId !== null
  const attached = target?.id === targetId && target.attached
  useEffect(() => () => {
    if (targetId !== null) useMapTargetStore.getState().clearActiveTarget(targetId)
  }, [targetId])

  /** Only the existing editable form may save a marker, and only for this mission. */
  function openDraft() {
    const mission = useMissionStore.getState()
    const markers = useMarkerStore.getState()
    if (!verified || !active || !ready || !missionId || mission.phase !== 'active' ||
      mission.currentMission?.id !== missionId || markers.activeMissionId !== missionId ||
      !markers.controller || markers.dialog || markers.loading || markers.saving || markers.loadError) {
      setFailed(true)
      return
    }
    try {
      markers.controller.beginCreateAt(position.latitude, position.longitude)
      if (useMarkerStore.getState().dialog?.mode === 'create') onClose()
      else setFailed(true)
    } catch {
      setFailed(true)
    }
  }

  return (
    <DialogOverlay open key={String(preview)} mapPreview={preview} labelledBy="word-position-title"
      onClose={onClose} testId="what3words-position" panelClassName={preview ? 'max-w-5xl' : 'max-w-xl'}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-bold" id="word-position-title">Check position</h2>
        <p className="font-mono text-sm">Irish Grid · {position.irishGridRef}</p>
        <p className="font-mono text-sm">DD · {position.ddDisplay}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
        <button type="button" className="sar-button-focus px-3 py-2" data-testid="what3words-preview"
          onClick={() => {
            const map = useMapTargetStore.getState()
            map.queueTarget(position.latitude, position.longitude, 'Coordinate Target')
            setTargetId(useMapTargetStore.getState().activeTarget?.id ?? null)
            setVerified(false)
            setFailed(false)
          }}>{preview ? 'Show ring again' : 'Preview on map'}</button>
        {preview && active && ready && <>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={verified} disabled={!attached && !verified}
              data-testid="what3words-verified" onChange={event => setVerified(event.target.checked)} />
            I checked this point against an independent source
          </label>
          <button type="button" className="sar-action-primary px-3 py-2 disabled:opacity-50"
            data-testid="what3words-marker" disabled={!verified} onClick={openDraft}>Open marker draft</button>
        </>}
        <button type="button" className="sar-button ml-auto px-3 py-2" data-testid="what3words-close" onClick={onClose}>Close</button>
      </div>
      {preview && !attached && !verified && <p role="status" className="mt-2 text-sm">
        {target?.id === targetId ? 'Waiting for the map…' : 'The ring has expired. Show it again to check the point.'}
      </p>}
      {preview && (!active || !ready || failed) && <p role="status" className="mt-2 text-sm">
        {!active ? 'A marker needs an active mission.' : 'Markers unavailable. Check the mission and try again.'}
      </p>}
    </DialogOverlay>
  )
}
