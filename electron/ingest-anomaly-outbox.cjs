const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const {
  removeFileDurably,
  syncDirectoryDurably,
  writeFileDurably,
} = require('./durable-file.cjs')

const INGEST_ANOMALY_OUTBOX_MAX_ENVELOPE_BYTES_HYPOTHESIS = 16 * 1024
const INGEST_ANOMALY_OUTBOX_MAX_PENDING_FILES_HYPOTHESIS = 4_096
const INGEST_ANOMALY_OUTBOX_MAX_PENDING_BYTES_HYPOTHESIS = 64 * 1024 * 1024
const INGEST_ANOMALY_OUTBOX_REPLAY_BATCH_HYPOTHESIS = 8
// How long a delivery or health read waits for the database before it answers
// with the evidence still pending. The files are already durable by then.
const INGEST_ANOMALY_OUTBOX_PROJECTION_WAIT_MS_HYPOTHESIS = 500
// How long a failed removal stays reported after a health read first carried it,
// even if the disk recovered. The window re-reads health at least every 30 s.
const INGEST_ANOMALY_OUTBOX_REMOVAL_FAILURE_HOLD_MS_HYPOTHESIS = 60_000
const DEGRADED_HEALTH_MARKER_NAME = 'degraded-health.json.marker'
const RENDERER_EVIDENCE_INCIDENT_PREFIX = 'renderer-evidence-incident-'
const RENDERER_EVIDENCE_INCIDENT_SUFFIX = '.json.marker'
const RENDERER_EVIDENCE_PENDING_MARKER_PATTERN =
  /^renderer-evidence-pending-([a-f0-9]{16})\.json\.marker$/u
// Written once a session's renderer keeps pending markers. Without it (a
// profile last run by 13.5 or earlier, or a marker write that failed) the
// absence of a marker proves nothing [DON-318].
const RENDERER_EVIDENCE_PROTOCOL_MARKER_NAME = 'renderer-evidence-protocol-v1.json.marker'
const ACKNOWLEDGEABLE_EVIDENCE_LOSS_REASONS = new Set([
  'mission_persistence_failed',
  'renderer_pending_evidence_lost',
  'renderer_pending_capacity_exhausted',
])
const RENDERER_EVIDENCE_PENDING_REASON = 'renderer_evidence_pending'
// Lane for establishing the profile-wide protocol file. It belongs to no
// mission, so a mission fence alone does not delay it. Withdrawal uses no lane.
const RENDERER_EVIDENCE_PROTOCOL_LANE = 'renderer-evidence-protocol'
const RENDERER_EVIDENCE_SCOPE_REASONS = new Set([
  'active_mission',
  'paused_recoverable_mission',
  'finished_unfinalized_mission',
])
const FAILURE_PRIORITY = [
  'outbox_health_marker_corrupt',
  'mission_persistence_failed',
  'renderer_pending_evidence_lost',
  'renderer_pending_capacity_exhausted',
  RENDERER_EVIDENCE_PENDING_REASON,
  'outbox_invalid_envelope',
  'late_evidence_after_finalization',
  'outbox_storage_unavailable',
  'outbox_capacity_exhausted',
  'outbox_corrupt_record',
  'outbox_removal_failed',
  'ledger_projection_failed',
]

/**
 * Creates a file-per-envelope durable outbox. Atomic rename and directory fsync
 * make the acknowledgement boundary explicit without retaining raw payloads.
 */
function createIngestAnomalyOutbox(options) {
  const failuresByScope = new Map()
  const recoveryKeysByScope = new Map()
  const rendererEvidenceContextsByScope = new Map()
  const rendererEvidenceIncidentsByKey = new Map()
  const lossGenerationByScope = new Map()
  let failureStateInitialized = false
  let failureStateInitialization = null
  // Evidence files and their health state only. No database write may run here:
  // a rejected fix waiting behind one would exist only in renderer memory.
  let operationTail = Promise.resolve()
  // Replay passes and fence checks. A projection can wait seconds here for the
  // database writer. Work here may use the file queue, never the reverse.
  let projectionTail = Promise.resolve()
  let queuedReplay = null
  // Calls still waiting for a projection after leaving their lane.
  const activeCalls = new Set()
  // Pending markers and the protocol file only. No database work may run here:
  // a crash while a marker waited would leave a restart trusting its absence.
  let markerFileTail = Promise.resolve()
  // Admission order per mission scope. A mission's fence holds only its lane.
  const laneTails = new Map()
  let globalBarrier = Promise.resolve()
  // Counts withdrawals, so an older queued establishment cannot restore trust.
  let rendererEvidenceProtocolWithdrawals = 0
  // Missions whose finalization, archive or cleanup is running right now.
  const fencedScopes = new Set()
  // When health first reported each scope's current removal failure.
  const removalFailureReportedAt = new Map()
  let replayRetryTimer = null
  let replayCursorName = null
  // The storage error last reported, so a disk that keeps failing is logged once.
  let reportedReplayFailure = null
  let disposed = false
  // Set once disposal has settled: the store may close, so nothing more is accepted.
  let closed = false
  const platform = options.platform ?? process.platform
  const maxPendingFiles = options.maxPendingFiles ??
    INGEST_ANOMALY_OUTBOX_MAX_PENDING_FILES_HYPOTHESIS
  const maxPendingBytes = options.maxPendingBytes ??
    INGEST_ANOMALY_OUTBOX_MAX_PENDING_BYTES_HYPOTHESIS
  const replayBatchSize = options.replayBatchSize ??
    INGEST_ANOMALY_OUTBOX_REPLAY_BATCH_HYPOTHESIS
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const projectionWaitMs = options.projectionWaitMs ??
    INGEST_ANOMALY_OUTBOX_PROJECTION_WAIT_MS_HYPOTHESIS
  const removalFailureHoldMs = options.removalFailureHoldMs ??
    INGEST_ANOMALY_OUTBOX_REMOVAL_FAILURE_HOLD_MS_HYPOTHESIS
  const assertMissionMutationAllowed = options.assertMissionMutationAllowed
    ?? (() => undefined)
  const addFailure = (scope, reason) =>
    addFailureToMap(failuresByScope, scope, reason)

  /** Serializes evidence-file and health-state mutation so concurrent work cannot race. */
  function runSerialized(operation) {
    const result = operationTail.then(operation)
    operationTail = result.catch(() => undefined)
    return result
  }

  /** Serializes projection into the database apart from the staging of new evidence. */
  function runProjection(operation) {
    const result = projectionTail.then(operation)
    projectionTail = result.catch(() => undefined)
    return result
  }

  /** Joins the replay pass that has not started yet, or queues one; it sees all files staged so far. */
  function requestReplay() {
    queuedReplay ??= runProjection(() => {
      queuedReplay = null
      return replayPending()
    })
    return queuedReplay
  }

  /**
   * Waits until one mission's staged evidence is projected or projection stops
   * progressing, but only briefly: a longer replay continues in the background.
   */
  async function waitForProjection(missionId) {
    let timer
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), projectionWaitMs)
    })
    try {
      let pass
      do {
        pass = await Promise.race([requestReplay(), expired])
      } while (pass !== null && canProjectMore(pass, missionId))
    } finally {
      clearTimeout(timer)
    }
  }

  /** Lets disposal wait for a call that no longer holds any queue or lane. */
  function trackCall(call) {
    activeCalls.add(call)
    const forget = () => { activeCalls.delete(call) }
    call.then(forget, forget)
    return call
  }

  /** Serializes pending-marker and protocol files apart from slower evidence work. */
  function runMarkerFile(operation) {
    const result = markerFileTail.then(operation)
    markerFileTail = result.catch(() => undefined)
    return result
  }

  /**
   * Admits work in request order within each named lane. Work without lanes is
   * profile-wide: it waits for every lane, including a held mission fence, and
   * later work in any lane waits for it.
   */
  function admit(lanes, run) {
    const predecessors = lanes === null
      ? [globalBarrier, ...laneTails.values()]
      : [globalBarrier, ...lanes.map((lane) => laneTails.get(lane))]
    const result = Promise.all(predecessors).then(run)
    const settled = result.then(() => undefined, () => undefined)
    if (lanes === null) {
      globalBarrier = settled
      laneTails.clear()
      return result
    }
    for (const lane of lanes) {
      laneTails.set(lane, settled)
      void settled.then(() => {
        if (laneTails.get(lane) === settled) laneTails.delete(lane)
      })
    }
    return result
  }

  /** Queues one profile-wide operation behind every mission's earlier work. */
  function enqueueGlobal(operation) {
    return admit(null, () => runSerialized(operation))
  }

  /** Queues one operation behind earlier work, and any fence, of its own missions only. */
  function enqueueForMissions(missionIds, operation) {
    return admit(missionLanes(missionIds), () => runSerialized(operation))
  }

  /**
   * Initializes and replays durable records; later calls retry in the same
   * process. Replay skips fenced missions, so this never waits for a fence.
   */
  function initialize() {
    if (disposed) return Promise.resolve()
    return runProjection(() => retryAfterFailure(initializeAndReplay))
  }

  /** Stops background replay and settles once all admitted work and fences end. */
  async function dispose() {
    disposed = true
    if (replayRetryTimer !== null) {
      clearTimeout(replayRetryTimer)
      replayRetryTimer = null
    }
    // A call that was still staging may request one more replay, and evidence may
    // still arrive until everything has settled, so look again.
    let settledProjection
    do {
      settledProjection = projectionTail
      await Promise.allSettled([
        operationTail, markerFileTail, projectionTail, globalBarrier,
        ...laneTails.values(), ...activeCalls,
      ])
    } while (settledProjection !== projectionTail || activeCalls.size > 0)
    closed = true
  }

  /**
   * Durably records whether the renderer holds rejected-position evidence for
   * one mission that is not yet in this outbox. Main-side loss after a renderer
   * or process failure applies only where this marker says something was held.
   * Each marker carries a key, so sealing the same marker twice never makes a
   * second loss generation. Setting a marker waits for no evidence work, only
   * for a fence or seal of its own mission; removing one also waits until that
   * mission's earlier evidence is staged here.
   */
  function setRendererEvidencePending(missionId, pending) {
    const lanes = pending === true
      ? pendingMarkerLanes(missionId)
      : evidenceAndMarkerLanes(missionId)
    return admit(lanes, () => runMarkerFile(async () => {
      validateMissionScope(missionId)
      if (typeof pending !== 'boolean') {
        throw new Error('Renderer evidence pending state must be true or false.')
      }
      const markerPath = path.join(
        options.directoryPath,
        rendererEvidencePendingMarkerName(missionId),
      )
      if (!pending) {
        await removeFileIfPresent(markerPath)
        return
      }
      // Keep the key while the same holding continues; a marker whose key was
      // already sealed (its removal failed) belongs to an earlier holding.
      await initializeDirectoryAndFailureState()
      const existing = await readPendingMarker(markerPath).catch(() => null)
      const sealedKey = recoveryKeysByScope.get(failureScope(missionId))
        ?.get('renderer_pending_evidence_lost')
      if (existing?.missionId === missionId && existing.markerKey !== sealedKey) return
      await fs.mkdir(options.directoryPath, { recursive: true })
      await writeFileDurably(
        markerPath,
        JSON.stringify({
          version: 1,
          missionId,
          scope: failureScope(missionId),
          markerKey: createHash('sha256').update(randomUUID(), 'utf8').digest('hex'),
        }),
        { platform },
      )
    }))
  }

  /**
   * Lists the markers of missions whose renderer held unsaved evidence. A
   * marker that cannot be attributed, or a profile not yet running the marker
   * protocol, makes the answer uncertain, never "nothing pending".
   */
  function readRendererEvidencePending() {
    return admit(null, () => runMarkerFile(async () => {
      let names
      try {
        names = await fs.readdir(options.directoryPath)
      } catch (error) {
        if (error?.code === 'ENOENT') return { markers: [], missionIds: [], uncertain: true }
        throw error
      }
      const markers = []
      let uncertain = !names.includes(RENDERER_EVIDENCE_PROTOCOL_MARKER_NAME)
      for (const name of names.sort()) {
        if (!RENDERER_EVIDENCE_PENDING_MARKER_PATTERN.test(name)) continue
        try {
          const marker = await readPendingMarker(path.join(options.directoryPath, name))
          if (marker === null) uncertain = true
          else markers.push(marker)
        } catch (error) {
          if (error?.code !== 'ENOENT') uncertain = true
        }
      }
      markers.sort((left, right) => left.missionId.localeCompare(right.missionId))
      return { markers, missionIds: markers.map((marker) => marker.missionId), uncertain }
    }))
  }

  /**
   * Removes the named missions' markers and every marker that cannot be
   * attributed (those only ever widened a loss to all open missions, which the
   * caller has just sealed). With no list, removes every marker.
   */
  function clearRendererEvidencePending(missionIds) {
    return admit(null, () => runMarkerFile(async () => {
      let names
      try {
        names = await fs.readdir(options.directoryPath)
      } catch (error) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      const selectedScopes = missionIds === null
        ? null
        : new Set(missionIds.map((missionId) => {
          validateMissionScope(missionId)
          return failureScope(missionId)
        }))
      for (const name of names) {
        const match = RENDERER_EVIDENCE_PENDING_MARKER_PATTERN.exec(name)
        if (match === null) continue
        const markerPath = path.join(options.directoryPath, name)
        const attributable = await readPendingMarker(markerPath).catch(() => null)
        if (selectedScopes === null || selectedScopes.has(match[1]) || attributable === null) {
          await removeFileIfPresent(markerPath)
        }
      }
    }))
  }

  /**
   * Records that this profile's renderer now keeps pending markers. It waits
   * for earlier profile-wide reads, which must still see the old state, and
   * does nothing if trust was withdrawn after it was requested.
   */
  function establishRendererEvidenceProtocol() {
    const withdrawalsAtRequest = rendererEvidenceProtocolWithdrawals
    return admit([RENDERER_EVIDENCE_PROTOCOL_LANE], () => runMarkerFile(async () => {
      if (rendererEvidenceProtocolWithdrawals !== withdrawalsAtRequest) return
      await fs.mkdir(options.directoryPath, { recursive: true })
      await writeFileDurably(
        path.join(options.directoryPath, RENDERER_EVIDENCE_PROTOCOL_MARKER_NAME),
        JSON.stringify({ version: 1 }),
        { platform },
      )
    }))
  }

  /**
   * Withdraws the protocol after a failed marker write, so absence proves
   * nothing. It never waits for a fence, for profile-wide work behind one, or
   * for a projection waiting on the database: a crash in that wait would leave
   * a restart trusting the missing marker.
   * Overtaking a waiting read is safe, as it can only make that read uncertain.
   */
  function invalidateRendererEvidenceProtocol() {
    rendererEvidenceProtocolWithdrawals += 1
    return runMarkerFile(() => removeFileIfPresent(
      path.join(options.directoryPath, RENDERER_EVIDENCE_PROTOCOL_MARKER_NAME),
    ))
  }

  /** Durably removes one file; an already absent file is the desired state. */
  async function removeFileIfPresent(filePath) {
    await removeFileDurably(filePath, { platform }).catch((error) => {
      if (error?.code !== 'ENOENT') throw error
    })
  }

  /** Reads one pending marker, returning null when it cannot be attributed to its filename. */
  async function readPendingMarker(markerPath) {
    const match = RENDERER_EVIDENCE_PENDING_MARKER_PATTERN.exec(path.basename(markerPath))
    let marker
    try {
      marker = JSON.parse(await fs.readFile(markerPath, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') throw error
      return null
    }
    if (
      match === null ||
      marker?.version !== 1 ||
      typeof marker.missionId !== 'string' ||
      marker.missionId.trim() === '' ||
      failureScope(marker.missionId) !== match[1] ||
      typeof marker.markerKey !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(marker.markerKey)
    ) return null
    return { missionId: marker.missionId, markerKey: marker.markerKey }
  }

  /**
   * Stages one canonical envelope durably, then waits briefly for projection.
   * The lane is free once the file is durable, so later evidence of the same
   * mission never waits in memory for the database.
   */
  function deliver(envelope) {
    // Nothing would wait for this row once the store has closed, so an
    // acknowledgement could be false. The sender keeps the row instead.
    if (closed) {
      return Promise.reject(new Error('Rejected-position evidence is no longer accepted: the mission store has closed.'))
    }
    return trackCall(stage(envelope).then(async () => {
      await waitForProjection(envelope.missionId)
      return { persisted: true }
    }))
  }

  /** Writes one envelope to durable storage behind its mission's earlier work. */
  function stage(envelope) {
    return enqueueForMissions([envelope?.missionId], async () => {
      await assertMissionMutationAllowed(envelope?.missionId)
      await fs.mkdir(options.directoryPath, { recursive: true })
      await initializeDirectoryAndFailureState()
      let serialized
      try {
        serialized = serializeEnvelope(envelope)
      } catch (error) {
        await persistFailure(envelope?.missionId, 'outbox_invalid_envelope')
        throw error
      }
      if (options.faultInjection?.failStage === true) {
        await persistFailure(
          envelope.missionId,
          'outbox_storage_unavailable',
          createDeliveryRecoveryKey(envelope.deliveryId),
        )
        throw new Error('Durable outbox write failed: storage is unavailable.')
      }
      const filePath = path.join(
        options.directoryPath,
        `${createSafeEnvelopeBasename(envelope.missionId, envelope.deliveryId)}.json`,
      )
      if (!(await fileExists(filePath))) {
        const capacity = await readPendingCapacity()
        if (
          capacity.fileCount >= maxPendingFiles ||
          capacity.totalBytes + serialized.byteLength > maxPendingBytes
        ) {
          await persistFailure(envelope.missionId, 'outbox_capacity_exhausted')
          throw new Error('Durable outbox capacity is exhausted; evidence was not acknowledged.')
        }
        await assertMissionMutationAllowed(envelope.missionId)
        try {
          await writeFileDurably(filePath, serialized.text, { platform })
        } catch (error) {
          await persistFailure(
            envelope.missionId,
            'outbox_storage_unavailable',
            createDeliveryRecoveryKey(envelope.deliveryId),
          )
          throw new Error(
            `Durable outbox write failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      await clearMatchedStorageFailure(envelope.missionId, envelope.deliveryId)
    })
  }

  /**
   * Reports only bounded state and failure class, never anomaly content.
   * Evidence still waiting for the database is reported as pending.
   */
  function health(missionId) {
    return trackCall(enqueueForMissions([missionId], initializeDirectoryAndFailureState)
      .then(() => waitForProjection(missionId))
      .then(() => readHealth(missionId)))
  }

  /** Reads one mission's current evidence state between file mutations. */
  function readHealth(missionId) {
    return runSerialized(async () => {
      const names = await fs.readdir(options.directoryPath)
      const pendingCount = names.filter((name) =>
        name.endsWith('.json') && fileBelongsToMission(name, missionId),
      ).length
      const corruptCount = names.filter((name) =>
        name.endsWith('.corrupt') && fileBelongsToMission(name, missionId),
      ).length
      const reportedScopes = missionId === undefined ? failuresByScope.keys() : [failureScope(missionId)]
      for (const scope of reportedScopes) {
        if (
          failuresByScope.get(scope)?.has('outbox_removal_failed') === true &&
          !removalFailureReportedAt.has(scope)
        ) removalFailureReportedAt.set(scope, performance.now())
      }
      return {
        pendingCount,
        corruptCount,
        lastFailure: selectFailure(missionId, corruptCount),
      }
    })
  }

  /** Persists the honest completeness block when volatile evidence cannot be retained. */
  function markEvidenceLoss(missionId, reason, sealKey) {
    // Only a sealed marker key affects which marker a later holding may reuse.
    const lanes = sealKey === undefined
      ? missionLanes([missionId])
      : evidenceAndMarkerLanes(missionId)
    return admit(lanes, () => runSerialized(async () => {
      await assertMissionMutationAllowed(missionId)
      await initializeDirectoryAndFailureState()
      if (![
        'mission_persistence_failed',
        'renderer_pending_capacity_exhausted',
        'renderer_pending_evidence_lost',
      ].includes(reason)) {
        throw new Error('Ingest evidence-loss reason is invalid.')
      }
      validateMissionScope(missionId)
      await assertMissionMutationAllowed(missionId)
      if (sealKey !== undefined && (typeof sealKey !== 'string' || !/^[a-f0-9]{64}$/u.test(sealKey))) {
        throw new Error('Ingest evidence-loss seal key is invalid.')
      }
      const scope = failureScope(missionId)
      // The same pending marker sealed again (its removal failed earlier) is
      // the same loss: no new generation, so an admin acknowledgement stands.
      if (
        sealKey !== undefined &&
        failuresByScope.get(scope)?.has(reason) === true &&
        recoveryKeysByScope.get(scope)?.get(reason) === sealKey
      ) return
      await sealEvidenceLoss(scope, missionId, reason, sealKey)
    }))
  }

  /** Stages one durable incident before projecting any per-mission health markers. */
  function stageRendererEvidenceIncident(scopes, incidentId, validateScopes) {
    const missionIds = Array.isArray(scopes) ? scopes.map((entry) => entry?.missionId) : []
    return enqueueForMissions(missionIds, async () => {
      validateRendererEvidenceIncidentId(incidentId)
      const normalizedScopes = normalizeRendererEvidenceIncidentScopes(scopes)
      await initializeDirectoryAndFailureState()
      for (const scopeEntry of normalizedScopes) {
        await assertMissionMutationAllowed(scopeEntry.missionId)
      }
      await validateScopes?.(normalizedScopes)
      const incidentKey = createDeliveryRecoveryKey(incidentId)
      const previous = rendererEvidenceIncidentsByKey.get(incidentKey)
      const combinedScopes = mergeRendererIncidentScopes(
        previous?.scopes ?? [],
        normalizedScopes,
      )
      for (const scopeEntry of combinedScopes) {
        const existing = rendererEvidenceContextsByScope.get(scopeEntry.scope)
        if (existing !== undefined && existing.incidentKey !== incidentKey) {
          throw new Error('Another renderer evidence-drain uncertainty is already pending.')
        }
      }
      await fs.mkdir(options.directoryPath, { recursive: true })
      const incident = { incidentKey, scopes: combinedScopes }
      for (const scopeEntry of combinedScopes) {
        await assertMissionMutationAllowed(scopeEntry.missionId)
      }
      await persistRendererEvidenceIncident(incident)
      rendererEvidenceIncidentsByKey.set(incidentKey, incident)
      let stagedCount = 0
      for (const scopeEntry of combinedScopes) {
        addFailure(scopeEntry.scope, RENDERER_EVIDENCE_PENDING_REASON)
        recoveryKeysByScope.set(scopeEntry.scope, new Map([
          ...(recoveryKeysByScope.get(scopeEntry.scope) ?? []),
          [RENDERER_EVIDENCE_PENDING_REASON, incidentKey],
        ]))
        rendererEvidenceContextsByScope.set(scopeEntry.scope, {
          incidentKey,
          scopeReason: scopeEntry.scopeReason,
        })
        await assertMissionMutationAllowed(scopeEntry.missionId)
        await persistFailureScope(scopeEntry.scope)
        stagedCount += 1
        if (
          Number.isFinite(options.faultInjection?.failRendererStageAfterScopeCount) &&
          stagedCount >= options.faultInjection.failRendererStageAfterScopeCount
        ) {
          throw new Error('Injected renderer incident stage failure.')
        }
      }
    })
  }

  /** Preserves the earlier single-scope API on top of the durable incident unit. */
  function stageRendererEvidenceUncertainty(
    missionId,
    incidentId,
    scopeReason,
    validateScopes,
  ) {
    validateMissionScope(missionId)
    validateRendererEvidenceScopeReason(scopeReason)
    return stageRendererEvidenceIncident(
      [{ missionId, scopeReason }],
      incidentId,
      validateScopes,
    )
  }

  /** Retracts a clean late drain or seals an actual renderer-loss occurrence exactly once. */
  function resolveRendererEvidenceUncertainty(missionId, incidentId, outcome) {
    return enqueueForMissions([missionId], async () => {
      validateMissionScope(missionId)
      validateRendererEvidenceIncidentId(incidentId)
      if (!['drained', 'lost'].includes(outcome)) {
        throw new Error('Renderer evidence-drain outcome is invalid.')
      }
      await assertMissionMutationAllowed(missionId)
      await initializeDirectoryAndFailureState()
      const scope = failureScope(missionId)
      const incidentKey = createDeliveryRecoveryKey(incidentId)
      const context = rendererEvidenceContextsByScope.get(scope)
      if (context === undefined || context.incidentKey !== incidentKey) {
        throw new Error('Renderer evidence-drain uncertainty does not match the pending incident.')
      }
      await assertMissionMutationAllowed(missionId)
      await resolveRendererEvidenceIncidentScopes(incidentKey, [scope], outcome)
    })
  }

  /** Resolves one exact incident or sweeps every earlier incident after a clean drain. */
  function resolveRendererEvidenceIncidents(incidentId, outcome) {
    return enqueueGlobal(async () => {
      if (incidentId !== null) validateRendererEvidenceIncidentId(incidentId)
      if (!['drained', 'lost'].includes(outcome)) {
        throw new Error('Renderer evidence-drain outcome is invalid.')
      }
      await initializeDirectoryAndFailureState()
      const incidentKeys = incidentId === null
        ? [...rendererEvidenceIncidentsByKey.keys()].sort()
        : [createDeliveryRecoveryKey(incidentId)]
      const resolvedScopes = []
      for (const incidentKey of incidentKeys) {
        const incident = rendererEvidenceIncidentsByKey.get(incidentKey)
        if (incident === undefined) continue
        for (const scopeEntry of incident.scopes) {
          await assertMissionMutationAllowed(scopeEntry.missionId)
        }
        resolvedScopes.push(...await resolveRendererEvidenceIncidentScopes(
          incidentKey,
          incident.scopes.map((scopeEntry) => scopeEntry.scope),
          outcome,
        ))
      }
      if (outcome === 'drained') await retractOrphanRendererEvidencePending()
      return resolvedScopes
    })
  }

  /** Returns the exact durable loss occurrence an admin may acknowledge. */
  function readEvidenceLossAcknowledgementCandidate(missionId) {
    return enqueueForMissions([missionId], async () => {
      validateMissionScope(missionId)
      await initializeDirectoryAndFailureState()
      const names = await fs.readdir(options.directoryPath)
      if (names.some((name) =>
        (name.endsWith('.json') || name.endsWith('.corrupt')) &&
        fileBelongsToMission(name, missionId),
      )) {
        throw new Error('No isolated mission evidence loss is available to acknowledge.')
      }
      return createEvidenceLossAcknowledgementCandidate(missionId)
    })
  }

  /**
   * Holds one mission's evidence and marker lanes while its completeness operation runs.
   * That mission's earlier deliveries drain first and its later ones observe
   * finalized state. Other missions keep delivering throughout.
   */
  function runWithHealthyEvidenceFence(missionId, operationName, operation, fenceOptions = {}) {
    return admit(evidenceAndMarkerLanes(missionId), async () => {
      const { completion } = await runProjection(async () => {
        validateMissionScope(missionId)
        await runSerialized(initializeDirectoryAndFailureState)
        let pass
        do {
          pass = await replayPending()
        } while (canProjectMore(pass, missionId))
        return runSerialized(async () => {
          await assertHealthyEvidence(missionId, operationName, fenceOptions)
          // Start inside the checked turn of both queues: no file change or
          // projection may run between the health proof and the fence. Return a
          // wrapper so the shared queues move on.
          const scope = failureScope(missionId)
          fencedScopes.add(scope)
          const running = (async () => operation())()
            .finally(() => { fencedScopes.delete(scope) })
          return { completion: running }
        })
      })
      return completion
    })
  }

  /** Refuses a completeness operation unless its mission's evidence is durably settled. */
  async function assertHealthyEvidence(missionId, operationName, fenceOptions) {
    const names = await fs.readdir(options.directoryPath)
    const pendingCount = names.filter((name) =>
      name.endsWith('.json') && fileBelongsToMission(name, missionId),
    ).length
    const corruptCount = names.filter((name) =>
      name.endsWith('.corrupt') && fileBelongsToMission(name, missionId),
    ).length
    const failure = selectFailure(missionId, corruptCount)
    let acknowledgedLossMatches = false
    if (failure !== null) {
      let candidate = null
      try {
        candidate = createEvidenceLossAcknowledgementCandidate(missionId)
      } catch {}
      if (candidate !== null) {
        const acknowledgedLossToken = typeof fenceOptions.acknowledgedLossToken === 'string'
          ? fenceOptions.acknowledgedLossToken
          : typeof fenceOptions.readAcknowledgedLossToken === 'function'
            ? await fenceOptions.readAcknowledgedLossToken()
            : null
        acknowledgedLossMatches = acknowledgedLossToken === candidate.token
      }
    }
    if (
      pendingCount > 0 ||
      corruptCount > 0 ||
      (failure !== null && !acknowledgedLossMatches)
    ) {
      const error = new Error(
        `Degraded evidence health blocks ${operationName}; resolve durable ingest evidence before continuing.`,
      )
      error.code = 'EVIDENCE_HEALTH_BLOCKED'
      throw error
    }
  }

  /** Replays committed files in deterministic order and quarantines corruption. */
  async function initializeAndReplay() {
    // initialize() may already be queued when the owning mission store closes.
    // Once disposal wins that race, startup must not recreate app-addressable
    // outbox state after the store has released its filesystem ownership.
    if (disposed) return
    await runSerialized(initializeDirectoryAndFailureState)
    if (disposed) return
    await replayPending()
  }

  /** Runs one replay pass; a storage error is reported and always leaves a retry scheduled. */
  function replayPending() {
    return retryAfterFailure(runReplayPass)
  }

  /**
   * Reports a storage error that stopped background work, once per distinct
   * error until a pass succeeds, and schedules another pass. The staged files
   * are untouched, so nothing waits for a later delivery to be tried again.
   */
  async function retryAfterFailure(run) {
    try {
      const result = await run()
      reportedReplayFailure = null
      return result
    } catch (error) {
      const failure = typeof error?.code === 'string' ? error.code : 'unknown'
      if (reportedReplayFailure !== failure) {
        reportedReplayFailure = failure
        options.onReplayFailure?.(failure)
      }
      scheduleReplayRetry(1, 0)
      throw error
    }
  }

  /**
   * Replays a bounded batch of staged envelopes, stopping when the database
   * stays locked. A mission whose fence is held is skipped, so no other
   * mission's work can change it. Runs only on the projection queue and takes
   * the file queue just for each file change, so staging never waits for it.
   */
  async function runReplayPass() {
    await runSerialized(recoverFailedRemovals)
    const pendingNames = (await fs.readdir(options.directoryPath))
      .filter((name) => name.endsWith('.json') && !fencedScopes.has(name.slice(0, 16)))
      .sort()
    const names = selectReplayBatch(pendingNames, replayCursorName, replayBatchSize)
    let projectedCount = 0
    let recoveryPaused = false
    const refusedScopes = new Set()
    for (const name of names) {
      replayCursorName = name
      const filePath = path.join(options.directoryPath, name)
      let envelope
      try {
        envelope = parseEnvelope(await fs.readFile(filePath, 'utf8'))
      } catch {
        await runSerialized(async () => {
          await fs.rename(filePath, `${filePath}.corrupt`)
          await syncDirectoryDurably(options.directoryPath, { platform })
          await persistFailureForFile(name, 'outbox_corrupt_record')
        })
        continue
      }
      // The filename normally names the mission; trust the content as well.
      if (fencedScopes.has(failureScope(envelope.missionId))) continue
      try {
        await assertMissionMutationAllowed(envelope.missionId)
        await options.projectEnvelope(envelope)
      } catch (error) {
        // A closing store cancels the write before it commits. The staged file
        // stays pending for the next start; that is not a projection failure.
        if (
          error?.code === 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED' ||
          error?.name === 'AbortError'
        ) {
          recoveryPaused = true
          break
        }
        refusedScopes.add(failureScope(envelope.missionId))
        await runSerialized(() => persistFailure(
          envelope.missionId,
          error?.code === 'LATE_EVIDENCE_AFTER_FINALIZATION'
            ? 'late_evidence_after_finalization'
            : 'ledger_projection_failed',
        ))
        // The writer already used its whole retry allowance. Every other file
        // would wait as long for the same lock, so leave them for the retry.
        if (typeof error?.code === 'string' && error.code.startsWith('SQLITE_BUSY')) break
        continue
      }
      await runSerialized(async () => {
        try {
          if (options.faultInjection?.failRemovalAfterProjection === true) {
            throw new Error('Injected outbox removal after projection failure.')
          }
          await fs.unlink(filePath)
          await syncDirectoryDurably(options.directoryPath, { platform })
        } catch (error) {
          // The delivery may already have been answered, so health must carry this.
          removalFailureReportedAt.delete(failureScope(envelope.missionId))
          await persistFailure(envelope.missionId, 'outbox_removal_failed')
          throw error
        }
        await clearRecoveredFailures(envelope.missionId)
      })
      projectedCount += 1
      await yieldToMainEventLoop()
    }
    const remainingNames = (await fs.readdir(options.directoryPath))
      .filter((name) => name.endsWith('.json'))
    const progress = recoveryPaused ? 0 : projectedCount
    scheduleReplayRetry(remainingNames.length, progress)
    return { projectedCount: progress, remainingNames, refusedScopes }
  }

  /**
   * Clears a reported removal failure whose file is already gone once the
   * directory can be flushed. A file still present is recovered by its own replay.
   */
  async function recoverFailedRemovals() {
    const scopes = [...failuresByScope]
      .filter(([scope, reasons]) =>
        reasons.has('outbox_removal_failed') && removalFailureWasReported(scope))
      .map(([scope]) => scope)
    if (scopes.length === 0) return
    try {
      await syncDirectoryDurably(options.directoryPath, { platform })
      const names = await fs.readdir(options.directoryPath)
      for (const scope of scopes) {
        if (names.some((name) => name.endsWith('.json') && fileBelongsToScope(name, scope))) continue
        await removeFailures(scope, ['outbox_removal_failed'])
      }
    } catch {
      // The disk still refuses. The failure stays recorded (see removeFailures),
      // so it keeps blocking completeness and the next health read tries again.
    }
  }

  /** Returns whether health has carried a removal failure long enough for the window to show it. */
  function removalFailureWasReported(scope) {
    const reportedAt = removalFailureReportedAt.get(scope)
    return reportedAt !== undefined && performance.now() - reportedAt >= removalFailureHoldMs
  }

  /** Retries bounded replay in background, draining quickly only after progress. */
  function scheduleReplayRetry(pendingCount, projectedCount) {
    if (disposed || pendingCount === 0 || replayRetryTimer !== null) return
    const delayMs = projectedCount > 0 ? 0 : retryDelayMs
    replayRetryTimer = setTimeout(() => {
      replayRetryTimer = null
      // retryAfterFailure has already reported a failure and scheduled the next try.
      void initialize().catch(() => undefined)
    }, delayMs)
    replayRetryTimer.unref?.()
  }

  /**
   * Creates the directory and reloads durable degraded state once after restart.
   * Both queues may ask at the same time, so they share one reload; a failed
   * reload is retried by the next caller.
   */
  async function initializeDirectoryAndFailureState() {
    await fs.mkdir(options.directoryPath, { recursive: true })
    if (failureStateInitialized) return
    failureStateInitialization ??= loadFailureState()
      .finally(() => { failureStateInitialization = null })
    await failureStateInitialization
  }

  /** Reloads durable degraded markers and seals incidents left by an earlier run. */
  async function loadFailureState() {
    const names = await fs.readdir(options.directoryPath)
    const incidentNames = names.filter(isRendererEvidenceIncidentFileName)
    let corruptIncidentDetected = false
    for (const incidentName of incidentNames) {
      try {
        const incident = parseRendererEvidenceIncident(
          incidentName,
          await fs.readFile(path.join(options.directoryPath, incidentName), 'utf8'),
        )
        rendererEvidenceIncidentsByKey.set(incident.incidentKey, incident)
      } catch {
        addFailure('global', 'outbox_health_marker_corrupt')
        corruptIncidentDetected = true
      }
    }
    const markerNames = names.filter((name) =>
      name === DEGRADED_HEALTH_MARKER_NAME ||
      /^degraded-health-(?:global|[a-f0-9]{16})\.json\.marker$/u.test(name),
    )
    for (const markerName of markerNames) {
      const scope = markerScopeFromName(markerName)
      try {
        const marker = JSON.parse(
          await fs.readFile(path.join(options.directoryPath, markerName), 'utf8'),
        )
        const reasons = Array.isArray(marker?.reasons)
          ? marker.reasons.filter(isFailureReason)
          : isFailureReason(marker?.reason)
            ? [marker.reason]
            : []
        if (reasons.length === 0) {
          addFailure(scope, 'outbox_health_marker_corrupt')
        } else {
          failuresByScope.set(scope, new Set(reasons))
          const lossGeneration = marker?.lossGeneration
          if (Number.isSafeInteger(lossGeneration) && lossGeneration >= 0) {
            lossGenerationByScope.set(scope, lossGeneration)
          }
          const recoveryKeys = marker?.recoveryKeys
          if (recoveryKeys !== null && typeof recoveryKeys === 'object') {
            recoveryKeysByScope.set(scope, new Map(
              Object.entries(recoveryKeys).filter(
                ([reason, key]) => isFailureReason(reason) &&
                  typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key),
              ),
            ))
          }
          const rendererContext = marker?.rendererEvidenceContexts?.renderer_evidence_pending
          if (
            rendererContext !== null &&
            typeof rendererContext === 'object' &&
            typeof rendererContext.incidentKey === 'string' &&
            /^[a-f0-9]{64}$/u.test(rendererContext.incidentKey) &&
            RENDERER_EVIDENCE_SCOPE_REASONS.has(rendererContext.scopeReason)
          ) {
            rendererEvidenceContextsByScope.set(scope, {
              incidentKey: rendererContext.incidentKey,
              scopeReason: rendererContext.scopeReason,
            })
          }
        }
      } catch {
        addFailure(scope, 'outbox_health_marker_corrupt')
      }
    }
    for (const incident of [...rendererEvidenceIncidentsByKey.values()]) {
      for (const scopeEntry of incident.scopes) {
        removeRendererEvidencePendingInMemory(scopeEntry.scope)
        // A lost incident is a new possible loss even over an earlier
        // (perhaps acknowledged) one: always a new generation [DON-318].
        addFailure(scopeEntry.scope, 'renderer_pending_evidence_lost')
        lossGenerationByScope.set(
          scopeEntry.scope,
          (lossGenerationByScope.get(scopeEntry.scope) ?? 0) + 1,
        )
        await persistFailureScope(scopeEntry.scope)
      }
      await removeRendererEvidenceIncident(incident.incidentKey)
    }
    if (corruptIncidentDetected) await persistFailureScope('global')
    await retractOrphanRendererEvidencePending()
    failureStateInitialized = true
  }

  /** Resolves selected scopes while preserving crash-safe drained/lost ordering. */
  async function resolveRendererEvidenceIncidentScopes(incidentKey, scopes, outcome) {
    const incident = rendererEvidenceIncidentsByKey.get(incidentKey)
    if (incident === undefined) {
      throw new Error('Renderer evidence-drain uncertainty does not match the pending incident.')
    }
    const selected = new Set(scopes)
    const resolving = incident.scopes.filter((entry) => selected.has(entry.scope))
    const remaining = incident.scopes.filter((entry) => !selected.has(entry.scope))
    if (outcome === 'drained') {
      for (const scopeEntry of resolving) {
        await assertMissionMutationAllowed(scopeEntry.missionId)
      }
      await replaceRendererEvidenceIncident(incidentKey, remaining)
    }
    for (const scopeEntry of resolving) {
      await assertMissionMutationAllowed(scopeEntry.missionId)
      removeRendererEvidencePendingInMemory(scopeEntry.scope)
      if (outcome === 'lost') {
        // A lost incident is a new possible loss even over an earlier
        // (perhaps acknowledged) one: always a new generation [DON-318].
        addFailure(scopeEntry.scope, 'renderer_pending_evidence_lost')
        lossGenerationByScope.set(
          scopeEntry.scope,
          (lossGenerationByScope.get(scopeEntry.scope) ?? 0) + 1,
        )
      }
      await assertMissionMutationAllowed(scopeEntry.missionId)
      await persistFailureScope(scopeEntry.scope)
    }
    if (outcome === 'lost') {
      for (const scopeEntry of resolving) {
        await assertMissionMutationAllowed(scopeEntry.missionId)
      }
      await replaceRendererEvidenceIncident(incidentKey, remaining)
    }
    return resolving
  }

  /** Removes pending marker projections that have no surviving incident owner. */
  async function retractOrphanRendererEvidencePending() {
    const owned = new Set([...rendererEvidenceIncidentsByKey.values()].flatMap((incident) =>
      incident.scopes.map((scopeEntry) => `${scopeEntry.scope}:${incident.incidentKey}`)))
    for (const [scope, context] of [...rendererEvidenceContextsByScope]) {
      if (owned.has(`${scope}:${context.incidentKey}`)) continue
      removeRendererEvidencePendingInMemory(scope)
      await persistFailureScope(scope)
    }
  }

  /** Rewrites or removes the one durable incident truth record. */
  async function replaceRendererEvidenceIncident(incidentKey, scopes) {
    if (scopes.length === 0) {
      await removeRendererEvidenceIncident(incidentKey)
      return
    }
    const incident = { incidentKey, scopes }
    await persistRendererEvidenceIncident(incident)
    rendererEvidenceIncidentsByKey.set(incidentKey, incident)
  }

  /** Persists one bounded opaque incident before per-scope health projection. */
  async function persistRendererEvidenceIncident(incident) {
    await writeFileDurably(
      path.join(options.directoryPath, rendererEvidenceIncidentFileName(incident.incidentKey)),
      JSON.stringify({ version: 1, ...incident }),
      { platform },
    )
  }

  /** Removes one incident durably before drained marker cleanup can be interrupted. */
  async function removeRendererEvidenceIncident(incidentKey) {
    await fs.rm(
      path.join(options.directoryPath, rendererEvidenceIncidentFileName(incidentKey)),
      { force: true },
    )
    await syncDirectoryDurably(options.directoryPath, { platform })
    rendererEvidenceIncidentsByKey.delete(incidentKey)
  }

  /** Persists only a bounded failure class; anomaly content never enters the marker. */
  async function persistFailure(missionId, reason, recoveryKey, requireDurable = false) {
    const scope = failureScope(missionId)
    if (
      !requireDurable &&
      failuresByScope.get(scope)?.has(reason) === true &&
      (recoveryKey === undefined || recoveryKeysByScope.get(scope)?.get(reason) === recoveryKey)
    ) return
    addFailure(scope, reason)
    if (recoveryKey !== undefined) {
      const recoveryKeys = recoveryKeysByScope.get(scope) ?? new Map()
      recoveryKeys.set(reason, recoveryKey)
      recoveryKeysByScope.set(scope, recoveryKeys)
    }
    try {
      await fs.mkdir(options.directoryPath, { recursive: true })
      await persistFailureScope(scope)
    } catch (error) {
      // No writable local storage is the explicit impossibility boundary. The
      // in-process state remains critical and no evidence is acknowledged.
      if (requireDurable) throw error
    }
  }

  /** Clears only failure classes whose underlying durable state is now healthy. */
  async function clearRecoveredFailures(missionId) {
    const names = await fs.readdir(options.directoryPath)
    const hasPending = names.some((name) =>
      name.endsWith('.json') && fileBelongsToMission(name, missionId),
    )
    const hasCorrupt = names.some((name) =>
      name.endsWith('.corrupt') && fileBelongsToMission(name, missionId),
    )
    if (hasPending || hasCorrupt) return
    const capacity = await readPendingCapacity()
    const recoverable = [
      'ledger_projection_failed',
      // A later clean save must not hide a removal failure nobody has seen yet.
      ...(removalFailureWasReported(failureScope(missionId)) ? ['outbox_removal_failed'] : []),
      ...(capacity.fileCount < maxPendingFiles && capacity.totalBytes < maxPendingBytes
        ? ['outbox_capacity_exhausted']
        : []),
    ]
    await removeFailures(failureScope(missionId), recoverable)
  }

  /** Clears storage degradation only when the exact failed delivery is staged. */
  async function clearMatchedStorageFailure(missionId, deliveryId) {
    const scope = failureScope(missionId)
    const expected = recoveryKeysByScope.get(scope)?.get('outbox_storage_unavailable')
    if (expected !== createDeliveryRecoveryKey(deliveryId)) return
    await removeFailures(scope, ['outbox_storage_unavailable'])
  }

  /** Returns bounded aggregate pending capacity without reading evidence content. */
  async function readPendingCapacity() {
    const names = (await fs.readdir(options.directoryPath))
      .filter((name) => name.endsWith('.json') || name.endsWith('.corrupt'))
    let totalBytes = 0
    for (const name of names) {
      totalBytes += (await fs.stat(path.join(options.directoryPath, name))).size
    }
    return { fileCount: names.length, totalBytes }
  }

  /** Persists one scope's bounded set of failure classes. */
  async function persistFailureScope(scope) {
    const reasons = [...(failuresByScope.get(scope) ?? [])].sort()
    const recoveryKeys = Object.fromEntries(recoveryKeysByScope.get(scope) ?? [])
    const lossGeneration = lossGenerationByScope.get(scope) ?? 0
    const rendererContext = rendererEvidenceContextsByScope.get(scope)
    const rendererEvidenceContexts = rendererContext === undefined
      ? {}
      : { renderer_evidence_pending: rendererContext }
    const markerPath = path.join(options.directoryPath, markerNameForScope(scope))
    if (reasons.length === 0) {
      await fs.rm(markerPath, { force: true })
      await syncDirectoryDurably(options.directoryPath, { platform })
      return
    }
    await writeFileDurably(
      markerPath,
      JSON.stringify({ reasons, recoveryKeys, lossGeneration, rendererEvidenceContexts }),
      { platform },
    )
  }

  /**
   * Removes selected recoverable reasons without erasing sticky evidence loss.
   * A removal failure is over only once its durable marker is updated too.
   */
  async function removeFailures(scope, reasons) {
    const current = failuresByScope.get(scope)
    if (current === undefined) return
    const clearsRemovalFailure = reasons.includes('outbox_removal_failed') &&
      current.has('outbox_removal_failed')
    for (const reason of reasons) {
      current.delete(reason)
      recoveryKeysByScope.get(scope)?.delete(reason)
      if (reason === RENDERER_EVIDENCE_PENDING_REASON) {
        rendererEvidenceContextsByScope.delete(scope)
      }
    }
    if (current.size === 0) {
      failuresByScope.delete(scope)
      recoveryKeysByScope.delete(scope)
      rendererEvidenceContextsByScope.delete(scope)
    }
    try {
      await persistFailureScope(scope)
    } catch (error) {
      if (clearsRemovalFailure) {
        addFailure(scope, 'outbox_removal_failed')
        // The marker may already be gone, so try to put it back for a restart.
        await persistFailureScope(scope).catch(() => undefined)
      }
      throw error
    }
  }

  /** Records corruption against the filename's durable mission hash. */
  async function persistFailureForFile(fileName, reason) {
    const match = /^([a-f0-9]{16})-[a-f0-9]{64}\.json$/u.exec(fileName)
    if (match === null) {
      await persistFailure(undefined, reason)
      return
    }
    const scope = match[1]
    addFailure(scope, reason)
    try {
      await persistFailureScope(scope)
    } catch {
      // In-memory health remains fail-closed when the marker itself cannot write.
    }
  }

  /** Chooses the most severe visible failure for one mission without leaking content. */
  function selectFailure(missionId, corruptCount) {
    const reasons = new Set([
      ...(failuresByScope.get('global') ?? []),
      ...(missionId === undefined
        ? [...failuresByScope.values()].flatMap((entries) => [...entries])
        : [...(failuresByScope.get(failureScope(missionId)) ?? [])]),
    ])
    if (corruptCount > 0) reasons.add('outbox_corrupt_record')
    return FAILURE_PRIORITY.find((reason) => reasons.has(reason)) ?? null
  }

  return {
    deliver,
    dispose,
    health,
    initialize,
    markEvidenceLoss,
    resolveRendererEvidenceIncidents,
    resolveRendererEvidenceUncertainty,
    stageRendererEvidenceIncident,
    stageRendererEvidenceUncertainty,
    readEvidenceLossAcknowledgementCandidate,
    clearRendererEvidencePending,
    establishRendererEvidenceProtocol,
    invalidateRendererEvidenceProtocol,
    readRendererEvidencePending,
    runWithHealthyEvidenceFence,
    setRendererEvidencePending,
  }

  /** Builds a non-secret token for the exact sticky loss state of one mission. */
  function createEvidenceLossAcknowledgementCandidate(missionId) {
    const scope = failureScope(missionId)
    const globalFailures = failuresByScope.get('global') ?? new Set()
    const scopedFailures = failuresByScope.get(scope) ?? new Set()
    const reasons = [...scopedFailures].sort()
    if (
      globalFailures.size > 0 ||
      reasons.length === 0 ||
      reasons.some((reason) => !ACKNOWLEDGEABLE_EVIDENCE_LOSS_REASONS.has(reason))
    ) {
      throw new Error('No isolated mission evidence loss is available to acknowledge.')
    }
    const lossGeneration = lossGenerationByScope.get(scope) ?? 0
    return {
      token: createHash('sha256')
        .update(JSON.stringify({ scope, reasons, lossGeneration }), 'utf8')
        .digest('hex'),
      reasons,
    }
  }

  /** Converts one confirmed renderer incident into a sticky loss generation. */
  async function sealEvidenceLoss(scope, missionId, reason, sealKey) {
    await assertMissionMutationAllowed(missionId)
    lossGenerationByScope.set(scope, (lossGenerationByScope.get(scope) ?? 0) + 1)
    addFailure(scope, reason)
    const recoveryKeys = recoveryKeysByScope.get(scope) ?? new Map()
    const previousKey = recoveryKeys.get(reason)
    if (sealKey !== undefined) {
      recoveryKeys.set(reason, sealKey)
      recoveryKeysByScope.set(scope, recoveryKeys)
    }
    try {
      await fs.mkdir(options.directoryPath, { recursive: true })
      await persistFailureScope(scope)
    } catch (error) {
      // The key only ever means "durably sealed": a failed write must not let
      // a retry skip the seal [DON-318]. The in-memory loss stays (conservative).
      if (sealKey !== undefined) {
        if (previousKey === undefined) recoveryKeys.delete(reason)
        else recoveryKeys.set(reason, previousKey)
      }
      throw error
    }
  }

  /** Removes only the exact provisional renderer state from one mission scope. */
  function removeRendererEvidencePendingInMemory(scope) {
    failuresByScope.get(scope)?.delete(RENDERER_EVIDENCE_PENDING_REASON)
    recoveryKeysByScope.get(scope)?.delete(RENDERER_EVIDENCE_PENDING_REASON)
    rendererEvidenceContextsByScope.delete(scope)
    if (failuresByScope.get(scope)?.size === 0) failuresByScope.delete(scope)
    if (recoveryKeysByScope.get(scope)?.size === 0) recoveryKeysByScope.delete(scope)
  }
}

/** Selects a bounded circular slice so terminal records cannot starve later evidence. */
function selectReplayBatch(names, cursorName, batchSize) {
  if (names.length <= batchSize) return names
  const firstAfterCursor = cursorName === null
    ? 0
    : names.findIndex((name) => name > cursorName)
  const start = firstAfterCursor < 0 ? 0 : firstAfterCursor
  return Array.from(
    { length: Math.min(batchSize, names.length) },
    (_, index) => names[(start + index) % names.length],
  )
}

/** Validates and serializes the allow-listed envelope shape. */
function serializeEnvelope(envelope) {
  validateEnvelope(envelope)
  const text = JSON.stringify(envelope)
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength > INGEST_ANOMALY_OUTBOX_MAX_ENVELOPE_BYTES_HYPOTHESIS) {
    throw new Error('Canonical rejection envelope exceeds the bounded evidence hypothesis.')
  }
  return { text, byteLength }
}

/** Parses one staged canonical envelope without accepting arbitrary shapes. */
function parseEnvelope(contents) {
  const envelope = JSON.parse(contents)
  validateEnvelope(envelope)
  return envelope
}

/** Checks the narrow renderer-to-main rejection contract. */
function validateEnvelope(envelope) {
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Rejected-position envelope is invalid.')
  }
  for (const key of ['deliveryId', 'missionId', 'anomalyKey', 'reasonClass', 'receivedAt']) {
    if (typeof envelope[key] !== 'string' || envelope[key].trim() === '') {
      throw new Error(`Rejected-position envelope ${key} is invalid.`)
    }
  }
  if (!/^[A-Za-z0-9._:-]{1,160}$/u.test(envelope.deliveryId)) {
    throw new Error('Rejected-position delivery identity is invalid.')
  }
  if (
    envelope.canonicalEvidence === null ||
    typeof envelope.canonicalEvidence !== 'object' ||
    Array.isArray(envelope.canonicalEvidence)
  ) {
    throw new Error('Rejected-position canonical evidence is invalid.')
  }
}

/** Maps an arbitrary delivery identity to a portable opaque filename. */
function createSafeEnvelopeBasename(missionId, deliveryId) {
  return `${createMissionFilePrefix(missionId)}-${createHash('sha256')
    .update(deliveryId, 'utf8')
    .digest('hex')}`
}

/** Creates an opaque key proving the same failed delivery was later staged. */
function createDeliveryRecoveryKey(deliveryId) {
  return createHash('sha256').update(deliveryId, 'utf8').digest('hex')
}

/** Creates a non-reversible mission scope retained even if envelope JSON corrupts. */
function createMissionFilePrefix(missionId) {
  return createHash('sha256').update(missionId, 'utf8').digest('hex').slice(0, 16)
}

/** Scopes new outbox files while treating legacy opaque names conservatively. */
function fileBelongsToMission(fileName, missionId) {
  return missionId === undefined || fileBelongsToScope(fileName, createMissionFilePrefix(missionId))
}

/** Matches a file to one opaque mission scope; a legacy unscoped name matches every scope. */
function fileBelongsToScope(fileName, scope) {
  const scopedPattern = /^[a-f0-9]{16}-[a-f0-9]{64}\.json(?:\.corrupt)?$/u
  return !scopedPattern.test(fileName) || fileName.startsWith(`${scope}-`)
}

/**
 * Returns whether another replay pass could still settle this mission. Once its
 * own evidence was refused, draining other missions first only delays the refusal.
 */
function canProjectMore(pass, missionId) {
  return pass.projectedCount > 0 &&
    !pass.refusedScopes.has(failureScope(missionId)) &&
    pass.remainingNames.some((name) => fileBelongsToMission(name, missionId))
}

/** Returns the opaque marker scope for a mission, or the conservative global scope. */
function failureScope(missionId) {
  return typeof missionId === 'string' && missionId.trim() !== ''
    ? createMissionFilePrefix(missionId)
    : 'global'
}

/** Names the lanes of the given missions; an unattributable one makes the work profile-wide. */
function missionLanes(missionIds) {
  const lanes = new Set(missionIds.map(failureScope))
  return lanes.size === 0 || lanes.has('global') ? null : [...lanes]
}

/** Names the lane that orders one mission's pending marker, apart from its evidence. */
function pendingMarkerLanes(missionId) {
  return missionLanes([missionId])?.map((lane) => `pending-marker:${lane}`) ?? null
}

/** Names both lanes, for work that must order one mission's evidence and its marker. */
function evidenceAndMarkerLanes(missionId) {
  const evidence = missionLanes([missionId])
  return evidence === null ? null : [...evidence, ...pendingMarkerLanes(missionId)]
}

/** Rejects evidence-loss requests that cannot be attributed to a mission. */
function validateMissionScope(missionId) {
  if (typeof missionId !== 'string' || missionId.trim() === '') {
    throw new Error('Ingest evidence loss requires a mission identity.')
  }
}

/** Rejects an unbounded renderer teardown incident identity. */
function validateRendererEvidenceIncidentId(incidentId) {
  if (typeof incidentId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(incidentId)) {
    throw new Error('Renderer evidence-drain incident identity is invalid.')
  }
}

/** Rejects renderer uncertainty that is not attributed to a bounded mission state. */
function validateRendererEvidenceScopeReason(scopeReason) {
  if (!RENDERER_EVIDENCE_SCOPE_REASONS.has(scopeReason)) {
    throw new Error('Renderer evidence-drain mission scope reason is invalid.')
  }
}

/** Maps a bounded opaque scope to its durable marker filename. */
function markerNameForScope(scope) {
  return scope === 'global'
    ? DEGRADED_HEALTH_MARKER_NAME
    : `degraded-health-${scope}.json.marker`
}

/** Recovers marker scope from current and legacy filenames. */
function markerScopeFromName(fileName) {
  if (fileName === DEGRADED_HEALTH_MARKER_NAME) return 'global'
  return fileName.slice('degraded-health-'.length, -'.json.marker'.length)
}

/** Converts validated mission inputs into bounded opaque incident scopes. */
function normalizeRendererEvidenceIncidentScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > 256) {
    throw new Error('Renderer evidence incident scopes are invalid.')
  }
  const normalized = scopes.map((entry) => {
    validateMissionScope(entry?.missionId)
    validateRendererEvidenceScopeReason(entry?.scopeReason)
    return {
      missionId: entry.missionId,
      scope: failureScope(entry.missionId),
      scopeReason: entry.scopeReason,
    }
  })
  return mergeRendererIncidentScopes([], normalized)
}

/** Merges incident scopes deterministically and rejects conflicting mission state. */
function mergeRendererIncidentScopes(left, right) {
  const byScope = new Map()
  for (const entry of [...left, ...right]) {
    const previous = byScope.get(entry.scope)
    if (
      previous !== undefined &&
      (previous.scopeReason !== entry.scopeReason || previous.missionId !== entry.missionId)
    ) {
      throw new Error('Renderer evidence incident scope reason changed while staging.')
    }
    byScope.set(entry.scope, entry)
  }
  return [...byScope.values()].sort((a, b) => a.scope.localeCompare(b.scope))
}

/** Parses one durable incident without trusting its filename or payload shape. */
function parseRendererEvidenceIncident(fileName, contents) {
  if (!isRendererEvidenceIncidentFileName(fileName)) {
    throw new Error('Renderer evidence incident filename is invalid.')
  }
  const incident = JSON.parse(contents)
  const incidentKey = fileName.slice(
    RENDERER_EVIDENCE_INCIDENT_PREFIX.length,
    -RENDERER_EVIDENCE_INCIDENT_SUFFIX.length,
  )
  if (
    incident?.version !== 1 ||
    incident?.incidentKey !== incidentKey ||
    !/^[a-f0-9]{64}$/u.test(incidentKey) ||
    !Array.isArray(incident?.scopes) ||
    incident.scopes.length === 0 ||
    incident.scopes.length > 256
  ) {
    throw new Error('Renderer evidence incident record is invalid.')
  }
  const scopes = incident.scopes.map((entry) => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.missionId !== 'string' ||
      entry.missionId.trim() === '' ||
      typeof entry.scope !== 'string' ||
      !/^[a-f0-9]{16}$/u.test(entry.scope) ||
      entry.scope !== failureScope(entry.missionId) ||
      !RENDERER_EVIDENCE_SCOPE_REASONS.has(entry.scopeReason)
    ) {
      throw new Error('Renderer evidence incident scope is invalid.')
    }
    return {
      missionId: entry.missionId,
      scope: entry.scope,
      scopeReason: entry.scopeReason,
    }
  })
  return { incidentKey, scopes: mergeRendererIncidentScopes([], scopes) }
}

/** Names one mission's pending marker by its opaque scope, never its raw id. */
function rendererEvidencePendingMarkerName(missionId) {
  return `renderer-evidence-pending-${failureScope(missionId)}.json.marker`
}

/** Creates the allow-listed opaque incident marker filename. */
function rendererEvidenceIncidentFileName(incidentKey) {
  if (typeof incidentKey !== 'string' || !/^[a-f0-9]{64}$/u.test(incidentKey)) {
    throw new Error('Renderer evidence incident key is invalid.')
  }
  return `${RENDERER_EVIDENCE_INCIDENT_PREFIX}${incidentKey}${RENDERER_EVIDENCE_INCIDENT_SUFFIX}`
}

/** Recognizes only current opaque renderer incident marker files. */
function isRendererEvidenceIncidentFileName(fileName) {
  return /^renderer-evidence-incident-[a-f0-9]{64}\.json\.marker$/u.test(fileName)
}

/** Adds one bounded failure class to in-memory health. */
function addFailureToMap(failuresByScope, scope, reason) {
  const reasons = failuresByScope.get(scope) ?? new Set()
  reasons.add(reason)
  failuresByScope.set(scope, reasons)
}

/** Accepts only bounded failure class tokens from a durable marker. */
function isFailureReason(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/u.test(value)
}

/** Gives Electron's main event loop a turn between synchronous projections. */
function yieldToMainEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Returns whether a staged filename already exists without exposing its content. */
async function fileExists(filePath) {
  try {
    await fs.access(filePath)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

module.exports = {
  createIngestAnomalyOutbox,
}
