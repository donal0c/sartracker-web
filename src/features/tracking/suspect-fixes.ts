import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { suspectTime, type SuspectFix } from '../../../shared/trail-path.mjs'
import { useMissionStore } from '../mission/mission-store'
import type { CurrentPositionRejection } from './ingest-health'
import type { CoverageState } from './coverage-controller'
import { coverageChunkIdentity } from './coverage-identity'

/** Keep live cuts independent of sample thinning, provider retries and the latest poll warning. */
const useCuts = create<{
  id: string | null
  cuts: readonly SuspectFix[]
  pending: ReadonlyMap<string, number>
}>(() => ({ id: null, cuts: [], pending: new Map() }))
let seen = new Set<string>()
const unconfirmed = new Map<string, Set<number | null>>()

/** An old response can still be saved, but must never replace a different mission's cuts. */
export function rememberSuspectFixes(id: string | null, rows: readonly SuspectFix[], live = false): void {
  if (!rows.length) return
  const { currentMission, recoverableMission } = useMissionStore.getState()
  if (((currentMission ?? recoverableMission)?.id ?? null) !== id) return
  const previous = useCuts.getState()
  if (previous.id !== id) {
    seen = new Set()
    unconfirmed.clear()
  }
  const added = rows.filter(row => {
    const key = JSON.stringify(row)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (!added.length) return
  const pending = new Map(previous.id === id ? previous.pending : [])
  if (live && id !== null) for (const row of added) {
    const times = unconfirmed.get(row.deviceId) ?? new Set<number | null>()
    times.add(row.time)
    unconfirmed.set(row.deviceId, times)
    pending.set(row.deviceId, Infinity)
  }
  useCuts.setState({ id, cuts: (previous.id === id ? previous.cuts : []).concat(added), pending })
}

/** The rejection ledger is the durable copy. This cut is needed before the queued write settles. */
export function interruptRejectedTrails(id: string | null, rows: readonly CurrentPositionRejection[], live = true): void {
  rememberSuspectFixes(id, rows.flatMap(row => row.reason === 'suspect_zero_pair' && row.deviceId !== null
    ? [{ deviceId: row.deviceId, time: suspectTime(row.canonicalEvidence) }] : []), live)
}

/** Confirm only the projected cuts in this batch. A dropped or concurrent cut stays unsafe. */
export function confirmSuspectCoverage(id: string, sequence: number, rows: readonly SuspectFix[]): void {
  const state = useCuts.getState()
  if (id !== state.id || !state.pending.size || !Number.isSafeInteger(sequence)) return
  const pending = new Map(state.pending)
  for (const { deviceId, time } of rows) {
    const times = unconfirmed.get(deviceId)
    if (times?.delete(time) && !times.size) {
      pending.set(deviceId, sequence)
      unconfirmed.delete(deviceId)
    }
  }
  useCuts.setState({ pending })
}

/** Hide only affected devices in an obsolete Earlier tracks layer. A fresh manifest
 * alone does not prove that the corresponding tiles have reached the map. */
export function withheldTrails(state: CoverageState, pending: ReadonlyMap<string, number>): string[] {
  if (state.status === 'inactive' || !pending.size) return []
  if (!state.manifest) return [...pending.keys()]
  const manifest = state.manifest
  return [...pending].filter(([device, seq]) => manifest.changeSeq < seq ||
    manifest.chunks.some(chunk => chunk.key.device_id === device &&
      state.delivered[coverageChunkIdentity(chunk.key)] !== chunk.contentRev))
    .map(([device]) => device)
}

/** Keep the map dependency stable through unrelated coverage progress. */
export function useWithheldTrails(state: CoverageState): string {
  const pending = useCuts(cuts => state.status !== 'inactive' && state.missionId === cuts.id ? cuts.pending : undefined)
  const hidden = useMemo(() => pending?.size ? withheldTrails(state, pending) : [], [state, pending])
  // Once attested, an unrelated later fix need not hide this trail again.
  useEffect(() => {
    if (!pending || pending.size === hidden.length || useCuts.getState().pending !== pending) return
    const remaining = new Map(pending)
    for (const id of pending.keys()) if (!hidden.includes(id)) remaining.delete(id)
    useCuts.setState({ pending: remaining })
  }, [pending, hidden])
  return JSON.stringify(hidden)
}

/** Live rejections for the mission on screen only. */
export function useSuspectFixes(id: string | null) {
  return useCuts(state => state.id === id ? state.cuts : undefined)
}

/** Devices whose earlier tracks cannot safely be drawn yet. */
export function usePendingCuts(id: string | null) {
  return useCuts(state => state.id === id ? state.pending : undefined)
}
