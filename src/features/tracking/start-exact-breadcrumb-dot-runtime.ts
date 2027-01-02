import { useMissionStore } from '../mission/mission-store'
import { useParticipantStore } from '../participants/participant-store'
import { assembleDotHistory, type DotHistory, type DotHistoryDelta, type DotHistoryRequest } from './exact-dot-history'
import {
  createExactBreadcrumbDotController,
  EXACT_BREADCRUMB_DOT_PAGE_LIMIT,
  type ExactBreadcrumbDotPage,
  type ExactBreadcrumbDotState,
} from './exact-breadcrumb-dot-controller'
import {
  applyExactBreadcrumbDotController,
  applyExactBreadcrumbDotState,
} from './exact-breadcrumb-dot-store'
import { useTrackingStyleStore } from './tracking-style-store'
import type { TrackingDataOrigin } from './tracking-types'

type StoredExactBreadcrumbDot = {
  readonly id: string
  readonly source_position_id: string | null
  readonly device_id: string
  readonly lat: number
  readonly lon: number
  readonly timestamp: string
  readonly data_origin: TrackingDataOrigin
}

type StoredExactBreadcrumbDotPage = Omit<ExactBreadcrumbDotPage, 'positions' | 'history'> & {
  readonly history?: DotHistoryDelta
  readonly positions: readonly StoredExactBreadcrumbDot[]
}

export type ExactBreadcrumbDotMissionStore = {
  readonly listExactBreadcrumbDotPage?: (
    input: {
      readonly missionId: string
      readonly activeDeviceIds: readonly string[]
      readonly limit: number
      readonly history?: DotHistoryRequest
      readonly cursor?: string | null
      readonly direction: 'earlier' | 'later' | 'latest'
    },
    requestId?: string,
  ) => Promise<StoredExactBreadcrumbDotPage>
  readonly cancelExactBreadcrumbDotQuery?: (requestId: string) => Promise<boolean>
}

let nextExactDotRuntime = 0
const exactDotRendererSessionId = createExactDotRendererSessionId()

/**
 * Starts the exact-dot read model and binds it to mission, style, and active
 * device context. Persistence remains the sole source of dot truth.
 */
export function startExactBreadcrumbDotRuntime(
  missionStore: ExactBreadcrumbDotMissionStore,
): () => void {
  const runtimeId = ++nextExactDotRuntime
  let requestSequence = 0
  let cached: DotHistory | undefined
  // DON-374: hide only closed participation windows on the live map.
  // The recorded evidence and page counts stay intact. A device covered
  // by another participant or group still belongs on the map.
  const publishVisible = (state: ExactBreadcrumbDotState) => {
    const participants = useParticipantStore.getState()
    if (state.status !== 'ready' || participants.activeMissionId !== state.missionId) {
      applyExactBreadcrumbDotState(state)
      return
    }
    const now = new Date().toISOString()
    const active = new Set(participants.scope.operationalDeviceIdsAt(now))
    const removedDeviceIds = participants.scope.historicalDeviceIdsThrough(now).filter((id) => !active.has(id))
    applyExactBreadcrumbDotState(removedDeviceIds.length ? { ...state, removedDeviceIds } : state)
  }
  const controller = createExactBreadcrumbDotController({
    limit: EXACT_BREADCRUMB_DOT_PAGE_LIMIT,
    queryPage: async (input) => {
      if (missionStore.listExactBreadcrumbDotPage === undefined) {
        throw new Error('Exact breadcrumb-dot storage query is unavailable.')
      }
      const requestId =
        `exact-dot-renderer-${exactDotRendererSessionId}-${runtimeId}-${++requestSequence}`
      const cancel = () => {
        void missionStore.cancelExactBreadcrumbDotQuery?.(requestId).catch(() => undefined)
      }
      // The worker has a 30s limit, but a queued or lost IPC request must
      // also leave loading. Ignore any reply after cancellation or timeout.
      let rejectRead!: (error: Error) => void
      const deadline = new Promise<never>((_, reject) => { rejectRead = reject })
      const abort = () => {
        cancel()
        rejectRead(createAbortError())
      }
      const timer = setTimeout(() => {
        cancel()
        rejectRead(new Error('Recorded dot query timed out.'))
      }, 35_000)
      input.signal.addEventListener('abort', abort, { once: true })
      const previous = cached
      try {
        let page: StoredExactBreadcrumbDotPage
        try {
          page = await Promise.race([deadline, missionStore.listExactBreadcrumbDotPage(
            {
              missionId: input.missionId,
              activeDeviceIds: input.activeDeviceIds,
              limit: input.limit,
              cursor: input.cursor,
              direction: input.direction,
              history: previous
                ? { before: previous.before, count: previous.beforeCount, ...previous.resume,
                  ...(previous.removalRevision ? { removalRevision: previous.removalRevision } : {}) } : {},
            },
            requestId,
          )])
        } catch (error) {
          if (input.signal.aborted) {
            throw createAbortError()
          }
          throw error
        }
        if (input.signal.aborted) {
          throw createAbortError()
        }
        if (page.history?.blocks.some(block => !block.times)) throw new Error('Recorded dot times unavailable.')
        cached = assembleDotHistory(previous, page.history, page.fromTimestamp, page.totalPositionCount - page.positions.length)
        return {
          ...page,
          history: cached,
          positions: page.positions.map((position) => ({
            id: position.source_position_id?.trim() || position.id,
            source_position_id: position.source_position_id?.trim() || null,
            device_id: position.device_id,
            lat: position.lat,
            lon: position.lon,
            altitude: null,
            speed: null,
            battery: null,
            accuracy: null,
            timestamp: position.timestamp,
            source: 'traccar',
            data_origin: position.data_origin,
            cache_age_seconds: null,
            device_cache_stale: false,
          })),
        }
      } finally {
        clearTimeout(timer)
        input.signal.removeEventListener('abort', abort)
      }
    },
    publish: (state) => {
      if (state.status !== 'ready') cached = undefined
      publishVisible(state)
    },
  })
  applyExactBreadcrumbDotController(controller)

  const updateContext = (): void => {
    const missionId = useMissionStore.getState().currentMission?.id ?? null
    controller.updateContext({
      missionId,
      trailMode: useTrackingStyleStore.getState().breadcrumbTrailMode,
      // Every mission participant; the retired Devices "Add" narrowing is gone [DON-295].
      activeDeviceIds: [],
    })
  }
  const unsubscribeMission = useMissionStore.subscribe(updateContext)
  const unsubscribeStyle = useTrackingStyleStore.subscribe(updateContext)
  const unsubscribeParticipants = useParticipantStore.subscribe((next, old) => {
    if (next.scope !== old.scope || next.activeMissionId !== old.activeMissionId) {
      publishVisible(controller.getState())
    }
  })
  updateContext()

  return () => {
    unsubscribeMission()
    unsubscribeStyle()
    unsubscribeParticipants()
    controller.stop()
    applyExactBreadcrumbDotController(null)
  }
}

function createAbortError(): Error {
  const error = new Error('Exact breadcrumb-dot query was cancelled.')
  error.name = 'AbortError'
  return error
}

/** Creates a renderer-session nonce so a reloaded renderer cannot collide with stale requests. */
function createExactDotRendererSessionId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
