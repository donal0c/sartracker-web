import { describe, expect, it } from 'vitest'

import {
  addParticipantHistoryExclusions,
  buildParticipantHistoryExclusionWarning,
  type ParticipantHistoryExclusions,
} from '../../src/features/participants/participant-history-exclusions'

const NOW = Date.parse('2026-08-23T12:00:00.000Z')

/** One settled window with the given unusable row identities. */
function window(fromHour: string, toHour: string, keys: readonly string[], usableCount = 1) {
  return {
    from: `2026-08-23T${fromHour}:00.000Z`,
    to: `2026-08-23T${toHour}:00.000Z`,
    usableCount,
    rejected: keys.map((anomalyKey, rowIndex) => ({
      deviceId: '1', reason: 'invalid_validity' as const, rowIndex, anomalyKey,
    })),
  }
}

function textOf(exclusions: ParticipantHistoryExclusions | null, missionId = 'mission-1') {
  return buildParticipantHistoryExclusionWarning(exclusions, missionId, NOW, 'UTC')?.text ?? null
}

describe('participant history exclusions [audit B13]', () => {
  const hill = { id: '1', name: 'Hill Team' }

  it('says nothing for a clean window, and keeps an earlier exclusion through one', () => {
    expect(addParticipantHistoryExclusions(null, 'mission-1', hill, window('08:00', '10:00', []))).toBeNull()
    const noted = addParticipantHistoryExclusions(null, 'mission-1', hill, window('08:00', '10:00', ['a']))
    expect(addParticipantHistoryExclusions(noted, 'mission-1', hill, window('10:00', '11:00', []))).toBe(noted)
    expect(textOf(noted)).toContain('Hill Team: 1 row between 08:00–10:00.')
    expect(textOf(noted)).not.toContain('no usable position')
  })

  it('joins a participant\'s windows and counts a row on the shared edge once', () => {
    let noted = addParticipantHistoryExclusions(null, 'mission-1', hill, window('08:00', '10:00', ['a', 'edge'], 0))
    noted = addParticipantHistoryExclusions(noted, 'mission-1', hill, window('10:00', '11:00', ['edge', 'b']))
    expect(textOf(noted)).toContain(
      'Hill Team: 3 rows between 08:00–11:00, with no usable position for some or all of that time.')
  })

  it('names at most five participants and counts the rest', () => {
    let noted: ParticipantHistoryExclusions | null = null
    for (let index = 1; index <= 7; index += 1) {
      noted = addParticipantHistoryExclusions(
        noted, 'mission-1', { id: String(index), name: `Team ${index}` }, window('08:00', '10:00', [`k${index}`]))
    }
    expect(textOf(noted)).toMatch(/Team 5: 1 row between 08:00–10:00; and 2 more\./u)
    expect(textOf(noted)).not.toContain('Team 6')
  })

  it('never shows one mission\'s exclusions on another', () => {
    const first = addParticipantHistoryExclusions(null, 'mission-1', hill, window('08:00', '10:00', ['a']))
    expect(textOf(first, 'mission-2')).toBeNull()
    const second = addParticipantHistoryExclusions(first, 'mission-2', hill, window('09:00', '10:00', ['z']))
    expect(textOf(second, 'mission-2')).toContain('Hill Team: 1 row between 09:00–10:00')
  })
})
