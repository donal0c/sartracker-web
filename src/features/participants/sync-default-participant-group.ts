import type { AppSettings } from '../settings/settings-types'
import { isSameTrackingConnection, trackingConnectionKeyOf } from '../settings/tracking-connection-key'
import type { DefaultGroupOptions } from './start-participant-runtime'

const SETTINGS_UPDATED_EVENT = 'sartracker:settings-updated'

/**
 * Keeps the Start step's team default group in line with Settings: applied
 * at startup and again whenever Settings is saved. Unreadable settings
 * pre-tick nothing, so the coordinator chooses explicitly [DON-296].
 */
export function syncDefaultParticipantGroup(
  runtime: { readonly setDefaultGroup: (groupId: string | null, name?: string | null, options?: DefaultGroupOptions) => void },
  loadSettings: () => Promise<AppSettings>,
  events: EventTarget,
): () => void {
  let generation = 0
  const refresh = () => {
    const current = ++generation
    void loadSettings()
      .then((settings) => {
        const group = settings.missionDefaults.defaultParticipantGroup ?? null
        // A token login never auto-ticks the team default (Donal, 2 Dec) [DON-402].
        if (settings.dataSource.providerType === 'traccar_http' && settings.dataSource.authMode === 'bearer') {
          return { group, options: { tokenLogin: true } }
        }
        if (group === null) return null
        // Ticked only for the username login and server URL it was chosen on [DON-402].
        const sameConnection = group.connection !== undefined &&
          isSameTrackingConnection(group.connection, trackingConnectionKeyOf(settings.dataSource))
        return { group, options: { chosenOnOtherConnection: !sameConnection } }
      }, () => null)
      .then((resolved) => {
        if (current !== generation) return
        if (resolved === null) runtime.setDefaultGroup(null, null)
        else runtime.setDefaultGroup(resolved.group?.groupId ?? null, resolved.group?.name ?? null, resolved.options)
      })
  }
  refresh()
  events.addEventListener(SETTINGS_UPDATED_EVENT, refresh)
  return () => {
    generation += 1
    events.removeEventListener(SETTINGS_UPDATED_EVENT, refresh)
  }
}
