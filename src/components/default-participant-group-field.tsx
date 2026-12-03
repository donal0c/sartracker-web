import type { DefaultParticipantGroup } from '../features/settings/settings-types'
import { isSameTrackingConnection, type TrackingConnectionKey } from '../features/settings/tracking-connection-key'
import type { NormalizedTraccarGroup } from '../features/tracking/tracking-types'

type DefaultParticipantGroupFieldProps = {
  readonly value: DefaultParticipantGroup | null
  readonly groups: readonly NormalizedTraccarGroup[]
  /** Why the listed groups may be incomplete, or null when nothing suggests a gap [DON-402]. */
  readonly gap: string | null
  /** True while the group list is being re-read from the server [DON-402]. */
  readonly refreshing?: boolean
  /** Why the last re-read failed; the list shown is then the previous one [DON-402]. */
  readonly refreshError?: string | null
  /**
   * The server and account the listed groups come from. A choice is saved
   * with it, and a saved default from another connection is shown as needing
   * to be chosen again [DON-402].
   */
  readonly currentConnection?: TrackingConnectionKey
  readonly onChange: (value: DefaultParticipantGroup | null) => void
}

/**
 * Chooses the team's own Traccar group, pre-ticked at Start and still
 * untickable there [DON-296]. A saved group the server no longer lists stays
 * visible so the choice is never silently dropped. Every group the tracking
 * account lists is offered; when the list is known to be short the field says
 * so instead of presenting it as complete [DON-402].
 */
export function DefaultParticipantGroupField({ value, groups, gap, refreshing = false, refreshError = null, currentConnection, onChange }: DefaultParticipantGroupFieldProps) {
  // A default chosen on another server or account is not one of these groups,
  // even when an ID matches; it is never shown as selected here [DON-402].
  // A token login never auto-ticks the team default (Donal, 2 Dec).
  const tokenLogin = currentConnection?.authMode === 'bearer'
  const chosenElsewhere = !tokenLogin && value !== null && currentConnection !== undefined &&
    (value.connection === undefined || !isSameTrackingConnection(value.connection, currentConnection))
  const shown = chosenElsewhere || tokenLogin ? null : value
  const savedMissing = shown !== null && !groups.some((group) => group.group_id === shown.groupId)
  return (
    <label className="block space-y-2">
      <span className="sar-section-label">Team default group</span>
      <select
        className="sar-input w-full px-3 py-2 text-sm"
        data-testid="settings-default-participant-group"
        disabled={tokenLogin}
        onChange={(event) => {
          const chosen = groups.find((group) => group.group_id === event.target.value)
          if (chosen !== undefined) {
            onChange({
              groupId: chosen.group_id,
              name: chosen.name,
              ...(currentConnection === undefined ? {} : { connection: currentConnection }),
            })
          }
          else if (event.target.value === '') onChange(null)
        }}
        value={shown?.groupId ?? ''}
      >
        <option value="">None (nothing pre-ticked)</option>
        {groups.map((group) => <option key={group.group_id} value={group.group_id}>{group.name}</option>)}
        {savedMissing ? <option value={shown.groupId}>{`${shown.name} (not on the tracking server now)`}</option> : null}
      </select>
      {/* With a token login the notice below is the only instruction [DON-402]. */}
      {tokenLogin ? null : (
        <span className="block text-xs text-stone-400">
          {groups.length === 0
            ? 'Connect to Traccar to list its groups, then choose your team here.'
            : 'This group is ticked at Start for every new mission. The coordinator can untick it.'}
        </span>
      )}
      {tokenLogin ? (
        <span
          className="sar-inline-alert block px-3 py-2 text-xs leading-relaxed"
          data-testid="settings-default-group-token-login"
        >
          The team default only applies to username logins. With a token login, tick your team&apos;s group at Start each time.
        </span>
      ) : null}
      {chosenElsewhere ? (
        <span
          className="sar-inline-alert block px-3 py-2 text-xs leading-relaxed"
          data-testid="settings-default-group-other-connection"
          role="alert"
        >
          {`'${value.name}' was chosen for a different tracking server or account, so it is not ticked at Start. Choose your team's group again from this list.`}
        </span>
      ) : null}
      {refreshing ? (
        <span className="block text-xs text-stone-400" data-testid="settings-default-group-refreshing">
          Checking the tracking server for groups…
        </span>
      ) : null}
      {refreshError === null ? null : (
        <span
          className="sar-inline-alert block px-3 py-2 text-xs leading-relaxed"
          data-testid="settings-default-group-refresh-error"
          role="alert"
        >
          {refreshError}
        </span>
      )}
      {gap === null ? null : (
        <span
          className="sar-inline-alert block px-3 py-2 text-xs leading-relaxed"
          data-testid="settings-default-group-list-gap"
          role="alert"
        >
          {gap}
        </span>
      )}
    </label>
  )
}
