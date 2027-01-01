import type { TrackingFeedTone } from '../tracking/persistent-tracking-health'
import { useEffect, useMemo, useState } from 'react'

import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { useEnrolledDevices } from '../participants/use-enrolled-roster'
import { useMissionStore, type MissionRuntimePhase } from '../mission/mission-store'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'
import type { NormalizedTrackingPosition, TrackingConnectionStatus } from '../tracking/tracking-types'
import { MISSION_PAUSED_WARNING, type TrackingWarningCode } from '../tracking/tracking-warnings'
import { useCoverageStore } from '../tracking/coverage-store'
import type { CoverageState } from '../tracking/coverage-controller'
import { summarizeCoverageStatus } from '../tracking/coverage-progress'
import { useIngestHealthStore } from '../tracking/ingest-health-store'
import { selectCoverageStateForMission } from '../tracking/mission-coverage-scope'
import { AWAITING_POSITIONS, describeTrackingHealth } from '../tracking/persistent-tracking-health'
import { useStationaryAttentionStore } from '../tracking/stationary-attention-store'
import {
  checkOffClockNow,
  describeStationaryCheckOff,
  nextStationaryCheckOffDue,
  summarizeStationaryCheckOff,
  type StationaryCheckOffSummary,
} from '../tracking/stationary-check-off'
import { useTrackingStore } from '../tracking/tracking-store'
import { gpsJumpDevices } from '../tracking/gps-jump'
import { useTrackingMapUpdateStore } from '../tracking/tracking-map-update-store'
import { isCriticalTrackingTrustWarning } from '../tracking/tracking-trust-warning'
import { useMissionClockProblem, type MissionClockProblem } from './mission-clock-problem'
import { useTrailDisplayProblem, type TrailDisplayProblem } from './trail-display-problem'
import { CONNECT_WORD, CREDENTIAL_REENTRY_WORD, PROBLEM_RANK, rankTrackingWarning, SETTINGS_REENTRY_WORD, type RankedProblem } from './tracking-problem-labels'

const MAP_NOT_UPDATING_ISSUE = 'Map is not showing the latest positions'
const MAP_NOT_UPDATING_WORD = 'Map not updating'

/** The routine notice the poller and mission bridge publish while a mission is paused. */
const PAUSE_NOTICE = MISSION_PAUSED_WARNING.text

/**
 * Takes the routine pause notice out of a paused status, keeping every other
 * warning sent with it. The pause already leads the headline, but a history,
 * storage or roster warning joined to the notice must still be seen.
 *
 * @param status the published tracking status
 * @param paused whether the mission is paused
 * @returns the warning text without the pause notice (null when nothing is left) and its codes
 */
export function withoutPauseNotice(
  status: Pick<TrackingConnectionStatus, 'warning' | 'warningCodes'>,
  paused: boolean,
): { readonly warning: string | null; readonly warningCodes: readonly TrackingWarningCode[] | undefined } {
  if (!paused || status.warning === null || !status.warning.includes(PAUSE_NOTICE)) {
    return { warning: status.warning, warningCodes: status.warningCodes }
  }
  const rest = status.warning.replace(PAUSE_NOTICE, '').replace(/\s+/gu, ' ').trim()
  return {
    warning: rest === '' ? null : rest,
    warningCodes: status.warningCodes?.filter((code) => code !== 'mission_paused'),
  }
}

let remembered: { readonly missionId: string | null; readonly at: string } | null = null

/**
 * Keeps the last confirmed update time for this mission. The runtime publishes a
 * null time when pausing, and "none yet" would be false, and would also stop us
 * spotting anyone who was already out of date before the pause.
 */
export function rememberLastConfirmedAt(missionId: string | null, reported: string | null): string | null {
  if (reported !== null) remembered = { missionId, at: reported }
  return remembered !== null && remembered.missionId === missionId ? remembered.at : null
}

/** Last confirmed update for the current mission, surviving the null published on pause. */
export function useLastConfirmedAt(): string | null {
  const reported = useTrackingStore((state) => state.status.lastSuccessAt)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  return rememberLastConfirmedAt(missionId, reported)
}

export type TrackingCondition = 'ok' | 'waiting' | 'stopped' | 'lost' | 'map' | 'paused' | 'clock' | 'notRecorded' | 'record' | 'recovery' | 'credentials' | 'settings' | 'notConnected' | 'reconnecting' | 'disconnected' | 'attention'

/** Where a mission whose tracking is not connected is connected [DON-375]. */
const CONNECT_ADVICE = 'connect in Settings → Tracking sources'

export type TrackingHeadline = {
  /** The condition that decides the advice, so a pause is not told to check the internet. */
  readonly condition: TrackingCondition
  readonly trailAdvice?: string
  readonly tone: 'ok' | 'warning' | 'alert' | 'neutral'
  readonly text: string
  /** Short problem words, most urgent first, shown before anything else in the bar and never cut mid-word (DON-261). */
  readonly problems: readonly string[]
  /**
   * The first problem word is the alarm strip's own lead, so the bar may drop
   * it to keep the fix after it visible (DON-353). Only set while the strip,
   * which cannot be closed, is on screen.
   */
  readonly leadInAlarm?: true
  /**
   * The one word that says what the operator must do (DON-353). The bar shows
   * it when it fits after the person-safety words ranked before it; otherwise
   * it is counted in "+N more", and the label and Tracking panel still name it.
   */
  readonly remedy?: string
  /** The rest of the words, which may be cut short in the bar; the full text is in the label and Tracking. */
  readonly detail: string
  /** Text for the alarm across the map, when it should say more than the headline. */
  readonly alarm?: string
  /** Everything the old Tracking tab would have warned about, in plain words. */
  readonly issues: readonly string[]
  /**
   * For a credential failure: whether the map still shows positions received
   * before tracking stopped, so the panel says they may be out of date.
   */
  readonly lastReceivedShown?: boolean
  /**
   * Set on a map or record alarm while the feed itself is not online (for
   * example reconnecting), so neither may say positions are live [DON-375].
   */
  readonly feedNotLive?: true
  /**
   * The map failed to draw a tracking update while another condition leads,
   * so the panel uses the map-failure wording for what the map shows [DON-375].
   */
  readonly mapUpdateFailed?: true
  /**
   * Positions are timed before a saved start, whichever condition leads, so the
   * matching advice is always given: the laptop clock is behind that start
   * [audit B4a], or only the positions are [audit S3].
   */
  readonly clockProblem?: 'clock' | 'notRecorded'
}

/** A clock problem that is known to be stopping positions being recorded. */
type ClockAlarm = Exclude<MissionClockProblem, { readonly affected: 'unconfirmed' }>

/** The clock problem when it is an alarm; one not confirmed yet is only a line to check. */
function clockAlarmOf(problem: MissionClockProblem | null | undefined): ClockAlarm | null {
  return problem == null || problem.affected === 'unconfirmed' ? null : problem
}

/** Plain words for a clock problem: its short word, the alarm, the same as a clause, and the full line. */
function describeMissionClock(problem: ClockAlarm) {
  // The offset stays: when the clocks go back, the same local time happens twice.
  const until = formatOperatorLocalTimestamp(problem.until).replace(/ \(.*$/u, '')
  if (problem.affected === 'mission') {
    const effect = `positions timed before ${until} are not being recorded`
    return {
      word: 'Clock behind start', alarm: `LAPTOP CLOCK IS BEHIND THE MISSION START: ${effect}`,
      clause: `laptop clock is behind the mission start, so ${effect}`,
      issue: `Laptop clock is earlier than the recorded mission start, so ${effect}, and the app does not add them later. Anyone whose own recorded start is later may not be recorded until that start`,
    }
  }
  if (problem.affected === 'positions') {
    // The clock may be right: a position taken just before the start can arrive after it.
    const whose = `the latest live ${problem.count === 1 ? 'position of 1 person is' : `positions of ${problem.count} people are`} timed before their recorded start`
    const effect = `${problem.count === 1 ? 'it is' : 'they are'} not being recorded`
    return {
      word: 'Not being recorded', alarm: `POSITIONS ARE NOT BEING RECORDED: ${whose}; check this laptop's clock`,
      clause: `${whose}, so ${effect}; check this laptop's clock`,
      issue: `${whose.replace(/^t/u, 'T')} (up to ${until}), so ${effect}, and the app does not add positions timed before that start later. This laptop's clock may have been ahead when the start was saved`,
    }
  }
  // The start chosen for someone can be earlier than when they were added, so only the recorded start is named.
  const people = `the recorded start of ${problem.count} ${problem.count === 1 ? 'person' : 'people'}`
  const effect = 'their positions timed before their start are not being recorded, except for any earlier period they were taking part'
  return {
    word: 'Clock behind', alarm: `LAPTOP CLOCK IS BEHIND: it is earlier than ${people}, so ${effect}`,
    clause: `laptop clock is earlier than ${people}, so ${effect}`,
    issue: `Laptop clock is earlier than ${people} (up to ${until}), so ${effect}. The app does not add the missing positions later`,
  }
}

/** Which advice a clock problem needs. */
function clockConditionOf(problem: ClockAlarm): 'clock' | 'notRecorded' {
  return problem.affected === 'positions' ? 'notRecorded' : 'clock'
}

/**
 * Turns a quieter status into the clock alarm. Only a feed that is not online
 * gets here, because the clock leads an online one. The status keeps its own
 * condition, so the panel still says what the map shows and offers Reconnect.
 */
function raiseClockAlarm(quiet: TrackingHeadline, clock: ReturnType<typeof describeMissionClock>): TrackingHeadline {
  /** Adds the clock line unless these words already carry it. */
  const withIssue = (words: string) => words.includes(clock.issue) ? words : [words, clock.issue].filter(Boolean).join(' · ')
  return {
    ...quiet, tone: 'alert', text: withIssue(quiet.text), detail: withIssue(quiet.detail),
    problems: [clock.word, ...quiet.problems.filter((word) => word !== clock.word)],
    alarm: `${clock.alarm}; positions are not updating yet`,
  }
}

/** What the headline is decided from. */
type TrackingHeadlineInput = Parameters<typeof decideTrackingHeadline>[0]

/**
 * Decides the headline. Pause is checked first: while paused the runtime reports
 * "Live refresh suspended", which must not read as a lost connection.
 *
 * A failed map update is carried on whichever condition leads, so the Tracking
 * panel never says the map shows the last positions received when it is still
 * drawing older ones [DON-375].
 *
 * @param input the tracking status, mission phase and the problems to rank
 * @returns the headline for the top bar, the alarm and the Tracking panel
 */
export function describeTrackingHeadline(input: TrackingHeadlineInput): TrackingHeadline {
  const primary = decideTrackingHeadline(input)
  const clockAlarm = clockAlarmOf(input.missionClock)
  const clock = clockAlarm === null ? null : describeMissionClock(clockAlarm)
  const headline: TrackingHeadline = {
    ...(clock === null || primary.tone === 'alert' ? primary : raiseClockAlarm(primary, clock)),
    ...(input.trailProblem ? { trailAdvice: input.trailProblem.advice } : {}),
    ...(clockAlarm === null ? {} : { clockProblem: clockConditionOf(clockAlarm) }),
    // There is one alarm strip, so another alarm that leads carries this one too.
    ...(clock === null || primary.condition === 'clock' || primary.condition === 'notRecorded' || primary.tone !== 'alert' ? {}
      : { alarm: `${primary.alarm ?? primary.text}; ${clock.clause}` }),
  }
  if (!input.mapUpdateFailed || headline.condition === 'map') return headline
  // Which fixes the map still draws is unknown, so "last received" is not claimed.
  return { ...headline, ...(headline.lastReceivedShown === undefined ? {} : { lastReceivedShown: false }), mapUpdateFailed: true }
}

function decideTrackingHeadline(input: {
  readonly rosterProblem?: string | undefined
  readonly jumpCount?: number
  readonly awaitingPositions?: boolean
  readonly status: TrackingConnectionStatus & { readonly historyClockWarning?: true | undefined }
  readonly phase: MissionRuntimePhase
  readonly positions: readonly NormalizedTrackingPosition[]
  readonly ingestRejected: number
  readonly evidenceState: string
  readonly evidenceLossAcknowledged: boolean
  readonly conflictCount: number
  readonly stationaryCount: number
  readonly notedCount: number
  /** People whose not-moving warning is off because their trail is not being recorded [DON-384]. */
  readonly stationaryCheckOff?: StationaryCheckOffSummary
  /** The whole-history line's state; only a line that is behind or failed is named [DON-389]. */
  readonly coverage: CoverageState
  readonly trailProblem?: TrailDisplayProblem | null
  readonly hiddenLocationCount: number
  readonly allLocationsHidden: boolean
  /** The map rejected a tracking update and still draws older positions [DON-357]. */
  readonly mapUpdateFailed: boolean
  /** The laptop clock against the saved start times of the running mission [audit B4a]. */
  readonly missionClock?: MissionClockProblem | null
}): TrackingHeadline {
  const { status, phase, positions, stationaryCount, notedCount, hiddenLocationCount, allLocationsHidden } = input
  const staleCount = positions.filter((position) => position.device_cache_stale).length
  const unverifiedCount = positions.filter(position => position.fix_time_unverified ||
    (position.fix_time_suspect && !position.fix_time_ahead_of_clock)).length
  const health = describeTrackingHealth(status, phase, staleCount, unverifiedCount)

  const paused = phase === 'paused'
  // The pause leads the headline, so its own notice is dropped; anything sent with it stays.
  const shown = withoutPauseNotice(status, paused)
  const issues: string[] = []
  if (input.jumpCount) issues.push('Verify the GPS jump by radio · open People')
  if (input.mapUpdateFailed) issues.push(MAP_NOT_UPDATING_ISSUE)
  const clockAlarm = clockAlarmOf(input.missionClock)
  const clock = clockAlarm === null ? null : describeMissionClock(clockAlarm)
  if (clock !== null) issues.push(clock.issue)
  // Not recorded either way, so never "Tracking OK"; the next report shows whether it is an alarm [audit S3].
  const notYet = input.missionClock?.affected === 'unconfirmed' ? input.missionClock.count : 0
  if (notYet > 0) issues.push(`Latest ${notYet === 1 ? 'position of 1 person was' : `positions of ${notYet} people were`} taken before their recorded start, so not recorded. This clears when newer positions are recorded; if it does not, check this laptop's clock`)
  const evidenceFailed = input.evidenceState !== 'healthy' && !input.evidenceLossAcknowledged
  if (evidenceFailed) issues.push('Mission record not fully saved')
  if (input.evidenceState !== 'healthy' && input.evidenceLossAcknowledged) issues.push('Some mission record was lost (acknowledged)')
  if (shown.warning !== null) issues.push(shown.warning)
  if (stationaryCount > 0) issues.push(`${stationaryCount} ${stationaryCount === 1 ? 'person' : 'people'} not moving`)
  if (notedCount > 0) issues.push(`${notedCount} ${notedCount === 1 ? 'person' : 'people'} not moving (noted)`)
  // Said once here, never per row: a warning that cannot fire must not look like "nobody is still" [DON-384].
  const checkOffCount = input.stationaryCheckOff?.count ?? 0
  const checkOffLine = input.stationaryCheckOff === undefined ? null : describeStationaryCheckOff(input.stationaryCheckOff)
  if (checkOffLine !== null) issues.push(checkOffLine)
  // Keep the full safety count. A timestamp ahead of the laptop cannot establish an old fix.
  const aheadCount = positions.filter(position => position.device_cache_stale && position.fix_time_ahead_of_clock).length
  const oldCount = positions.filter(position => position.device_cache_stale && !position.fix_time_ahead_of_clock &&
    !position.fix_time_suspect && !(position.timestamp_source === 'fix' && position.fix_time_unverified)).length
  if (status.historyClockWarning) issues.push('A trail has a suspect position time and no current position. Confirm the location by radio')
  if (oldCount > 0) issues.push(`${oldCount} ${oldCount === 1 ? 'position' : 'positions'} out of date`)
  if (aheadCount > 0) issues.push(`${aheadCount} position ${aheadCount === 1 ? 'time' : 'times'} ahead of laptop clock`)
  if (unverifiedCount > 0) issues.push(`${unverifiedCount} position ${unverifiedCount === 1 ? 'time' : 'times'} not verified`)
  if (input.ingestRejected > 0) issues.push(`${input.ingestRejected} position ${input.ingestRejected === 1 ? 'report' : 'reports'} rejected`)
  if (input.conflictCount > 0) issues.push(`${input.conflictCount} conflicting position ${input.conflictCount === 1 ? 'report' : 'reports'}`)
  // Routine catch-up after each poll is not a problem: only a line that failed,
  // stalled, is blocked or has nothing working on it is named, using the same
  // rule as the history chip on the map [DON-338 REN-6, DON-389].
  const coverageKind = summarizeCoverageStatus(input.coverage).kind
  if (input.trailProblem) issues.push(input.trailProblem.issue)
  if (coverageKind === 'failed') issues.push('Mission history could not be fully loaded')
  if (coverageKind === 'behind') issues.push('Mission history not complete yet')
  // A filtered map must never be mistaken for everyone's whereabouts.
  if (allLocationsHidden) issues.push('All locations hidden on the map')
  else if (hiddenLocationCount > 0) issues.push(`${hiddenLocationCount} ${hiddenLocationCount === 1 ? "person's location" : "people's locations"} hidden on the map`)

  // Short problem words go first and are never cut short; a reassuring sentence
  // before a failure must not push the failure behind the ellipsis (DON-261).
  const lost = status.mode === 'offline' || isCriticalTrackingTrustWarning(status.warning)
  const ranked: RankedProblem[] = []
  const name = (word: string, rank: number) => { if (!ranked.some((entry) => entry.word === word)) ranked.push({ word, rank }) }
  if (input.rosterProblem && phase === 'active' && status.mode === 'online') {
    name(input.rosterProblem, PROBLEM_RANK.roster)
    issues.push('Check the roster in People')
  }
  if (input.mapUpdateFailed) name(MAP_NOT_UPDATING_WORD, PROBLEM_RANK.mapNotUpdating)
  if (input.jumpCount) name(`${input.jumpCount} GPS jump${input.jumpCount === 1 ? '' : 's'}`, PROBLEM_RANK.conflicting)
  if (clock !== null) name(clock.word, PROBLEM_RANK.clock)
  if (notYet > 0) name(`${notYet} not recorded yet`, PROBLEM_RANK.notRecordedYet)
  if (evidenceFailed) name('Record not saved', PROBLEM_RANK.record)
  for (const entry of rankTrackingWarning(shown.warning, shown.warningCodes)) {
    // The TRACKING LOST lead already says it is offline.
    if (!(lost && entry.word.startsWith('Offline'))) name(entry.word, entry.rank)
  }
  if (staleCount > 0) name(`${staleCount} stale`, PROBLEM_RANK.stale)
  if (status.historyClockWarning) name('Check trail time', PROBLEM_RANK.stale)
  if (stationaryCount > 0) name(`${stationaryCount} not moving`, PROBLEM_RANK.notMoving)
  if (checkOffCount > 0) name(`${checkOffCount} not-moving off`, PROBLEM_RANK.notMovingOff)
  if (input.ingestRejected > 0) name(`${input.ingestRejected} rejected`, PROBLEM_RANK.rejected)
  if (input.conflictCount > 0) name(`${input.conflictCount} conflicting`, PROBLEM_RANK.conflicting)
  if (unverifiedCount > 0) name(`${unverifiedCount} ${unverifiedCount === 1 ? 'time' : 'times'} unverified`, PROBLEM_RANK.unverified)
  if (allLocationsHidden) name('All hidden', PROBLEM_RANK.hidden)
  else if (hiddenLocationCount > 0) name(`${hiddenLocationCount} hidden`, PROBLEM_RANK.hidden)
  if (notedCount > 0) name(`${notedCount} not moving (noted)`, PROBLEM_RANK.notMovingNoted)
  if (input.trailProblem) name(input.trailProblem.word, PROBLEM_RANK.history)
  if (coverageKind === 'failed') name('History not loaded', PROBLEM_RANK.history)
  if (coverageKind === 'behind') name('History incomplete', PROBLEM_RANK.history + 2)
  if (input.evidenceState !== 'healthy' && input.evidenceLossAcknowledged) name('Record loss noted', PROBLEM_RANK.recordNoted)
  // Tracking that was never connected, in a mission: the fix is named with the
  // connection problems, after any person who needs a radio check [DON-375].
  // Only the runtime's "not configured" status counts: a configured source
  // waiting for its first poll is idle too, and must not be sent to Settings.
  const notConfigured = (phase === 'active' || phase === 'paused') && status.mode !== 'online' &&
    status.warningCodes?.includes('tracking_not_configured') === true
  if (notConfigured) name(CONNECT_WORD, PROBLEM_RANK.connection)
  // One order for runtime and derived problems; ties keep the order found.
  const problems = ranked.map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.word)

  // The server's own sentence goes in Tracking; the bar keeps the short conditions.
  const conditions = issues.filter((issue) => issue !== shown.warning).join(' · ')
  const prefixed = (lead: string) => (conditions === '' ? lead : `${lead} · ${conditions}`)
  const summary = issues.join(' · ')
  // A saved password that cannot be used is named, with where to fix it; a
  // neutral "not connected" hid both until the Tracking panel was opened. In a
  // running or paused mission tracking has stopped completely, so it is also
  // the alarm; it comes before pause and record so their advice cannot hide
  // the fix (DON-353).
  // Damaged saved settings (M-47) are handled the same way, with their own fix.
  const reentry = status.mode === 'online'
    ? null
    : status.warningCodes?.includes('tracking_settings_unreadable') === true
      ? { condition: 'settings' as const, remedy: SETTINGS_REENTRY_WORD, advice: 're-enter the Traccar settings in Settings', cause: 'the saved settings were damaged and set aside' }
      : status.warningCodes?.includes('tracking_credentials_unreadable') === true
        ? { condition: 'credentials' as const, remedy: CREDENTIAL_REENTRY_WORD, advice: 're-enter the tracking password or token in Settings', cause: 'the saved tracking password or token cannot be used' }
        : null
  const lastReceivedShown = positions.length > 0
  // Nothing in this window can restart tracking, so it leads even a pause:
  // Resume and Reconnect would both do nothing [audit B1].
  if (status.warningCodes?.includes('tracking_stopped') === true) {
    return {
      condition: 'stopped', tone: 'alert', text: prefixed('TRACKING STOPPED'), problems: ['TRACKING STOPPED', ...problems], detail: conditions,
      alarm: 'TRACKING STOPPED: new positions are not being received or recorded; close SAR Tracker and start it again', issues,
    }
  }
  if (reentry !== null && (phase === 'active' || paused)) {
    const lead = paused ? 'MISSION PAUSED' : 'TRACKING LOST'
    const advice = `${lead}: ${reentry.advice}`
    return {
      condition: reentry.condition, tone: 'alert', text: prefixed(advice), problems: [lead, ...problems], leadInAlarm: true, remedy: reentry.remedy,
      detail: conditions === '' ? advice : `${advice} · ${conditions}`,
      alarm: `${lead}: ${reentry.cause}; positions on the map may not be current`,
      issues, lastReceivedShown,
    }
  }
  // Tracking that was never connected stays not connected after Resume, so the
  // pause also says where to connect [DON-375].
  if (paused) {
    return {
      condition: 'paused', tone: 'alert', text: prefixed('MISSION PAUSED'), problems: ['MISSION PAUSED', ...problems], detail: conditions,
      alarm: notConfigured ? `MISSION PAUSED: positions are not updating; tracking is not connected: ${CONNECT_ADVICE}` : 'MISSION PAUSED: positions are not updating',
      issues, ...(notConfigured ? { remedy: CONNECT_WORD } : {}),
    }
  }
  if (lost) return { condition: 'lost', tone: 'alert', text: prefixed('TRACKING LOST'), problems: ['TRACKING LOST', ...problems], detail: conditions, alarm: 'TRACKING LOST: positions on the map may not be current', issues }
  // A running mission whose tracking was never connected: any position drawn is
  // old, so it must never read as a quiet grey "not connected" (rule 10, DON-375).
  if (notConfigured) {
    const lead = 'TRACKING NOT CONNECTED'
    const map = lastReceivedShown ? 'positions on the map are not updating' : 'no positions are coming in'
    return {
      condition: 'notConnected', tone: 'alert', text: prefixed(`${lead}: ${CONNECT_ADVICE}`), problems: [lead, ...problems], leadInAlarm: true, remedy: CONNECT_WORD,
      // The remedy word already says where; the detail keeps the other conditions.
      detail: conditions,
      alarm: `${lead}: ${map}; ${CONNECT_ADVICE}`, issues, lastReceivedShown,
    }
  }
  // A map or record alarm must not call positions live while the feed is not online [DON-375].
  const feedNotLive = status.mode === 'online' ? {} : { feedNotLive: true as const }
  // The feed is fine but the map still draws older positions: that must never
  // read as live, so it is the alarm, ahead of the record warning [DON-357].
  if (input.mapUpdateFailed) {
    const others = issues.filter((issue) => issue !== status.warning && issue !== MAP_NOT_UPDATING_ISSUE).join(' · ')
    return {
      condition: 'map', tone: 'alert', text: others === '' ? 'MAP NOT UPDATING' : `MAP NOT UPDATING · ${others}`,
      problems: ['MAP NOT UPDATING', ...problems.filter((word) => word !== MAP_NOT_UPDATING_WORD)], detail: others,
      alarm: 'MAP NOT UPDATING: positions drawn on the map may be out of date', issues, ...feedNotLive,
    }
  }
  if (evidenceFailed) {
    const alarm = status.mode === 'online'
      ? 'MISSION RECORD NOT FULLY SAVED: positions are live, but open this before finishing'
      : 'MISSION RECORD NOT FULLY SAVED: open this before finishing; positions are not updating yet'
    // The map drew these fixes (no map failure here), so "last received" is true of them.
    return { condition: 'record', tone: 'alert', text: summary, problems, detail: summary, alarm, issues, ...feedNotLive, ...(status.mode === 'online' ? {} : { lastReceivedShown }) }
  }
  // People are on the map, but not being recorded. When the feed is not online
  // the connection leads instead, with this alarm raised on it [audit B4a].
  if (clockAlarm !== null && clock !== null && status.mode === 'online') {
    return { condition: clockConditionOf(clockAlarm), tone: 'alert', text: summary, problems, detail: summary, alarm: clock.alarm, issues }
  }
  if (phase === 'recovery') return { condition: 'recovery', tone: 'warning', text: 'Mission needs resuming: tracking not live', problems: ['Mission needs resuming'], detail: 'tracking not live', issues }
  // Before a mission starts amber is enough: nobody relies on the map yet.
  if (reentry !== null) {
    const advice = `Tracking not connected: ${reentry.advice}`
    return { condition: reentry.condition, tone: 'warning', text: prefixed(advice), problems, remedy: reentry.remedy, detail: conditions === '' ? advice : `${advice} · ${conditions}`, issues, lastReceivedShown }
  }
  // A reconnect in a running mission is amber, never grey: the dots are last
  // known until it answers. It clears within one poll, or turns lost. It comes
  // after the map and record alarms so it cannot clear them [DON-375].
  if (phase === 'active' && status.mode !== 'online' && status.warningCodes?.includes('tracking_reconnecting') === true) {
    return { condition: 'reconnecting', tone: 'warning', text: prefixed('Reconnecting tracking'), problems, detail: conditions, issues, lastReceivedShown }
  }
  if (status.mode !== 'online') return { condition: 'disconnected', tone: 'neutral', text: 'Tracking not connected', problems: ['Tracking not connected'], detail: '', issues }
  if (issues.length > 0) return {
    condition: 'attention', tone: 'warning', text: summary, problems, detail: summary, issues,
  }
  // People already gives the count. Replace only the all-clear, never displace another warning.
  if (phase === 'active' && input.awaitingPositions) return {
    condition: 'waiting', tone: 'warning', text: AWAITING_POSITIONS, problems: [AWAITING_POSITIONS], detail: '', issues,
  }
  return { condition: 'ok', tone: health.tone === 'success' ? 'ok' : 'warning', text: 'Tracking OK', problems: ['Tracking OK'], detail: '', issues }
}

/**
 * Keeps every warning from the retired Tracking tab reachable in one line. With
 * the tab gone these must surface here, or a safety warning would go quiet.
 */
export function useTrackingHeadline(awaitingPositions = false): TrackingHeadline {
  const { unlisted, confirmed } = useEnrolledDevices()
  const rosterProblem = unlisted.size ? `${unlisted.size} ${confirmed ? 'not listed' : 'roster unconfirmed'}` : undefined
  const connection = useTrackingStore((state) => state.status)
  const historyClockWarning = useTrackingStore(state => state.snapshot.historyClockWarning)
  const status = useMemo(() => ({ ...connection, historyClockWarning }), [connection, historyClockWarning])
  const positions = useTrackingStore((state) => state.snapshot.positions)
  const jumpCount = useTrackingStore(state => gpsJumpDevices(state.snapshot).size)
  const phase = useMissionStore((state) => state.phase)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const ingest = useIngestHealthStore((state) => state.summary)
  const evidence = useIngestHealthStore((state) => state.evidenceHealth)
  const stationaryCount = useStationaryAttentionStore((state) =>
    Object.values(state.byDevice).filter((attention) => attention.state === 'attention' && !attention.acknowledged).length,
  )
  // Noted is not cleared: SAR-QA-016 keeps the warning up until movement resumes.
  const notedCount = useStationaryAttentionStore((state) =>
    Object.values(state.byDevice).filter((attention) => attention.state === 'attention' && attention.acknowledged).length,
  )
  const hiddenLocationCount = useLayerVisibilityStore((state) => state.hiddenDeviceIds.length)
  const allLocationsHidden = useLayerVisibilityStore((state) => !state.groupVisibility.tracking)
  const trailProblem = useTrailDisplayProblem(missionId)
  const coverage = selectCoverageStateForMission(useCoverageStore((state) => state.state), missionId)
  const mapUpdateFailed = useTrackingMapUpdateStore((state) => state.failure !== null)
  const missionClock = useMissionClockProblem()
  const checkOffSinceByDevice = useStationaryAttentionStore((state) => state.checkOffSinceByDevice)
  const checkOffGraceMs = useStationaryAttentionStore((state) => state.checkOffGraceMs)
  const stationaryByDevice = useStationaryAttentionStore((state) => state.byDevice)
  const stalledTrailByDevice = useStationaryAttentionStore((state) => state.stalledTrailByDevice)
  // A warning for a place someone has since left does not cover where they are now [DON-500].
  const stationaryShown = useMemo(() => new Set(Object.entries(stationaryByDevice)
    .filter(([deviceId, attention]) => attention.state === 'attention' && stalledTrailByDevice[deviceId]?.sustained !== true)
    .map(([deviceId]) => deviceId)), [stalledTrailByDevice, stationaryByDevice])
  const checkOffGateOpenedAtMs = useStationaryAttentionStore((state) => state.checkOffGateOpenedAtMs)
  // Only a running mission with tracking connected is expected to grow a trail:
  // a pause suspends refreshes and a lost connection has its own alarm.
  const checkOffGateOpen = phase === 'active' && status.mode === 'online'
  useEffect(() => {
    useStationaryAttentionStore.getState().setCheckOffGate(checkOffGateOpen)
  }, [checkOffGateOpen])
  const nowMs = useCheckOffClock(checkOffSinceByDevice, checkOffGateOpenedAtMs, checkOffGraceMs)
  const stationaryCheckOff = useMemo(() => summarizeStationaryCheckOff({
    sinceByDevice: checkOffSinceByDevice, positions, nowMs, graceMs: checkOffGraceMs,
    gateOpenedAtMs: checkOffGateOpen ? checkOffGateOpenedAtMs : null, warningCodes: status.warningCodes, stationaryShown,
  }),
  [checkOffGateOpen, checkOffGateOpenedAtMs, checkOffGraceMs, checkOffSinceByDevice, nowMs, positions, stationaryShown, status.warningCodes])

  return useMemo(() => describeTrackingHeadline({
    awaitingPositions, rosterProblem, jumpCount,
    status, phase, positions, ingestRejected: ingest.totalRejected, evidenceState: evidence.state,
    evidenceLossAcknowledged: evidence.acknowledgedLoss !== undefined, conflictCount: evidence.conflictCount,
    stationaryCount, notedCount, stationaryCheckOff, coverage, trailProblem, hiddenLocationCount, allLocationsHidden, mapUpdateFailed, missionClock,
  }),
  [allLocationsHidden, awaitingPositions, rosterProblem, jumpCount, mapUpdateFailed, missionClock, coverage, trailProblem, evidence.acknowledgedLoss, evidence.conflictCount, evidence.state, hiddenLocationCount, ingest.totalRejected, notedCount, phase, positions, stationaryCheckOff, stationaryCount, status])
}

/**
 * Keeps another screen's tracking line in step with the top bar, so it never
 * says the feed is healthy under an alarm [DON-471]. The alarm leads, and the
 * feed's own problem stays beside it.
 *
 * @param feed the screen's own line about the feed
 * @param top what the top bar shows
 * @returns the line and tone to show
 */
export function withTopBarAlarm(
  feed: { readonly headline: string; readonly tone: TrackingFeedTone },
  top: Pick<TrackingHeadline, 'tone' | 'text' | 'alarm'>,
): { readonly headline: string; readonly tone: TrackingFeedTone } {
  if (top.tone === 'alert') {
    const alarm = top.alarm ?? top.text
    return { headline: feed.tone === 'success' ? alarm : `${alarm} · ${feed.headline}`, tone: 'alert' }
  }
  return feed.tone === 'success' && top.tone === 'warning' ? { headline: top.text, tone: 'warning' } : feed
}

/**
 * The monotonic time used to judge the not-moving grace period. It ticks only
 * while someone is pending and not yet due, so the line appears on time even
 * when no new tracking update arrives, and a wall-clock correction cannot
 * delay it [DON-384].
 *
 * @param sinceByDevice when each person was first seen short of two kept positions
 * @param gateOpenedAtMs when the running-and-connected gate last opened, or null
 * @param graceMs the grace period
 * @returns the current monotonic time, as last sampled
 */
function useCheckOffClock(
  sinceByDevice: Readonly<Record<string, number>>,
  gateOpenedAtMs: number | null,
  graceMs: number,
): number {
  const [nowMs, setNowMs] = useState(() => checkOffClockNow())
  useEffect(() => {
    const due = nextStationaryCheckOffDue(sinceByDevice, gateOpenedAtMs, graceMs, nowMs)
    if (due === null) return undefined
    const timer = setTimeout(() => setNowMs(checkOffClockNow()), Math.max(0, due - checkOffClockNow()) + 50)
    return () => clearTimeout(timer)
  }, [sinceByDevice, gateOpenedAtMs, graceMs, nowMs])
  return nowMs
}
