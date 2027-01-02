/** One period of one tracker's history that never came. */
export type LostHistoryGap = {
  readonly deviceId: string
  readonly deviceName: string | null
  readonly missingFrom: string
  readonly missingTo: string
  /** Positions saved inside the period by other means, or null when not recorded. */
  readonly savedPositions: number | null
}
/** The permanent warning on a search finished without some of its history. */
export type LostHistory = {
  readonly recordedAt: string
  /** True when the record is there but cannot be read. It still warns. */
  readonly unreadable: boolean
  readonly adminName: string | null
  readonly confirmation: string | null
  readonly reason: string | null
  readonly gaps: readonly LostHistoryGap[]
}
export const LOST_HISTORY_EVENT: 'mission_finished_with_lost_history'
export function lostHistoryEventId(missionId: string): string
export function readLostHistory(event: { readonly timestamp: string, readonly details_json: string | null } | null | undefined): LostHistory | null
