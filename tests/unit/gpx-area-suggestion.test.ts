import { describe, expect, it } from 'vitest'
import { suggestedAreaFolder } from '../../src/features/gpx/gpx-area-folders'

describe('GPX area folder suggestion [DON-536]', () => {
  it.each([
    ['descriptive folder', '/tracks/SA1-eoc.gpx', ['SA1-Reeks', 'SA2-Lake'], 'SA1-Reeks'],
    ['plain folder', '/tracks/SA1-eoc.gpx', ['SA1', 'SA10'], 'SA1'],
    ['bare file name', '/tracks/SA1.gpx', ['SA1 Reeks'], 'SA1 Reeks'],
    ['either case, real spelling kept', '/tracks/sa1_eoc.GPX', ['Sa1.reeks Árd'], 'Sa1.reeks Árd'],
    ['file in an unrelated folder', '/tracks/SA2-Lake/SA1-eoc.gpx', ['SA1-Reeks', 'SA2-Lake'], 'SA1-Reeks'],
    ['matching name above the watched root', '/SA1/tracks/SA1-eoc.gpx', ['SA1-Reeks'], 'SA1-Reeks', '/SA1/tracks'],
    ['matching name above a watched root with a trailing separator', '/SA1/tracks/SA1-eoc.gpx', ['SA1-Reeks'], 'SA1-Reeks', '/SA1/tracks/'],
    ['matching name above a Windows root', 'C:\\SA1\\tracks\\SA1-eoc.gpx', ['SA1-Reeks'], 'SA1-Reeks', 'C:\\SA1\\tracks\\'],
    ['watched root for another area', '/SA10/SA1-eoc.gpx', ['SA1-Reeks'], 'SA1-Reeks', '/SA10'],
    ['Windows path', 'C:\\tracks\\SA1-eoc.gpx', ['SA1-Reeks'], 'SA1-Reeks', 'C:\\tracks'],
  ])('suggests the only match: %s', (_, source, folders, expected, root = '/tracks') => {
    expect(suggestedAreaFolder(source, root, folders)).toBe(expected)
  })

  it.each([
    ['SA10 and SA1X are other areas', '/tracks/SA1-eoc.gpx', ['SA10', 'SA10-Reeks', 'SA1X', 'SA1X-Reeks', 'SA01']],
    ['a longer file number', '/tracks/SA10-eoc.gpx', ['SA1', 'SA1-Reeks']],
    ['an undelimited file name', '/tracks/SA1X-eoc.gpx', ['SA1', 'SA1-Reeks', 'SA1X']],
    ['a token that does not lead', '/tracks/eoc-SA1.gpx', ['SA1']],
    ['a folder token that does not lead', '/tracks/SA1-eoc.gpx', ['Reeks-SA1', 'XSA1']],
    ['a lookalike letter', '/tracks/\u017FA1-eoc.gpx', ['SA1']],
    ['plain and descriptive matches', '/tracks/SA1-eoc.gpx', ['SA1', 'SA1-Reeks']],
    ['two descriptive matches', '/tracks/SA1-eoc.gpx', ['SA1-Reeks', 'SA1-Lake']],
    ['matches differing only by case', '/tracks/SA1-eoc.gpx', ['SA1', 'sa1']],
    ['already in the descriptive match', '/tracks/SA1-Reeks/SA1-eoc.gpx', ['SA1-Reeks']],
    ['already in one of two matches', '/tracks/SA1-Reeks/SA1-eoc.gpx', ['SA1', 'SA1-Reeks']],
    ['nested inside a match', '/tracks/SA1-Reeks/Day 2/SA1-eoc.gpx', ['SA1-Reeks']],
    ['in a match missing from the list', '/tracks/SA1-Reeks/SA1-eoc.gpx', ['SA1']],
    ['no folders', '/tracks/SA1-eoc.gpx', []],
  ])('makes no suggestion: %s', (_, source, folders) => {
    expect(suggestedAreaFolder(source, '/tracks', folders)).toBeUndefined()
  })

  it.each([
    ['plain', '/SA1', '/SA1/SA1-eoc.gpx'],
    ['descriptive, other case', '/tracks/sa1-Lake', '/tracks/sa1-Lake/SA1-eoc.gpx'],
    ['trailing separator', '/tracks/SA1/', '/tracks/SA1/SA1-eoc.gpx'],
    ['Windows', 'C:\\tracks\\SA1', 'C:\\tracks\\SA1\\SA1-eoc.gpx'],
    ['Windows trailing separator', 'C:\\SA1\\', 'C:\\SA1\\SA1-eoc.gpx'],
    ['file in an unrelated subfolder', '/tracks/SA1', '/tracks/SA1/Day 2/SA1-eoc.gpx'],
  ])('makes no suggestion when the watched root already matches: %s', (_, root, source) => {
    expect(suggestedAreaFolder(source, root, ['SA1-Reeks'])).toBeUndefined()
  })
})
