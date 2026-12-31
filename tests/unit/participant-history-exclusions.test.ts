import { describe, expect, it, vi } from 'vitest'

import {
  buildParticipantHistoryExclusionWarning,
  createParticipantHistoryExclusionReader,
  type ParticipantHistoryExclusions,
} from '../../src/features/participants/participant-history-exclusions'
import type { ParticipantHistoryExclusion } from '../../src/infrastructure/mission-store/tauri-mission-store'

const NOW = Date.parse('2026-08-23T12:00:00.000Z')

/** What the store reports for one device; overrides describe the case. */
function device(overrides: Partial<ParticipantHistoryExclusion> = {}): ParticipantHistoryExclusion {
  return {
    traccar_device_id: '1', device_name: 'Hill Team', rejected_count: 1, has_period_without_usable_fix: 0,
    window_from: '2026-08-23T08:00:00.000Z', window_to: '2026-08-23T10:00:00.000Z',
    ...overrides,
  }
}

function textOf(devices: ParticipantHistoryExclusions['devices'], missionId: string | null = 'mission-1') {
  return buildParticipantHistoryExclusionWarning({ missionId: 'mission-1', devices }, missionId, NOW, 'UTC')?.text ?? null
}

describe('participant history exclusions [audit B13]', () => {
  it('says nothing when nothing was left out or the store has not answered', () => {
    expect(textOf([])).toBeNull()
    expect(buildParticipantHistoryExclusionWarning(null, 'mission-1', NOW, 'UTC')).toBeNull()
  })

  it('names the participant, count and period, and says when there was no usable position', () => {
    expect(textOf([device()])).toContain('Hill Team: 1 row between 08:00–10:00.')
    expect(textOf([device({ rejected_count: 3, has_period_without_usable_fix: 1 })])).toContain(
      'Hill Team: 3 rows between 08:00–10:00, with no usable position for some or all of that time.')
    expect(textOf([device({ device_name: null })])).toContain('Device 1: 1 row')
  })

  it('names at most five participants and counts the rest', () => {
    const text = textOf([7, 6, 5, 4, 3, 2, 1].map((index) =>
      device({ traccar_device_id: String(index), device_name: `Team ${index}` })))
    expect(text).toMatch(/Team 5: 1 row between 08:00–10:00; and 2 more\./u)
    expect(text).not.toContain('Team 6')
  })

  it('never shows one mission\'s exclusions on another, or with no mission', () => {
    expect(textOf([device()], 'mission-2')).toBeNull()
    expect(textOf([device()], null)).toBeNull()
  })

  it('says the trails may be incomplete when the store cannot be read', () => {
    expect(textOf(null)).toContain('EARLIER POSITIONS CHECK FAILED')
  })
})

describe('sharing what was left out while a window is being saved [audit S1]', () => {
  it('withholds the earlier answer, even from a read already under way, and shares it again when the save fails', async () => {
    const shared: (ParticipantHistoryExclusions | null)[] = []
    const reader = createParticipantHistoryExclusionReader({
      read: () => async () => [device()],
      currentMissionId: () => 'mission-1',
      isActive: () => true,
      onChange: () => undefined,
      publish: (answer) => { shared.push(answer) },
      logger: { warn: vi.fn() },
    })
    await reader.refresh()
    const answer = { missionId: 'mission-1', devices: [device()] }
    expect(shared.at(-1)).toEqual(answer)

    await expect(reader.refreshAfter(async () => {
      expect(shared.at(-1)).toBeNull()
      await reader.refresh()
      expect(shared.at(-1)).toBeNull()
      expect(reader.warning(NOW)?.text).toContain('EARLIER POSITIONS LEFT OUT')
      throw new Error('disk full')
    })).rejects.toThrow('disk full')
    expect(shared.at(-1)).toEqual(answer)

    // A stopping runtime may still save a window it will not read back.
    reader.dispose()
    expect(shared.at(-1)).toBeNull()
  })
})
