export const MISSION_START_CORRECTED_EVENT: 'mission_start_corrected'
export const MISSION_CLOCK_MOVED_BACK_EVENT: 'mission_clock_moved_back'
export const CLOCK_ALIGNED_EVENT_TYPES: readonly string[]
export const CLOCK_TOLERANCE_MS: number
export const CLOCK_UNSETTLED_FINISH_REFUSAL: string
export const EARLIER_TIMES_QUESTION: string

export type CorrectMissionStartInput = {
  readonly mission_id: string
  /** The real time of the first affected moment: the start, or when the first affected person was added. */
  readonly start_time: string
  readonly corrected_by: string
  /** The coordinator says times saved before the affected one were wrong as well. */
  readonly earlier_times_wrong?: boolean
}

/** A saved clock problem that still needs a correction. */
export type MissionClockMovedBack = {
  readonly affected: 'start' | 'people'
  readonly first_time: string
  /** Who was added at `first_time`, when people rather than the start are affected. */
  readonly label: string | null
  /** The kept note of the problem was damaged, so nothing shows which times were wrong. */
  readonly evidence_unreadable?: true
}

type ParticipantTimes = {
  readonly id: string
  readonly mission_team_id: string | null
  readonly traccar_device_id: string | null
  readonly effective_from: string
  readonly added_at: string
  readonly removed_at: string | null
  readonly starting_member_device_ids_json?: string | null
}
type MembershipTimes = {
  readonly id: string
  readonly mission_team_id: string
  readonly traccar_device_id: string
  readonly change: string
  readonly sequence: number
  readonly observed_at: string
  readonly recorded_at?: string | null
}
type CheckpointTimes = {
  readonly mission_id: string
  readonly traccar_device_id: string
  readonly window_from: string
  readonly window_to: string
  readonly reconciled_until: string
  readonly completed: number
  readonly updated_at: string
}
type EventTimes = {
  readonly id: string
  readonly event_type: string
  readonly timestamp: string
  readonly recorded_at?: string | null
}
type Audit = EventTimes & { readonly mission_id: string; readonly details_json: string | null }

export type ClockMovedBackDetails = {
  readonly detected_at: string
  readonly affected: 'start' | 'people'
  readonly first_time: string
  readonly participant_id: string | null
  readonly traccar_device_id: string | null
  readonly label?: string | null
  readonly participants: readonly {
    readonly participant_id: string
    readonly effective_from: string
    readonly added_at: string
    readonly removed_at: string | null
  }[]
  readonly last_membership_sequence: number
  readonly event_ids: readonly string[]
  readonly evidence_unreadable?: true
}

/** The first start or addition saved later than `now`, or null when there is none. */
export function findTimesAheadOfClock(input: {
  readonly now: string
  readonly missionStart: string
  readonly participants: readonly ParticipantTimes[]
  readonly membershipEvents: readonly MembershipTimes[]
}): Pick<ClockMovedBackDetails, 'affected' | 'first_time' | 'participant_id' | 'traccar_device_id'> | null

export function describeClockMovedBack(input: {
  readonly now: string
  readonly missionStart: string
  readonly participants: readonly ParticipantTimes[]
  readonly membershipEvents: readonly MembershipTimes[]
  readonly events: readonly EventTimes[]
}): ClockMovedBackDetails | null

export function describeUnreadableClockProblem(input: {
  readonly now: string
  readonly missionStart: string
  readonly events: readonly EventTimes[]
}): ClockMovedBackDetails

export function readOpenClockMovedBack(
  audits: readonly { readonly event_type: string; readonly details_json: string | null }[],
): ClockMovedBackDetails | null

export function planMissionStartCorrection<
  Participant extends ParticipantTimes,
  Membership extends MembershipTimes,
  Checkpoint extends CheckpointTimes,
  Team extends { readonly frozen_at: string },
>(input: {
  readonly now: string
  readonly missionId: string
  readonly missionStatus: string
  readonly missionStart: string
  readonly correctedStart: string
  readonly earlierTimesWrong?: boolean | undefined
  readonly clock: ClockMovedBackDetails | null
  readonly participants: readonly Participant[]
  readonly membershipEvents: readonly Membership[]
  readonly checkpoints: readonly Checkpoint[]
  readonly teams: readonly Team[]
  readonly events: readonly Audit[]
}): {
  readonly previousStart: string
  readonly correctedStart: string
  readonly offsetMs: number
  readonly movedFrom: string
  readonly affectedFrom: string
  readonly participants: readonly Participant[]
  readonly membershipEvents: readonly Membership[]
  readonly checkpoints: readonly Checkpoint[]
  readonly teams: readonly Team[]
  readonly audit: Readonly<Record<string, unknown>>
}

export function alignAuditsToCorrectedStart<Row extends Audit>(audits: readonly Row[]): readonly Row[]
export function pausedSecondsCorrection(audits: readonly Audit[]): number
