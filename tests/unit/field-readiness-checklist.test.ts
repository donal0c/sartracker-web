import { describe, expect, it } from 'vitest'

import {
  buildFieldReadinessChecklist,
  describeFieldCoverage,
  type FieldReadinessInput,
} from '../../src/features/map/field-readiness-checklist'
import type { OfficialMapPackageSettings, OfficialMapSettings } from '../../src/features/settings/settings-types'

function createReadyPackage(overrides?: Partial<OfficialMapPackageSettings>): OfficialMapPackageSettings {
  return {
    id: 'official_discovery_topo-abc123',
    sourceType: 'mbtiles',
    mapId: 'official_discovery_topo',
    packagePath: '/private/path/to/package.mbtiles',
    status: 'ready',
    bounds: [-10.8, 51.2, -9.2, 52.5],
    minZoom: 7,
    maxZoom: 16,
    tileCount: 48200,
    tileFormat: 'png',
    sizeBytes: 524288000,
    createdAt: '2026-05-15T10:30:00.000Z',
    verifiedAt: '2026-06-01T14:00:00.000Z',
    message: 'Package verified and ready.',
    attestation: { version: 1, schemaVersion: 1, decoderPolicy: 'native-raster-256-or-512-opaque-v1', identity: 'synthetic', sha256: 'a'.repeat(64) },
    ...overrides,
  }
}

function createOfficialMaps(overrides?: Partial<OfficialMapSettings>): OfficialMapSettings {
  return {
    sourceType: 'mapgenie_file',
    sourcePath: '',
    status: 'configured',
    username: 'admin',
    availableSources: ['official_discovery_topo'],
    serviceCount: 1,
    message: '',
    packages: [createReadyPackage()],
    ...overrides,
  }
}

function createInput(overrides?: Partial<FieldReadinessInput>): FieldReadinessInput {
  return {
    activeMapId: 'official_discovery_topo',
    officialMaps: createOfficialMaps(),
    viewBounds: { west: -10.5, south: 51.5, east: -9.5, north: 52.0 },
    viewZoom: 12,
    qualification: {
      mapId: 'official_discovery_topo',
      bounds: { west: -10.5, south: 51.5, east: -9.5, north: 52.0 },
      zoom: 12,
      status: 'complete',
      totalTiles: 10,
      usableTiles: 10,
      checkedAt: '2026-06-01T14:00:00.000Z',
      packageIdentities: [{ id: 'official_discovery_topo-abc123', sha256: 'a'.repeat(64) }],
      message: 'Every required tile checked.',
    },
    ...overrides,
  }
}

describe('field readiness checklist', () => {
  it('reports the checked native tile level for an enlarged Discovery view', () => {
    const qualification = { ...createInput().qualification!, zoom: 18, sourceZoom: 16 }
    const result = buildFieldReadinessChecklist(createInput({ qualification, viewZoom: 18 }))
    expect(result.summaryDetail).toContain('tile z16')
    expect(result.summaryDetail).not.toContain('tile z18')
  })
  it('explains an unsupported tilted view without claiming the map is absent', () => {
    const input = { ...createInput({ viewBounds: null }),
      viewUnavailableReason: 'Return to a flat map view before checking offline coverage.' }
    const result = buildFieldReadinessChecklist(input)
    expect(result.verdict).toBe('not_ready')
    expect(result.items.find(item => item.id === 'view_covered')?.detail).toBe(input.viewUnavailableReason)
  })
  it('does not certify saved metadata without a fresh native current-view check', () => {
    const result = buildFieldReadinessChecklist(createInput({ qualification: undefined }))
    expect(result.verdict).toBe('not_ready')
    expect(result.summaryLabel).toBe('Current view not checked')
  })
  it.each([
    ['missing', 0, 'No offline detail verified', 'danger'],
    ['partial', 0, 'No offline detail verified', 'danger'],
    ['partial', 2, 'Partial or uncertain coverage', 'warning'],
    ['partial', 6, 'Partial or uncertain coverage', 'warning'],
    ['error', 0, 'Coverage check failed', 'danger'],
  ] as const)('explains %s at %i/6 without implying field readiness', (status, usableTiles, summaryLabel, tone) => {
    const qualification = { ...createInput().qualification!, status, usableTiles, totalTiles: 6,
      message: 'Keep an alternative map available.' }
    const result = buildFieldReadinessChecklist(createInput({ qualification }))
    expect(result).toMatchObject({verdict: 'not_ready', summaryLabel, tone})
    for (const change of [{viewZoom: 13}, {viewBounds: {...qualification.bounds, west: -10.6}},
      {officialMaps: createOfficialMaps({packages: [createReadyPackage({id: 'replacement'})]})}]) {
      expect(buildFieldReadinessChecklist(createInput({qualification, ...change})).summaryLabel).toBe('Current view not checked')
    }
  })
  it('rejects a check for another zoom or package revision', () => {
    expect(buildFieldReadinessChecklist(createInput({viewZoom: 13})).verdict).toBe('not_ready')
    expect(buildFieldReadinessChecklist(createInput({officialMaps: createOfficialMaps({packages: [
      createReadyPackage({attestation: {version: 1, schemaVersion: 1, decoderPolicy: 'native-raster-256-or-512-opaque-v1', identity: 'new', sha256: 'b'.repeat(64)}}),
    ]})})).verdict).toBe('not_ready')
  })
  describe('all checks pass', () => {
    it('returns field ready verdict when package is ready and view is covered', () => {
      const result = buildFieldReadinessChecklist(createInput())

      expect(result.verdict).toBe('ready')
      expect(result.tone).toBe('success')
      expect(result.summaryLabel).toBe('Field ready')
      expect(result.items).toHaveLength(4)
      expect(result.items.every((item) => item.passed)).toBe(true)
    })

    it('includes last verified timestamp from ready package', () => {
      const result = buildFieldReadinessChecklist(createInput())

      expect(result.lastVerifiedAt).toBe('2026-06-01T14:00:00.000Z')
    })
  })

  describe('package not ready', () => {
    it('returns not field ready when no packages are registered', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({ packages: [] }),
        }),
      )

      expect(result.verdict).toBe('not_ready')
      expect(result.tone).toBe('danger')
      expect(result.summaryLabel).toBe('Not field ready')
    })

    it('returns not field ready when package is missing', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            packages: [createReadyPackage({ status: 'missing' })],
          }),
        }),
      )

      expect(result.verdict).toBe('not_ready')
      expect(result.tone).toBe('danger')
      const packageItem = result.items.find((i) => i.id === 'package_ready')
      expect(packageItem?.passed).toBe(false)
      expect(packageItem?.detail).toContain('missing')
    })

    it('returns not field ready when package is invalid/unreadable', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            packages: [createReadyPackage({ status: 'invalid' })],
          }),
        }),
      )

      expect(result.verdict).toBe('not_ready')
      expect(result.tone).toBe('danger')
      const packageItem = result.items.find((i) => i.id === 'package_ready')
      expect(packageItem?.detail).toContain('unreadable')
    })

    it('returns not field ready when active map is a public fallback', () => {
      const result = buildFieldReadinessChecklist(
        createInput({ activeMapId: 'opentopomap' }),
      )

      expect(result.verdict).toBe('not_ready')
      expect(result.tone).toBe('danger')
      const packageItem = result.items.find((i) => i.id === 'package_ready')
      expect(packageItem?.passed).toBe(false)
      expect(packageItem?.detail).toContain('public fallback')
    })
  })

  describe('view coverage', () => {
    it('shows why a current tile pass was rejected and drops a stale pass', () => {
      const coverage = {label: 'Current view tiles verified', tone: 'success', status: 'complete',
        detail: 'Every required tile checked.', cachedTiles: 10, totalTiles: 10, zoom: 12} as const
      for (const [pack, reason] of [
        [createReadyPackage({bounds: [-10, 51.2, -9.2, 52.5]}), 'Pan to the mission area'],
        [createReadyPackage({verifiedAt: ''}), 'Save Settings'],
      ] as const) {
        const input = createInput({officialMaps: createOfficialMaps({packages: [pack]}), coverage})
        const checklist = buildFieldReadinessChecklist(input)
        expect(checklist).toMatchObject({currentResult: true, verdict: 'not_ready', tone: 'danger'})
        expect(describeFieldCoverage(checklist, coverage)).toMatchObject({
          tone: 'danger', label: 'View checked · Not field ready', detail: expect.stringContaining(reason),
        })
        const stale = buildFieldReadinessChecklist({...input, viewZoom: 13})
        expect(describeFieldCoverage(stale, coverage)).toMatchObject({status: 'unchecked', cachedTiles: null})
      }
    })
    it('matches only eligible packages for other official maps and reports a zoom with no local tiles', () => {
      const mapId = 'official_premium_basemap'
      const pack = createReadyPackage({mapId})
      const officialMaps = createOfficialMaps({packages: [pack, {...pack, id: 'other', maxZoom: 9}]})
      const qualification = {...createInput().qualification!, mapId} as const
      const input = createInput({activeMapId: mapId, officialMaps, qualification})
      expect(buildFieldReadinessChecklist(input).verdict).toBe('ready')
      expect(buildFieldReadinessChecklist({...input, viewZoom: 17, qualification: {
        ...qualification, zoom: 17, status: 'missing', usableTiles: 0, packageIdentities: [],
      }}).summaryLabel).toBe('No offline detail verified')
    })
    it('matches coverage across a seam to all current Discovery registrations in order', () => {
      const west = createReadyPackage({ bounds: [-10.8, 51.2, -10, 52.5] })
      const east = createReadyPackage({ id: 'east', bounds: [-10, 51.2, -9.2, 52.5] })
      const input = createInput({ officialMaps: createOfficialMaps({ packages: [west, east] }) })
      const packageIdentities = [west, east].map(pack => ({ id: pack.id, sha256: pack.attestation!.sha256 }))
      const qualification = { ...input.qualification!, packageIdentities }
      expect(buildFieldReadinessChecklist({ ...input, qualification }).verdict).toBe('ready')
      expect(buildFieldReadinessChecklist({ ...input, qualification: { ...qualification, status: 'partial' } }).verdict).toBe('not_ready')
      expect(buildFieldReadinessChecklist({ ...input, qualification: { ...qualification, packageIdentities: [packageIdentities[0]!] } }).verdict).toBe('not_ready')
      expect(buildFieldReadinessChecklist({ ...input, qualification: { ...qualification, packageIdentities: [...packageIdentities].reverse() } }).verdict).toBe('not_ready')
    })
    it('passes when view is inside package bounds', () => {
      const result = buildFieldReadinessChecklist(createInput())
      const coverageItem = result.items.find((i) => i.id === 'view_covered')

      expect(coverageItem?.passed).toBe(true)
      expect(coverageItem?.detail).toContain('Every required tile checked')
    })

    it('fails when view extends beyond package bounds', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          viewBounds: { west: -11.5, south: 51.0, east: -9.0, north: 53.0 },
        }),
      )
      const coverageItem = result.items.find((i) => i.id === 'view_covered')

      expect(coverageItem?.passed).toBe(false)
      expect(coverageItem?.detail).toContain('beyond')
    })

    it('fails when view bounds are not available', () => {
      const result = buildFieldReadinessChecklist(
        createInput({ viewBounds: null }),
      )
      const coverageItem = result.items.find((i) => i.id === 'view_covered')

      expect(coverageItem?.passed).toBe(false)
      expect(coverageItem?.detail).toContain('not available')
    })

    it('fails when no ready package has bounds', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            packages: [createReadyPackage({ bounds: null })],
          }),
        }),
      )
      const coverageItem = result.items.find((i) => i.id === 'view_covered')

      expect(coverageItem?.passed).toBe(false)
    })
  })

  describe('source fallback', () => {
    it('passes with ready package and online source configured', () => {
      const result = buildFieldReadinessChecklist(createInput())
      const fallbackItem = result.items.find((i) => i.id === 'source_fallback')

      expect(fallbackItem?.passed).toBe(true)
      expect(fallbackItem?.detail).toContain('Online MapGenie source')
    })

    it('passes with ready package even without online source', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            status: 'not_configured',
            availableSources: [],
          }),
        }),
      )
      const fallbackItem = result.items.find((i) => i.id === 'source_fallback')

      expect(fallbackItem?.passed).toBe(true)
      expect(fallbackItem?.detail).toContain('not required')
    })

    it('fails with online source but no ready package', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({ packages: [] }),
        }),
      )
      const fallbackItem = result.items.find((i) => i.id === 'source_fallback')

      expect(fallbackItem?.passed).toBe(false)
      expect(fallbackItem?.detail).toContain('Network-dependent')
    })

    it('fails with neither package nor online source', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            status: 'not_configured',
            availableSources: [],
            packages: [],
          }),
        }),
      )
      const fallbackItem = result.items.find((i) => i.id === 'source_fallback')

      expect(fallbackItem?.passed).toBe(false)
      expect(fallbackItem?.detail).toContain('No offline package or online source')
    })
  })

  describe('last verified', () => {
    it('passes when package has a verified timestamp', () => {
      const result = buildFieldReadinessChecklist(createInput())
      const verifiedItem = result.items.find((i) => i.id === 'last_verified')

      expect(verifiedItem?.passed).toBe(true)
      expect(verifiedItem?.detail).toContain('Last verified')
    })

    it('fails when package has no verified timestamp', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({
            packages: [createReadyPackage({ verifiedAt: '' })],
          }),
        }),
      )
      const verifiedItem = result.items.find((i) => i.id === 'last_verified')

      expect(verifiedItem?.passed).toBe(false)
      expect(verifiedItem?.detail).toContain('not been verified')
    })

    it('fails when no ready package exists', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({ packages: [] }),
        }),
      )
      const verifiedItem = result.items.find((i) => i.id === 'last_verified')

      expect(verifiedItem?.passed).toBe(false)
    })
  })

  describe('overall verdict logic', () => {
    it('does not infer partial coverage from bounds', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          viewBounds: { west: -11.5, south: 51.0, east: -9.0, north: 53.0 },
        }),
      )

      expect(result.verdict).toBe('not_ready')
      expect(result.tone).toBe('warning')
      expect(result.summaryLabel).toBe('Current view not checked')
    })

    it('returns danger tone when package itself is not ready', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({ packages: [] }),
        }),
      )

      expect(result.tone).toBe('danger')
    })

    it('returns null lastVerifiedAt when no ready package', () => {
      const result = buildFieldReadinessChecklist(
        createInput({
          officialMaps: createOfficialMaps({ packages: [] }),
        }),
      )

      expect(result.lastVerifiedAt).toBeNull()
    })
  })
})
