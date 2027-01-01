import type { GpxImportOperationFailure, GpxImportOperationResult } from './start-gpx-runtime'

/** Produces an operator-facing sentence for each explicit import outcome. */
export function describeImportOutcome(result: GpxImportOperationResult, context: string): string {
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
