import type { GpxTrackImport, MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
import type { GpxImportFileInput, GpxImportOperationFailure, GpxImportResult } from './start-gpx-runtime'
import { digestGpxSource, parseGpxFile } from './gpx-parser'
import { getGpxImportColor, writeGpxImportColorMetadata } from './gpx-style'

/** Replaces revised projections and appends only genuinely new GPX identities. */
export function mergeGpxImportsByIdentity(
  existing: readonly GpxTrackImport[],
  imported: readonly GpxTrackImport[],
): readonly GpxTrackImport[] {
  const byId = new Map(existing.map((entry) => [entry.id, entry]))
  for (const entry of imported) byId.set(entry.id, entry)
  return [...byId.values()].sort((left, right) =>
    left.display_name.localeCompare(right.display_name))
}

/** Summarizes renderer-only failures without claiming native durable evidence retention. */
export function describeRendererImportFailures(
  failures: readonly GpxImportOperationFailure[],
): string | null {
  if (failures.length === 0) return null
  const names = failures.slice(0, 3).map((failure) => `${failure.fileName}: ${failure.reason}`)
  const suffix = failures.length > names.length
    ? ` ${failures.length - names.length} additional renderer file failure${failures.length - names.length === 1 ? '' : 's'} were not shown.`
    : ''
  return `Could not import ${failures.length} GPX file${failures.length === 1 ? '' : 's'}. Failed-source evidence was not saved by this import path: ${names.join('; ')}.${suffix}`
}

/** Only the renderer fallback parses XML. Keep its file preparation with the on-demand parser. */
export async function importRendererFiles(
  store: Pick<MissionStore, 'upsertGpxImport'>, missionId: string, entries: readonly GpxTrackImport[],
  files: readonly GpxImportFileInput[], skipRetiredSources: boolean, isCurrent: () => boolean,
) {
  const existingByPath = new Map(entries.map((entry) => [entry.source_path, entry]))
  const existingByHash = new Map(
    entries.flatMap((entry) => entry.content_sha256 == null
      ? []
      : [[entry.content_sha256, entry] as const]),
  )
  const importedHashByPath = new Map(
    entries.flatMap((entry) => entry.content_sha256 == null
      ? []
      : [[entry.source_path, entry.content_sha256] as const]),
  )
  const imported: GpxTrackImport[] = []
  // Receipts count files. Only changed tracks replace list rows and trigger a map refresh.
  const receipts: GpxImportResult[] = []
  let unchangedCount = 0
  const failures: GpxImportOperationFailure[] = []

  for (const file of files) {
    if (!isCurrent()) {
      return { imported, failures, receipts, unchangedCount }
    }
    const existingAtPath = existingByPath.get(file.sourcePath)
    if (existingAtPath !== undefined && existingAtPath.content_sha256 == null) {
      failures.push({ fileName: file.fileName, reason: 'Cannot compare this file with the older import. Check the original track. Nothing was replaced.' })
      continue
    }
    try {
      const parsed = parseGpxFile(file)
      const contentSha256 = await digestGpxSource({
        contents: file.contents,
        ...(file.bytesBase64 === undefined ? {} : { bytesBase64: file.bytesBase64 }),
      })
      if (!isCurrent()) {
        return { imported, failures, receipts, unchangedCount }
      }
      const sameBytes = importedHashByPath.get(file.sourcePath) === contentSha256
        ? existingAtPath : existingByHash.get(contentSha256)
      if (sameBytes !== undefined) {
        if (skipRetiredSources && sameBytes.source_path === file.sourcePath) unchangedCount++
        else receipts.push({ id: sameBytes.id, metadata_json: sameBytes.metadata_json, duplicate: true })
        continue
      }
      const samePath = existingAtPath
      const nextImport = await store.upsertGpxImport({
        ...(samePath === undefined ? {} : { id: samePath.id }),
        mission_id: missionId,
        source_path: parsed.sourcePath,
        file_name: parsed.fileName,
        display_name: parsed.displayName,
        geometry_json: parsed.geometryJson,
        metadata_json: writeGpxImportColorMetadata(parsed.metadataJson,
          samePath === undefined ? '#FF0000' : getGpxImportColor(samePath.metadata_json)),
        content_sha256: contentSha256,
        source_bytes_base64: file.bytesBase64 ?? encodeUtf8Base64(file.contents),
        timing_class: parsed.timingClass,
        points: parsed.points.map((point) => ({
          segment_index: point.segmentIndex,
          point_index: point.pointIndex,
          track_name: point.trackName,
          lat: point.lat,
          lon: point.lon,
          elevation: point.elevation,
          timestamp: point.timestamp,
        })),
        rejections: parsed.rejections.map((rejection) => ({
          kind: rejection.kind,
          segment_index: rejection.segmentIndex,
          point_index: rejection.pointIndex,
          reason: rejection.reason,
          source_value: rejection.sourceValue,
        })),
      })
      if (!isCurrent()) {
        return { imported, failures, receipts, unchangedCount }
      }
      // A matching track can be on another page, visible only to the store.
      if ('duplicate' in nextImport && nextImport.duplicate === true) {
        if (skipRetiredSources && nextImport.source_path === file.sourcePath) unchangedCount++
        else receipts.push({ id: nextImport.id, metadata_json: nextImport.metadata_json, duplicate: true })
        continue
      }
      if (samePath?.content_sha256) existingByHash.delete(samePath.content_sha256)
      existingByPath.set(nextImport.source_path, nextImport)
      if (nextImport.content_sha256 != null) existingByHash.set(nextImport.content_sha256, nextImport)
      importedHashByPath.set(file.sourcePath, contentSha256)
      imported.push(nextImport)
      receipts.push(nextImport)
    } catch (error) {
      if (!isCurrent()) {
        return { imported, failures, receipts, unchangedCount }
      }
      failures.push({ fileName: file.fileName, reason: error instanceof Error ? error.message : 'GPX import failed.' })
    }
  }
  return { imported, failures, receipts, unchangedCount }
}

/** Preserve the original UTF-8 bytes when an older picker only supplied text. */
function encodeUtf8Base64(contents: string): string {
  const bytes = new TextEncoder().encode(contents)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}
