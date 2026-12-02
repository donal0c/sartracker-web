import type {
  NormalizedTrackingDevice,
  NormalizedTraccarGroup,
} from '../tracking/tracking-types'

/** One fresh read of the groups and devices the tracking account may see. */
export type ParticipantCatalogue = {
  readonly groups: readonly NormalizedTraccarGroup[]
  /** Null when the device read failed; the group list is still usable [DON-402]. */
  readonly devices: readonly NormalizedTrackingDevice[] | null
  /** False when the device list was cut short by rejected rows, or not read. */
  readonly rosterComplete: boolean
  /** Why the device read failed, when `devices` is null [DON-402]. */
  readonly deviceReadError?: string
  /** When this read started (ms), to order it against other reads [DON-402]. */
  readonly readStartedAt?: number
  /** Group rows the server sent that could not be read; absent means none [DON-402]. */
  readonly groupsRejectedCount?: number
}

/**
 * Reads the authorised Traccar catalogue on demand. It resolves `null` when
 * the connection, runtime or provider changed while the read was in flight,
 * so the answer can no longer be trusted. It never enrols anyone.
 */
export type ParticipantCatalogueSource = () => Promise<ParticipantCatalogue | null>

/**
 * Which tracking server and login the catalogue is read from, without any
 * secret. Traccar group and device IDs only mean something there, so a Start
 * selection carries it [DON-402].
 */
export type ParticipantCatalogueConnection = {
  readonly serverUrl: string
  /** `user:<name>` for a username login, `token` for a token login. */
  readonly login: string
}
