import { useEffect, useMemo, useState } from 'react'

import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { useEnrolledRoster } from '../participants/use-enrolled-roster'
import { useMissionStore } from '../mission/mission-store'
import { buildDeviceWorkspaceRows } from '../tracking/device-workspace-model'
import { useIngestHealthStore } from '../tracking/ingest-health-store'
import { useStationaryAttentionStore } from '../tracking/stationary-attention-store'
import { useTrackingStore } from '../tracking/tracking-store'
import { buildPeopleRows, type PersonRow } from './people-model'
import { usePersonSelection } from './person-selection'
import { useLastConfirmedAt } from './tracking-headline'

/** Builds the live people list once, for the panel and for its count on the buttons. */
export function usePeopleRows(): readonly PersonRow[] {
  const { snapshot, unlisted } = useEnrolledRoster()
  const mode = useTrackingStore((state) => state.status.mode)
  // A pause explains everyone's old position only while Resume could end it.
  const stopped = useTrackingStore((state) => state.stoppedReport !== null)
  const hiddenDeviceIds = useLayerVisibilityStore((state) => state.hiddenDeviceIds)
  const ingestHealth = useIngestHealthStore((state) => state.summary)
  const attentionByDevice = useStationaryAttentionStore((state) => state.byDevice)
  const phase = useMissionStore((state) => state.phase)
  const lastConfirmedAt = useLastConfirmedAt()
  const [nowMs, setNowMs] = useState(() => Date.now())

  // "3 min ago" has to keep moving even when no new position arrives.
  useEffect(() => {
    const refresh = () => setNowMs(Date.now())
    const timer = window.setInterval(refresh, 20_000)
    // At selection and on a new report, don't round against the previous 20-second tick.
    const stopSelection = usePersonSelection.subscribe(refresh)
    const stopReports = useTrackingStore.subscribe((next, previous) => {
      if (next.snapshot !== previous.snapshot) refresh()
    })
    return () => {
      window.clearInterval(timer)
      stopSelection()
      stopReports()
    }
  }, [])

  return useMemo(() => buildPeopleRows(
    buildDeviceWorkspaceRows(snapshot, hiddenDeviceIds, ingestHealth, attentionByDevice, mode, unlisted),
    nowMs,
    { live: mode === 'online' && phase === 'active', lastConfirmedAt, paused: phase === 'paused' && !stopped },
  ), [attentionByDevice, hiddenDeviceIds, ingestHealth, lastConfirmedAt, mode, nowMs, phase, snapshot, stopped, unlisted])
}
