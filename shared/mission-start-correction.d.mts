export const MISSION_START_CORRECTED_EVENT: 'mission_start_corrected'

export type CorrectMissionStartInput = {
  readonly mission_id: string
  readonly start_time: string
  readonly corrected_by: string
}

type ParticipantTimes = {
  readonly effective_from: string
  readonly added_at: string
  readonly removed_at: string | null
}
type MembershipTimes = { readonly observed_at: string; readonly recorded_at?: string | null }
type CheckpointTimes = {
  readonly window_from: string
  readonly window_to: string
  readonly reconciled_until: string
  readonly completed: number
  readonly updated_at: string
}

export function planMissionStartCorrection<
  Participant extends ParticipantTimes,
  Membership extends MembershipTimes,
  Checkpoint extends CheckpointTimes,
  Team extends { readonly frozen_at: string },
>(input: {
  readonly now: string
  readonly missionStatus: string
  readonly missionStart: string
  readonly correctedStart: string
  readonly participants: readonly Participant[]
  readonly membershipEvents: readonly Membership[]
  readonly checkpoints: readonly Checkpoint[]
  readonly teams: readonly Team[]
  readonly eventTimestamps: readonly string[]
}): {
  readonly previousStart: string
  readonly correctedStart: string
  readonly offsetMs: number
  readonly participants: readonly Participant[]
  readonly membershipEvents: readonly Membership[]
  readonly checkpoints: readonly Checkpoint[]
  readonly teams: readonly Team[]
}

export function alignAuditsToCorrectedStart<Audit extends {
  readonly mission_id: string
  readonly event_type: string
  readonly timestamp: string
  readonly details_json: string | null
}>(audits: readonly Audit[]): readonly Audit[]
