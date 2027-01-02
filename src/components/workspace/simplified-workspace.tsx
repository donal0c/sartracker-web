import { useEffect, useRef, type ReactNode } from 'react'

import { useFocusModeStore } from '../../features/focus-mode/focus-mode-store'
import type { PanelArrangement } from '../../features/workspace/panel-arrangement'
import { MODAL_BACKGROUND_ATTRIBUTE } from '../workspace-overlay'
import { MapWarningRowContext } from './map-warning-row'
import { useWorkspacePanels } from './use-workspace-panels'

/** CSS variable holding where the top bar and alarms end; docked overlays start there. */
export const WORKSPACE_HEADER_BOTTOM_VAR = '--sar-workspace-header-bottom'
/** Top of the side panel and map row; a docked panel sits in the row beside the map (DON-368). */
export const WORKSPACE_ROW_TOP_VAR = '--sar-workspace-row-top'
/** CSS variable holding the alarm's height over the map; map controls and cards start below it. */
export const WORKSPACE_ALARM_HEIGHT_VAR = '--ws-alarm-height'
/** CSS variable set only while the alarm shows: where it ends. Modal workspaces start there. */
export const WORKSPACE_ALARM_BOTTOM_VAR = '--sar-workspace-alarm-bottom'

/**
 * The desktop workspace approved by the team (DON-341): one shallow top bar, an
 * alarm across the top of the map when the map cannot be trusted, and one side
 * panel at a time beside the map. The alarm overlays the map rather than pushing
 * the workspace down, so the side panel never moves under the pointer. Every safety warning from the old mast and sidebar is kept,
 * moved into the top bar, the alarm or the Tracking panel.
 */
export function SimplifiedWorkspace(props: {
  readonly arrangement: PanelArrangement
  readonly decisionOpen: boolean
  readonly actionError: string | null
  readonly onActionErrorChange: (error: string | null) => void
  readonly onDecisionOpenChange: (open: boolean) => void
  readonly map: ReactNode
  readonly safetyBanner: ReactNode
  readonly weather: ReactNode
}) {
  const panels = useWorkspacePanels({
    arrangement: props.arrangement,
    weather: props.weather,
    decisionOpen: props.decisionOpen,
    actionError: props.actionError,
    onActionErrorChange: props.onActionErrorChange,
    onDecisionOpenChange: props.onDecisionOpenChange,
  })

  // Focus Mode belonged to the old screen; it must never stack on top of this one.
  useEffect(() => { useFocusModeStore.getState().setActive(false) }, [])

  // Docked workspaces (Review and replay) start below the top bar and the alarm, so
  // the Mission button, Resume and every warning stay visible and clickable (DON-176).
  // Map controls and the start card start below the alarm too, and modal workspaces
  // start below it while it shows.
  const headerRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const alarmRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const header = headerRef.current
    const row = rowRef.current
    const alarm = alarmRef.current
    if (header === null || row === null || alarm === null) return undefined
    const root = document.documentElement
    const publish = () => {
      const alarmBox = alarm.getBoundingClientRect()
      root.style.setProperty(WORKSPACE_HEADER_BOTTOM_VAR, `${Math.max(header.getBoundingClientRect().bottom, alarmBox.bottom)}px`)
      root.style.setProperty(WORKSPACE_ROW_TOP_VAR, `${row.getBoundingClientRect().top}px`)
      row.style.setProperty(WORKSPACE_ALARM_HEIGHT_VAR, `${alarmBox.height}px`)
      // All devices, Settings and Diagnostics must never hide a TRACKING LOST or PAUSED alarm.
      if (alarmBox.height > 0) root.style.setProperty(WORKSPACE_ALARM_BOTTOM_VAR, `${alarmBox.bottom}px`)
      else root.style.removeProperty(WORKSPACE_ALARM_BOTTOM_VAR)
    }
    publish()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
    observer?.observe(header)
    observer?.observe(alarm)
    window.addEventListener('resize', publish)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', publish)
      root.style.removeProperty(WORKSPACE_HEADER_BOTTOM_VAR)
      root.style.removeProperty(WORKSPACE_ROW_TOP_VAR)
      root.style.removeProperty(WORKSPACE_ALARM_BOTTOM_VAR)
    }
  }, [])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-panel-arrangement={props.arrangement} data-testid="simplified-workspace">
      {/* Everything except the alarm is inert while a modal workspace is open. */}
      <div {...{ [MODAL_BACKGROUND_ATTRIBUTE]: '' }} ref={headerRef}>
        {panels.top}
        {props.safetyBanner}
      </div>
      <div className="ws-row relative flex min-h-0 flex-1" ref={rowRef}>
        <div className="contents" {...{ [MODAL_BACKGROUND_ATTRIBUTE]: '' }}>{panels.side}</div>
        <section className={`ws-map-area relative flex-1 overflow-hidden ${panels.slotSide === 'left' ? 'order-2' : '-order-1'}`}>
          <div className="contents" {...{ [MODAL_BACKGROUND_ATTRIBUTE]: '' }}>
            <MapWarningRowContext.Provider value={panels.mapWarningRow}>{props.map}</MapWarningRowContext.Provider>
            {panels.overMap}
          </div>
          <div className="ws-alarm-slot" ref={alarmRef}>{panels.alarm}</div>
        </section>
      </div>
    </div>
  )
}
