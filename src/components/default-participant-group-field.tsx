import type { DefaultParticipantGroup } from '../features/settings/settings-types'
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
  readonly onChange: (value: DefaultParticipantGroup | null) => void
}

/**
 * Chooses the team's own Traccar group, pre-ticked at Start and still
 * untickable there [DON-296]. A saved group the server no longer lists stays
 * visible so the choice is never silently dropped. Every group the tracking
 * account lists is offered; when the list is known to be short the field says
 * so instead of presenting it as complete [DON-402].
 */
export function DefaultParticipantGroupField({ value, groups, gap, refreshing = false, refreshError = null, onChange }: DefaultParticipantGroupFieldProps) {
  const savedMissing = value !== null && !groups.some((group) => group.group_id === value.groupId)
  return (
    <label className="block space-y-2">
      <span className="sar-section-label">Team default group</span>
      <select
        className="sar-input w-full px-3 py-2 text-sm"
        data-testid="settings-default-participant-group"
        onChange={(event) => {
          const chosen = groups.find((group) => group.group_id === event.target.value)
          if (chosen !== undefined) onChange({ groupId: chosen.group_id, name: chosen.name })
          else if (event.target.value === '') onChange(null)
        }}
        value={value?.groupId ?? ''}
      >
        <option value="">None (nothing pre-ticked)</option>
        {groups.map((group) => <option key={group.group_id} value={group.group_id}>{group.name}</option>)}
        {savedMissing ? <option value={value.groupId}>{`${value.name} (not on the tracking server now)`}</option> : null}
      </select>
      <span className="block text-xs text-stone-400">
        {groups.length === 0
          ? 'Connect to Traccar to list its groups, then choose your team here.'
          : 'This group is ticked at Start for every new mission. The coordinator can untick it.'}
      </span>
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
