import type {
  CoverageChunkKey,
  CoverageManifest,
  CoverageManifestChunk,
} from '../../infrastructure/mission-store/tauri-mission-store'

export type CoverageOmissions = {
  readonly dayOmissions?: readonly import('../outings/search-day-filter').DayOmission[]
  readonly omittedDeviceIds: readonly string[]
  readonly omittedPeriodKeys: readonly string[]
}

/** Selects manifest chunks from stable omission predicates, including later additions. */
export function selectCoverageManifestChunks(
  manifest: CoverageManifest,
  filters: CoverageOmissions,
): readonly CoverageManifestChunk[] {
  if (!filters.dayOmissions?.length && filters.omittedDeviceIds.length === 0 && filters.omittedPeriodKeys.length === 0) {
    return manifest.chunks
  }
  const omittedDevices = new Set(filters.omittedDeviceIds)
  const omittedPeriods = new Set(filters.omittedPeriodKeys)
  const hidden = new Map(filters.dayOmissions?.map(day => [day.id, day.devices === null ? null : new Set(day.devices)]))
  return manifest.chunks.filter((chunk) =>
    (chunk.key.period_kind !== 'outing' || !hidden.has(chunk.key.period_id) ||
      hidden.get(chunk.key.period_id)?.has(chunk.key.device_id) === false) &&
    !omittedDevices.has(chunk.key.device_id) &&
    !omittedPeriods.has(coveragePeriodKey(chunk.key)))
}

/** Selects the exact claim denominator without changing evidence or live scope. */
export function selectCoverageChunkKeys(
  manifest: CoverageManifest | null,
  filters: CoverageOmissions,
): readonly CoverageChunkKey[] | undefined {
  if (!filters.dayOmissions?.length && filters.omittedDeviceIds.length === 0 && filters.omittedPeriodKeys.length === 0) {
    return undefined
  }
  if (manifest === null) return []
  return selectCoverageManifestChunks(manifest, filters).map((chunk) => chunk.key)
}

/** Returns the stable identity used by period visibility filters. */
export function coveragePeriodKey(key: CoverageChunkKey): string {
  return `${key.period_kind}\u0000${key.period_id}`
}
