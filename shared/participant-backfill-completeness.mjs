/** Parses and validates an immutable starting-member JSON array. */
export function parseStartingMemberDeviceIds(serialized) {
  let value
  try {
    value = JSON.parse(serialized)
  } catch {
    throw new Error('Stored group starting-member snapshot is invalid.')
  }
  if (!Array.isArray(value) || value.some((deviceId) =>
    typeof deviceId !== 'string' || deviceId.trim() === '')) {
    throw new Error('Stored group starting-member snapshot is invalid.')
  }
  return [...new Set(value.map((deviceId) => deviceId.trim()))].sort()
}

/**
 * A poll can be observed while Start is saving, then written after selection.
 * Only the selection transaction knows which history it authorised. Use audit
 * append order and linked event IDs, never observed_at, to exclude later writes
 * from that selection alone. Leave unlinked events and legacy scopes intact.
 */
export function indexSelectionMembership(missionId, audits, participants, events) {
  const allEvents = () => events
  const eventOrder = new Map()
  const additions = new Map()
  let initial
  for (const [order, audit] of audits.entries()) {
    if (audit.mission_id !== missionId) continue
    const type = audit.event_type
    if (!['participants_selected', 'participant_added', 'group_membership_changed'].includes(type)) continue
    let details
    try {
      details = JSON.parse(audit.details_json)
    } catch {
      return allEvents
    }
    if (type === 'participants_selected') {
      if (initial || !Number.isSafeInteger(details?.group_count)) return allEvents
      initial = { order, timestamp: audit.timestamp, details }
      continue
    }
    if (type === 'participant_added') {
      const id = details?.participant_id
      if (typeof id !== 'string' || additions.has(id)) return allEvents
      additions.set(id, { order, timestamp: audit.timestamp, details })
    }
    const ids = type === 'participant_added' ? details.membership_event_ids : details?.event_ids
    if (ids === undefined) continue // Old re-adds did not link their membership changes.
    if (!Array.isArray(ids) || (type === 'group_membership_changed' && ids.length !== details.event_count)) return allEvents
    for (const id of ids) {
      if (typeof id !== 'string' || eventOrder.has(id)) return allEvents
      eventOrder.set(id, order)
    }
  }
  // Start has a single batch audit without participant IDs. Match only a
  // complete batch, never guess which row was inserted if evidence is missing.
  const batch = participants.filter((row) => row.kind === 'group' && !additions.has(row.id))
  if (initial && batch.length !== initial.details.group_count) initial = undefined
  return (row) => {
    if (row.kind !== 'group' || row.starting_member_device_ids_json == null) return events
    const selection = additions.get(row.id) ?? initial
    if (!selection || selection.timestamp !== row.added_at ||
        selection.details.effective_from !== row.effective_from) return events
    return events.filter((event) => (eventOrder.get(event.id) ?? -1) <= selection.order)
  }
}

/** Evaluates a participant's fixed backfill coverage and legacy scope provenance. */
export function evaluateParticipantBackfill(input) {
  const scope = resolveParticipantBackfillScope(input)
  if (scope.scope === 'unknown') {
    return {
      scope: 'unknown',
      ...(scope.error === undefined ? {} : { error: scope.error }),
      memberDeviceIds: [],
      completedMemberDeviceIds: [],
      complete: false,
    }
  }

  const completedMemberDeviceIds = scope.memberDeviceIds.filter((deviceId) =>
    hasContiguousCompletedCoverage(
      input.participant,
      deviceId,
      input.checkpoints,
    ))
  return {
    scope: scope.scope,
    memberDeviceIds: scope.memberDeviceIds,
    completedMemberDeviceIds,
    complete: completedMemberDeviceIds.length === scope.memberDeviceIds.length,
  }
}

/** Resolves exact new-row scope or a conservative, explicitly inferred legacy scope. */
export function resolveParticipantBackfillScope(input) {
  const participant = input.participant
  if (participant.attestationError) {
    return { scope: 'unknown', memberDeviceIds: [], error: participant.attestationError }
  }
  if (participant.kind === 'device') {
    if (typeof participant.deviceId !== 'string' || participant.deviceId.trim() === '') {
      return { scope: 'unknown', memberDeviceIds: [] }
    }
    return { scope: 'exact', memberDeviceIds: [participant.deviceId.trim()] }
  }

  if (participant.startingMemberDeviceIdsJson !== null
    && participant.startingMemberDeviceIdsJson !== undefined) {
    try {
      const startingMemberDeviceIds = parseStartingMemberDeviceIds(
        participant.startingMemberDeviceIdsJson,
      )
      return {
        scope: 'exact',
        memberDeviceIds: mergeHistoricallyRequiredMemberDeviceIds(
          input,
          startingMemberDeviceIds,
        ),
      }
    } catch {
      return { scope: 'unknown', memberDeviceIds: [], error: 'Stored group starting-member snapshot is invalid. Retain this mission and repair its roster before finishing.' }
    }
  }

  if (participant.attestedMemberDeviceIdsJson !== undefined) {
    try {
      const start = parseTimestamp(participant.effectiveFrom)
      const end = parseTimestamp(participant.addedAt)
      if (start === null || end === null || start > end) throw new Error('Invalid original interval.')
      return { scope: 'attested', memberDeviceIds: mergeHistoricallyRequiredMemberDeviceIds(input,
        parseStartingMemberDeviceIds(participant.attestedMemberDeviceIdsJson)) }
    } catch {
      return { scope: 'unknown', memberDeviceIds: [], error: 'Stored roster attestation is invalid.' }
    }
  }

  const teamId = participant.teamId
  if (typeof teamId !== 'string' || teamId.trim() === '') {
    return { scope: 'unknown', memberDeviceIds: [] }
  }
  const addedAt = parseTimestamp(participant.addedAt)
  const effectiveFrom = parseTimestamp(participant.effectiveFrom)
  if (addedAt === null || effectiveFrom === null || effectiveFrom > addedAt) {
    return { scope: 'unknown', memberDeviceIds: [] }
  }
  const events = listMembershipEventsThrough(input, participant.missionId, teamId, addedAt)

  const latestByDevice = new Map()
  for (const event of events) latestByDevice.set(event.deviceId, event.change)
  const memberIds = new Set(
    [...latestByDevice]
      .filter(([, change]) => change === 'member')
      .map(([deviceId]) => deviceId),
  )

  // Every membership change in the backdated interval is retained. A legacy
  // row cannot prove whether a departure preceded or followed the participant
  // insert, so dropping an in-window departure would risk false completion.
  for (const event of events) {
    const observedAt = parseTimestamp(event.observedAt)
    if (observedAt >= effectiveFrom && observedAt <= addedAt) {
      memberIds.add(event.deviceId)
    }
  }

  const eventDeviceIds = new Set(events.map((event) => event.deviceId))
  for (const checkpoint of input.checkpoints) {
    const checkpointFrom = parseTimestamp(checkpoint.windowFrom)
    const checkpointTo = parseTimestamp(checkpoint.windowTo)
    if (
      checkpoint.missionId === participant.missionId &&
      checkpointFrom !== null &&
      checkpointTo !== null &&
      checkpointFrom >= effectiveFrom &&
      checkpointTo === addedAt &&
      eventDeviceIds.has(checkpoint.deviceId)
    ) {
      memberIds.add(checkpoint.deviceId)
    }
  }

  // A left-only history cannot prove that this participant ever covered a
  // device. Treat it as unknown rather than turning an empty candidate set
  // into a finishable legacy group.
  if (memberIds.size === 0) {
    return { scope: 'unknown', memberDeviceIds: [] }
  }
  return {
    scope: 'inferred',
    memberDeviceIds: [...memberIds].sort(),
  }
}

/** Merges a new selection's observed roster with retained history in its fixed interval. */
function mergeHistoricallyRequiredMemberDeviceIds(input, startingMemberDeviceIds) {
  const participant = input.participant
  const start = parseTimestamp(participant.effectiveFrom)
  const end = parseTimestamp(participant.addedAt)
  if (start === null || end === null || start > end) return [...startingMemberDeviceIds]

  const memberDeviceIds = new Set(startingMemberDeviceIds)
  const events = listMembershipEventsThrough(input, participant.missionId, participant.teamId, end)
  const historicallyKnownTeamDeviceIds = new Set()
  for (const event of events) {
    const observedAt = parseTimestamp(event.observedAt)
    if (typeof event.deviceId !== 'string' || event.deviceId.trim() === '') continue
    const deviceId = event.deviceId.trim()
    historicallyKnownTeamDeviceIds.add(deviceId)
    if (observedAt === null || observedAt < start || observedAt > end) continue
    memberDeviceIds.add(deviceId)
  }

  // A retained checkpoint is evidence that a historically observed team
  // member was required in this interval even when departure predates it.
  for (const checkpoint of input.checkpoints) {
    if (checkpoint.missionId !== participant.missionId) continue
    const windowFrom = parseTimestamp(checkpoint.windowFrom)
    const windowTo = parseTimestamp(checkpoint.windowTo)
    if (windowFrom === null || windowTo === null || windowTo <= windowFrom) continue
    if (windowTo <= start || windowFrom >= end) continue
    if (typeof checkpoint.deviceId !== 'string' || checkpoint.deviceId.trim() === '') continue
    const deviceId = checkpoint.deviceId.trim()
    if (historicallyKnownTeamDeviceIds.has(deviceId)) memberDeviceIds.add(deviceId)
  }
  return [...memberDeviceIds].sort()
}

/** Returns same-team membership changes through a participant's boundary. */
function listMembershipEventsThrough(input, missionId, teamId, end) {
  return input.membershipEvents
    .filter((event) =>
      event.missionId === missionId &&
      event.teamId === teamId &&
      (event.change === 'member' || event.change === 'left') &&
      parseTimestamp(event.observedAt) !== null &&
      parseTimestamp(event.observedAt) <= end)
    .toSorted((left, right) => {
      const timeOrder = parseTimestamp(left.observedAt) - parseTimestamp(right.observedAt)
      if (timeOrder !== 0) return timeOrder
      return (left.sequence ?? 0) - (right.sequence ?? 0)
    })
}

/** Checks that completed windows cover the full participant interval without a gap. */
function hasContiguousCompletedCoverage(participant, deviceId, checkpoints) {
  const start = parseTimestamp(participant.effectiveFrom)
  const end = parseTimestamp(participant.addedAt)
  if (start === null || end === null || start > end) return false
  if (start === end) return true

  const intervals = []
  for (const checkpoint of checkpoints) {
    if (checkpoint.missionId !== participant.missionId || checkpoint.deviceId !== deviceId) {
      continue
    }
    const windowFrom = parseTimestamp(checkpoint.windowFrom)
    const windowTo = parseTimestamp(checkpoint.windowTo)
    if (windowFrom === null || windowTo === null) return false
    if (windowTo <= start || windowFrom >= end) continue
    if (windowTo <= windowFrom) return false
    if (checkpoint.completed !== 1) continue
    const reconciledUntil = parseTimestamp(checkpoint.reconciledUntil)
    if (reconciledUntil === null) return false
    if (reconciledUntil !== windowTo) return false
    intervals.push({
      from: Math.max(start, windowFrom),
      to: Math.min(end, windowTo),
    })
  }

  intervals.sort((left, right) => left.from - right.from || left.to - right.to)
  let coveredUntil = start
  for (const interval of intervals) {
    if (interval.from > coveredUntil) return false
    coveredUntil = Math.max(coveredUntil, interval.to)
    if (coveredUntil >= end) return true
  }
  return false
}

/** Parses one persisted timestamp into milliseconds, returning null on invalid input. */
function parseTimestamp(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}
