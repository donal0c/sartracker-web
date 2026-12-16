import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

describe('operator manual exact breadcrumb-dot contract [DON-260] [DON-338]', () => {
  it('explains exclusive displays, visibility, inspection and recovery', () => {
    const manual = readFileSync('public/manual/index.html', 'utf8')
    const start = manual.indexOf('<h3 id="breadcrumbs">Breadcrumbs: line or dots</h3>')
    const end = manual.indexOf('<h3 id="stationary">', start)
    const section = manual.slice(start, end)

    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(section).toMatch(/Solid line[\s\S]*Trail display simplified/iu)
    expect(section).toContain('hide both the live trail and the purple history line')
    expect(section).toContain('Retry dots')
    expect(section).toContain('Show solid line')
    expect(section).toContain('Trail in People')
    expect(section).toContain('a single fix between two dashed gaps')
    expect(section).toContain('Live trails unavailable')
    expect(section).not.toContain('between two silences of more than 30 minutes')
    expect(section).not.toMatch(/line still shows|keeps the line|on top of it/iu)
    expect(section).toContain('10,000')
    expect(section).toMatch(/Earlier[\s\S]*Later/iu)
    expect(section).toMatch(/never use samples in place of real fixes/iu)
    expect(section).toMatch(/saved history is not simplified/iu)
  })
})
