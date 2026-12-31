import type { LegacyRosterAttestationInput } from '../../../shared/legacy-roster-attestation.mjs'
import type {
  AddMissionParticipantInput,
  GroupMembershipEvent,
  MissionParticipant,
  ParticipantBackfillCheckpoint,
  SelectMissionParticipantsInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type {
  NormalizedTrackingDevice,
  NormalizedTraccarGroup,
} from '../tracking/tracking-types'
import { assessParticipantEnvelope } from './participant-envelope'
import type { ParticipantCatalogue, ParticipantCatalogueSource } from './participant-catalogue'
import type { ParticipantRuntimeState } from './participant-store'
import { createParticipationScopePublisher, type ObservedGroupMember } from './participation-scope'
import { devicesStoppingOnRemoval, type ParticipantRemovalPreview } from './participant-removal-prompt'

type ParticipantStoreBoundary = {
  readonly resolveLegacyParticipantRoster?: (input: LegacyRosterAttestationInput) => Promise<MissionParticipant>
  readonly selectMissionParticipants: (
    input: SelectMissionParticipantsInput,
  ) => Promise<readonly MissionParticipant[]>
  readonly addMissionParticipant: (
    input: AddMissionParticipantInput,
  ) => Promise<MissionParticipant>
  readonly removeMissionParticipant: (input: {
    readonly mission_id: string
    readonly participant_id: string
    readonly removed_by: string
    readonly reason?: string
  }) => Promise<MissionParticipant>
  readonly listMissionParticipants: (
    missionId: string,
  ) => Promise<readonly MissionParticipant[]>
  readonly recordGroupMembershipEvents: (input: {
    readonly mission_id: string
    readonly events: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[]
  }) => Promise<readonly GroupMembershipEvent[]>
  readonly listGroupMembershipEvents: (
    missionId: string,
  ) => Promise<readonly GroupMembershipEvent[]>
  readonly listParticipantBackfillCheckpoints: (
    missionId: string,
  ) => Promise<readonly ParticipantBackfillCheckpoint[]>
}

type StartParticipantRuntimeDependencies = {
  /** A finished mission may still supply evidence for review while Start is open. */
  readonly isIdle?: () => boolean
  /** Mission publication can precede the participant bridge during Start. */
  readonly readCurrentMissionId?: () => string | null
  readonly participantStore: ParticipantStoreBoundary
  readonly applyRuntime: (runtime: ParticipantRuntimeState) => void
  readonly now?: () => Date
  /** Reads the live Traccar catalogue source, or null when tracking has none. */
  readonly readCatalogueSource?: () => ParticipantCatalogueSource | null
}

/** A refused selection with the recovery instructions already included. */
export class StartSelectionRefused extends Error {}

/** The groups and devices ticked in the pre-start picker. */
export type ParticipantDraftSnapshot = {
  readonly groupIds: readonly string[]
  readonly deviceIds: readonly string[]
  readonly groups: SelectMissionParticipantsInput['groups']
  readonly names: string
  readonly connection: symbol
  readonly blocked: string | null
}

/** How complete one observed Traccar group list was [DON-402]. */
export type GroupListObservationOptions = {
  readonly rejectedCount?: number
  /**
   * True when the same read could not get the device list, so no group's
   * members are known from it; groups cannot be ticked until a complete
   * roster arrives [DON-402].
   */
  readonly devicesUnread?: boolean
  /** When the read that listed these groups started (ms); used to order it against device reads [DON-402]. */
  readonly readStartedAt?: number
}

/** Where a catalogue refresh was asked for [DON-402]. */
export type CatalogueRefreshOptions = {
  /**
   * True from the Start step, where no mission is running. The device list
   * is then refreshed for the next Start even while a finished mission is
   * open, without touching that mission's membership.
   */
  readonly startStep?: boolean
}

/**
 * The refresh options for a catalogue read made while the mission is in
 * `phase`: with no mission running (a finished one may be open), the device
 * list is kept for the next Start, wherever the read came from [DON-402].
 */
export function catalogueOptionsForMissionPhase(phase: 'idle' | 'active' | 'paused' | 'recovery'): CatalogueRefreshOptions {
  return { startStep: phase === 'idle' }
}

/** How the saved team default relates to the tracking connection [DON-402]. */
export type DefaultGroupOptions = {
  /** True when the default was chosen on another server or username login. */
  readonly chosenOnOtherConnection?: boolean
  /**
   * True for a token (bearer) login: the team default never auto-ticks, and
   * the Start step says to tick the group there (Donal, 2 Dec) [DON-402].
   */
  readonly tokenLogin?: boolean
}

export type ParticipantRuntimeController = {
  readonly refreshMission: (missionId: string | null) => Promise<void>
  readonly refreshBackfillCheckpoints: (missionId: string) => Promise<void>
  readonly applyRoster: (
    devices: readonly NormalizedTrackingDevice[],
    observedAt?: string,
    options?: RosterObservationOptions,
  ) => Promise<void>
  /**
   * Replaces the listed groups. `rejectedCount` is how many group rows the
   * server sent that could not be read, so the UI can say the list is partial.
   */
  readonly applyGroups: (
    groups: readonly NormalizedTraccarGroup[],
    options?: GroupListObservationOptions,
  ) => void
  /**
   * Forgets the group list when tracking disconnects or moves to another
   * server, so a list from an old connection is never shown as current.
   * The Start draft is kept; Start refuses ticked groups until a list is
   * read again, and that read drops any group it no longer lists [DON-402].
   */
  readonly clearCatalogue: () => void
  /**
   * Called when tracking moves to a different server or account. Provider
   * IDs are not identities across servers, so every Start tick, group and
   * device from the old connection is forgotten, with a notice [DON-402].
   */
  readonly resetConnection: () => void
  /**
   * Called when tracking reconnects on the same server and username (a new
   * password or token, or a plain reconnect). The groups, devices and ticks
   * shown are kept, but they were read on the earlier connection: until a
   * reply from this connection is accepted, a partial reply replaces them
   * whole and Start refuses group radios with the incomplete-roster error,
   * as master does [DON-402].
   */
  readonly supersedeCatalogue: () => void
  readonly reportRosterError: (message: string | null) => void
  /**
   * Re-reads the authorised Traccar groups (and, before a mission exists,
   * devices) so a group added on the server becomes selectable. It only
   * refreshes choices: it never enrols anyone or changes the draft, the
   * participants or their windows. Failure and staleness are published as
   * `catalogueError`; a stale answer is discarded.
   */
  readonly refreshCatalogue: (options?: CatalogueRefreshOptions) => Promise<void>
  /**
   * Accepts a catalogue read. A complete device list alone can refresh the
   * Start picker if the groups endpoint fails. A malformed or partial read
   * keeps the previous complete catalogue and its ticks, and the returned
   * message says why; a first read with no previous catalogue is applied as
   * master applies it. Returns null when it was accepted cleanly [DON-402].
   */
  readonly applyCatalogue: (catalogue: ParticipantCatalogue, options?: CatalogueRefreshOptions) => Promise<string | null>
  readonly toggleDraftDevice: (deviceId: string) => void
  readonly toggleDraftGroup: (groupId: string) => void
  readonly clearDraft: () => void
  /**
   * Sets the coordinator-configured team group pre-ticked at Start, or null
   * for none [DON-296]. `name` is the name saved in Settings, used to name the
   * group when the server no longer lists it [DON-402].
   */
  readonly setDefaultGroup: (groupId: string | null, name?: string | null, options?: DefaultGroupOptions) => void
  /**
   * Returns the operator's pre-start selection as it stands now. The Start
   * handler captures it before creating the mission, because the mission
   * change that follows may clear the live draft (DON-292).
   */
  readonly takeDraftSnapshot: () => ParticipantDraftSnapshot
  /** Refuse invalid Start before creation and hold the connection through enrolment. */
  readonly beginStart: (draft: ParticipantDraftSnapshot) => () => void
  /** Exclude Start while settings are being saved or applied, including reconnects. */
  readonly beginTrackingChange: () => () => void
  readonly selectInitialParticipants: (
    missionId: string,
    selectedBy: string,
    draft?: ParticipantDraftSnapshot,
  ) => Promise<readonly MissionParticipant[]>
  readonly addParticipant: (input: Omit<AddMissionParticipantInput, 'mission_id' | 'ref' | 'kind'> & (
    | { readonly kind: 'device'; readonly ref: string }
    | { readonly kind: 'group'; readonly ref: { readonly traccar_group_id: string; readonly name: string } }
  ), onRefusal?: (message: string) => void, choseLastKnown?: boolean) => Promise<MissionParticipant | null>
  readonly resolveLegacyRoster: (input: Omit<LegacyRosterAttestationInput, 'mission_id'>) => Promise<MissionParticipant | null>
  readonly removeParticipant: (
    participantId: string,
    removedBy: string,
    reason?: string,
  ) => Promise<MissionParticipant | null>
  readonly runWithMembershipFinishFence: <Result>(
    missionId: string,
    finish: () => Promise<Result>,
  ) => Promise<Result>
  readonly clearMembershipNotices: () => void
  readonly acknowledgeChangeNotices: () => void
  readonly retryParticipantRead: () => Promise<void>
  /**
   * What removing this participant would do now: how many people stop being
   * recorded, and whether the roster behind that count was read completely.
   * Null when the participant is not an active row of the loaded mission (DON-373).
   */
  readonly previewRemoval: (participantId: string) => ParticipantRemovalPreview | null
}

/** Owns participant hydration, selection, and observation-time group expansion. */
export async function startParticipantRuntime(
  dependencies: StartParticipantRuntimeDependencies,
): Promise<ParticipantRuntimeController> {
  const now = dependencies.now ?? (() => new Date())
  const publishScope = createParticipationScopePublisher()
  let activeMissionId: string | null = null
  let connection = Symbol()
  let starting = false
  let startObservations: Omit<FencedRosterObservation, 'missionGeneration'>[] | null = null
  let trackingChanges = 0
  let groupsNeedRefresh = false
  let hydrationRetry: Promise<void> | null = null
  let participants: readonly MissionParticipant[] = []
  let membershipEvents: readonly GroupMembershipEvent[] = []
  let backfillCheckpoints: readonly ParticipantBackfillCheckpoint[] = []
  // The accepted device roster, as one value: its devices, completeness, read
  // time and last-known flag always change together, and only when a roster
  // is accepted. A held or discarded roster never touches it; a replay
  // restores the whole value it was accepted with. Null until the first
  // roster is accepted [DON-402].
  let acceptedRoster: AcceptedRoster | null = null
  let rosterAcceptSequence = 0
  let availableGroups: readonly NormalizedTraccarGroup[] = []
  let draftDeviceIds: readonly string[] = []
  let draftGroupIds: readonly string[] = []
  // The team's default group is pre-ticked until the coordinator changes the
  // Start selection; it is never forced back after they untick it [DON-296].
  // The pre-tick is derived (see defaultOffered), not written into the draft,
  // until the coordinator first changes the selection [DON-402].
  let defaultGroupId: string | null = null
  let draftTouched = false
  let groupsObserved = false
  let groupsRejectedCount = 0
  // Names of groups seen on the server, and the default's name from Settings,
  // so a group that vanished can still be named to the coordinator [DON-402].
  const knownGroupNames = new Map<string, string>()
  let defaultGroupName: string | null = null
  // Why a ticked group was taken out of the Start draft, until the draft changes.
  let draftNotice: string | null = null
  // Set when the server stopped listing the default group, so its return
  // without a tick is said out loud rather than silently [DON-402].
  let defaultGroupWentMissing = false
  // The default was chosen on another server or account: its ID may be a
  // different team here, so it is never ticked or labelled [DON-402].
  let defaultOnOtherConnection = false
  let tokenLogin = false
  // True once any group list has been read on this connection, so a
  // disconnect can say the default will return [DON-402].
  let groupsEverObserved = false
  // Whether the default tick was showing when the group list was cleared,
  // so a disconnect only says it unticked a tick that existed [DON-402].
  let defaultShownAtDisconnect = false
  // A group list read without its devices blocks group ticks until a roster
  // accepted after it: the acceptance number current when it arrived [DON-402].
  let groupsUnreadDevicesSequence: number | null = null
  // The groups and devices shown were read on an earlier connection and no
  // reply from this one has been accepted yet: they are never kept over a
  // partial reply and never supply group radios at Start [DON-402].
  let catalogueFromEarlierConnection = false
  // The notice naming ticks kept through an unreadable group list, so the
  // next list that shows them again can withdraw it [DON-402].
  let unreadTickNotice: string | null = null
  const knownDeviceNames = new Map<string, string>()
  // When the reads behind the current group list and device list started.
  // Groups can be ticked only when the device list is no older than the
  // group list, so a stale device answer can never make a newly listed group
  // startable with no known members. Null means the source gave no time [DON-402].
  let groupsReadStartedAt: number | null = null
  // A member missing from one complete roster may be a provider glitch; it
  // leaves only when the next complete roster agrees, dated at that
  // confirming roster (Donal, 1 Oct) [DON-300]. Key: team id + device id.
  // A repeat delivery of the roster fetch that started a hold never confirms
  // it: one poll hands one fetch to several snapshots (box run 5a, 2 Oct).
  const pendingAbsences = new Map<string, { readonly observedAt: string, readonly rosterObservationId: string | null }>()
  // The visible "still tracking" notice per team while its whole group is held.
  const pendingGroupNotices = new Map<string, string>()
  let membershipNotices: readonly string[] = []
  let loading = false
  // A checkpoint refresh reads participants but not the membership event log.
  // It can recover its own read failure, never a failed full hydration.
  let membershipLoaded = false
  // True while `participants` and `membershipEvents` hold a real read of this
  // mission, false once a failed read has emptied them. Queued sightings are
  // compared only with a real read: against the emptied list a join looks like
  // no change and is lost. Unlike `membershipLoaded` it is already true while
  // hydration works through the queue [DON-497].
  let membershipRead = false
  let checkpointsLoaded = false
  let saving = false
  let rosterReadError: string | null = null
  let membershipWriteError: string | null = null
  let error: string | null = null
  let changeNotices: readonly string[] = []
  let catalogueRefreshing = false
  let catalogueError: string | null = null
  // A poll can restore devices without confirming the groups on this login.
  let reconnectError: string | null = null
  let catalogueRefreshToken = 0
  let refreshToken = 0
  let backfillRefreshToken = 0
  let missionGeneration = 0
  let selectionGeneration = 0
  let lastReconciledMissionGeneration = -1
  let nextRosterObservationVersion = 0
  const pendingRosterObservations: RosterObservation[] = []
  let pendingMembershipWrite: PendingMembershipWrite | null = null
  let rosterReconciliationRunning = false
  let inFlightRosterApplicationCount = 0
  let hydrationBlockedRosterObservations: FencedRosterObservation[] = []
  let fencedRosterObservations: FencedRosterObservation[] = []
  let membershipFinishFence: MembershipFinishFence | null = null
  const rosterWaiters: Array<{
    readonly version: number
    readonly resolve: () => void
  }> = []
  const rosterReconciliationWaiters: Array<() => void> = []

  let enrollingGeneration: number | null = null

  /**
   * Either the bridge or Start can switch missions first. Retire only the
   * previous mission's state, keeping discovery and the captured Start polls.
   * Already queued writes remain serialized and check their own generation.
   */
  function switchMission(missionId: string | null): void {
    activeMissionId = missionId
    missionGeneration += 1
    invalidateCatalogueRefresh()
    hydrationRetry = null
    inFlightRosterApplicationCount = 0
    lastReconciledMissionGeneration = -1
    pendingMembershipWrite = null
    membershipFinishFence = null
    hydrationBlockedRosterObservations = []
    fencedRosterObservations = []
    pendingAbsences.clear()
    pendingGroupNotices.clear()
    membershipWriteError = null
    membershipLoaded = false
    membershipRead = false
    checkpointsLoaded = false
    saving = false
    loading = missionId !== null
    participants = []
    membershipEvents = []
    backfillCheckpoints = []
    membershipNotices = []
    changeNotices = []
    error = null
  }

  /** Read the participant boundaries together, accepting only the latest mission read. */
  async function hydrateMission(missionId: string | null): Promise<void> {
    backfillRefreshToken += 1
    if (activeMissionId !== missionId) {
      selectionGeneration += 1
      if (activeMissionId !== null) {
        draftDeviceIds = []
        draftGroupIds = []
        draftTouched = false
      }
      switchMission(missionId)
    }
    const token = ++refreshToken
    membershipLoaded = false
    checkpointsLoaded = false
    if (missionId === null) {
      error = null
      participants = []
      membershipEvents = []
      backfillCheckpoints = []
      loading = false
      publishRuntime()
      return
    }
    loading = true
    publishRuntime()
    try {
      const [nextParticipants, nextEvents, nextCheckpoints] = await Promise.all([
        dependencies.participantStore.listMissionParticipants(missionId),
        dependencies.participantStore.listGroupMembershipEvents(missionId),
        dependencies.participantStore.listParticipantBackfillCheckpoints(missionId),
      ])
      if (token !== refreshToken || activeMissionId !== missionId) return
      participants = nextParticipants
      membershipEvents = nextEvents
      backfillCheckpoints = nextCheckpoints
      membershipRead = true
      // The first ready publication flushes deferred fixes synchronously.
      // Include observations made during the write, failed reads and replay.
      if (pendingMembershipWrite !== null && membershipWriteError !== null) {
        if (!await persistMembershipWrite(pendingMembershipWrite)) throw new Error(membershipWriteError)
        if (token !== refreshToken || activeMissionId !== missionId) return
      }
      // Sightings kept through a failed read wait here even when no save is
      // owed; they are older than the held ones below [DON-497].
      if (pendingRosterObservations.length > 0) {
        await drainRosterReconciliation()
        if (token !== refreshToken || activeMissionId !== missionId) return
        if (membershipWriteError !== null) throw new Error(membershipWriteError)
      }
      while (hydrationBlockedRosterObservations.length > 0) {
        await queueHeldObservations(hydrationBlockedRosterObservations.splice(0))
        if (token !== refreshToken || activeMissionId !== missionId) return
        if (membershipWriteError !== null) throw new Error(membershipWriteError)
      }
      membershipLoaded = true
      checkpointsLoaded = true
      error = null
    } catch (runtimeError) {
      if (token === refreshToken && activeMissionId === missionId) {
        participants = []
        membershipEvents = []
        backfillCheckpoints = []
        membershipRead = false
        error = toErrorMessage(runtimeError)
      }
    } finally {
      if (token === refreshToken && activeMissionId === missionId) {
        loading = false
        publishRuntime()
      }
    }
  }

  const controller: ParticipantRuntimeController = {
    refreshMission: async (missionId) => {
      // The bridge can run at any point after the new mission is published.
      // Enrolment owns the read through replay so an older event list cannot
      // overwrite a join or release deferred fixes against an empty scope.
      if (missionId === activeMissionId && (saving || enrollingGeneration === selectionGeneration)) return
      await hydrateMission(missionId)
    },
    refreshBackfillCheckpoints: async (missionId) => {
      if (activeMissionId !== missionId) return
      const missionRefreshVersion = refreshToken
      const token = ++backfillRefreshToken
      try {
        const [nextParticipants, nextCheckpoints] = await Promise.all([
          dependencies.participantStore.listMissionParticipants(missionId),
          dependencies.participantStore.listParticipantBackfillCheckpoints(missionId),
        ])
        if (
          activeMissionId !== missionId ||
          token !== backfillRefreshToken ||
          missionRefreshVersion !== refreshToken
        ) return
        if (!membershipLoaded || loading || saving) return
        participants = nextParticipants
        backfillCheckpoints = nextCheckpoints
        checkpointsLoaded = true
        error = null
        publishRuntime()
      } catch (runtimeError) {
        if (activeMissionId === missionId && token === backfillRefreshToken && membershipLoaded && !loading && !saving) {
          checkpointsLoaded = false
          error = toErrorMessage(runtimeError)
          publishRuntime()
        }
        throw runtimeError
      }
    },
    applyRoster: async (devices, observedAt = now().toISOString(), options = { complete: true }) => {
      const roster: RosterValue = {
        connection: options.lastKnown ? acceptedRoster?.connection ?? connection : connection,
        devices: [...devices],
        complete: options.complete,
        readStartedAt: options.readStartedAt ?? null,
        lastKnown: options.lastKnown === true,
      }
      if (startObservations !== null) {
        const missionId = dependencies.readCurrentMissionId ? dependencies.readCurrentMissionId() : activeMissionId
        if (missionId !== null) {
          // Start has published the new mission but not yet loaded its frozen
          // selection. Preserve every poll's time, including identical polls.
          startObservations.push({ missionId, roster, observedAt, rosterObservationId: options.rosterObservationId ?? null })
          return
        }
      }
      const fence = membershipFinishFence
      if (
        fence !== null &&
        activeMissionId === fence.missionId &&
        missionGeneration === fence.missionGeneration
      ) {
        if (fence.status !== 'finished') {
          // Accepted whole now; replayed whole, with its own read time and
          // flag, only if the persisted Finish is refused [DON-402].
          acceptRosterValue(roster)
          fencedRosterObservations.push({
            missionId: fence.missionId,
            missionGeneration: fence.missionGeneration,
            roster,
            observedAt,
            rosterObservationId: options.rosterObservationId ?? null,
          })
        }
        return
      }
      const generation = missionGeneration
      inFlightRosterApplicationCount += 1
      try {
        await applyRosterObservation(roster, observedAt, false, options.rosterObservationId ?? null)
      } finally {
        if (generation === missionGeneration) inFlightRosterApplicationCount -= 1
        notifyRosterReconciliationWaiters()
      }
    },
    applyGroups: (groups, options) => {
      replaceAvailableGroups(groups, options?.rejectedCount ?? 0, options?.readStartedAt, options?.devicesUnread === true)
      publishRuntime()
    },
    supersedeCatalogue: () => {
      invalidateConnection()
      if (groupsObserved || acceptedRoster !== null) catalogueFromEarlierConnection = true
      publishRuntime()
    },
    clearCatalogue: () => {
      const previous = connection
      invalidateConnection()
      // During an outage an individual can still be selected deliberately
      // from this server's last known list. Never bless a pre-reconnect list.
      if (acceptedRoster?.connection === previous) acceptedRoster = { ...acceptedRoster, connection, lastKnown: true }
      // With no group list, the next reply is a first reply anyway.
      catalogueFromEarlierConnection = false
      // A second clear in the same outage keeps what the first one saw [DON-402].
      if (groupsObserved) {
        defaultShownAtDisconnect = defaultOffered() ||
          (defaultGroupId !== null && draftGroupIds.includes(defaultGroupId))
      }
      availableGroups = []
      groupsRejectedCount = 0
      groupsObserved = false
      // No ticked group can be added without a list: untick them by name so
      // nothing hidden blocks Start or covers their devices [DON-402].
      // The derived default tick disappears on its own (and its message says
      // it returns); explicit ticks are dropped by name.
      const dropped = draftGroupIds
      if (dropped.length > 0) {
        draftGroupIds = []
        if (defaultGroupId !== null && dropped.includes(defaultGroupId)) defaultGroupWentMissing = true
        draftNotice = `${quotedGroupList(dropped)} ${dropped.length === 1 ? 'was' : 'were'} unticked because the tracking server can't be reached. Add people one at a time, or start with nobody and add them later.`
      }
      publishRuntime()
    },
    resetConnection: () => {
      invalidateConnection()
      hydrationBlockedRosterObservations = []
      catalogueFromEarlierConnection = false
      const droppedGroups = draftGroupIds
      const droppedDeviceCount = draftDeviceIds.length
      availableGroups = []
      groupsRejectedCount = 0
      groupsObserved = false
      acceptedRoster = null
      groupsUnreadDevicesSequence = null
      // Name the old ticks before forgetting the old server's group names.
      const cleared = [
        ...(droppedGroups.length === 0 ? [] : [quotedGroupList(droppedGroups)]),
        ...(droppedDeviceCount === 0 ? [] : [`${droppedDeviceCount} device${droppedDeviceCount === 1 ? '' : 's'}`]),
      ]
      knownGroupNames.clear()
      knownDeviceNames.clear()
      groupsEverObserved = false
      defaultShownAtDisconnect = false
      draftGroupIds = []
      draftDeviceIds = []
      draftTouched = false
      defaultGroupWentMissing = false
      draftNotice = cleared.length === 0
        ? null
        : `The tracking server or account changed, so the Start ticks from the old one were cleared (${cleared.join(' and ')}). Tick who is taking part again.`
      publishRuntime()
    },
    reportRosterError: (message) => {
      const reconnect = catalogueFromEarlierConnection && !groupsNeedRefresh
      reconnectError = reconnect ? message : null
      rosterReadError = reconnect ? null : message
      publishRuntime()
    },
    refreshCatalogue: async (refreshOptions) => {
      const token = ++catalogueRefreshToken
      const operationMissionGeneration = missionGeneration
      const source = dependencies.readCatalogueSource?.() ?? null
      if (source === null) {
        catalogueRefreshing = false
        catalogueError = 'Traccar groups cannot be refreshed because tracking is not connected. The groups already listed are unchanged. Check the tracking connection, then retry.'
        publishRuntime()
        return
      }
      catalogueRefreshing = true
      catalogueError = null
      publishRuntime()
      /** True while no newer refresh, mission change or connection change has superseded this one. */
      const isCurrent = (): boolean => token === catalogueRefreshToken &&
        missionGeneration === operationMissionGeneration
      try {
        const catalogue = await source()
        if (!isCurrent()) return
        if (catalogue === null || (dependencies.readCatalogueSource?.() ?? null) !== source) {
          catalogueRefreshing = false
          catalogueError = 'The tracking connection changed while groups were loading, so the answer was discarded. The groups already listed are unchanged and may be out of date.'
          publishRuntime()
          return
        }
        const problem = await acceptCatalogue(catalogue, refreshOptions?.startStep === true)
        if (!isCurrent()) return
        catalogueRefreshing = false
        catalogueError = problem
        publishRuntime()
      } catch (refreshError) {
        if (!isCurrent()) return
        catalogueRefreshing = false
        catalogueError = `Traccar groups could not be refreshed. The groups already listed are unchanged and may be out of date. (${toErrorMessage(refreshError)})`
        publishRuntime()
      }
    },
    applyCatalogue: async (catalogue, options) => acceptCatalogue(catalogue, options?.startStep === true),
    toggleDraftDevice: (deviceId) => {
      const device = rosterDevices().find((candidate) => candidate.device_id === deviceId)
      if (
        device?.group_id !== null &&
        device?.group_id !== undefined &&
        effectiveDraftGroupIds().includes(device.group_id)
      ) return
      markDraftTouched()
      draftDeviceIds = toggleId(draftDeviceIds, deviceId)
      draftNotice = null
      publishRuntime()
    },
    toggleDraftGroup: (groupId) => {
      if (groupId === defaultGroupId) defaultGroupWentMissing = false
      markDraftTouched()
      toggleDraftGroupSelection(groupId)
      draftNotice = null
      publishRuntime()
    },
    clearDraft: () => {
      draftDeviceIds = []
      draftGroupIds = []
      draftNotice = null
      draftTouched = false
      publishRuntime()
    },
    setDefaultGroup: (groupId, name, options) => {
      // Neither a default from another connection nor any token login ticks.
      const otherConnection = groupId !== null &&
        (options?.chosenOnOtherConnection === true || options?.tokenLogin === true)
      tokenLogin = options?.tokenLogin === true
      // The automatic tick is derived from the default, so a changed or
      // cleared default changes it at once; a tick the coordinator made stays.
      if (groupId !== defaultGroupId || otherConnection) defaultGroupWentMissing = false
      defaultOnOtherConnection = otherConnection
      defaultGroupId = groupId
      defaultGroupName = groupId === null ? null : name ?? null
      publishRuntime()
    },
    takeDraftSnapshot: () => {
      const groupIds = [...effectiveDraftGroupIds()]
      const groups = groupIds.map((id) => ({
        traccar_group_id: id,
        name: groupLabel(id),
        member_device_ids: currentGroupMembers(id),
      }))
      const covered = new Set(groups.flatMap((group) => group.member_device_ids))
      const deviceIds = draftDeviceIds.filter((id) => !covered.has(id))
      const names = [
        ...groups.map((group) => group.name),
        ...deviceIds.map((id) => knownDeviceNames.get(id) ?? `Device ${id}`),
      ].join(', ')
      const missing = groupIds.some((id) => !availableGroups.some((group) => group.group_id === id))
      const blocked = catalogueFromEarlierConnection && !groupsNeedRefresh && names
        ? 'The tracking connection changed. Refresh the list and check the ticks again.'
        : groupIds.length > 0 && (groupsNeedRefresh || !canSelectGroups()) ? groupSelectionBlockedMessage()
          : missing ? 'A ticked group is unavailable. Refresh the list and check the ticks again.' : null
      return { groupIds, deviceIds, groups, names, connection, blocked }
    },
    beginStart: (draft) => {
      if (starting) throw new Error('A mission is already starting.')
      if (trackingChanges > 0) {
        throw new Error(`Tracking settings are changing. ${draft.names ? `Check ${draft.names} and try again.` : 'Try again when the settings have been applied.'}`)
      }
      checkSelection(draft, false)
      starting = true
      startObservations = []
      return () => {
        starting = false
        startObservations = null
        publishRuntime()
      }
    },
    beginTrackingChange: () => {
      if (starting) throw new Error('A mission is starting. Check who is taking part before changing tracking settings.')
      trackingChanges += 1
      return () => { trackingChanges -= 1 }
    },
    selectInitialParticipants: async (missionId, selectedBy, draft) => {
      const selection = draft ?? controller.takeDraftSnapshot()
      checkSelection(selection, true)
      const operationGeneration = ++selectionGeneration
      enrollingGeneration = operationGeneration
      // Discard any bridge read that began before the selection write.
      refreshToken += 1
      backfillRefreshToken += 1
      if (activeMissionId !== missionId) switchMission(missionId)
      saving = true
      error = null
      publishRuntime()
      try {
        const selected = await dependencies.participantStore.selectMissionParticipants({
          mission_id: missionId,
          groups: selection.groups,
          devices: selection.deviceIds.map((deviceId) => ({ traccar_device_id: deviceId })),
          selected_by: selectedBy,
        })
        if (selection.groupIds.length + selection.deviceIds.length > 0 && selected.length === 0) {
          throw new Error('No participants were recorded from the pre-start selection.')
        }
        if (activeMissionId !== missionId || selectionGeneration !== operationGeneration) {
          return selected
        }
        draftDeviceIds = []
        draftGroupIds = []
        draftNotice = null
        draftTouched = false
        defaultGroupWentMissing = false
        lastReconciledMissionGeneration = -1
        await hydrateMission(missionId)
        if (activeMissionId !== missionId || selectionGeneration !== operationGeneration) return selected
        if (!membershipLoaded) {
          const held = (startObservations ?? []).filter((observation) => observation.missionId === missionId)
          hydrationBlockedRosterObservations.push(...held.map((observation) => ({ ...observation, missionGeneration })))
          throw new Error(error ?? 'The saved participant list could not be checked.')
        }
        // A poll can arrive while a previous join is being persisted. Keep
        // buffering until the last batch is recorded before releasing fixes.
        while (startObservations?.length) {
          const held = startObservations.splice(0).filter((observation) => observation.missionId === missionId)
          await queueHeldObservations(held)
          if (activeMissionId !== missionId || selectionGeneration !== operationGeneration) return selected
        }
        startObservations = null
        return selected
      } catch (runtimeError) {
        if (activeMissionId === missionId && selectionGeneration === operationGeneration) {
          loading = false
          error = toErrorMessage(runtimeError)
          publishRuntime()
        }
        throw runtimeError
      } finally {
        if (enrollingGeneration === operationGeneration) enrollingGeneration = null
        if (activeMissionId === missionId && selectionGeneration === operationGeneration) {
          saving = false
          publishRuntime()
        }
      }
    },
    addParticipant: async (input, onRefusal, choseLastKnown) => mutate(input.kind === 'device'
      ? `add ${deviceLabel(input.ref)}`
      : `add group ${input.ref.name} (${input.ref.traccar_group_id})`, async (missionId) => {
      const participantRef = input.ref
      const observedInput = typeof participantRef !== 'string'
        ? {
            ...input,
            ref: {
              ...participantRef,
              member_device_ids: rosterDevices()
                .filter((device) => device.group_id === participantRef.traccar_group_id)
                .map((device) => device.device_id),
            },
          }
        : { ...input, ref: participantRef }
      return dependencies.participantStore.addMissionParticipant({
        mission_id: missionId,
        ...observedInput,
      })
    }, () => {
      if (rosterReconnectPending()) return 'Wait for the new tracking connection to refresh the list. Choose again.'
      if (acceptedRoster?.lastKnown && (input.kind === 'group' || !choseLastKnown)) {
        return 'Only the last known list is available. Choose again or wait for tracking to reconnect.'
      }
      if (input.kind === 'group' && (groupsNeedRefresh || !canSelectGroups())) return groupSelectionBlockedMessage()
      const listed = input.kind === 'device'
        ? rosterDevices().some(device => device.device_id === input.ref)
        : availableGroups.some(group => group.group_id === input.ref.traccar_group_id)
      return listed ? null : 'Check the tracking connection and list. Choose again.'
    }, onRefusal),
    resolveLegacyRoster: async (input) => mutate(
      `confirm the earlier roster for ${participantLabel(input.participant_id)}`,
      missionId => dependencies.participantStore.resolveLegacyParticipantRoster!({ ...input, mission_id: missionId }),
      () => dependencies.participantStore.resolveLegacyParticipantRoster ? null : 'Legacy roster recovery is unavailable in this runtime.',
    ),
    removeParticipant: async (participantId, removedBy, reason) => mutate(`remove ${participantLabel(participantId)}`, async (missionId) =>
      dependencies.participantStore.removeMissionParticipant({
        mission_id: missionId,
        participant_id: participantId,
        removed_by: removedBy,
        ...(reason === undefined ? {} : { reason }),
      })),
    runWithMembershipFinishFence: async <Result>(missionId: string, finish: () => Promise<Result>) => {
      if (starting) throw new Error('The mission is still starting. Wait for the list of people before finishing.')
      if (saving) throw new Error('Wait for the participant change to finish, then try Finish again.')
      if (activeMissionId !== missionId) {
        throw new Error('Mission cannot be finished until its participant scope is loaded.')
      }
      if (membershipFinishFence !== null) {
        throw new Error('Mission finish is already checking participant membership changes.')
      }
      const fence: MembershipFinishFence = {
        missionId,
        missionGeneration,
        status: 'pending',
      }
      membershipFinishFence = fence
      let finishSucceeded = false
      try {
        await waitForRosterReconciliation()
        const hydrationBlocked = hydrationBlockedRosterObservations.some((observation) =>
          observation.missionId === fence.missionId &&
          observation.missionGeneration === fence.missionGeneration)
        if (hydrationBlocked || loading || error !== null) {
          throw unresolvedMembershipFinishError(error)
        }
        const pendingWrite = pendingMembershipWrite
        if (pendingWrite !== null) {
          const writeSucceeded = await persistMembershipWrite(pendingWrite)
          if (!writeSucceeded) {
            throw unresolvedMembershipFinishError(membershipWriteError)
          }
        }
        if (pendingRosterObservations.length > 0) {
          void drainRosterReconciliation()
          await waitForRosterReconciliation()
        }
        if (
          pendingRosterObservations.length > 0 ||
          pendingMembershipWrite !== null ||
          membershipWriteError !== null
        ) {
          throw unresolvedMembershipFinishError(membershipWriteError)
        }
        const result = await finish()
        finishSucceeded = true
        if (membershipFinishFence === fence) {
          fence.status = 'finished'
          discardFencedRosterObservations(fence)
          // Only this mission's holds: another mission may be active by now.
          clearHeldAbsences()
        }
        return result
      } finally {
        if (!finishSucceeded && membershipFinishFence === fence) {
          fence.status = 'replaying'
          await replayFencedRosterObservations(fence)
          if (pendingRosterObservations.length > 0) void drainRosterReconciliation()
        }
      }
    },
    previewRemoval: (participantId) => {
      if (activeMissionId === null) return null
      const stopping = devicesStoppingOnRemoval({
        participants,
        membershipEvents,
        backfillCheckpoints,
        participantId,
        at: now().toISOString(),
      })
      if (stopping === null) return null
      return {
        stopsTrackingCount: stopping.length,
        // An unsaved or not yet reconciled membership change may be a member
        // the count is missing, or a coverage it wrongly relies on.
        rosterConfirmed: canSelectGroups()
          && currentRosterError() === null
          && pendingMembershipWrite === null
          && pendingRosterObservations.length === 0
          && !rosterReconciliationRunning
          && inFlightRosterApplicationCount === 0,
      }
    },
    clearMembershipNotices: () => {
      membershipNotices = []
      publishRuntime()
    },
    acknowledgeChangeNotices: () => {
      changeNotices = []
      publishRuntime()
    },
    retryParticipantRead: async () => {
      if (activeMissionId !== null && error !== null && !saving && !loading) {
        await retryHydration(activeMissionId)
      }
    },
  }

  publishRuntime()
  return controller

  /** Keep the name and ID that the coordinator acted on, even if discovery changes. */
  function deviceLabel(id: string): string {
    const name = knownDeviceNames.get(id)
    return name ? `${name} (device ${id})` : `device ${id}`
  }

  /** Identify a removal even after the saved list has changed. */
  function participantLabel(id: string): string {
    const row = participants.find(participant => participant.id === id)
    if (!row) return `participant ${id}`
    return row.traccar_device_id !== null ? deviceLabel(row.traccar_device_id)
      : row.team_name ? `group ${row.team_name} (${row.traccar_group_id ?? id})` : `group ${row.traccar_group_id ?? id}`
  }

  /** A rejected reply cannot prove whether the store committed. Always re-read before recording. */
  async function mutate(
    action: string,
    operation: (missionId: string) => Promise<MissionParticipant>,
    unavailable?: () => string | null,
    onRefusal?: (message: string) => void,
  ): Promise<MissionParticipant | null> {
    const missionId = activeMissionId
    if (missionId === null || saving || starting || loading || error !== null || !membershipLoaded || !checkpointsLoaded || membershipFinishFence) return null
    /** Refusal precedes any store call. Only a rejected write has an uncertain outcome. */
    function refused(reason = unavailable?.()): boolean {
      if (!reason) return false
      const notice = `Cannot ${action}. ${reason}`
      if (onRefusal) onRefusal(notice)
      else if (!changeNotices.includes(notice)) changeNotices = [...changeNotices, notice]
      return true
    }
    if (refused()) {
      publishRuntime()
      return null
    }
    const operationMissionGeneration = missionGeneration
    const operationConnection = connection
    saving = true
    membershipLoaded = false
    lastReconciledMissionGeneration = -1
    publishRuntime()
    try {
      if (rosterReconciliationRunning || inFlightRosterApplicationCount > 0) {
        await waitForRosterReconciliation()
        if (activeMissionId !== missionId || missionGeneration !== operationMissionGeneration) return null
        // Check the accepted catalogue again. Polls held behind this change
        // still need the normal hydration below before they can be replayed.
        if (refused(connection !== operationConnection ? 'Tracking connection changed. Check the list again.' : undefined)) {
          await hydrateMission(missionId)
          return null
        }
      }
      const result = await operation(missionId)
      if (
        activeMissionId !== missionId ||
        missionGeneration !== operationMissionGeneration
      ) return result
      await hydrateMission(missionId)
      return result
    } catch (runtimeError) {
      if (
        activeMissionId === missionId &&
        missionGeneration === operationMissionGeneration
      ) {
        const notice = `Could not confirm the request to ${action}. ${toErrorMessage(runtimeError)}`
        if (!changeNotices.includes(notice)) changeNotices = [...changeNotices, notice]
        await hydrateMission(missionId)
      }
      return null
    } finally {
      if (
        activeMissionId === missionId &&
        missionGeneration === operationMissionGeneration
      ) {
        saving = false
        publishRuntime()
      }
    }
  }

  function publishRuntime(): void {
    const scope = publishScope({
      participants,
      membershipEvents,
      backfillCheckpoints,
      observedCurrentMembers: collectObservedCurrentGroupMembers(
        participants,
        rosterDevices(),
        now().toISOString(),
        acceptedRoster !== null,
        pendingMembershipWrite?.events ?? [],
      ),
    })
    dependencies.applyRuntime({
      activeMissionId,
      participants,
      membershipEvents,
      backfillCheckpoints,
      availableDevices: rosterDevices(),
      availableGroups,
      groupsRejectedCount,
      groupsObserved,
      rosterComplete: rosterCompleteForGroups(),
      // As shown and enrolled: the derived default tick included [DON-402].
      draftDeviceIds,
      draftGroupIds: effectiveDraftGroupIds(),
      // A default from another connection is not this server's group [DON-402].
      defaultGroupId: defaultOnOtherConnection ? null : defaultGroupId,
      unlistedDraftDevices: draftDeviceIds
        .filter((deviceId) => !rosterDevices().some((device) => device.device_id === deviceId))
        .map((deviceId) => ({ deviceId, name: knownDeviceNames.get(deviceId) ?? `Device ${deviceId}` })),
      defaultGroupMissing: isDefaultGroupMissing(),
      defaultGroupMissingMessage: defaultGroupMessage(),
      draftNotice,
      rosterLastKnown: rosterReconnectPending() || acceptedRoster?.lastKnown === true,
      rosterReconnectPending: rosterReconnectPending(),
      membershipNotices,
      scope,
      envelope: assessParticipantEnvelope(scope.operationalDeviceIdsAt(now().toISOString())),
      // The bridge may have read an empty mission before enrolment. Keep
      // tracking's deferred evidence queue closed to flushes until the
      // selected participants and all intervening membership events are ready.
      loading: loading || starting || saving,
      boundariesLoaded: membershipLoaded && checkpointsLoaded,
      saving,
      changeNotices,
      rosterError: currentRosterError(),
      catalogueRefreshing,
      catalogueError: catalogueError ?? (reconnectError !== null && isStartStep() && !catalogueRefreshing
        ? 'Tracking reconnected but the lists could not be refreshed. Retry before selecting anyone.'
        : null),
      error,
    })
  }

  /** Clear only the old connection's catalogue notices and in-flight reads. */
  function invalidateConnection(): void {
    connection = Symbol()
    reconnectError = null
    catalogueError = null
    groupsNeedRefresh = false
    invalidateCatalogueRefresh()
  }

  /** Abandons any catalogue refresh in flight; its answer will be discarded. */
  function invalidateCatalogueRefresh(): void {
    catalogueRefreshToken += 1
    catalogueRefreshing = false
  }

  /** Manual and poll retries share the same saved list and replay. */
  async function retryHydration(missionId: string): Promise<void> {
    const retry = hydrationRetry ??= controller.refreshMission(missionId)
    try {
      await retry
    } finally {
      if (hydrationRetry === retry) hydrationRetry = null
    }
  }

  /** Applies one accepted roster observation without crossing the finish cutoff again. */
  async function applyRosterObservation(
    roster: RosterValue,
    observedAt: string,
    forceReconciliation = false,
    rosterObservationId: string | null = null,
  ): Promise<void> {
    const missionIdBeforeRefresh = activeMissionId
    if (missionIdBeforeRefresh !== null && (error !== null || loading || (saving && !membershipLoaded))) {
      hydrationBlockedRosterObservations.push({
        missionId: missionIdBeforeRefresh, missionGeneration, roster, observedAt, rosterObservationId,
      })
      if (saving) return
      if (loading) await hydrationRetry
      else await retryHydration(missionIdBeforeRefresh)
      return
    }
    await acceptRosterObservation(roster, observedAt, forceReconciliation, rosterObservationId)
  }

  /** Enqueue in observation order. The existing reconciliation queue serializes the writes. */
  async function queueHeldObservations(
    held: readonly Pick<FencedRosterObservation, 'roster' | 'observedAt' | 'rosterObservationId'>[],
  ): Promise<void> {
    await Promise.all(held.map(({ roster, observedAt, rosterObservationId }) =>
      acceptRosterObservation(roster, observedAt, true, rosterObservationId)))
  }

  /** Publishes and queues one roster observation after participant scope is available. */
  async function acceptRosterObservation(
    roster: RosterValue,
    observedAt: string,
    forceReconciliation = false,
    rosterObservationId: string | null = null,
  ): Promise<void> {
    const { devices, complete } = roster
    const rosterChanged = !areRostersEquivalent(rosterDevices(), devices)
    const completenessChanged = complete !== (acceptedRoster?.complete ?? false)
    const readErrorCleared = rosterReadError !== null
    // Accepted here, whole: the devices, read time and flag change together [DON-402].
    acceptRosterValue(roster)
    const retryRequired = membershipWriteError !== null
    const missionNeedsReconciliation =
      activeMissionId !== null && lastReconciledMissionGeneration !== missionGeneration
    // An unchanged roster still confirms (or clears) a pending absence.
    const absenceAwaitingConfirmation = pendingAbsences.size > 0
    if (
      !forceReconciliation &&
      !rosterChanged &&
      !completenessChanged &&
      !readErrorCleared &&
      !retryRequired &&
      !missionNeedsReconciliation &&
      !absenceAwaitingConfirmation
    ) return
    const missionId = activeMissionId
    if (missionId === null) return
    const version = ++nextRosterObservationVersion
    pendingRosterObservations.push({
      version,
      missionId,
      missionGeneration,
      devices: [...devices],
      observedAt,
      complete,
      rosterObservationId,
    })
    await new Promise<void>((resolve) => {
      rosterWaiters.push({ version, resolve })
      void drainRosterReconciliation()
    })
  }

  /** Replays post-cutoff observations only when the persisted finish was refused. */
  async function replayFencedRosterObservations(
    fence: MembershipFinishFence,
  ): Promise<void> {
    while (membershipFinishFence === fence) {
      const observationIndex = fencedRosterObservations.findIndex((observation) =>
        observation.missionId === fence.missionId &&
        observation.missionGeneration === fence.missionGeneration)
      if (observationIndex < 0) {
        membershipFinishFence = null
        return
      }
      const [observation] = fencedRosterObservations.splice(observationIndex, 1)
      if (observation === undefined) continue
      // The whole value it was accepted with: its own devices, read time and flag [DON-402].
      await applyRosterObservation(observation.roster, observation.observedAt, true, observation.rosterObservationId)
    }
  }

  /** Discards observations strictly after a finish cutoff that durably succeeded. */
  function discardFencedRosterObservations(
    fence: MembershipFinishFence,
  ): void {
    fencedRosterObservations = fencedRosterObservations.filter((observation) =>
      observation.missionId !== fence.missionId ||
      observation.missionGeneration !== fence.missionGeneration)
  }

  /**
   * Serializes roster churn while preserving every accepted observation time.
   * Until the people and membership have been read, this mission's sightings
   * stay queued in order for the next successful read [DON-497].
   */
  async function drainRosterReconciliation(): Promise<void> {
    if (rosterReconciliationRunning) return
    rosterReconciliationRunning = true
    let retryBlocked = false
    try {
      while (pendingRosterObservations.length > 0) {
        const observation = pendingRosterObservations[0]
        if (observation === undefined) break
        if (
          activeMissionId !== observation.missionId ||
          missionGeneration !== observation.missionGeneration
        ) {
          pendingRosterObservations.shift()
          resolveRosterWaiters(observation.version)
          continue
        }
        if (!membershipRead) {
          // Release the callers; hydration works through the queue later.
          resolveRosterWaitersThroughQueued(observation.version)
          retryBlocked = true
          break
        }
        if (pendingMembershipWrite !== null) {
          const retrySucceeded = await persistMembershipWrite(pendingMembershipWrite)
          if (!retrySucceeded) {
            resolveRosterWaitersThroughQueued(observation.version)
            retryBlocked = true
            break
          }
          // The mission or the read may have changed during the save: check again.
          continue
        }
        pendingRosterObservations.shift()
        const noticesBefore = membershipNotices
        const changes = confirmAbsences(collectMembershipChanges(
          participants,
          membershipEvents,
          observation.devices,
          observation.observedAt,
          observation.complete,
        ), observation)
        if (changes.length === 0) {
          const recoveredFromWriteError = membershipWriteError !== null
          membershipWriteError = null
          lastReconciledMissionGeneration = observation.missionGeneration
          if (recoveredFromWriteError || membershipNotices !== noticesBefore) publishRuntime()
          resolveRosterWaiters(observation.version)
          continue
        }
        const write: PendingMembershipWrite = {
          missionId: observation.missionId,
          missionGeneration: observation.missionGeneration,
          events: changes,
        }
        pendingMembershipWrite = write
        const writeSucceeded = await persistMembershipWrite(write)
        resolveRosterWaiters(observation.version)
        if (!writeSucceeded) {
          resolveRosterWaitersThroughQueued(observation.version)
          retryBlocked = true
          break
        }
      }
    } finally {
      rosterReconciliationRunning = false
      notifyRosterReconciliationWaiters()
      if (!retryBlocked && pendingRosterObservations.length > 0) {
        void drainRosterReconciliation()
      }
    }
  }

  /**
   * Holds each "left" until a second complete roster confirms the absence;
   * the leave is dated at the confirming roster, never back-dated. Any
   * positive sighting, even in an incomplete roster, cancels a held absence.
   * A whole group going missing shows one "still tracking" notice, replaced
   * when the absence resolves [DON-300].
   */
  function confirmAbsences(
    changes: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[],
    observation: {
      readonly observedAt: string
      readonly complete: boolean
      readonly devices: readonly NormalizedTrackingDevice[]
      readonly rosterObservationId: string | null
    },
  ): readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[] {
    const keyOf = (teamId: string, deviceId: string) => `${teamId}\u0000${deviceId}`
    const groupOfTeam = (teamId: string) =>
      participants.find((participant) => participant.mission_team_id === teamId)?.traccar_group_id ?? null
    const seenInGroup = new Set(observation.devices.flatMap((device) =>
      device.group_id === null || device.group_id === undefined ? [] : [`${device.group_id}\u0000${device.device_id}`]))
    for (const key of [...pendingAbsences.keys()]) {
      const [teamId, deviceId] = key.split('\u0000') as [string, string]
      if (seenInGroup.has(`${groupOfTeam(teamId)}\u0000${deviceId}`)) pendingAbsences.delete(key)
    }
    let kept: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[] = changes
    const confirmedTeams = new Set<string>()
    if (observation.complete) {
      const absentNow = new Set(changes.filter((change) => change.change === 'left')
        .map((change) => keyOf(change.mission_team_id, change.traccar_device_id)))
      for (const key of [...pendingAbsences.keys()]) {
        if (!absentNow.has(key)) pendingAbsences.delete(key)
      }
      const next: Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[] = []
      const newlyMissingByTeam = new Map<string, number>()
      for (const change of changes) {
        if (change.change !== 'left') {
          next.push(change)
          continue
        }
        const key = keyOf(change.mission_team_id, change.traccar_device_id)
        const firstAbsence = pendingAbsences.get(key)
        const sameFetch = firstAbsence !== undefined &&
          firstAbsence.rosterObservationId !== null &&
          firstAbsence.rosterObservationId === observation.rosterObservationId
        if (firstAbsence !== undefined && !sameFetch && firstAbsence.observedAt < observation.observedAt) {
          next.push(change)
          pendingAbsences.delete(key)
          confirmedTeams.add(change.mission_team_id)
        } else if (firstAbsence === undefined) {
          pendingAbsences.set(key, { observedAt: observation.observedAt, rosterObservationId: observation.rosterObservationId })
          newlyMissingByTeam.set(change.mission_team_id, (newlyMissingByTeam.get(change.mission_team_id) ?? 0) + 1)
        }
      }
      kept = next
      for (const [teamId, missing] of newlyMissingByTeam) {
        if (missing < 2 || missing !== currentMemberCount(membershipEvents, teamId)) continue
        const notice = `All ${missing} devices in ${teamNameOf(teamId)} are missing from the tracking server's roster; SAR Tracker is still tracking them until the next roster confirms it.`
        pendingGroupNotices.set(teamId, notice)
        membershipNotices = [...membershipNotices, notice]
      }
    }
    for (const [teamId, notice] of [...pendingGroupNotices]) {
      const held = [...pendingAbsences.keys()].filter((key) => key.startsWith(`${teamId}\u0000`)).length
      if (held > 0) {
        // Some members came back: describe only the remaining absence.
        const updated = `${held} device${held === 1 ? '' : 's'} in ${teamNameOf(teamId)} ${held === 1 ? 'is' : 'are'} missing from the tracking server's roster; SAR Tracker is still tracking ${held === 1 ? 'it' : 'them'} until the next roster confirms it.`
        if (updated !== notice) {
          pendingGroupNotices.set(teamId, updated)
          membershipNotices = [...membershipNotices.filter((candidate) => candidate !== notice), updated]
        }
        continue
      }
      pendingGroupNotices.delete(teamId)
      membershipNotices = membershipNotices.filter((candidate) => candidate !== notice)
      // A confirmed leave gets its own notice when the write lands.
      if (!confirmedTeams.has(teamId)) {
        membershipNotices = [...membershipNotices,
          `All ${teamNameOf(teamId)} devices are back on the tracking server's roster; nothing changed.`]
      }
    }
    return kept
  }

  /**
   * A finished mission accepts no further rosters, so an unconfirmed hold can
   * never resolve. Drop it and its provisional notice; no leave is invented.
   */
  function clearHeldAbsences(): void {
    const provisional = new Set(pendingGroupNotices.values())
    pendingAbsences.clear()
    pendingGroupNotices.clear()
    if (provisional.size === 0) return
    membershipNotices = membershipNotices.filter((notice) => !provisional.has(notice))
    publishRuntime()
  }

  /** The coordinator-facing name of a mission team. */
  function teamNameOf(teamId: string): string {
    return participants.find((participant) => participant.mission_team_id === teamId)?.team_name ?? 'selected group'
  }

  /**
   * Waits until every roster observation accepted before the finish fence has
   * settled. Sightings kept until the people are read cannot settle here, so
   * they are not waited for; Finish refuses while any remain [DON-497].
   */
  async function waitForRosterReconciliation(): Promise<void> {
    while (
      inFlightRosterApplicationCount > 0 ||
      rosterReconciliationRunning ||
      (pendingRosterObservations.length > 0 && membershipWriteError === null && membershipRead)
    ) {
      await new Promise<void>((resolve) => {
        rosterReconciliationWaiters.push(resolve)
        // While unread, the queue stops at once and wakes this wait: looping on
        // it would freeze the app before the outstanding read could reply.
        if (
          membershipRead &&
          pendingRosterObservations.length > 0 &&
          !rosterReconciliationRunning
        ) void drainRosterReconciliation()
      })
    }
  }

  /** Wakes finish waiters after either application or persistence work settles. */
  function notifyRosterReconciliationWaiters(): void {
    for (const resolve of rosterReconciliationWaiters.splice(0)) resolve()
  }

  /** Persists one immutable observed membership delta until it is durably acknowledged. */
  async function persistMembershipWrite(write: PendingMembershipWrite): Promise<boolean> {
    try {
      const inserted = await dependencies.participantStore.recordGroupMembershipEvents({
        mission_id: write.missionId,
        events: write.events,
      })
      if (
        activeMissionId !== write.missionId ||
        missionGeneration !== write.missionGeneration
      ) return true
      if (inserted.length > 0) {
        membershipEvents = [...membershipEvents, ...inserted]
        membershipNotices = [
          ...membershipNotices,
          ...collapseMembershipNotices(inserted, participants),
        ]
      } else {
        const reloadedEvents = await dependencies.participantStore
          .listGroupMembershipEvents(write.missionId)
        if (
          activeMissionId !== write.missionId ||
          missionGeneration !== write.missionGeneration
        ) return true
        membershipEvents = reloadedEvents
      }
      if (pendingMembershipWrite === write) pendingMembershipWrite = null
      membershipWriteError = null
      lastReconciledMissionGeneration = write.missionGeneration
      publishRuntime()
      return true
    } catch (runtimeError) {
      if (
        activeMissionId === write.missionId &&
        missionGeneration === write.missionGeneration
      ) {
        pendingMembershipWrite = write
        membershipWriteError =
          `Group membership could not be recorded: ${toErrorMessage(runtimeError)}`
        lastReconciledMissionGeneration = -1
        publishRuntime()
      }
      return false
    }
  }

  /** Settles every roster caller whose observation has now been processed or superseded. */
  function resolveRosterWaiters(version: number): void {
    for (let index = rosterWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = rosterWaiters[index]
      if (waiter !== undefined && waiter.version <= version) {
        rosterWaiters.splice(index, 1)
        waiter.resolve()
      }
    }
  }

  /** Releases poll callers after a visible write failure without dropping queued truth. */
  function resolveRosterWaitersThroughQueued(version: number): void {
    const latestQueuedVersion = pendingRosterObservations.at(-1)?.version ?? version
    resolveRosterWaiters(Math.max(version, latestQueuedVersion))
  }

  /** Allows group selection only when its complete starting membership is known. */
  /** Adds or removes one group in the Start selection, dropping devices it now covers. */
  function toggleDraftGroupSelection(groupId: string): void {
    const selectingGroup = !draftGroupIds.includes(groupId)
    draftGroupIds = toggleId(draftGroupIds, groupId)
    if (selectingGroup) {
      const coveredDeviceIds = new Set(rosterDevices()
        .filter((device) => device.group_id === groupId)
        .map((device) => device.device_id))
      draftDeviceIds = draftDeviceIds.filter((deviceId) =>
        !coveredDeviceIds.has(deviceId))
    }
  }

  /**
   * Whether the team default is pre-ticked right now. Derived, never stored:
   * from the default, an untouched Start selection, the listed groups and the
   * accepted roster (Start refuses a group from an incomplete or older
   * roster). So a held, discarded or replayed roster can only change it by
   * changing the accepted value as a whole [DON-296] [DON-402]. The Start
   * selection is read only by the Start step, so this enrols no one while a
   * mission runs; it prepares the next Start, including after Finish.
   */
  function defaultOffered(): boolean {
    return defaultGroupId !== null && !draftTouched && !defaultOnOtherConnection &&
      !draftGroupIds.includes(defaultGroupId) && canSelectGroups() &&
      availableGroups.some((group) => group.group_id === defaultGroupId)
  }

  /** The Start selection's groups as shown and enrolled: the derived default first. */
  function effectiveDraftGroupIds(): readonly string[] {
    return defaultOffered() && defaultGroupId !== null ? [defaultGroupId, ...draftGroupIds] : draftGroupIds
  }

  /** Never resolve a tick against another login, even on the same server. */
  function checkSelection(draft: ParticipantDraftSnapshot, created: boolean): void {
    const problem = draft.connection !== connection && draft.names
      ? 'The tracking server or account changed.'
      : draft.blocked
    if (!problem) return
    throw new StartSelectionRefused(created
      ? `${problem} The mission started without ${draft.names}. Check the connection and add them under People with history from Mission start.`
      : `${problem} Mission not started. Check the selection for ${draft.names} and try again.`)
  }

  /** A group's radios in the accepted roster. */
  function currentGroupMembers(groupId: string): readonly string[] {
    return rosterDevices().filter((device) => device.group_id === groupId).map((device) => device.device_id)
  }

  /** A group refresh alone cannot confirm devices from a previous connection. */
  function rosterReconnectPending(): boolean {
    return acceptedRoster !== null && acceptedRoster.connection !== connection
  }

  /** The accepted roster's devices, or none before the first is accepted. */
  function rosterDevices(): readonly NormalizedTrackingDevice[] {
    return acceptedRoster?.devices ?? []
  }

  /**
   * Accepts a roster: replaces the accepted value whole, so its devices,
   * completeness, read time and last-known flag always change together
   * [DON-402]. A complete roster that no longer lists a ticked radio unticks
   * it by name; an incomplete one keeps it as a visible row.
   */
  function acceptRosterValue(roster: RosterValue): void {
    const previous = acceptedRoster
    const couldSelect = canSelectGroups()
    const readErrorCleared = rosterReadError !== null
    const devicesBefore = draftDeviceIds
    acceptedRoster = { ...roster, devices: [...roster.devices], acceptedSequence: ++rosterAcceptSequence }
    rosterReadError = null
    for (const device of roster.devices) knownDeviceNames.set(device.device_id, device.name)
    if (roster.complete) {
      const gone = draftDeviceIds.filter((deviceId) => !roster.devices.some((device) => device.device_id === deviceId))
      if (gone.length > 0) {
        draftDeviceIds = draftDeviceIds.filter((deviceId) => !gone.includes(deviceId))
        draftNotice = `${gone.map((deviceId) => `'${knownDeviceNames.get(deviceId) ?? `Device ${deviceId}`}'`).join(', ')} ${gone.length === 1 ? "isn't" : "aren't"} in the tracking server's device list any more, so ${gone.length === 1 ? 'it was' : 'they were'} unticked.`
      }
    }
    // A semantically unchanged roster publishes nothing new.
    const unchanged = previous !== null && areRostersEquivalent(previous.devices, roster.devices) &&
      previous.complete === roster.complete && previous.readStartedAt === roster.readStartedAt &&
      previous.lastKnown === roster.lastKnown && previous.connection === roster.connection
    if (!unchanged || readErrorCleared || devicesBefore !== draftDeviceIds || couldSelect !== canSelectGroups()) {
      publishRuntime()
    }
  }

  /**
   * A complete device list alone can refresh Start during a group outage.
   * Otherwise groups and devices are applied together: a failed device read,
   * a malformed group row or a partial device list keeps the group list and
   * device list already accepted, whatever read they came from, and every
   * tick, and says they may be out of date. Only a complete, valid reply can
   * untick a group. A disconnect or any connection change, including a new
   * password or token on the same login, ends the kept list:
   * the next read is a first read, applied whole as master applies it, so a
   * partial one shows the incomplete-roster error and never mixes the old
   * device list with the new groups. It never says a group is gone. Devices
   * are applied before a mission exists, or while no mission is running
   * (`startStep`: a finished one may be open); in a running mission the poll
   * owns them, and the groups then carry no read time, so they never make
   * the roster look older than them.
   */
  async function acceptCatalogue(catalogue: ParticipantCatalogue, startStep: boolean): Promise<string | null> {
    const forStart = dependencies.isIdle?.() ?? (startStep || membershipFinishFence?.status === 'finished')
    if (catalogue.devices === null) {
      return `Traccar groups and devices could not both be read, so the lists already shown are kept and may be out of date. (${catalogue.deviceReadError ?? 'unknown error'})`
    }
    const rejectedGroups = catalogue.groupsRejectedCount ?? 0
    if (catalogue.groupReadError !== undefined) {
      groupsNeedRefresh = true
      if ((activeMissionId === null || forStart) && catalogue.rosterComplete) {
        acceptRosterValue({
          connection, devices: catalogue.devices, complete: true, readStartedAt: catalogue.readStartedAt ?? null, lastKnown: false,
        })
      }
      return `Traccar groups could not be refreshed. The group list may be out of date. Retry to check the groups. (${catalogue.groupReadError})`
    }
    const partial = rejectedGroups > 0 || !catalogue.rosterComplete
    if (partial && groupsObserved && !catalogueFromEarlierConnection) {
      const unread = [
        ...(rejectedGroups > 0 ? [`${rejectedGroups} group${rejectedGroups === 1 ? '' : 's'}`] : []),
        ...(catalogue.rosterComplete ? [] : ['some devices']),
      ].join(' and ')
      return `The groups and devices from Traccar could not be read completely (${unread} could not be read), so the lists already shown are kept and may be out of date.`
    }
    // No group list is kept (a first reply, or the first after a disconnect
    // or connection change): groups and devices are applied together, as on
    // master, so an old device list never fills a new group list [DON-402].
    const devicesApplied = activeMissionId === null || forStart
    groupsNeedRefresh = false
    replaceAvailableGroups(catalogue.groups, rejectedGroups, devicesApplied ? catalogue.readStartedAt : undefined)
    const readStartedAt = catalogue.readStartedAt ?? null
    if (activeMissionId === null) {
      await controller.applyRoster(catalogue.devices, undefined, {
        complete: catalogue.rosterComplete,
        ...(readStartedAt === null ? {} : { readStartedAt }),
      })
    } else if (forStart) {
      // No mission is running (a finished one may be open): the list is only
      // for the next Start, so no membership of the open mission is reconciled.
      acceptRosterValue({ connection, devices: catalogue.devices, complete: catalogue.rosterComplete, readStartedAt, lastKnown: false })
    }
    publishRuntime()
    return null
  }

  /**
   * Replaces the listed groups and takes any group the server no longer lists
   * out of the Start draft, so it can neither hide its devices from
   * one-by-one selection nor fail enrolment after the mission exists [DON-402].
   */
  function replaceAvailableGroups(
    groups: readonly NormalizedTraccarGroup[],
    rejectedCount: number,
    readStartedAt?: number,
    devicesUnread = false,
  ): void {
    groupsReadStartedAt = readStartedAt ?? null
    // Read without its devices: before a mission, no group's members are
    // known from it, so group ticks wait for a roster accepted after it [DON-402].
    groupsUnreadDevicesSequence = devicesUnread && activeMissionId === null ? rosterAcceptSequence : null
    groupsEverObserved = true
    reconnectError = null
    catalogueFromEarlierConnection = false
    availableGroups = [...groups]
    groupsRejectedCount = rejectedCount
    groupsObserved = true
    for (const group of groups) knownGroupNames.set(group.group_id, group.name)
    // A list with unreadable rows cannot show that the default is gone [DON-402].
    if (rejectedCount === 0 && isDefaultGroupMissing()) defaultGroupWentMissing = true
    if (unreadTickNotice !== null && draftNotice === unreadTickNotice) draftNotice = null
    unreadTickNotice = null
    const unlisted = draftGroupIds.filter((groupId) =>
      !availableGroups.some((group) => group.group_id === groupId))
    // Only a complete, well-formed group list can show a ticked group is gone.
    // With unreadable rows the tick stays, as on master, and is named so it
    // is not hidden [DON-402].
    if (unlisted.length > 0 && rejectedCount > 0) {
      draftNotice = `${quotedGroupList(unlisted)} ${unlisted.length === 1 ? 'is' : 'are'} still ticked but could not be read from the tracking server this time, so ${unlisted.length === 1 ? 'it is' : 'they are'} not shown. Start cannot add ${unlisted.length === 1 ? 'that group' : 'those groups'} until the server lists ${unlisted.length === 1 ? 'it' : 'them'} again; reopening Settings reads the groups again.`
      unreadTickNotice = draftNotice
      return
    }
    const dropped = unlisted
    if (dropped.length > 0) {
      draftGroupIds = draftGroupIds.filter((groupId) => !dropped.includes(groupId))
      // The default group's own message covers it; name only the others.
      const named = dropped.filter((groupId) => groupId !== defaultGroupId)
      draftNotice = named.length === 0
        ? draftNotice
        : `${quotedGroupList(named)} ${named.length === 1 ? "isn't" : "aren't"} on the tracking server any more, so ${named.length === 1 ? 'it was' : 'they were'} unticked.`
    }
  }

  /**
   * The default group's message: missing from the server, or back on it but
   * not ticked because the coordinator had changed the selection [DON-402].
   */
  function defaultGroupMessage(): string | null {
    if (tokenLogin) return TOKEN_LOGIN_DEFAULT_MESSAGE
    if (defaultGroupId === null) return null
    if (defaultOnOtherConnection) {
      // Named from Settings: this server's group with that ID may be another team.
      return `Your team's default group '${defaultGroupName ?? `Traccar group ${defaultGroupId}`}' was chosen for a different tracking server or account, so nothing was pre-ticked. Choose the team default again in Settings → Tracking sources.`
    }
    if (defaultAwaitingServer()) {
      return `Your team's default group '${groupLabel(defaultGroupId)}' was unticked because the tracking server can't be reached. It will be ticked again when the server answers, unless you change who is taking part.`
    }
    if (isDefaultGroupMissing() && groupsRejectedCount > 0) {
      // It may be one of the rows that could not be read: never called gone.
      return `Your team's default group '${groupLabel(defaultGroupId)}' is not in the group list read from the tracking server, which had rows that could not be read, so nothing was pre-ticked. Choose the groups taking part below; reopening Settings reads the groups again.`
    }
    if (isDefaultGroupMissing()) {
      return `Your team's default group '${groupLabel(defaultGroupId)}' (set in Settings) isn't on the tracking server any more, so nothing was pre-ticked. Choose the groups taking part below, or tick people one by one.`
    }
    // Only after a real edit by the coordinator: a stale or reordered
    // refresh that hides the default is not described as one [DON-402].
    if (defaultGroupWentMissing && draftTouched && groupsObserved && !effectiveDraftGroupIds().includes(defaultGroupId)) {
      return `Your team's default group '${groupLabel(defaultGroupId)}' is back on the tracking server but is not ticked, because who is taking part was changed. Tick it if your team is taking part.`
    }
    return null
  }

  /**
   * True while a disconnect hides the derived default tick, which returns
   * when the same server answers unless the selection is changed [DON-402].
   */
  function defaultAwaitingServer(): boolean {
    return defaultGroupId !== null && !draftTouched && !defaultOnOtherConnection &&
      !groupsObserved && groupsEverObserved && defaultShownAtDisconnect
  }

  /**
   * Records the coordinator's first change to the Start selection: the
   * derived default tick, if shown, becomes an explicit tick at that moment,
   * so what they see stays ticked. A default waiting for the server will then
   * not return on its own, so it is reported as returning unticked [DON-402].
   */
  function markDraftTouched(): void {
    if (draftTouched) return
    if (defaultOffered() && defaultGroupId !== null) draftGroupIds = [defaultGroupId, ...draftGroupIds]
    if (defaultAwaitingServer()) defaultGroupWentMissing = true
    draftTouched = true
  }

  /** "'Hill Team'", "'Hill Team', 'Valley Team'". */
  function quotedGroupList(groupIds: readonly string[]): string {
    return groupIds.map((groupId) => `'${groupLabel(groupId)}'`).join(', ')
  }

  /** True when a default group is set but the observed group list lacks it. */
  function isDefaultGroupMissing(): boolean {
    return defaultGroupId !== null && !defaultOnOtherConnection && groupsObserved
      && !availableGroups.some((group) => group.group_id === defaultGroupId)
  }

  /** A group's name as last seen on the server or saved in Settings, else its ID. */
  function groupLabel(groupId: string): string {
    return knownGroupNames.get(groupId)
      ?? (groupId === defaultGroupId ? defaultGroupName : null)
      ?? `Traccar group ${groupId}`
  }

  /** Groups can be ticked: the accepted roster is complete for the listed groups and no older than them. */
  function canSelectGroups(): boolean {
    // Keep an offered default visible through a group outage. The snapshot
    // refuses group enrolment until a complete refresh confirms its identity.
    return rosterCompleteForGroups() && !rosterOlderThanGroups() && !catalogueFromEarlierConnection
  }

  /**
   * The accepted roster is complete, and was accepted after any group list
   * read without its devices, so every listed group's members are known [DON-402].
   */
  function rosterCompleteForGroups(): boolean {
    return acceptedRoster !== null && acceptedRoster.complete &&
      (groupsUnreadDevicesSequence === null || acceptedRoster.acceptedSequence > groupsUnreadDevicesSequence)
  }

  /** True when the accepted device list was read before the group list that is shown [DON-402]. */
  function rosterOlderThanGroups(): boolean {
    const rosterReadStartedAt = acceptedRoster?.readStartedAt ?? null
    return groupsReadStartedAt !== null && rosterReadStartedAt !== null && rosterReadStartedAt < groupsReadStartedAt
  }

  /** Why groups cannot be ticked right now, in words a coordinator can act on. */
  function groupSelectionBlockedMessage(): string {
    if (groupsNeedRefresh) return isStartStep()
      ? 'Refresh the groups before starting, or untick them and choose individual devices.'
      : 'Refresh the groups before adding a group, or add individual devices.'
    if (catalogueFromEarlierConnection) return 'Tracking reconnected. Refresh the groups and devices before selecting anyone.'
    return rosterCompleteForGroups() && rosterOlderThanGroups()
      ? STALE_ROSTER_SELECTION_MESSAGE
      : incompleteRosterSelectionError().message
  }

  /** Finished missions can remain open while the next Start is being prepared. */
  function isStartStep(): boolean {
    return dependencies.isIdle?.() ?? (activeMissionId === null || membershipFinishFence?.status === 'finished')
  }

  /** Combines roster read/completeness and durable reconciliation failures for the operator. */
  function currentRosterError(): string | null {
    const idle = isStartStep()
    return rosterReadError ?? membershipWriteError ?? (idle ? null : reconnectError) ?? (
      acceptedRoster !== null && ((groupsNeedRefresh && idle) || !canSelectGroups())
        ? groupSelectionBlockedMessage()
        : null
    )
  }

}

type RosterObservation = {
  readonly version: number
  readonly missionId: string
  readonly missionGeneration: number
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly observedAt: string
  readonly complete: boolean
  readonly rosterObservationId: string | null
}

/**
 * How a roster was observed. `rosterObservationId` names the provider fetch
 * it came from; the same fetch delivered again is not a second roster.
 */
export type RosterObservationOptions = {
  readonly complete: boolean
  readonly rosterObservationId?: string
  /** When the read behind this roster started (ms); a reused roster keeps its original time [DON-402]. */
  readonly readStartedAt?: number
  /** True when the tracker passed on its previous roster, not a fresh answer [DON-402]. */
  readonly lastKnown?: boolean
}

type PendingMembershipWrite = {
  readonly missionId: string
  readonly missionGeneration: number
  readonly events: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[]
}

type FencedRosterObservation = {
  readonly missionId: string
  readonly missionGeneration: number
  /** The whole roster, accepted or restored as one value [DON-402]. */
  readonly roster: RosterValue
  readonly observedAt: string
  readonly rosterObservationId: string | null
}

/**
 * One roster as read: its devices, whether the read was complete, when it
 * started (null when the source gave no time), and whether it is the
 * tracker's previous roster. Always stored and replaced whole [DON-402].
 */
type RosterValue = {
  readonly connection: symbol
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly complete: boolean
  readonly readStartedAt: number | null
  readonly lastKnown: boolean
}

/** The accepted roster, numbered in acceptance order [DON-402]. */
type AcceptedRoster = RosterValue & {
  readonly acceptedSequence: number
}

type MembershipFinishFence = {
  readonly missionId: string
  readonly missionGeneration: number
  status: 'pending' | 'replaying' | 'finished'
}

/** Creates the actionable fail-closed reason shown by the mission finish dialog. */
function unresolvedMembershipFinishError(detail: string | null): Error {
  const base =
    'Mission cannot be finished while a group membership change is not durably recorded. Keep the mission active and retry Traccar roster synchronization before finishing.'
  return new Error(detail === null ? base : `${base} ${detail}`)
}

/** Narrows the optional MissionStore participant surface after boot validation. */
export function hasParticipantStoreBoundary(
  store: Partial<ParticipantStoreBoundary>,
): store is ParticipantStoreBoundary {
  return (
    store.addMissionParticipant !== undefined &&
    store.removeMissionParticipant !== undefined &&
    store.listMissionParticipants !== undefined &&
    store.recordGroupMembershipEvents !== undefined &&
    store.listGroupMembershipEvents !== undefined &&
    store.listParticipantBackfillCheckpoints !== undefined
  )
}

function collectMembershipChanges(
  participants: readonly MissionParticipant[],
  events: readonly GroupMembershipEvent[],
  devices: readonly NormalizedTrackingDevice[],
  observedAt: string,
  rosterComplete: boolean,
): readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[] {
  const changes: Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[] = []
  for (const participant of participants) {
    if (
      participant.kind !== 'group' ||
      participant.removed_at !== null ||
      participant.mission_team_id === null ||
      participant.traccar_group_id === null
    ) continue

    const current = new Set(
      devices
        .filter((device) => device.group_id === participant.traccar_group_id)
        .map((device) => device.device_id),
    )
    const latestByDevice = new Map<string, GroupMembershipEvent>()
    for (const event of events) {
      if (event.mission_team_id !== participant.mission_team_id) continue
      const previous = latestByDevice.get(event.traccar_device_id)
      if (
        previous === undefined ||
        event.observed_at > previous.observed_at ||
        (event.observed_at === previous.observed_at && event.sequence > previous.sequence)
      ) latestByDevice.set(event.traccar_device_id, event)
    }
    const known = new Set(
      [...latestByDevice.values()]
        .filter((event) => event.change === 'member')
        .map((event) => event.traccar_device_id),
    )
    const candidateIds = [...new Set([...known, ...current])].sort()
    for (const deviceId of candidateIds) {
      if (known.has(deviceId) === current.has(deviceId)) continue
      if (!rosterComplete && known.has(deviceId) && !current.has(deviceId)) continue
      changes.push({
        mission_team_id: participant.mission_team_id,
        traccar_device_id: deviceId,
        change: current.has(deviceId) ? 'member' : 'left',
        observed_at: observedAt,
      })
    }
  }
  return changes
}

/** Returns only current positive roster observations for active selected groups, each with their own group's start. */
function collectObservedCurrentGroupMembers(
  participants: readonly MissionParticipant[],
  devices: readonly NormalizedTrackingDevice[],
  observedAt: string,
  rosterObservationReceived: boolean,
  pendingEvents: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[],
): readonly ObservedGroupMember[] {
  if (!rosterObservationReceived) return []
  const selectedGroups = participants.filter((participant) =>
    participant.kind === 'group' &&
    // A start later than now means the laptop clock moved back; the group is still selected [audit B4a].
    (participant.removed_at === null ||
      (participant.effective_from <= observedAt && observedAt < participant.removed_at)))
  const openStart = (matches: (group: MissionParticipant) => boolean): string | null => selectedGroups
    .filter((group) => group.removed_at === null && matches(group))
    .map((group) => group.effective_from).sort()[0] ?? null
  const groupStarts = new Map<string, string | null>()
  // A member awaiting its durable write counts only while their group is
  // still selected; removing the group takes them off the map too [DON-374].
  for (const event of pendingEvents) {
    const inTeam = (group: MissionParticipant) => group.mission_team_id === event.mission_team_id
    if (event.change === 'member' && selectedGroups.some(inTeam)) groupStarts.set(event.traccar_device_id, openStart(inTeam))
  }
  // The group the server lists them in now wins over one still being saved.
  for (const device of devices) {
    if (device.group_id === null || device.group_id === undefined) continue
    const inGroup = (group: MissionParticipant) => group.traccar_group_id === device.group_id
    if (selectedGroups.some(inGroup)) groupStarts.set(device.device_id, openStart(inGroup))
  }
  return [...groupStarts].map(([deviceId, groupStart]) => ({ deviceId, groupStart }))
    .sort((left, right) => left.deviceId < right.deviceId ? -1 : 1)
}

/** Creates the stable fail-closed message used by start and later group selection. */
const TOKEN_LOGIN_DEFAULT_MESSAGE =
  "The team default group only applies to username logins. With a token login, tick your team's group here at Start."

const STALE_ROSTER_SELECTION_MESSAGE =
  'The device list is older than the group list, so ticked groups cannot be added until a newer device list is read. Individual devices remain available.'

function incompleteRosterSelectionError(): Error {
  return new Error(
    'Traccar roster is incomplete. Group selection is unavailable until a complete roster is received; individual device selection remains available.',
  )
}

/** Counts devices whose latest membership event for the team is "member". */
function currentMemberCount(events: readonly GroupMembershipEvent[], teamId: string): number {
  const latest = new Map<string, GroupMembershipEvent>()
  for (const event of events) {
    if (event.mission_team_id !== teamId) continue
    const previous = latest.get(event.traccar_device_id)
    if (previous === undefined || event.observed_at > previous.observed_at
      || (event.observed_at === previous.observed_at && event.sequence > previous.sequence)) {
      latest.set(event.traccar_device_id, event)
    }
  }
  return [...latest.values()].filter((event) => event.change === 'member').length
}

/** One notice per team and direction when several devices change together [DON-300]. */
function collapseMembershipNotices(
  events: readonly GroupMembershipEvent[],
  participants: readonly MissionParticipant[],
): readonly string[] {
  const groups = new Map<string, GroupMembershipEvent[]>()
  for (const event of events) {
    const key = `${event.mission_team_id}\u0000${event.change}`
    groups.set(key, [...(groups.get(key) ?? []), event])
  }
  return [...groups.values()].map((group) => {
    if (group.length === 1) return membershipNotice(group[0]!, participants)
    const first = group[0]!
    const teamName = participants.find((participant) => participant.mission_team_id === first.mission_team_id)?.team_name ?? 'selected group'
    const direction = first.change === 'member' ? 'joined' : 'left'
    const from = group.map((event) => event.observed_at).sort()[0]
    return `${group.length} devices ${direction} ${teamName} (${group.map((event) => event.traccar_device_id).join(', ')}); mission participation changed from ${from}. No earlier evidence was invented.`
  })
}

function membershipNotice(
  event: GroupMembershipEvent,
  participants: readonly MissionParticipant[],
): string {
  const teamName = participants.find(
    (participant) => participant.mission_team_id === event.mission_team_id,
  )?.team_name ?? 'selected group'
  const direction = event.change === 'member' ? 'joined' : 'left'
  return `${event.traccar_device_id} ${direction} ${teamName}; mission participation changed from ${event.observed_at}. No earlier evidence was invented.`
}

function toggleId(values: readonly string[], id: string): readonly string[] {
  return values.includes(id) ? values.filter((value) => value !== id) : [...values, id]
}

/** Compares roster identity and discovery metadata without depending on server row order. */
function areRostersEquivalent(
  current: readonly NormalizedTrackingDevice[],
  incoming: readonly NormalizedTrackingDevice[],
): boolean {
  if (current === incoming) return true
  if (current.length !== incoming.length) return false
  const currentById = new Map(current.map((device) => [device.device_id, device]))
  if (currentById.size !== current.length) return false
  return incoming.every((device) => {
    const previous = currentById.get(device.device_id)
    return previous !== undefined &&
      previous.name === device.name &&
      previous.status === device.status &&
      previous.last_seen === device.last_seen &&
      previous.unique_id === device.unique_id &&
      previous.category === device.category &&
      (previous.group_id ?? null) === (device.group_id ?? null)
  })
}

/** Show the cause without Electron's internal channel name. */
function toErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '')
}
