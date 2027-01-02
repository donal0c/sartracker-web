import type { LostHistoryGap } from '../../../shared/lost-history.mjs'

/** One missing period in words, on this computer's clock. */
export function describeLostHistoryGap(gap: LostHistoryGap): string {
  const saved = gap.savedPositions === null || gap.savedPositions === 0 ? ''
    : ` (${gap.savedPositions} ${gap.savedPositions === 1 ? 'position' : 'positions'} saved in this time)`
  return `${gap.deviceName ?? 'Tracker'} (${gap.deviceId}): ${showLostHistoryTime(gap.missingFrom)} to ${showLostHistoryTime(gap.missingTo)}${saved}`
}

/** A time on this computer's clock with the month spelled out, as on the signature. */
export function showLostHistoryTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'an unreadable time' : date.toLocaleString('en-IE', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}
