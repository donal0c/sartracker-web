import { it, expect } from 'vitest'
import { areaGroups, boundsForTracks } from '../../src/features/gpx/gpx-area-groups'

/** Synthetic aliases never imply a confirmed assignment. */
function row(...paths: string[]) {
  return { canonicalPath: paths[0]!, paths, missingPaths: [], retired: false, revision: 1, displayName: 'test', outingId: null }
}

it('keeps duplicates, missing and unallocated distinct across pages without name matching', () => {
  const many = Object.fromEntries(Array.from({ length: 1050 }, (_, i) => [String(i), row('/root/SA1/' + i)]))
  const groups = areaGroups({
    ...many, other: row('/root/SA10/a'), loose: row('/root/a'), duplicate: row('/root/SA1/b', '/root/SA10/b'),
    lost: { ...row('/root/SA1/c'), missingPaths: ['/root/SA1/c'] },
    moved: { ...row('/root/SA1/d', '/root/SA10/d'), missingPaths: ['/root/SA1/d'] },
    retired: { ...row('/root/SA1/e'), retired: true },
  }, ['/root'], '/root')
  expect(groups.get('/root/SA1')).toHaveLength(1051)
  expect(groups.get('/root/SA1')).toContain('lost')
  expect(groups.get('/root/SA10')).toEqual(['other', 'moved'])
  expect(groups.get('')).toEqual(['loose'])
  expect(groups.get('shared')).toEqual(['duplicate'])
})

it('keeps linked folder keys when the parent watch is replaced by direct child watches', () => {
  const records = { a: row('/mission/SA1/a'), b: row('/mission/SA10/b') }
  expect(areaGroups(records, ['/mission/SA1']).get('/mission/SA1')).toEqual(['a'])
  expect(areaGroups(records, ['/mission/SA1']).get('')).toEqual(['b'])
})

it('fits every visible segment and refuses invalid or partial bounds', () => {
  const track = { geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-8,51]],[[-7,53],[-8,51]]]}' }
  expect(boundsForTracks([track])).toEqual([[-9,51],[-7,53]])
  expect(() => boundsForTracks([track, { geometry_json: '{"coordinates":[[[200,52]]]}' }])).toThrow()
})
