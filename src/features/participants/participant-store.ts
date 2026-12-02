import { create } from 'zustand'

import type {
  GroupMembershipEvent,
  MissionParticipant,
  ParticipantBackfillCheckpoint,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type {
  NormalizedTrackingDevice,
  NormalizedTraccarGroup,
} from '../tracking/tracking-types'
import {
  assessParticipantEnvelope,
  type ParticipantEnvelopeAssessment,
} from './participant-envelope'
import {
  EMPTY_PARTICIPATION_SCOPE,
  type ParticipationScope,
} from './participation-scope'
import type { ParticipantCatalogueConnection, ParticipantCatalogueSource } from './participant-catalogue'
import type { ParticipantRuntimeController } from './start-participant-runtime'

export type ParticipantRuntimeState = {
  readonly activeMissionId: string | null
  readonly participants: readonly MissionParticipant[]
  readonly membershipEvents: readonly GroupMembershipEvent[]
  readonly backfillCheckpoints: readonly ParticipantBackfillCheckpoint[]
  readonly availableDevices: readonly NormalizedTrackingDevice[]
  readonly availableGroups: readonly NormalizedTraccarGroup[]
  /** Group rows the tracking server sent that could not be read [DON-402]. */
  readonly groupsRejectedCount: number
  /** False until a group list is read, and again after a disconnect [DON-402]. */
  readonly groupsObserved: boolean
  /** True when the device list is a fresh, complete roster, not last-known or partial [DON-402]. */
  readonly rosterComplete: boolean
  readonly draftDeviceIds: readonly string[]
  readonly draftGroupIds: readonly string[]
  /** The team's default group from Settings, pre-ticked at Start [DON-296]. */
  readonly defaultGroupId: string | null
  /** True when the default group is set but the tracking server has no such group. */
  readonly defaultGroupMissing: boolean
  /** Names the missing default group and says nothing was pre-ticked [DON-402]. */
  readonly defaultGroupMissingMessage: string | null
  /** Why a ticked group was taken out of the Start draft, or null [DON-402]. */
  readonly draftNotice: string | null
  /** After Start: who could not be added and how to add them, until dismissed [DON-402]. */
  readonly enrolmentNotice: string | null
  /** True when the device list is the tracker's previous roster, not a fresh answer [DON-402]. */
  readonly rosterLastKnown: boolean
  /** Ticked radios the latest (incomplete) roster does not list, shown so they can be unticked [DON-402]. */
  readonly unlistedDraftDevices: readonly { readonly deviceId: string, readonly name: string }[]
  readonly membershipNotices: readonly string[]
  readonly scope: ParticipationScope
  readonly envelope: ParticipantEnvelopeAssessment
  readonly loading: boolean
  readonly saving: boolean
  readonly rosterError: string | null
  /** True while a Traccar group/device catalogue refresh is in flight [DON-330]. */
  readonly catalogueRefreshing: boolean
  /** Why the last catalogue refresh failed; null when it succeeded or none ran. */
  readonly catalogueError: string | null
  readonly error: string | null
}

type ParticipantStoreState = ParticipantRuntimeState & {
  readonly controller: ParticipantRuntimeController | null
  /** The live Traccar catalogue reader, registered by the tracking runtime. */
  readonly catalogueSource: ParticipantCatalogueSource | null
  /** The server and login `catalogueSource` reads from; null when it gave none [DON-402]. */
  readonly catalogueConnection: ParticipantCatalogueConnection | null
  readonly applyRuntime: (runtime: ParticipantRuntimeState) => void
  readonly applyController: (controller: ParticipantRuntimeController) => void
}

const EMPTY_PARTICIPANT_RUNTIME: ParticipantRuntimeState = {
  activeMissionId: null,
  participants: [],
  membershipEvents: [],
  backfillCheckpoints: [],
  availableDevices: [],
  availableGroups: [],
  groupsRejectedCount: 0,
  groupsObserved: false,
  rosterComplete: false,
  draftDeviceIds: [],
  draftGroupIds: [],
  defaultGroupId: null,
  defaultGroupMissing: false,
  defaultGroupMissingMessage: null,
  draftNotice: null,
  enrolmentNotice: null,
  rosterLastKnown: false,
  unlistedDraftDevices: [],
  membershipNotices: [],
  scope: EMPTY_PARTICIPATION_SCOPE,
  envelope: assessParticipantEnvelope([]),
  loading: false,
  saving: false,
  rosterError: null,
  catalogueRefreshing: false,
  catalogueError: null,
  error: null,
}

export const useParticipantStore = create<ParticipantStoreState>((set) => ({
  ...EMPTY_PARTICIPANT_RUNTIME,
  controller: null,
  catalogueSource: null,
  catalogueConnection: null,
  applyRuntime: (runtime) => set(runtime),
  applyController: (controller) => set({ controller }),
}))

/** Applies participant runtime state outside React render code. */
export function applyParticipantRuntime(runtime: ParticipantRuntimeState): void {
  useParticipantStore.setState(runtime)
}

/** Registers or clears the participant controller and its safety scope. */
export function applyParticipantController(controller: ParticipantRuntimeController | null): void {
  useParticipantStore.setState(controller === null
    ? { ...EMPTY_PARTICIPANT_RUNTIME, controller: null }
    : { controller })
}

/**
 * Registers the live Traccar catalogue reader, with the server and login it
 * reads from, and returns its unregister function. Unregistering clears the
 * reader only if it is still the current one, so a replaced connection
 * cannot remove its successor.
 */
export function registerParticipantCatalogueSource(
  source: ParticipantCatalogueSource,
  connection: ParticipantCatalogueConnection | null = null,
): () => void {
  useParticipantStore.setState({ catalogueSource: source, catalogueConnection: connection })
  return () => {
    if (useParticipantStore.getState().catalogueSource === source) {
      useParticipantStore.setState({ catalogueSource: null, catalogueConnection: null })
    }
  }
}
