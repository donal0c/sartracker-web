import { useEffect, useRef } from 'react'

import { useMapInteractionMode } from '../map/use-map-interaction-mode'
import { useMissionStore } from '../mission/mission-store'
import { useTrackingStore } from '../tracking/tracking-store'
import { useBreadcrumbRemovalStore } from './breadcrumb-removal-runtime'

/** Fewer than the room a long stored line leaves for new fixes. */
const REREAD_AFTER_NEW_FIXES = 300

/** Keeps breadcrumb removals on the mission that is on the live map. */
export function BreadcrumbRemovalRuntimeBridge() {
  const missionId = useMissionStore(state => state.currentMission?.id ?? null)
  const controller = useBreadcrumbRemovalStore(state => state.controller)
  useEffect(() => { void controller?.setMission(missionId) }, [controller, missionId])
  // Another map tool takes the clicks. Waiting on silently would catch a later, unrelated click.
  const picking = useBreadcrumbRemovalStore(state => state.picking)
  const interrupted = useMapInteractionMode() !== 'breadcrumb_pick' && picking
  useEffect(() => {
    if (!interrupted || controller === null) return
    controller.setPicking(false)
    controller.refuse('Clicking breadcrumbs has stopped because another map tool is in use. Finish with it, then press Click on the map.')
  }, [controller, interrupted])
  useRereadAfterNewFixes()
  return null
}

/**
 * Lets storage take new fixes into the lines beside removals, in the
 * background, before the live map would have to thin those lines at every poll.
 */
function useRereadAfterNewFixes() {
  const controller = useBreadcrumbRemovalStore(state => state.controller)
  const record = useBreadcrumbRemovalStore(state => state.record)
  const budgets = useTrackingStore(state => state.snapshot.breadcrumbMetadata?.deviceBudgets)
  const counted = useRef<{ record: typeof record; totals: Map<string, number> }>({ record: null, totals: new Map() })
  useEffect(() => {
    if (record === null || record.hiddenCount === 0 || budgets === undefined) return
    if (counted.current.record !== record) counted.current = { record, totals: new Map() }
    const { totals } = counted.current
    const people = new Set(record.devices.map(device => device.deviceId))
    let due = false
    for (const { deviceId, total } of budgets) {
      if (!people.has(deviceId)) continue
      const first = totals.get(deviceId)
      if (first === undefined) totals.set(deviceId, total)
      else if (total - first > REREAD_AFTER_NEW_FIXES) {
        // Counted afresh, so a failed reread waits for as many again.
        totals.set(deviceId, total)
        due = true
      }
    }
    if (due) void controller?.refresh()
  }, [controller, record, budgets])
}
