'use strict'

const { summarizeOversizedCorrectionUnlock } = require('./archive-correction-unlock-event.cjs')
const {
  REPLAY_LIFECYCLE_EVENT_TYPES, createClockReversalLimitation,
  missionLifecycleStateFromEventType, reconstructReplayLifecycle,
} = require('../shared/replay-lifecycle.mjs')

const EVENT_TYPES_SQL = REPLAY_LIFECYCLE_EVENT_TYPES.map((eventType) => `'${eventType}'`).join(', ')

/**
 * Reads the mission state known at the selected time, with a limitation when the
 * saved events show that the laptop clock was put back [audit V5].
 */
function readMissionReplayLifecycle(database, input) {
  const events = database.prepare(`SELECT rowid AS save_order, event_type, timestamp, recorded_at,
      recording_completeness
    FROM mission_events
    WHERE mission_id = ? AND event_type IN (${EVENT_TYPES_SQL})
    ORDER BY rowid ASC`).all(input.missionId)
  const { event, states, reversals } = reconstructReplayLifecycle(events, input.selectedTime)
  return {
    limitations: reversals.length === 0 ? [] : [createClockReversalLimitation(events, reversals)],
    lifecycle: event === null ? null : {
      ...readLifecycleEvent(database, input.missionId, event.save_order),
      ...(states.length === 1 ? { state: states[0] } : { state: 'uncertain', possible_states: states }),
    },
  }
}

/**
 * Reads the mission state exactly as Replay did before audit V5, ordered by clock
 * time and with no warning. Only archive verification may use it, to recompute a
 * proof sealed by an older app.
 */
function readClockOrderedMissionReplayLifecycle(database, input) {
  const event = database.prepare(`SELECT rowid AS save_order, event_type
    FROM mission_events
    WHERE mission_id = ?
      AND event_type IN (${EVENT_TYPES_SQL})
      AND timestamp <= ?
      AND recorded_at IS NOT NULL
      AND recorded_at <= ?
    ORDER BY timestamp DESC, recorded_at DESC, rowid DESC LIMIT 1`)
    .get(input.missionId, input.selectedTime, input.selectedTime)
  return {
    limitations: [],
    lifecycle: event === undefined ? null : {
      ...readLifecycleEvent(database, input.missionId, event.save_order),
      state: missionLifecycleStateFromEventType(event.event_type),
    },
  }
}

/** Reads the transition evidence Replay shows, bounding an oversized correction record. */
function readLifecycleEvent(database, missionId, saveOrder) {
  return summarizeOversizedCorrectionUnlock(database.prepare(`SELECT id, event_type, timestamp,
      details_json, recorded_at, recording_completeness
    FROM mission_events WHERE rowid = ?`).get(saveOrder), missionId)
}

module.exports = {
  missionLifecycleStateFromEventType,
  readClockOrderedMissionReplayLifecycle,
  readMissionReplayLifecycle,
}
