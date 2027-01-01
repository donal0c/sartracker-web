import type { GpxImportOperationFailure, GpxImportOperationResult } from './start-gpx-runtime'
import type { GpxActionOutcome } from './gpx-store'
import { hasGpxPositionGap } from './read-gpx-map-projection'

/** Include skips, partial imports and invalid positions in the operator receipt. */
export function describeImportResult(result: GpxImportOperationResult, context: string, retryMapOnly: boolean): GpxActionOutcome {
  const receipt = receiptForFiles(result, context)
  const prefix = retryMapOnly && result.outcome === 'empty' ? '' : receipt.message + ' '
  if (result.mapRetry === 'failed') return { tone: 'problem', message: prefix + 'Map not refreshed. Check the map warning and retry.' }
  if (result.mapRetry === 'pending') return { tone: 'problem', message: prefix + 'Map refresh still pending.' }
  if (retryMapOnly && result.mapRetry === 'refreshed') return { tone: 'done', message: 'GPX map refreshed.' }
  return receipt
}

function receiptForFiles(result: GpxImportOperationResult, context: string): GpxActionOutcome {
  const skipped = [
    result.unchangedCount && `${result.unchangedCount} unchanged`,
    result.retiredCount && `${result.retiredCount} retired`,
  ].filter(Boolean)
  const detail = result.areaIncomplete && !result.imports.length && !result.failures?.length
    ? '' : describeImportOutcome(result, context)
  const message = (result.areaIncomplete ? 'Area scan incomplete. ' : '') + detail + (skipped.length ? ` Skipped ${skipped.join(', ')}.` : '')
    + (result.retiredIssueCount
      ? ` ${result.retiredIssueCount} retired file${result.retiredIssueCount === 1 ? ' is' : 's are'} still changed or unreadable. Check retained import issues.`
      : '')
  if (result.outcome === 'imported' && result.imports.some(hasGpxPositionGap)) {
    return { tone: 'problem', message: `${message} GPX gaps. Points with no fix or invalid coordinates were excluded. Check the original tracks.` }
  }
  const succeeded = !result.areaIncomplete && !result.retiredIssueCount && (result.outcome === 'empty'
    || (result.outcome === 'imported' && (result.failures?.length ?? 0) === 0))
  return { tone: succeeded ? 'done' : 'problem', message }
}

/** Produces an operator-facing sentence for each explicit import outcome. */
function describeImportOutcome(result: GpxImportOperationResult, context: string): string {
  switch (result.outcome) {
    case 'imported': {
      const tracks = new Set(result.imports.map(entry => entry.id)).size
      const duplicates = result.imports.filter(entry => entry.duplicate).length
      const restored = result.imports.filter(entry => entry.restored).length
      const details = [
        (result.imports.length > 1 || duplicates) && `${tracks} distinct track${tracks === 1 ? '' : 's'}`,
        duplicates && `${duplicates} duplicate${duplicates === 1 ? '' : 's'}`,
        restored && `${restored} restored from retired tracks`,
      ].filter(Boolean)
      const imported = `${result.imports.length} GPX file${result.imports.length === 1 ? '' : 's'}`
        + (details.length ? ` (${details.join(', ')})` : '')
      const failureSuffix = result.failures === undefined || result.failures.length === 0
        ? ''
        : ` ${result.failures.length} file${result.failures.length === 1 ? '' : 's'} failed: ${nameFailures(result.failures)}`
      if (context === 'GPX import') return `Imported ${imported}.${failureSuffix}`
      if (context === 'Rescan') return `Rescan imported ${imported}.${failureSuffix}`
      if (context.startsWith('Watching ')) return `${context}. Imported ${imported}.${failureSuffix}`
      return `${context} imported ${imported}.${failureSuffix}`
    }
    case 'empty':
      return `${context} found no new GPX files.`
    case 'refused':
      return `${context} was deferred because another GPX import is in progress. Retry after it finishes.`
    case 'stale':
      return `${context} was not applied because the active mission changed. Select the files or folder again.`
    case 'failed': {
      const failures = result.failures ?? []
      return failures.length === 0
        ? `${context} could not import the selected GPX files.`
        : `${context} could not import ${failures.length} GPX file${failures.length === 1 ? '' : 's'}: ${nameFailures(failures)}`
    }
  }
}

/** Names the first failed files and why, so the message is complete in whichever mission it is read [DON-528]. */
function nameFailures(failures: readonly GpxImportOperationFailure[]): string {
  const named = failures.slice(0, 3).map((failure) => `${failure.fileName}: ${failure.reason.replace(/\.+$/u, '')}`)
  const more = failures.length - named.length
  return `${[...named, ...(more > 0 ? [`and ${more} more`] : [])].join('; ')}.`
}
