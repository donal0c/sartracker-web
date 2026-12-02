import { buildDiagnosticsSnapshot } from './diagnostics-model'
import type { DiagnosticsRuntimeState } from './diagnostics-store'
import type { MissionRuntimeState } from '../mission/mission-store'
import type { MissionGovernanceRuntimeState } from '../mission/start-mission-governance-runtime'
import type { AppSettings, RuntimeBootstrapSettings } from '../settings/settings-types'
import type { TrackingConnectionStatus, TrackingSnapshot } from '../tracking/tracking-types'
import type { Mission, MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
import type { DesktopRuntimeKind } from '../../lib/desktop-runtime'
import type { SupportBundleExportOptions } from '../../types/electron-bridge'
import {
  filterDiagnosticEventsByTimeFrame,
  formatDiagnosticEvents,
  type DiagnosticEvent,
} from './diagnostic-event-log'
import {
  formatTrackingPollLedger,
  type TrackingPollLedgerEntry,
} from './tracking-poll-ledger'
import type { CoverageDiagnostics } from '../tracking/coverage-diagnostics'

type DependencySmoke = {
  readonly hasMapLibre: boolean
  readonly hasProj4: boolean
  readonly hasTurf: boolean
  readonly hasZustand: boolean
  readonly hasTerraDraw: boolean
}

type DiagnosticsMissionStoreBoundary = Pick<MissionStore, 'info' | 'listMissions'> &
  Partial<Pick<MissionStore, 'getIngestEvidenceHealth'>>
type DiagnosticsLayerCatalogBoundary = {
  readonly clearMetadata: (missionId: string) => Promise<void>
}

type StartDiagnosticsRuntimeDependencies = {
  readonly appVersion: string
  readonly getRuntimeKind: () => DesktopRuntimeKind
  readonly getUserAgent: () => string
  /** May load lazily: the dependency check is not first-paint code [DON-402]. */
  readonly getDependencySmoke: () => DependencySmoke | Promise<DependencySmoke>
  readonly loadSettings: () => Promise<AppSettings>
  readonly loadRuntimeBootstrapSettings: () => Promise<RuntimeBootstrapSettings>
  readonly missionStore: DiagnosticsMissionStoreBoundary
  readonly layerCatalogStore: DiagnosticsLayerCatalogBoundary
  readonly readMissionRuntime: () => MissionRuntimeState
  readonly readMissionGovernanceRuntime: () => Pick<
    MissionGovernanceRuntimeState,
    'governanceMission'
  >
  readonly readTrackingRuntime: () => {
    readonly status: TrackingConnectionStatus
    readonly snapshot: TrackingSnapshot
  }
  readonly readLayerCatalogRuntime: () => {
    readonly missionId: string | null
    readonly metadataEntryCount: number
    readonly loading: boolean
    readonly error: string | null
  }
  readonly readDiagnosticEvents?: () => readonly DiagnosticEvent[]
  readonly readTrackingPollLedger?: () => readonly TrackingPollLedgerEntry[]
  readonly readMissionModelEnabled?: () => boolean
  readonly readCoverageDiagnostics?: () => CoverageDiagnostics | null
  readonly exportReport: (fileName: string, contents: string) => Promise<string>
  /**
   * Exports a support bundle (environment + crash history + runtime log). Optional:
   * runtimes without crash/log history fall back to the plain diagnostics report.
   */
  readonly exportSupportBundle?: (
    fileName: string,
    contents: string,
    options?: SupportBundleExportOptions,
  ) => Promise<string>
  readonly exportTimeFramedSupportBundle?: (
    fileName: string,
    contents: string,
    options: SupportBundleExportOptions,
  ) => Promise<string>
  readonly refreshLayerCatalogIfActive: (missionId: string) => Promise<void>
  readonly applyRuntime: (runtime: DiagnosticsRuntimeState) => void
  readonly now?: () => Date
}

const INCIDENT_WINDOW_MINUTES = 30

const EMPTY_RUNTIME: DiagnosticsRuntimeState = {
  snapshot: null,
  selectedMissionId: null,
  loading: false,
  repairing: false,
  exporting: false,
  error: null,
  feedback: null,
  exportPath: null,
}

/**
 * Loads and manages the diagnostics workspace state using cached runtime snapshots.
 */
export async function startDiagnosticsRuntime(
  dependencies: StartDiagnosticsRuntimeDependencies,
) {
  let state: DiagnosticsRuntimeState = EMPTY_RUNTIME
  let refreshToken = 0

  publishRuntime()

  return {
    load: async (preferredMissionId?: string | null) => {
      await refreshSnapshot(preferredMissionId ?? state.selectedMissionId)
    },
    selectMission: async (missionId: string) => {
      await refreshSnapshot(missionId)
    },
    repairLayerCatalog: async () => {
      const targetMissionId = state.snapshot?.repair.targetMissionId ?? null
      if (targetMissionId === null) {
        throw new Error('No mission is available for layer repair.')
      }

      state = {
        ...state,
        repairing: true,
        error: null,
        feedback: null,
      }
      publishRuntime()

      try {
        await dependencies.layerCatalogStore.clearMetadata(targetMissionId)
        await dependencies.refreshLayerCatalogIfActive(targetMissionId)
        await refreshSnapshot(targetMissionId, {
          feedback: 'Layer catalog metadata reset. The catalog has been rebuilt from canonical mission data.',
        })
      } catch (error) {
        state = {
          ...state,
          repairing: false,
          error: toErrorMessage(error, 'Layer repair failed.'),
        }
        publishRuntime()
        throw error
      }
    },
    exportSupportReport: async () => {
      const snapshot = state.snapshot
      if (snapshot === null) {
        return null
      }

      state = {
        ...state,
        exporting: true,
        error: null,
        feedback: null,
      }
      publishRuntime()

      try {
        const exportPath = await dependencies.exportReport(
          snapshot.reportFileName,
          snapshot.supportReport,
        )
        state = {
          ...state,
          exporting: false,
          exportPath,
          feedback: `Exported diagnostics report to ${exportPath}`,
        }
        publishRuntime()
        return exportPath
      } catch (error) {
        state = {
          ...state,
          exporting: false,
          error: toErrorMessage(error, 'Diagnostics report export failed.'),
        }
        publishRuntime()
        throw error
      }
    },
    exportSupportBundle: async () => {
      const snapshot = state.snapshot
      if (snapshot === null) {
        return null
      }

      state = {
        ...state,
        exporting: true,
        error: null,
        feedback: null,
      }
      publishRuntime()

      try {
        const exportBundle = dependencies.exportSupportBundle ?? dependencies.exportReport
        const fileName = snapshot.reportFileName.replace(
          /^diagnostics-report-/,
          'support-bundle-',
        )
        const exportPath = await exportBundle(fileName, snapshot.supportReport)
        state = {
          ...state,
          exporting: false,
          exportPath,
          feedback: `Exported support bundle to ${exportPath}`,
        }
        publishRuntime()
        return exportPath
      } catch (error) {
        state = {
          ...state,
          exporting: false,
          error: toErrorMessage(error, 'Support bundle export failed.'),
        }
        publishRuntime()
        throw error
      }
    },
    exportTimeFramedSupportBundle: async (incidentAt: string) => {
      const snapshot = state.snapshot
      if (snapshot === null) {
        return null
      }

      const incident = normalizeIncidentTime(incidentAt)
      state = {
        ...state,
        exporting: true,
        error: null,
        feedback: null,
      }
      publishRuntime()

      try {
        const exportBundle = dependencies.exportTimeFramedSupportBundle ?? dependencies.exportSupportBundle ?? dependencies.exportReport
        const fileName = `support-bundle-incident-${safeTimestamp(incident)}.txt`
        const diagnosticEvents = dependencies.readDiagnosticEvents?.() ?? []
        const trackingPollLedger = dependencies.readTrackingPollLedger?.() ?? []
        const contents = buildTimeFramedSupportReport(
          snapshot.supportReport,
          incident,
          diagnosticEvents,
          trackingPollLedger,
        )
        const exportPath = await exportBundle(fileName, contents, {
          timeFrame: {
            incidentAt: incident,
            beforeMinutes: INCIDENT_WINDOW_MINUTES,
            afterMinutes: INCIDENT_WINDOW_MINUTES,
          },
        })
        state = {
          ...state,
          exporting: false,
          exportPath,
          feedback: `Exported time-framed support bundle to ${exportPath}`,
        }
        publishRuntime()
        return exportPath
      } catch (error) {
        state = {
          ...state,
          exporting: false,
          error: toErrorMessage(error, 'Time-framed support bundle export failed.'),
        }
        publishRuntime()
        throw error
      }
    },
    clearFeedback: () => {
      state = {
        ...state,
        feedback: null,
        error: null,
      }
      publishRuntime()
    },
  }

  async function refreshSnapshot(
    preferredMissionId: string | null,
    overrides?: {
      readonly feedback?: string
    },
  ): Promise<void> {
    const token = ++refreshToken
    state = {
      ...state,
      loading: true,
      repairing: false,
      error: null,
      ...(overrides?.feedback === undefined ? {} : { feedback: overrides.feedback }),
    }
    publishRuntime()

    try {
      const [settings, runtimeBootstrap, baseMissionStoreInfo, missions] = await Promise.all([
        dependencies.loadSettings(),
        dependencies.loadRuntimeBootstrapSettings(),
        dependencies.missionStore.info(),
        dependencies.missionStore.listMissions(),
      ])
      const missionRuntime = dependencies.readMissionRuntime()
      const governanceRuntime = dependencies.readMissionGovernanceRuntime()
      const trackingRuntime = dependencies.readTrackingRuntime()
      const layerCatalogRuntime = dependencies.readLayerCatalogRuntime()
      const selectedMissionId = resolveSelectedMissionId(missions, preferredMissionId)
      const ingestEvidenceHealth = selectedMissionId === null
        ? undefined
        : await dependencies.missionStore.getIngestEvidenceHealth?.(selectedMissionId)
      const missionStoreInfo = {
        ...baseMissionStoreInfo,
        ...(ingestEvidenceHealth === undefined
          ? {}
          : { ingest_evidence_health: ingestEvidenceHealth }),
      }
      const dependencySmoke = await dependencies.getDependencySmoke()
      const snapshot = buildDiagnosticsSnapshot({
        generatedAt: now(dependencies).toISOString(),
        appVersion: dependencies.appVersion,
        runtimeKind: dependencies.getRuntimeKind(),
        userAgent: dependencies.getUserAgent(),
        dependencySmoke,
        settings,
        runtimeBootstrap,
        missionStoreInfo,
        missions,
        missionRuntime,
        governanceRuntime,
        trackingStatus: trackingRuntime.status,
        trackingSnapshot: trackingRuntime.snapshot,
        diagnosticEvents: dependencies.readDiagnosticEvents?.() ?? [],
        trackingPollLedger: dependencies.readTrackingPollLedger?.() ?? [],
        layerCatalogState: layerCatalogRuntime,
        selectedMissionId,
        missionModelEnabled: dependencies.readMissionModelEnabled?.() ?? false,
        coverageDiagnostics: dependencies.readCoverageDiagnostics?.() ?? null,
      })

      if (token !== refreshToken) {
        return
      }

      state = {
        ...state,
        snapshot,
        selectedMissionId,
        loading: false,
        repairing: false,
        error: null,
        ...(overrides?.feedback === undefined ? {} : { feedback: overrides.feedback }),
      }
      publishRuntime()
    } catch (error) {
      if (token !== refreshToken) {
        return
      }

      state = {
        ...state,
        loading: false,
        repairing: false,
        error: toErrorMessage(error, 'Diagnostics could not load.'),
      }
      publishRuntime()
    }
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(state)
  }
}

function resolveSelectedMissionId(
  missions: readonly Mission[],
  preferredMissionId: string | null,
): string | null {
  if (preferredMissionId !== null && missions.some((mission) => mission.id === preferredMissionId)) {
    return preferredMissionId
  }

  return missions[0]?.id ?? null
}

function now(
  dependencies: Pick<StartDiagnosticsRuntimeDependencies, 'now'>,
): Date {
  return dependencies.now?.() ?? new Date()
}

function toErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function normalizeIncidentTime(input: string): string {
  const timestamp = Date.parse(input)
  if (!Number.isFinite(timestamp)) {
    throw new Error('Enter a valid incident time before exporting a time-framed support bundle.')
  }
  return new Date(timestamp).toISOString()
}

function buildTimeFramedSupportReport(
  supportReport: string,
  incidentAt: string,
  diagnosticEvents: readonly DiagnosticEvent[] = [],
  trackingPollLedger: readonly TrackingPollLedgerEntry[] = [],
): string {
  const incidentTimestamp = Date.parse(incidentAt)
  const startAt = new Date(incidentTimestamp - INCIDENT_WINDOW_MINUTES * 60_000).toISOString()
  const endAt = new Date(incidentTimestamp + INCIDENT_WINDOW_MINUTES * 60_000).toISOString()
  return [
    '[incident-window]',
    `incident time: ${incidentAt}`,
    `window start: ${startAt}`,
    `window end: ${endAt}`,
    `window before minutes: ${INCIDENT_WINDOW_MINUTES}`,
    `window after minutes: ${INCIDENT_WINDOW_MINUTES}`,
    '',
    formatDiagnosticEvents(filterDiagnosticEventsByTimeFrame(diagnosticEvents, {
      incidentAt,
      beforeMinutes: INCIDENT_WINDOW_MINUTES,
      afterMinutes: INCIDENT_WINDOW_MINUTES,
    })),
    '',
    formatTrackingPollLedger(trackingPollLedger, {
      incidentAt,
      beforeMinutes: INCIDENT_WINDOW_MINUTES,
      afterMinutes: INCIDENT_WINDOW_MINUTES,
    }),
    '',
    stripRuntimeDiagnosticSections(supportReport),
  ].join('\n')
}

function safeTimestamp(input: string): string {
  return input.replace(/[:.]/g, '-')
}

function stripRuntimeDiagnosticSections(input: string): string {
  return input
    .replace(/\n\[tracking-poll-ledger\]\n[\s\S]*?(?=\n\[diagnostic-breadcrumbs\])/u, '\n')
    .replace(/\n\[diagnostic-breadcrumbs\]\n[\s\S]*?(?=\n\[warnings\])/u, '\n')
}
