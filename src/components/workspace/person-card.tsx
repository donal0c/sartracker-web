import { useEffect, useMemo, useRef } from 'react'
import { useMapTargetStore } from '../../features/map/map-target-store'
import { useMissionStore } from '../../features/mission/mission-store'
import { formatDevicePositionDisplay } from '../../features/tracking/device-position-display'
import type { PersonRow } from '../../features/workspace/people-model'
import { closePerson, usePersonSelection } from '../../features/workspace/person-selection'

/** Re-resolve on every roster change. Never keep a saved coordinate if this person disappears. */
export function PersonCard({ people }: { readonly people: readonly PersonRow[] }) {
  const selected = usePersonSelection()
  const missionId = useMissionStore(state => state.currentMission?.id)
  const person = selected && selected.missionId === missionId
    ? people.find(row => row.deviceId === selected.deviceId) : undefined
  const close = useRef<HTMLButtonElement>(null)
  const { latitude = null, longitude = null } = person ?? {}
  const position = useMemo(() => formatDevicePositionDisplay(latitude, longitude), [latitude, longitude])
  const canGo = position.kind === 'irish_grid' || position.kind === 'grid_unavailable'

  useEffect(() => {
    if (selected !== null && !person) closePerson()
  }, [selected, person])
  useEffect(() => {
    if (!selected || !close.current) return
    const previous = document.activeElement
    const button = close.current
    button.focus({ preventScroll: true })
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected &&
        (document.activeElement === document.body || document.activeElement === button)) previous.focus({ preventScroll: true })
    }
  }, [selected])

  if (!person) return null
  return (
    <section className="ws-person-card" data-testid="person-card" data-map-interaction-boundary="true"
      role="dialog" aria-labelledby="person-card-name" onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); closePerson() }
      }}>
      <header className="flex items-start justify-between gap-3">
        <h2 className="text-xl font-bold" id="person-card-name">{person.name}</h2>
        <button ref={close} className="ws-close" onClick={closePerson} type="button">Close</button>
      </header>
      <div aria-live="polite" aria-atomic="true">
        <p className="text-sm">Irish Grid</p>
        <strong className={position.kind === 'irish_grid' ? 'ws-person-grid' : 'text-xl'}>{position.primary}</strong>
        {position.secondary && position.kind !== 'irish_grid' ? <p>{position.secondary}</p> : null}
        {person.canZoom && position.secondary ? <p className={person.cardWarning ? 'ws-person-warning' : ''}>{person.cardStatus}</p> : null}
      </div>
      <div>
        <p className="text-sm">Last data received by Traccar</p>
        <p className="font-bold tabular-nums">{person.lastContact}</p>
      </div>
      <button className="ws-bar-button justify-center" type="button" disabled={!canGo}
        onClick={() => {
          if (!canGo || latitude === null || longitude === null) return
          useMapTargetStore.getState().queueTarget(latitude, longitude, person.name)
          closePerson()
        }}>{person.gpsJump ? 'Inspect unconfirmed position' : 'Go to'}</button>
    </section>
  )
}
