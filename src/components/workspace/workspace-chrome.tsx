import { lazy, useEffect, useRef, useState, type ReactNode } from 'react'

import { useDiagnosticsWorkspaceStore } from '../../features/diagnostics/diagnostics-workspace-store'
import { useLastConfirmedAt, type TrackingCondition, type TrackingHeadline } from '../../features/workspace/tracking-headline'
import { useMissionReviewWorkspaceStore } from '../../features/mission-review/mission-review-workspace-store'
import { useMissionStore } from '../../features/mission/mission-store'
import { isMissionModelEnabled } from '../../features/runtime/mission-model-flag'
import { formatMissionDuration } from '../../features/mission/mission-timers'
import { useMissionTimer } from '../../features/mission/use-mission-timer'
import { useSettingsWorkspaceStore } from '../../features/settings/settings-workspace-store'
import { formatOperatorLocalTimestamp } from '../../features/tracking/operator-time'
import { APP_VERSION } from '../../lib/app-version'
import { getAppRuntimeController } from '../../features/runtime/app-runtime-controller'
import { ThemeToggle } from '../theme-toggle'
import { SimplifiedTrackingStatusPanel } from '../tracking-status-panel'
import { LazyScreenBoundary } from '../lazy-screen-boundary'
import { useTrackingStore } from '../../features/tracking/tracking-store'
import { TrackingProblemWords } from './tracking-problem-words'
import { CONNECT_WORD } from '../../features/workspace/tracking-problem-labels'

const TemporaryTrackingLogin = lazy(async () => ({
  default: (await import('./temporary-tracking-login')).TemporaryTrackingLogin,
}))

const LAST_RECEIVED = 'The last positions received. They may not be where people are now.'
/** SAR Tracker cannot change a saved start time, so this never sends anyone looking for a way to [audit B4a]. */
const CLOCK_ADVICE = "Check this laptop's date and time. If they are wrong, put them right. If they are right, keep tracking and write down important positions and times: this warning clears by itself when the clock passes the saved start times. Do not move the clock forward to clear it."
/** A new position timed before the start usually means a fast clock, but one sent just before the start can arrive late [audit S3]. */
const NOT_RECORDED_ADVICE = "Check this laptop's date and time against a phone. If they are wrong, put them right. Until this clears, write down important positions and times. If the laptop is right, the positions were taken before the start and arrived late: this clears once those radios report a position taken after the start. Do not move the clock forward to clear it."
const CLOCK_PROBLEM_ADVICE = { clock: CLOCK_ADVICE, notRecorded: NOT_RECORDED_ADVICE } as const
const TRACKING_ADVICE: Record<TrackingCondition, { readonly happened: string; readonly map: string; readonly todo: string }> = {
  ok: { happened: 'Positions are coming in normally.', map: 'The latest positions received.', todo: 'Nothing. Positions are coming in normally.' },
  waiting: { happened: 'Tracking is connected. Not everyone has a position yet.', map: 'Anyone without a position has no marker.', todo: 'Open People to see who has no position yet.' },
  attention: { happened: 'Tracking is running, with something to check.', map: 'The latest positions received.', todo: 'Check the people or items listed above. Tracking itself is still running.' },
  stopped: { happened: 'SAR Tracker was asked to close or reload, so it stopped tracking. New positions are not being received or recorded.', map: LAST_RECEIVED, todo: "Don't rely on the map. Changes made now may not be saved. Close SAR Tracker, then start it again to resume tracking. If it will not close, follow the message it shows." },
  lost: { happened: 'New positions have stopped arriving.', map: LAST_RECEIVED, todo: "Don't rely on the map until this clears. Check this computer's internet connection, then press Reconnect." },
  map: { happened: 'The map could not draw the latest positions. Positions are still arriving and are listed in People.', map: 'Positions from before the map stopped updating. They may not be where people are now.', todo: "Don't rely on positions drawn on the map until this clears. Use People for when each person was last heard. SAR Tracker redraws with each new position; if this does not clear, open More, then Diagnostics, and send the support bundle." },
  paused: { happened: 'The mission is paused, so positions are not updating.', map: LAST_RECEIVED, todo: 'Positions stopped because the mission is paused. Press Resume mission in the red bar to start them again.' },
  clock: { happened: "This laptop's clock is earlier than a start time saved in this mission, usually because the clock was ahead and has since been put right.", map: 'The latest positions received.', todo: CLOCK_ADVICE },
  notRecorded: { happened: 'Positions are arriving, but some are timed before the start saved in this mission, so they are not being recorded.', map: 'The latest positions received.', todo: NOT_RECORDED_ADVICE },
  record: { happened: 'Part of the mission record could not be saved.', map: 'Live positions. They are still updating.', todo: 'Keep this app open and carry on tracking. Do not finish the mission yet. Open More, then Diagnostics, and send the support bundle.' },
  recovery: { happened: 'A mission was interrupted and has not been resumed.', map: LAST_RECEIVED, todo: 'Choose Resume in the mission card if this is the same incident.' },
  credentials: { happened: 'Tracking cannot connect: the saved tracking password or token cannot be used on this computer.', map: 'No live positions yet.', todo: 'Open Settings, then Tracking sources. Enter the tracking password or token again, then press Save, Connect & Close. If the mission is paused, press Resume mission afterwards.' },
  settings: { happened: 'Tracking cannot connect: the saved settings file was damaged, so SAR Tracker set it aside and started with default settings.', map: 'No live positions yet.', todo: 'Open Settings, then Tracking sources. Enter the Traccar server, user and password again, check the rosters and maps, then press Save, Connect & Close. If the mission is paused, press Resume mission afterwards.' },
  notConnected: { happened: 'The mission is running, but tracking is not connected, so no new positions are arriving.', map: 'No live positions yet.', todo: "Don't rely on the map until this clears. Open Settings, then Tracking sources. Check the tracking server, user and password, and that Auto-refresh is on, then press Save, Connect & Close. If they are already right, press Reconnect." },
  reconnecting: { happened: 'Tracking is reconnecting, for example after new tracking settings were saved.', map: 'No live positions yet.', todo: 'Wait a few seconds. If it does not reconnect, follow what the red strip says.' },
  disconnected: { happened: 'Tracking is not connected.', map: 'No live positions yet.', todo: 'Check the tracking server in Settings, then press Reconnect.' },
}

/** Map and record advice while the feed is not online, so neither calls positions live [DON-375]. */
const FEED_NOT_LIVE_ADVICE = {
  map: { happened: 'The map could not draw the latest positions, and tracking is not live: new positions are not arriving yet.', map: TRACKING_ADVICE.map.map, todo: "Don't rely on positions drawn on the map or listed in People until this clears. If tracking is reconnecting, wait a few seconds. If this does not clear, open More, then Diagnostics, and send the support bundle." },
  record: { happened: 'Part of the mission record could not be saved, and tracking is not live: new positions are not arriving yet.', map: 'No live positions yet.', todo: 'Keep this app open. Do not finish the mission yet. If tracking is reconnecting, wait a few seconds. Open More, then Diagnostics, and send the support bundle.' },
} as const

/** The one line that says whether the map can be trusted; click for the detail. */
function TrackingHeadlineButton(props: { readonly headline: TrackingHeadline; readonly onOpen: () => void }) {
  const lastSuccessAt = useLastConfirmedAt()
  const { headline } = props
  return (
    <button
      aria-label={`${headline.text}. Open tracking details`}
      className={`ws-health ws-health-${headline.tone}`}
      data-condition={headline.condition}
      data-testid="ws-tracking-headline"
      onClick={props.onOpen}
      role="status"
      title={`${headline.text}. Open tracking details`}
      type="button"
    >
      <strong>
        <span aria-hidden="true" className="ws-health-icon">{headline.tone === 'ok' ? '●' : '⚠'}</span>
        <TrackingProblemWords leadInAlarm={headline.leadInAlarm === true} remedy={headline.remedy} words={headline.problems} />
        {headline.detail === '' ? null : <span className="ws-health-detail">{headline.detail}</span>}
      </strong>
      <span className="ws-health-time">Last update {lastSuccessAt === null ? 'none yet' : formatOperatorLocalTimestamp(lastSuccessAt).replace(/ GMT.*$/, '')}</span>
    </button>
  )
}

/**
 * Mission name and the active search clock (Sar_4); Since start is in the
 * Mission panel. A warning inside Mission is badged here until it clears.
 */
function MissionSummary(props: { readonly attention: boolean; readonly onOpen: () => void; readonly open: boolean }) {
  const mission = useMissionStore((state) => state.currentMission)
  const recoverableMission = useMissionStore((state) => state.recoverableMission)
  const phase = useMissionStore((state) => state.phase)
  const timer = useMissionTimer(mission)
  // An unfinished mission waiting to be resumed is named, not reported as "No mission running".
  const shownName = mission?.name ?? (phase === 'recovery' ? recoverableMission?.name : undefined) ?? 'No mission running'
  return (
    <>
      <button
        aria-expanded={props.open}
        className="ws-mission-button"
        data-testid="ws-mission-button"
        onClick={props.onOpen}
        title="Pause, finish, add people, review"
        type="button"
      >
        {/* The badge sits on the phase line so the top bar never grows a third line (DON-368). */}
        <span className={`ws-mission-phase ws-phase-${phase}`} data-testid="ws-mission-phase">
          {phase === 'idle' ? 'Start a mission ▾' : phase === 'active' ? 'Mission ▾ · Running' : phase === 'paused' ? 'Mission ▾ · PAUSED' : 'Mission ▾ · Needs resuming'}
          {props.attention ? <span className="ws-badge ws-mission-badge" data-testid="ws-mission-attention" role="status">⚠ Needs attention</span> : null}
        </span>
        <span className="ws-mission-name" data-testid="current-mission-name">{shownName}</span>
      </button>
      {mission === null ? null : (
        <div className="ws-clocks" data-testid="ws-clocks">
          <div><span>Search time</span><strong data-testid="ws-search-time">{formatMissionDuration(timer?.activeSeconds ?? 0)}</strong></div>
        </div>
      )}
    </>
  )
}

/** Weather, Diagnostics and display choices stay one click away but out of the way. */
function MoreMenu(props: { readonly weather: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const openDiagnostics = useDiagnosticsWorkspaceStore((state) => state.openWorkspace)
  const openReview = useMissionReviewWorkspaceStore((state) => state.openWorkspace)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  /**
   * Closes the menu and opens a workspace. The menu item is about to unmount, so
   * focus moves to More first; the workspace returns focus there when it closes.
   */
  const closeMenuTo = (openWorkspace: () => void) => {
    setOpen(false)
    moreButtonRef.current?.focus()
    openWorkspace()
  }

  // A press inside a child's portal (the weather menu renders on the body so the
  // top bar cannot clip it [DON-340]) is outside this element in the page but
  // inside it in React, whose events bubble through portals. Mark those presses
  // so the window listener, which runs after React's, does not close More and
  // unmount the weather link before its click lands.
  const pressedInside = useRef(false)

  useEffect(() => {
    if (!open) return
    // The press that opened More marked itself inside before this listener existed.
    pressedInside.current = false
    const close = (event: PointerEvent) => {
      const inside = pressedInside.current || (ref.current !== null && ref.current.contains(event.target as Node))
      pressedInside.current = false
      if (!inside) setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])

  return (
    <div className="relative" onPointerDown={() => { pressedInside.current = true }} ref={ref}>
      <button aria-expanded={open} className="ws-bar-button" data-testid="ws-more-button" onClick={() => setOpen(!open)} ref={moreButtonRef} type="button">More ▾</button>
      {open ? (
        <div className="ws-menu" data-testid="ws-more-menu">
          <button data-testid="ws-open-review" onClick={() => { closeMenuTo(openReview) }} type="button">Review and replay</button>
          <button data-testid="open-diagnostics-workspace" onClick={() => { closeMenuTo(openDiagnostics) }} type="button">Diagnostics</button>
          <a data-testid="open-help-manual" href="./manual/index.html" rel="noreferrer" target="_blank">Help</a>
          {props.weather}
          <div className="ws-menu-row"><ThemeToggle /></div>
          <p className="ws-menu-version">{APP_VERSION}</p>
        </div>
      ) : null}
    </div>
  )
}

/** A single shallow row: mission, trust in the map, panels, and little else. */
export function WorkspaceTopBar(props: {
  readonly headline: TrackingHeadline
  readonly missionAttention: boolean
  readonly missionOpen: boolean
  readonly onToggleMission: () => void
  readonly onOpenTracking: () => void
  readonly panelButtons: ReactNode
  readonly weather: ReactNode
}) {
  const openSettings = useSettingsWorkspaceStore((state) => state.openWorkspace)
  return (
    <header className="ws-top-bar" data-testid="ws-top-bar">
      <img alt="Mountain Rescue team logo" className="ws-logo" src="./brand/kmrt-logo-compact.png" />
      <h1 className="sr-only" data-testid="app-title">SAR Tracker</h1>
      <MissionSummary attention={props.missionAttention} onOpen={props.onToggleMission} open={props.missionOpen} />
      <TrackingHeadlineButton headline={props.headline} onOpen={props.onOpenTracking} />
      <div className="ws-bar-actions">
        {props.panelButtons}
        <button className="ws-bar-button" data-testid="open-settings-workspace" onClick={() => openSettings()} type="button">Settings</button>
        <MoreMenu weather={props.weather} />
      </div>
    </header>
  )
}

/** Flashing alarm across the top of the map when it cannot be trusted; it cannot be scrolled or closed away. */
export function TrackingAlarm(props: { readonly headline: TrackingHeadline; readonly onOpenTracking: () => void; readonly decisionOpen?: boolean }) {
  const pause = useMissionStore(s => s.currentMission?.pause_event_id)
  const choosing = useMissionStore(s => !!pause && s.newDayPause === pause)
  const phase = useMissionStore((state) => state.phase)
  const controller = useMissionStore((state) => state.controller)
  const [resumeError, setResumeError] = useState<string | null>(null)
  if (props.headline.tone !== 'alert') return null
  return (
    <div className="ws-alarm" data-testid="ws-alarm" role="alert">
      <strong>{props.headline.alarm ?? props.headline.text}</strong>
      {resumeError === null ? null : <span>{resumeError}</span>}
      {phase === 'paused' && props.headline.condition !== 'stopped' ? (
        <>
        <button
          data-testid="ws-alarm-resume"
          disabled={choosing}
          onClick={() => {
            setResumeError(null)
            controller?.resumeMission().catch((error: unknown) => {
              setResumeError(error instanceof Error ? error.message : 'Could not resume the mission. Try Mission, then Resume.')
            })
          }}
          type="button"
        >
          Resume mission
        </button>
        {pause && isMissionModelEnabled() && <button type="button" data-testid="ws-alarm-new-day"
          disabled={choosing || props.decisionOpen}
          onClick={() => useMissionStore.setState({ newDayPause: pause })}>Start new day…</button>}
        </>
      ) : (
        <button data-testid="ws-alarm-details" onClick={props.onOpenTracking} type="button">What to do</button>
      )}
    </div>
  )
}

/** Heading shared by every panel in the side slot, always with a plain way out. */
export function PanelHead(props: { readonly title: ReactNode; readonly onClose: () => void; readonly children?: ReactNode }) {
  return (
    <div className="ws-section-head">
      <h2>{props.title}</h2>
      <span className="flex items-center gap-1">
        {props.children}
        <button className="ws-close" data-testid="ws-panel-close" onClick={props.onClose} type="button">Close</button>
      </span>
    </div>
  )
}

/**
 * Says in plain words what happened, what the map is showing and what to do.
 * Each new focusToken above zero moves keyboard focus to the panel.
 */
export function TrackingDetails(props: { readonly headline: TrackingHeadline; readonly onClose: () => void; readonly focusToken?: number }) {
  const { headline } = props
  const sectionRef = useRef<HTMLElement>(null)
  const focusToken = props.focusToken ?? 0
  useEffect(() => {
    if (focusToken > 0) sectionRef.current?.focus()
  }, [focusToken])
  const lastSuccessAt = useLastConfirmedAt()
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectError, setReconnectError] = useState<string | null>(null)
  const [reconnects, setReconnects] = useState(0)
  // A map or record alarm while tracking is not online must not say positions are arriving [DON-375].
  const advice = headline.feedNotLive === true && (headline.condition === 'map' || headline.condition === 'record')
    ? FEED_NOT_LIVE_ADVICE[headline.condition]
    : TRACKING_ADVICE[headline.condition]
  // A paused mission whose tracking was never connected must also be told where to connect [DON-375].
  const connectToo = headline.condition === 'paused' && headline.remedy === CONNECT_WORD
  const primaryAdvice = connectToo
    ? 'The mission is paused and tracking is not connected. Open Settings, then Tracking sources. Check the tracking server, user and password, and that Auto-refresh is on, then press Save, Connect & Close. Then press Resume mission in the red bar.'
    : advice.todo
  const ownAdvice = headline.clockProblem !== undefined && headline.condition !== headline.clockProblem ? `${primaryAdvice} ${CLOCK_PROBLEM_ADVICE[headline.clockProblem]}` : primaryAdvice
  const todo = headline.trailAdvice === undefined ? ownAdvice
    : headline.condition === 'attention' && headline.issues.length === 1
      ? headline.trailAdvice : `${ownAdvice} ${headline.trailAdvice}`
  // Positions received before the password stopped working stay on the map;
  // they must not be described as if none had arrived (DON-353).
  // While the map cannot draw the latest update, it shows fixes from before that (DON-375).
  const mapShowing = headline.mapUpdateFailed === true ? TRACKING_ADVICE.map.map
    : headline.lastReceivedShown === true ? LAST_RECEIVED : advice.map
  const canReconnect = headline.condition === 'lost' || headline.condition === 'disconnected' || headline.condition === 'notConnected'
  // Settings opens at Tracking sources, where the password or token is entered.
  const openSettings = useSettingsWorkspaceStore((state) => state.openWorkspace)
  const searching = useMissionStore((state) => state.phase === 'active' || state.phase === 'paused')
  const loginFailed = useTrackingStore((state) => state.status.mode !== 'online' && state.status.warningCodes?.some(
    (code) => code === 'auth_failed' || code === 'tracking_credentials_unreadable') === true)
  // Reconnecting can end a temporary password without changing loginFailed, or any status at all if it fails.
  const connection = useTrackingStore((state) => [state.status.mode, ...(state.status.warningCodes ?? [])].join())

  return (
    <section className="ws-panel-section" data-testid="ws-tracking-panel" ref={sectionRef} tabIndex={-1}>
      <PanelHead onClose={props.onClose} title="Tracking" />
      <div className="ws-panel-scroll">
        <dl className="ws-plain-lines">
          <dt>What has happened</dt>
          <dd data-testid="ws-tracking-happened">{advice.happened}{headline.issues.length === 0 ? null : <ul>{headline.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}</dd>
          <dt>What the map is showing</dt>
          <dd data-testid="ws-tracking-map">{mapShowing} Last update: {lastSuccessAt === null ? 'none yet' : formatOperatorLocalTimestamp(lastSuccessAt)}.</dd>
          <dt>What to do</dt>
          <dd data-testid="ws-tracking-advice">{todo}</dd>
        </dl>
        {canReconnect ? <button
          className="sar-button my-2 w-full px-3 py-2 text-sm font-bold"
          data-testid="ws-reconnect"
          disabled={reconnecting}
          onClick={() => {
            const controller = getAppRuntimeController()
            if (controller === null) return
            setReconnecting(true)
            setReconnectError(null)
            controller.reloadSettings({ forceConnect: true })
              .catch((error: unknown) => setReconnectError(error instanceof Error ? error.message : 'Could not reconnect.'))
              .finally(() => {
                setReconnecting(false)
                setReconnects((count) => count + 1)
              })
          }}
          type="button"
        >
          {reconnecting ? 'Reconnecting…' : 'Reconnect'}
        </button> : null}
        {headline.condition === 'credentials' || headline.condition === 'settings' || headline.condition === 'notConnected' || connectToo ? <button
          className="sar-button my-2 w-full px-3 py-2 text-sm font-bold"
          data-testid="ws-open-tracking-settings"
          onClick={() => openSettings()}
          type="button"
        >
          Open Settings: Tracking sources
        </button> : null}
        {reconnectError === null ? null : <p className="sar-inline-alert p-2 text-sm" role="alert">{reconnectError}</p>}
        {window.sartrackerElectron?.temporaryTrackingLogin ? (
          <LazyScreenBoundary screen="Temporary tracking password">
            <TemporaryTrackingLogin loginFailed={loginFailed} revision={`${connection}:${reconnects}`} searching={searching} />
          </LazyScreenBoundary>
        ) : null}
        <SimplifiedTrackingStatusPanel />
      </div>
    </section>
  )
}
