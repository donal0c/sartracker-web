import { describeStartEnrolmentGap, type StartEnrolmentGap } from './start-enrolment-gap'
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
import type { ParticipantCatalogueSource } from './participant-catalogue'
import type { ParticipantRuntimeState } from './participant-store'
import { createParticipationScope } from './participation-scope'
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
  /** Groups not added at Start and not yet acknowledged, from the saved audit [DON-402]. */
  readonly readStartEnrolmentGap?: (missionId: string) => Promise<StartEnrolmentGap | null>
  /** Records the coordinator's acknowledgement as an audited event [DON-402]. */
  readonly acknowledgeStartEnrolmentGap?: (input: {
    readonly mission_id: string
    readonly selection_event_id: string
    readonly acknowledged_by: string
  }) => Promise<void>
}

type StartParticipantRuntimeDependencies = {
  readonly participantStore: ParticipantStoreBoundary
  readonly applyRuntime: (runtime: ParticipantRuntimeState) => void
  readonly now?: () => Date
  /** Reads the live Traccar catalogue source, or null when tracking has none. */
  readonly readCatalogueSource?: () => ParticipantCatalogueSource | null
}

/**
 * What Start enrols: every ticked group with its radios, and every ticked
 * radio, as shown at the click, on the connection it was read from [DON-402].
 */
type StartSnapshot = {
  readonly groups: readonly {
    readonly traccar_group_id: string
    readonly name: string
    readonly member_device_ids: readonly string[]
  }[]
  readonly deviceIds: readonly string[]
  readonly connectionGeneration: number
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
   * Acknowledges the after-Start message about who could not be added,
   * recording it as an audited event; the message stays if that fails [DON-402].
   */
  readonly dismissEnrolmentNotice: () => Promise<void>
  readonly reportRosterError: (message: string | null) => void
  /**
   * Re-reads the authorised Traccar groups (and, before a mission exists,
   * devices) so a group added on the server becomes selectable. It only
   * refreshes choices: it never enrols anyone or changes the draft, the
   * participants or their windows. Failure and staleness are published as
   * `catalogueError`; a stale answer is discarded.
   */
  readonly refreshCatalogue: (options?: CatalogueRefreshOptions) => Promise<void>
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
   * Called synchronously at the Start click. Validates the selection once
   * and, if it can be enrolled, freezes it: every roster, group list,
   * catalogue refresh, default change, disconnect and server switch is held
   * until Start finishes, then applied through the normal path. The picker
   * shows the frozen selection meanwhile. Returns why Start is refused, or
   * null [DON-402].
   */
  readonly beginStart: () => string | null
  /**
   * Checked just before the mission is written: refuses Start if a server or
   * account switch was requested during it, because the frozen radios belong
   * to the old connection [DON-402].
   */
  readonly startRefusal: () => string | null
  /** Ends a Start that will not enrol (refused, or the mission was not created). No-op otherwise. */
  readonly cancelStart: () => void
  /**
   * Writes exactly the frozen Start selection to the mission and ends the
   * freeze. Without a freeze it begins one first (and throws a refusal).
   */
  readonly selectInitialParticipants: (
    missionId: string,
    selectedBy: string,
  ) => Promise<readonly MissionParticipant[]>
  readonly addParticipant: (input: Omit<AddMissionParticipantInput, 'mission_id' | 'ref' | 'kind'> & (
    | { readonly kind: 'device'; readonly ref: string }
    | { readonly kind: 'group'; readonly ref: { readonly traccar_group_id: string; readonly name: string } }
  )) => Promise<MissionParticipant | null>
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
  let activeMissionId: string | null = null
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
  // The frozen Start: its snapshot, the changes held until it finishes, and
  // whether a server or account switch was requested meanwhile [DON-402].
  let startFreeze: {
    readonly snapshot: StartSnapshot
    readonly held: (() => unknown)[]
    connectionChanged: boolean
  } | null = null
  // Changes whenever the connection the roster belongs to changes.
  let connectionGeneration = 0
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
  const knownDeviceNames = new Map<string, string>()
  // When the reads behind the current group list and device list started.
  // Groups can be ticked only when the device list is no older than the
  // group list, so a stale device answer can never make a newly listed group
  // startable with no known members. Null means the source gave no time [DON-402].
  let groupsReadStartedAt: number | null = null
  // Start gaps already acknowledged, so a read that began before Got it
  // cannot bring the notice back; and the failure message to clear on retry.
  const acknowledgedGapIds = new Set<string>()
  let acknowledgementError: string | null = null
  // Who could not be added at Start, for that mission, until dismissed [DON-402].
  let enrolmentGap: { readonly missionId: string, readonly gap: StartEnrolmentGap } | null = null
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
  let saving = false
  let rosterReadError: string | null = null
  let membershipWriteError: string | null = null
  let error: string | null = null
  let catalogueRefreshing = false
  let catalogueError: string | null = null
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

  const controller: ParticipantRuntimeController = {
    refreshMission: async (missionId) => {
      backfillRefreshToken += 1
      const previousMissionId = activeMissionId
      const missionChanged = activeMissionId !== missionId
      if (missionChanged) {
        invalidateCatalogueRefresh()
        missionGeneration += 1
        selectionGeneration += 1
        lastReconciledMissionGeneration = -1
        pendingMembershipWrite = null
        membershipFinishFence = null
        hydrationBlockedRosterObservations = []
        fencedRosterObservations = []
        pendingAbsences.clear()
        pendingGroupNotices.clear()
        membershipWriteError = null
        saving = false
        participants = []
        membershipEvents = []
        backfillCheckpoints = []
        membershipNotices = []
        if (previousMissionId !== null) {
          draftDeviceIds = []
          draftGroupIds = []
          draftTouched = false
        }
      }
      const token = ++refreshToken
      activeMissionId = missionId
      error = null
      if (missionId === null) {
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
        const readGap = dependencies.participantStore.readStartEnrolmentGap
        const [nextParticipants, nextEvents, nextCheckpoints, nextGap] = await Promise.all([
          dependencies.participantStore.listMissionParticipants(missionId),
          dependencies.participantStore.listGroupMembershipEvents(missionId),
          dependencies.participantStore.listParticipantBackfillCheckpoints(missionId),
          // The after-Start notice comes from the saved audit, so a restart
          // cannot hide who was not added [DON-402].
          readGap === undefined ? Promise.resolve(undefined) : readGap(missionId),
        ])
        if (token !== refreshToken || activeMissionId !== missionId) return
        participants = nextParticipants
        membershipEvents = nextEvents
        backfillCheckpoints = nextCheckpoints
        if (nextGap !== undefined) {
          enrolmentGap = nextGap === null ||
            (nextGap.selection_event_id !== null && acknowledgedGapIds.has(nextGap.selection_event_id))
            ? null
            : { missionId, gap: nextGap }
        }
      } catch (runtimeError) {
        if (token === refreshToken && activeMissionId === missionId) {
          participants = []
          membershipEvents = []
          backfillCheckpoints = []
          error = toErrorMessage(runtimeError)
        }
      } finally {
        if (token === refreshToken && activeMissionId === missionId) {
          loading = false
          publishRuntime()
        }
      }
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
        participants = nextParticipants
        backfillCheckpoints = nextCheckpoints
        publishRuntime()
      } catch (runtimeError) {
        if (activeMissionId === missionId && token === backfillRefreshToken) {
          error = toErrorMessage(runtimeError)
          publishRuntime()
        }
        throw runtimeError
      }
    },
    applyRoster: async (devices, observedAt = now().toISOString(), options = { complete: true }) => {
      if (holdDuringStart(() => controller.applyRoster(devices, observedAt, options))) return
      const roster: RosterValue = {
        devices: [...devices],
        complete: options.complete,
        readStartedAt: options.readStartedAt ?? null,
        lastKnown: options.lastKnown === true,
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
      inFlightRosterApplicationCount += 1
      try {
        await applyRosterObservation(roster, observedAt, false, options.rosterObservationId ?? null)
      } finally {
        inFlightRosterApplicationCount -= 1
        notifyRosterReconciliationWaiters()
      }
    },
    applyGroups: (groups, options) => {
      if (holdDuringStart(() => controller.applyGroups(groups, options))) return
      replaceAvailableGroups(groups, options?.rejectedCount ?? 0, options?.readStartedAt, options?.devicesUnread === true)
      publishRuntime()
    },
    clearCatalogue: () => {
      if (holdDuringStart(() => controller.clearCatalogue())) return
      invalidateCatalogueRefresh()
      connectionGeneration += 1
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
      if (startFreeze !== null) {
        // The frozen radios belong to the old connection: Start refuses.
        startFreeze.connectionChanged = true
        startFreeze.held.push(() => controller.resetConnection())
        return
      }
      invalidateCatalogueRefresh()
      connectionGeneration += 1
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
    dismissEnrolmentNotice: async () => {
      const current = enrolmentGap
      if (current === null) return
      const acknowledge = dependencies.participantStore.acknowledgeStartEnrolmentGap
      if (current.gap.selection_event_id !== null && acknowledge !== undefined) {
        try {
          await acknowledge({
            mission_id: current.missionId,
            selection_event_id: current.gap.selection_event_id,
            acknowledged_by: 'Mission coordinator',
          })
        } catch (acknowledgeError) {
          acknowledgementError = `The notice about who was not added could not be marked as seen, so it stays. Try again. (${toErrorMessage(acknowledgeError)})`
          error = acknowledgementError
          publishRuntime()
          return
        }
        // A read that began before this cannot bring the notice back [DON-402].
        acknowledgedGapIds.add(current.gap.selection_event_id)
      }
      if (acknowledgementError !== null && error === acknowledgementError) error = null
      acknowledgementError = null
      if (enrolmentGap === current) enrolmentGap = null
      publishRuntime()
    },
    reportRosterError: (message) => {
      rosterReadError = message
      publishRuntime()
    },
    refreshCatalogue: async (refreshOptions) => {
      if (holdDuringStart(() => controller.refreshCatalogue(refreshOptions))) return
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
        // An answer arriving during Start is read again once Start finishes.
        if (holdDuringStart(() => controller.refreshCatalogue(refreshOptions))) {
          catalogueRefreshing = false
          return
        }
        if (!isCurrent()) return
        if (catalogue === null || (dependencies.readCatalogueSource?.() ?? null) !== source) {
          catalogueRefreshing = false
          catalogueError = 'The tracking connection changed while groups were loading, so the answer was discarded. The groups already listed are unchanged. Retry.'
          publishRuntime()
          return
        }
        replaceAvailableGroups(catalogue.groups, catalogue.groupsRejectedCount ?? 0, catalogue.readStartedAt, catalogue.devices === null)
        // Before a mission exists the roster is only a catalogue, so it can be
        // refreshed with the groups. In a running mission the poll owns the
        // roster and its durable membership reconciliation; a group-list
        // refresh must not reconcile or enrol anyone on its own.
        const stamp = catalogue.readStartedAt === undefined ? {} : { readStartedAt: catalogue.readStartedAt }
        if (activeMissionId === null && catalogue.devices !== null) {
          await controller.applyRoster(catalogue.devices, undefined, { complete: catalogue.rosterComplete, ...stamp })
          if (!isCurrent()) return
        } else if (refreshOptions?.startStep === true && catalogue.devices !== null) {
          // No mission is running (a finished one may be open for review): the
          // list is only for the next Start, so it is refreshed without any
          // membership reconciliation of the open mission [DON-402].
          acceptRosterValue({
            devices: catalogue.devices,
            complete: catalogue.rosterComplete,
            readStartedAt: catalogue.readStartedAt ?? null,
            lastKnown: false,
          })
        }
        catalogueRefreshing = false
        // Groups were refreshed even when the device read failed [DON-402].
        catalogueError = catalogue.devices === null
          ? `Traccar groups were refreshed, but the device list could not be read, so the devices shown are the last known. Retry. (${catalogue.deviceReadError ?? 'unknown error'})`
          : null
        publishRuntime()
      } catch (refreshError) {
        if (!isCurrent()) return
        catalogueRefreshing = false
        catalogueError = `Traccar groups could not be refreshed. The groups already listed are unchanged. Retry. (${toErrorMessage(refreshError)})`
        publishRuntime()
      }
    },
    toggleDraftDevice: (deviceId) => {
      if (startFreeze !== null) return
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
      if (startFreeze !== null) return
      if (groupId === defaultGroupId) defaultGroupWentMissing = false
      markDraftTouched()
      toggleDraftGroupSelection(groupId)
      draftNotice = null
      publishRuntime()
    },
    clearDraft: () => {
      if (startFreeze !== null) return
      draftDeviceIds = []
      draftGroupIds = []
      draftNotice = null
      draftTouched = false
      publishRuntime()
    },
    setDefaultGroup: (groupId, name, options) => {
      if (holdDuringStart(() => controller.setDefaultGroup(groupId, name, options))) return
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
    beginStart: () => {
      if (startFreeze !== null) return 'Start is already in progress.'
      const refusal = startSelectionRefusal()
      if (refusal !== null) return refusal
      // Validated once, here, and frozen until Start finishes [DON-402].
      startFreeze = {
        snapshot: {
          groups: effectiveDraftGroupIds().map((groupId) => ({
            traccar_group_id: groupId,
            name: groupLabel(groupId),
            member_device_ids: currentGroupMembers(groupId),
          })),
          deviceIds: [...draftDeviceIds],
          connectionGeneration,
        },
        held: [],
        connectionChanged: false,
      }
      publishRuntime()
      return null
    },
    startRefusal: () => startFreeze?.connectionChanged === true
      ? 'The tracking server or account changed while Start was being pressed, so nobody was added and no mission was started. Check who is ticked, then Start again.'
      : null,
    cancelStart: () => {
      if (startFreeze !== null) void endStart()
    },
    selectInitialParticipants: async (missionId, selectedBy) => {
      if (startFreeze === null) {
        const refusal = controller.beginStart()
        if (refusal !== null) {
          error = refusal
          publishRuntime()
          throw new Error(refusal)
        }
      }
      const freeze = startFreeze
      if (freeze === null) throw new Error('Start selection was not captured.')
      try {
        return await enrolStartSnapshot(missionId, selectedBy, freeze)
      } finally {
        await endStart()
      }
    },
    addParticipant: async (input) => mutate(async (missionId) => {
      const participantRef = input.ref
      if (input.kind === 'group' && !canSelectGroups()) {
        throw incompleteRosterSelectionError()
      }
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
    }),
    resolveLegacyRoster: async (input) => mutate(async (missionId) => {
      if (!dependencies.participantStore.resolveLegacyParticipantRoster) {
        throw new Error('Legacy roster recovery is unavailable in this runtime.')
      }
      return dependencies.participantStore.resolveLegacyParticipantRoster({ ...input, mission_id: missionId })
    }),
    removeParticipant: async (participantId, removedBy, reason) => mutate(async (missionId) =>
      dependencies.participantStore.removeMissionParticipant({
        mission_id: missionId,
        participant_id: participantId,
        removed_by: removedBy,
        ...(reason === undefined ? {} : { reason }),
      })),
    runWithMembershipFinishFence: async <Result>(missionId: string, finish: () => Promise<Result>) => {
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
        if (hydrationBlocked) {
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
  }

  publishRuntime()
  return controller

  async function mutate(
    operation: (missionId: string) => Promise<MissionParticipant>,
  ): Promise<MissionParticipant | null> {
    const missionId = activeMissionId
    if (missionId === null || saving) return null
    const operationMissionGeneration = missionGeneration
    saving = true
    error = null
    publishRuntime()
    try {
      const result = await operation(missionId)
      if (
        activeMissionId !== missionId ||
        missionGeneration !== operationMissionGeneration
      ) return result
      await controller.refreshMission(missionId)
      return result
    } catch (runtimeError) {
      if (
        activeMissionId === missionId &&
        missionGeneration === operationMissionGeneration
      ) error = toErrorMessage(runtimeError)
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
    const scope = createParticipationScope({
      participants,
      membershipEvents,
      backfillCheckpoints,
      observedCurrentDeviceIds: collectObservedCurrentGroupMembers(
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
      // As shown and enrolled: the derived default tick included, and during
      // Start exactly the frozen selection Start will write [DON-402].
      draftDeviceIds: startFreeze === null ? draftDeviceIds : startFreeze.snapshot.deviceIds,
      draftGroupIds: startFreeze === null
        ? effectiveDraftGroupIds()
        : startFreeze.snapshot.groups.map((group) => group.traccar_group_id),
      starting: startFreeze !== null,
      // A default from another connection is not this server's group [DON-402].
      defaultGroupId: defaultOnOtherConnection ? null : defaultGroupId,
      unlistedDraftDevices: draftDeviceIds
        .filter((deviceId) => !rosterDevices().some((device) => device.device_id === deviceId))
        .map((deviceId) => ({ deviceId, name: knownDeviceNames.get(deviceId) ?? `Device ${deviceId}` })),
      defaultGroupMissing: isDefaultGroupMissing(),
      defaultGroupMissingMessage: defaultGroupMessage(),
      draftNotice,
      enrolmentNotice: enrolmentGap !== null && enrolmentGap.missionId === activeMissionId
        ? describeStartEnrolmentGap(enrolmentGap.gap)
        : null,
      rosterLastKnown: acceptedRoster?.lastKnown ?? false,
      membershipNotices,
      scope,
      envelope: assessParticipantEnvelope(scope.operationalDeviceIdsAt(now().toISOString())),
      loading,
      saving,
      rosterError: currentRosterError(),
      catalogueRefreshing,
      catalogueError,
      error,
    })
  }

  /** Abandons any catalogue refresh in flight; its answer will be discarded. */
  function invalidateCatalogueRefresh(): void {
    catalogueRefreshToken += 1
    catalogueRefreshing = false
  }

  /** Applies one accepted roster observation without crossing the finish cutoff again. */
  async function applyRosterObservation(
    roster: RosterValue,
    observedAt: string,
    forceReconciliation = false,
    rosterObservationId: string | null = null,
  ): Promise<void> {
    const missionIdBeforeRefresh = activeMissionId
    if (error !== null && missionIdBeforeRefresh !== null) {
      await controller.refreshMission(missionIdBeforeRefresh)
      if (activeMissionId !== missionIdBeforeRefresh) return
      if (error !== null) {
        // Held, not accepted: the accepted roster is untouched until it is [DON-402].
        hydrationBlockedRosterObservations.push({
          missionId: missionIdBeforeRefresh,
          missionGeneration,
          roster,
          observedAt,
          rosterObservationId,
        })
        return
      }
    }
    const recoveredObservations = hydrationBlockedRosterObservations.filter((observation) =>
      observation.missionId === activeMissionId &&
      observation.missionGeneration === missionGeneration)
    hydrationBlockedRosterObservations = hydrationBlockedRosterObservations.filter(
      (observation) => !recoveredObservations.includes(observation),
    )
    for (const observation of recoveredObservations) {
      await acceptRosterObservation(observation.roster, observation.observedAt, false, observation.rosterObservationId)
    }
    await acceptRosterObservation(roster, observedAt, forceReconciliation, rosterObservationId)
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

  /** Serializes roster churn while preserving every accepted observation time. */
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
        if (pendingMembershipWrite !== null) {
          const retrySucceeded = await persistMembershipWrite(pendingMembershipWrite)
          if (!retrySucceeded) {
            resolveRosterWaitersThroughQueued(observation.version)
            retryBlocked = true
            break
          }
          if (
            activeMissionId !== observation.missionId ||
            missionGeneration !== observation.missionGeneration
          ) {
            pendingRosterObservations.shift()
            resolveRosterWaiters(observation.version)
            continue
          }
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

  /** Waits until every roster observation accepted before the finish fence has settled. */
  async function waitForRosterReconciliation(): Promise<void> {
    while (
      inFlightRosterApplicationCount > 0 ||
      rosterReconciliationRunning ||
      (pendingRosterObservations.length > 0 && membershipWriteError === null)
    ) {
      await new Promise<void>((resolve) => {
        rosterReconciliationWaiters.push(resolve)
        if (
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


  /** Writes a frozen Start snapshot to the new mission [DON-402]. */
  async function enrolStartSnapshot(
    missionId: string,
    selectedBy: string,
    freeze: NonNullable<typeof startFreeze>,
  ): Promise<readonly MissionParticipant[]> {
    const operationGeneration = ++selectionGeneration
    if (activeMissionId !== missionId) {
      invalidateCatalogueRefresh()
      missionGeneration += 1
      lastReconciledMissionGeneration = -1
      pendingMembershipWrite = null
      hydrationBlockedRosterObservations = []
      membershipWriteError = null
      participants = []
      membershipEvents = []
      backfillCheckpoints = []
      membershipNotices = []
      loading = true
    }
    saving = true
    error = null
    activeMissionId = missionId
    publishRuntime()
    try {
      // The frozen radios belong to the connection they were read on: a
      // switch requested during Start adds nobody, and says so [DON-402].
      if (freeze.connectionChanged || freeze.snapshot.connectionGeneration !== connectionGeneration) {
        throw new Error(
          "The mission started, but nobody was added: the tracking server or account changed while Start was in progress. Add participants under Participants, choosing Change who's taking part and Mission start for their earlier positions.",
        )
      }
      // Exactly what was shown at the click; nothing could change it since.
      const { groups, deviceIds } = freeze.snapshot
      const selected = await dependencies.participantStore.selectMissionParticipants({
        mission_id: missionId,
        groups: groups.map((group) => ({ ...group, member_device_ids: [...group.member_device_ids] })),
        devices: deviceIds.map((deviceId) => ({ traccar_device_id: deviceId })),
        selected_by: selectedBy,
      })
      if (groups.length + deviceIds.length > 0 && selected.length === 0) {
        throw new Error(
          'The mission started, but no participants were recorded from the pre-start selection. '
            + 'Add the groups and devices under Participants, choosing History from: Mission start.',
        )
      }
      if (activeMissionId !== missionId || selectionGeneration !== operationGeneration) {
        return selected
      }
      draftDeviceIds = []
      draftGroupIds = []
      draftNotice = null
      draftTouched = false
      defaultGroupWentMissing = false
      await controller.refreshMission(missionId)
      return selected
    } catch (runtimeError) {
      if (activeMissionId === missionId && selectionGeneration === operationGeneration) {
        loading = false
        error = toErrorMessage(runtimeError)
        publishRuntime()
      }
      throw runtimeError
    } finally {
      if (activeMissionId === missionId && selectionGeneration === operationGeneration) {
        saving = false
        publishRuntime()
      }
    }
  }

  /**
   * Ends the Start freeze and applies, in order and through the normal path,
   * every change held while it was on [DON-402].
   */
  async function endStart(): Promise<void> {
    const freeze = startFreeze
    if (freeze === null) return
    startFreeze = null
    publishRuntime()
    for (const apply of freeze.held) {
      try {
        await apply()
      } catch (heldError) {
        error = toErrorMessage(heldError)
        publishRuntime()
      }
    }
  }

  /** Holds a change while Start is frozen; true when held [DON-402]. */
  function holdDuringStart(apply: () => unknown): boolean {
    if (startFreeze === null) return false
    startFreeze.held.push(apply)
    return true
  }

  /** Why the current selection cannot be started, checked once at the click [DON-402]. */
  function startSelectionRefusal(): string | null {
    const groupIds = effectiveDraftGroupIds()
    if (groupIds.length === 0) return null
    if (!groupsObserved) {
      return 'The Traccar group list is not loaded, so ticked groups cannot be added. Check the tracking connection, or untick the groups, then Start again.'
    }
    if (!canSelectGroups()) return groupSelectionBlockedMessage()
    const missing = groupIds.filter((groupId) => !availableGroups.some((group) => group.group_id === groupId))
    if (missing.length > 0) {
      return `${quotedGroupList(missing)} ${missing.length === 1 ? "isn't" : "aren't"} on the tracking server any more. Check who is ticked, then Start again.`
    }
    // A group is never started with nobody known in it.
    const empty = groupIds.filter((groupId) => currentGroupMembers(groupId).length === 0)
    if (empty.length > 0) {
      const one = empty.length === 1
      return `${quotedGroupList(empty)} ${one ? 'has' : 'have'} no radios in the device list SAR Tracker last read, so ${one ? 'it' : 'they'} can't be added. Untick ${one ? 'it' : 'them'}, or tick people one by one.`
    }
    return null
  }

  /** A group's radios in the accepted roster. */
  function currentGroupMembers(groupId: string): readonly string[] {
    return rosterDevices().filter((device) => device.group_id === groupId).map((device) => device.device_id)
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
      previous.lastKnown === roster.lastKnown
    if (!unchanged || readErrorCleared || devicesBefore !== draftDeviceIds || couldSelect !== canSelectGroups()) {
      publishRuntime()
    }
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
    availableGroups = [...groups]
    groupsRejectedCount = rejectedCount
    groupsObserved = true
    for (const group of groups) knownGroupNames.set(group.group_id, group.name)
    if (isDefaultGroupMissing()) defaultGroupWentMissing = true
    const dropped = draftGroupIds.filter((groupId) =>
      !availableGroups.some((group) => group.group_id === groupId))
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
    return rosterCompleteForGroups() && !rosterOlderThanGroups()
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
    return rosterCompleteForGroups() && rosterOlderThanGroups()
      ? STALE_ROSTER_SELECTION_MESSAGE
      : incompleteRosterSelectionError().message
  }

  /** Combines roster read/completeness and durable reconciliation failures for the operator. */
  function currentRosterError(): string | null {
    return rosterReadError ?? membershipWriteError ?? (
      acceptedRoster !== null && !canSelectGroups()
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
    store.selectMissionParticipants !== undefined &&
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

/** Returns only current positive roster observations for active selected groups. */
function collectObservedCurrentGroupMembers(
  participants: readonly MissionParticipant[],
  devices: readonly NormalizedTrackingDevice[],
  observedAt: string,
  rosterObservationReceived: boolean,
  pendingEvents: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[],
): readonly string[] {
  if (!rosterObservationReceived) return []
  const selectedGroups = participants.filter((participant) =>
    participant.kind === 'group' &&
    participant.effective_from <= observedAt &&
    (participant.removed_at === null || observedAt < participant.removed_at))
  const selectedGroupIds = new Set(selectedGroups
    .filter((participant) => participant.traccar_group_id !== null)
    .map((participant) => participant.traccar_group_id!))
  // A member awaiting its durable write counts only while their group is
  // still selected; removing the group takes them off the map too [DON-374].
  const selectedTeamIds = new Set(selectedGroups
    .filter((participant) => participant.mission_team_id !== null)
    .map((participant) => participant.mission_team_id!))
  return [...new Set([
    ...devices
    .filter((device) =>
      device.group_id !== null &&
      device.group_id !== undefined &&
      selectedGroupIds.has(device.group_id))
      .map((device) => device.device_id),
    ...pendingEvents
      .filter((event) => event.change === 'member' && selectedTeamIds.has(event.mission_team_id))
      .map((event) => event.traccar_device_id),
  ])].sort()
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

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
