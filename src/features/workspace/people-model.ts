import { sourceProvenance, type DeviceWorkspaceRow } from '../tracking/device-workspace-model'

export type PersonTone = 'ok' | 'attention'

export type PersonRow = {
  readonly deviceId: string
  readonly name: string
  readonly statusText: string
  readonly tone: PersonTone
  readonly canZoom: boolean
  readonly latitude: number | null
  readonly longitude: number | null
  readonly positionHidden: boolean
  readonly canAcknowledge: boolean
  readonly attentionAcknowledged: boolean
  /** Lower is more urgent. Below SHARED_OUTAGE_URGENCY means a problem of their own. */
  readonly urgency: number
  /**
   * True when this person's only problem is that the mission is paused, which
   * the MISSION PAUSED alarm already says. Their row still reads "Last known";
   * the badge does not count them [DON-356].
   */
  readonly onlyPaused: boolean
}

/** Urgency of a person whose only problem is the outage or pause everyone shares. */
export const SHARED_OUTAGE_URGENCY = 3
const NO_PROBLEM_URGENCY = 9
/** Same five-minute line the app already treats as a stale device. */
const OUT_OF_DATE_BEFORE_STOP_MS = 5 * 60_000

export type PeopleLiveness = {
  /** False while positions are not updating, so nothing reads as current. */
  readonly live: boolean
  /** When positions were last confirmed, to spot anyone already quiet before they stopped. */
  readonly lastConfirmedAt: string | null
  /** True while the mission is paused, so nobody's position is updating by design. */
  readonly paused?: boolean
}

/** Words a volunteer can act on for how long ago a device last reported. */
export function formatLastHeard(lastSeen: string | null, nowMs: number): string | null {
  if (lastSeen === null) return null
  const seenMs = Date.parse(lastSeen)
  if (!Number.isFinite(seenMs)) return null
  const minutes = Math.max(0, Math.floor((nowMs - seenMs) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return `${hours} hr ${minutes % 60} min ago`
}

function describePerson(row: DeviceWorkspaceRow, nowMs: number, { live, lastConfirmedAt, paused = false }: PeopleLiveness): { readonly statusText: string; readonly tone: PersonTone; readonly urgency: number; readonly onlyPaused: boolean } {
  if (!row.hasFix) return { statusText: 'No position yet', tone: 'attention', urgency: 1, onlyPaused: false }
  // The age of the position being drawn, never of the last contact with the device.
  const age = formatLastHeard(row.fixTime, nowMs) ?? 'time unknown'
  const notes: string[] = []
  // SAR-QA-016: a stationary warning stays visible until movement clears it.
  if (row.stationaryAttention) {
    const elapsed = row.attentionElapsedDisplay.replace(' without meaningful movement', '')
    notes.push(`${row.attentionAcknowledged ? 'Not moving (noted)' : 'Not moving'} ${elapsed}`)
    if (row.stationaryAttentionUnreliable) notes.push('last position unconfirmed')
  }
  const confirmedMs = lastConfirmedAt === null ? Number.NaN : Date.parse(lastConfirmedAt)
  const fixMs = row.fixTime === null ? Number.NaN : Date.parse(row.fixTime)
  const quietBeforeStop = !live && confirmedMs - fixMs > OUT_OF_DATE_BEFORE_STOP_MS
  if (!live || sourceProvenance(row) === 'Last known') notes.push(quietBeforeStop ? `Already out of date when updates stopped, position ${age}` : `Last known position ${age}`)
  else if (row.status === 'offline') notes.push(`Offline, position ${age}`)
  else if (row.status === 'unknown') notes.push(`Not confirmed, position ${age}`)
  else if (row.stale || row.sourceDisplay === 'Stale') notes.push(`Out of date, position ${age}`)
  // While paused every row reads "Last known", so name the person's own
  // problem from before the pause; the badge keeps counting them [DON-356].
  const pausedOwnProblem = paused && !live
    ? row.currentUnconfirmed ? 'position not confirmed before the pause'
      : row.reportedStatus === 'offline' ? 'reported offline before the pause'
        : row.reportedStatus === 'unknown' ? 'not confirmed before the pause'
          : null
    : null
  if (pausedOwnProblem !== null) notes.push(pausedOwnProblem)
  if (row.fixTimeUnverified) notes.push('position time not verified')
  if (row.ingestWarning !== null) notes.push('bad position report rejected')
  if (notes.length > 0) {
    const ownProblem = quietBeforeStop || pausedOwnProblem !== null || row.fixTimeUnverified || row.ingestWarning !== null || (live && sourceProvenance(row) !== 'Last known')
    const urgency = row.stationaryAttention ? (row.attentionAcknowledged ? 1 : 0) : ownProblem ? 2 : SHARED_OUTAGE_URGENCY
    return { statusText: notes.join(' · '), tone: 'attention', urgency, onlyPaused: paused && !live && urgency === SHARED_OUTAGE_URGENCY }
  }
  return { statusText: `Position ${age}`, tone: 'ok', urgency: NO_PROBLEM_URGENCY, onlyPaused: false }
}

/**
 * Builds the People list: anyone needing a look comes first, then everyone by
 * name.
 */
export function buildPeopleRows(
  rows: readonly DeviceWorkspaceRow[],
  nowMs: number,
  liveness: PeopleLiveness = { live: true, lastConfirmedAt: null },
): readonly PersonRow[] {
  const people = rows.map((row) => {
    const { statusText, tone, urgency, onlyPaused } = describePerson(row, nowMs, liveness)
    return {
      deviceId: row.deviceId,
      name: row.name,
      statusText,
      tone,
      canZoom: row.hasFix,
      latitude: row.latitude,
      longitude: row.longitude,
      positionHidden: row.hidden,
      canAcknowledge: row.stationaryAttention && !row.attentionAcknowledged,
      attentionAcknowledged: row.attentionAcknowledged,
      urgency,
      onlyPaused,
    } satisfies PersonRow
  })
  return people.sort((left, right) => left.urgency - right.urgency || left.name.localeCompare(right.name))
}

/**
 * Keep map shortcuts for people with a position and a problem of their own.
 * People names those still waiting for a position [DON-345].
 */
export function selectExceptionsForMap(people: readonly PersonRow[]): readonly PersonRow[] {
  return people.filter((person) => person.canZoom && person.tone === 'attention' && person.urgency < SHARED_OUTAGE_URGENCY)
}

/** Count the same missing fixes as People, independent of visibility or age. */
export function countPeopleWithoutPosition(people: readonly PersonRow[]): number {
  return people.filter((person) => !person.canZoom).length
}

/**
 * Counts the people the top of the screen should point the operator towards.
 * While the mission is paused, the alarm covers everyone's stopped positions,
 * so the badge counts only people with a problem of their own and keeps them
 * apart from the pause [DON-356]. During a tracking outage everyone still
 * counts.
 */
export function countPeopleNeedingAttention(people: readonly PersonRow[]): number {
  return people.filter((person) => person.tone === 'attention' && !person.onlyPaused).length
}
