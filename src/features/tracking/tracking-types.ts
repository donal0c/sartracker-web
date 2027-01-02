import type { TrackingWarningCode } from './tracking-warnings'

export type TrackingDeviceStatus ='online' | 'offline' | 'unknown'

export type TrackingDataOrigin = 'live' | 'cache'

export type TrackingTimestampSource = 'fix' | 'device' | 'server'

export type NormalizedTrackingDevice = {
  readonly device_id: string
  readonly name: string
  readonly status: TrackingDeviceStatus
  readonly last_seen: string | null
  /** Roster contact may be the rejected packet. Never use it to imply a new location. */
  readonly suspect_contact?: true
  readonly unique_id: string | null
  readonly category: string | null
  /** Current Traccar group membership observed with this roster snapshot. */
  readonly group_id?: string | null
}

export type NormalizedTraccarGroup = {
  readonly group_id: string
  readonly name: string
  readonly parent_group_id: string | null
}

export type NormalizedTrackingPosition = {
  readonly id: string
  readonly device_id: string
  readonly lat: number
  readonly lon: number
  readonly altitude: number | null
  /** Speed normalized from Traccar API knots into kilometres per hour. */
  readonly speed: number | null
  readonly battery: number | null
  readonly accuracy: number | null
  readonly timestamp: string
  /** The upstream clock that supplied {@link timestamp}; absent only on legacy cache rows. */
  readonly timestamp_source?: TrackingTimestampSource
  /** True when Traccar fixTime was unavailable and a non-authoritative live clock was used. */
  readonly fix_time_unverified?: boolean
  /**
   * Display health only, set by the clock check: the fix time is more than the
   * clock-skew tolerance ahead of this laptop's clock. Never stored [DON-349].
   */
  readonly fix_time_ahead_of_clock?: boolean
  /** This particular observation was already future-dated at receipt. */
  readonly fix_time_suspect?: true
  /** A saved local receipt can predate an already corrected current report. */
  readonly clock_conflict_received_at?: string
  readonly source: string | null
  readonly data_origin: TrackingDataOrigin
  readonly cache_age_seconds: number | null
  readonly device_cache_stale: boolean
  /** Older cache selectors could space displayed fixes further apart than recorded. */
  readonly trail_spacing_unverified?: true
  /** Display only. The thinned interval before this fix spans a suspected jump. */
  readonly trail_jump_before?: 'endpoint' | 'span'
}

export type BreadcrumbDeviceBudget = {
  readonly deviceId: string
  readonly retained: number
  readonly sourceRetained: number
  readonly total: number
  readonly firstTimestamp: string | null
  readonly lastTimestamp: string | null
  readonly truncated: boolean
  /** Conservative maximum route error introduced by display simplification. */
  readonly geometryErrorBoundMetres: number | null
  /** True when simplification stayed within the preferred 25 metre target. */
  readonly targetGeometryErrorSatisfied: boolean
}

export type BreadcrumbSnapshotMetadata = {
  readonly totalRetained: number
  readonly totalObserved: number
  readonly deviceBudgets: readonly BreadcrumbDeviceBudget[]
}

export type TrackingSnapshot = {
  /** Map projection only. Never apply to the location or alert inputs. */
  readonly trailDayFilter?: import('../outings/search-day-filter').DayFilter | null
  /** Map lines only. Never apply to the location or alert inputs. */
  readonly removedTrails?: import('../breadcrumb-removals/removed-trails').RemovedTrails | null
  /** Presentation only. Also covers successive live reports while history is unavailable. */
  readonly gpsJumpDeviceIds?: readonly string[]
  /** Map projection only. Never persist as position evidence. */
  readonly trailBoundaries?: import('../../../shared/trail-path.mjs').TrailBoundaries
  /** Withhold live lines until both mission lists are available. */
  readonly trailBoundariesPending?: boolean
  /** Presentation-only retained fixes not yet confirmed by the selected replacement transport. */
  readonly unconfirmedCurrentDeviceIds?: readonly string[]
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly positions: readonly NormalizedTrackingPosition[]
  readonly breadcrumbs: readonly NormalizedTrackingPosition[]
  readonly rawBreadcrumbsForPersistence?: readonly NormalizedTrackingPosition[] | undefined
  /** An active radio has suspect history but no current grid to carry its warning. */
  readonly historyClockWarning?: true
  readonly breadcrumbMetadata?: BreadcrumbSnapshotMetadata | undefined
}

export type TrackingConnectionStatus = {
  readonly mode: 'idle' | 'online' | 'offline'
  readonly consecutiveFailures: number
  readonly recovered: boolean
  readonly lastSuccessAt: string | null
  readonly warning: string | null
  /** Problem codes for `warning`, assigned where each warning is built; a warning without codes is reported as unclassified [DON-327]. */
  readonly warningCodes?: readonly TrackingWarningCode[]
  readonly savedHistoryTransfer?: {
    readonly missionId: string
    readonly state: 'loading' | 'complete' | 'failed'
    readonly receivedPositions: number
    readonly totalPositions: number
  }
}
