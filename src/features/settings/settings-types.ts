import type {
  OfficialMapId,
} from '../../lib/map-config'
import type { OfficialMapSourceStatus } from './official-map-source'

export type CoordinateDisplayMode = 'wgs84_first' | 'tm65_first'

export type TrackingProviderType = 'none' | 'traccar_http'

export type TrackingAuthMode = 'basic' | 'bearer'

export type MissionDefaultsSettings = {
  readonly autoRefreshEnabled: boolean
  readonly autoRefreshIntervalSeconds: number
  readonly autoSaveEnabled: boolean
  readonly autoSaveIntervalSeconds: number
  readonly coordinatorRoster: readonly string[]
  readonly adminRoster: readonly string[]
  readonly stationaryAttentionHeartbeatMinutes?: number
  readonly stationaryAttentionMovementFloorM?: number
  readonly stationaryAttentionAccuracyFactor?: number
  readonly stationaryAttentionOutlierRejectM?: number
  /**
   * The team's own Traccar group, pre-ticked (and untickable) in the Start
   * step. The name is kept so the choice stays readable if the server drops
   * the group [DON-296].
   */
  readonly defaultParticipantGroup?: DefaultParticipantGroup | null
}

export type DefaultParticipantGroup = {
  readonly groupId: string
  readonly name: string
  /**
   * The server and account the group was chosen on. A default without one,
   * or from another connection, is never ticked automatically [DON-402].
   */
  readonly connection?: {
    readonly baseUrl: string
    readonly authMode: TrackingAuthMode
    readonly account: string
  }
}

export type DataSourceSettings = {
  readonly providerType: TrackingProviderType
  readonly baseUrl: string
  readonly authMode: TrackingAuthMode
  readonly email: string
  readonly autoConnect: boolean
  readonly trackingCacheEnabled: boolean
  readonly replayEnabled: boolean
  readonly replayStart: string
  readonly replayDurationHours: number
  readonly secretPresent: boolean
}

export type AdvancedSettings = {
  readonly repairLayerStructureAvailable: boolean
}

export type WeatherLinkSettings = {
  readonly name: string
  readonly url: string
}

export type WeatherSettings = {
  readonly links: readonly WeatherLinkSettings[]
}

export type OfficialMapSourceType = 'none' | 'mapgenie_file'

export type OfficialMapPackageSourceType = 'mbtiles'

export type OfficialMapPackageStatus = 'ready' | 'missing' | 'invalid' | 'pending'

export type OfficialMapPackageSettings = {
  readonly id: string
  readonly sourceType: OfficialMapPackageSourceType
  readonly mapId: OfficialMapId
  readonly packagePath: string
  readonly status: OfficialMapPackageStatus
  readonly bounds: readonly [number, number, number, number] | null
  readonly minZoom: number | null
  readonly maxZoom: number | null
  readonly tileCount: number
  readonly tileFormat: string
  readonly sizeBytes?: number
  readonly createdAt: string
  readonly verifiedAt: string
  readonly message: string
  readonly attestation?: {
    readonly version: 1
    readonly schemaVersion: 1
    readonly decoderPolicy: 'native-raster-256-or-512-opaque-v1'
    readonly sha256: string
    readonly identity: string
  }
}

export type OfficialMapSettings = {
  readonly sourceType: OfficialMapSourceType
  readonly sourcePath: string
  readonly status: OfficialMapSourceStatus
  readonly username: string
  readonly availableSources: readonly OfficialMapId[]
  readonly serviceCount: number
  readonly message: string
  readonly packages: readonly OfficialMapPackageSettings[]
}

export type AppSettings = {
  readonly missionDefaults: MissionDefaultsSettings
  readonly dataSource: DataSourceSettings
  readonly officialMaps: OfficialMapSettings
  readonly weather: WeatherSettings
  readonly advanced: AdvancedSettings
  /**
   * Present when settings.json was damaged and set aside, so these are
   * defaults until the operator saves; says what to re-enter (M-47).
   */
  readonly settingsRecoveryNotice?: string
  /**
   * Present until the next save when an earlier version saved a mission folder
   * that never had any effect; says not to rely on a backup there [audit B10].
   */
  readonly unusedMissionRootsNotice?: string
}

export type AppSettingsDraft = {
  readonly missionDefaults: MissionDefaultsSettings
  readonly dataSource: DataSourceSettings & {
    readonly secretInput: string
    readonly clearSecret: boolean
  }
  readonly officialMaps: OfficialMapSettings
  readonly weather: {
    readonly links: readonly WeatherLinkSettings[]
  }
}

export type RuntimeBootstrapSettings = {
  readonly autosaveEnabled: boolean
  readonly autosaveIntervalMs: number
  readonly trackingPollIntervalMs: number
  readonly trackingMinimumPollIntervalMs?: number
  readonly trackingHistoryAntiEntropyIntervalMs?: number
  readonly trackingCacheEnabled: boolean
  readonly trackingConfig: {
    readonly baseUrl: string
    readonly email?: string
    readonly password?: string
    readonly token?: string
  } | null
  readonly trackingDisabledReason?: string
  /**
   * Set when the saved tracking password or token cannot be used and must be
   * entered again (DON-353), or when settings.json was damaged and set aside so
   * the Traccar settings must be entered again (M-47).
   */
  readonly trackingDisabledCode?: 'tracking_credentials_unreadable' | 'tracking_settings_unreadable'
  /** Short main-screen form of `AppSettings.unusedMissionRootsNotice`; names no folder [audit B10]. */
  readonly unusedMissionRootsNotice?: string
  readonly stationaryAttentionConfig?: {
    readonly heartbeatWindowMs: number
    readonly heartbeatToleranceMs: number
    readonly movementFloorM: number
    readonly accuracyFactor: number
    readonly outlierRejectM: number
  }
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  missionDefaults: {
    autoRefreshEnabled: true,
    autoRefreshIntervalSeconds: 30,
    autoSaveEnabled: true,
    autoSaveIntervalSeconds: 30,
    coordinatorRoster: [],
    adminRoster: [],
    stationaryAttentionHeartbeatMinutes: 20,
    stationaryAttentionMovementFloorM: 15,
    stationaryAttentionAccuracyFactor: 2,
    stationaryAttentionOutlierRejectM: 500,
    defaultParticipantGroup: null,
  },
  dataSource: {
    providerType: 'none',
    baseUrl: '',
    authMode: 'basic',
    email: '',
    autoConnect: true,
    trackingCacheEnabled: true,
    replayEnabled: false,
    replayStart: '',
    replayDurationHours: 4,
    secretPresent: false,
  },
  officialMaps: {
    sourceType: 'none',
    sourcePath: '',
    status: 'not_configured',
    username: '',
    availableSources: [],
    serviceCount: 0,
    message: 'Official maps are not configured.',
    packages: [],
  },
  weather: {
    links: [],
  },
  advanced: {
    repairLayerStructureAvailable: false,
  },
}

export function createSettingsDraft(settings: AppSettings): AppSettingsDraft {
  const officialMaps = {
    ...DEFAULT_APP_SETTINGS.officialMaps,
    ...settings.officialMaps,
    availableSources: [...(settings.officialMaps?.availableSources ?? [])],
    packages: [...(settings.officialMaps?.packages ?? [])],
  }

  return {
    missionDefaults: {
      ...DEFAULT_APP_SETTINGS.missionDefaults,
      ...settings.missionDefaults,
      coordinatorRoster: [...settings.missionDefaults.coordinatorRoster],
      adminRoster: [...settings.missionDefaults.adminRoster],
    },
    dataSource: {
      ...settings.dataSource,
      secretInput: '',
      clearSecret: false,
    },
    officialMaps: {
      ...officialMaps,
    },
    weather: {
      links: [...settings.weather.links],
    },
  }
}
