/**
 * DON-381 (13.8 team report): Map Tools dropped into the middle of the map
 * when the warnings named on the map appeared. These helpers read where Map
 * Tools sits against Maps, and compare a reading taken before any warning
 * showed with one taken while the warnings show.
 */

import { NotTested } from './results.mjs'

/**
 * @typedef {object} MapToolsPlace
 * @property {number} dx Map Tools' left minus Maps' left, in px
 * @property {number} dy Map Tools' top minus Maps' top, in px
 * @property {number} mapWidth width of the map area, in px
 * @property {boolean} meetsWarnings Map Tools' box meets the warnings' box
 * @property {{ text: string, readable: boolean }[]} warnings each warning named on the map; readable when it lies inside the map and nothing is drawn over its middle
 */

/**
 * Reads Map Tools' place against Maps and the warnings named on the map.
 * A Maps or Map Tools that cannot be read is missing evidence (NOT TESTED).
 * @param {import('playwright').Page} page
 * @returns {Promise<MapToolsPlace>}
 */
export async function readMapToolsPlace(page) {
  const reading = await page.evaluate(() => {
    const box = (id) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect() ?? null
    const maps = box('basemap-switcher')
    const tools = box('drawing-toolbar')
    const map = document.querySelector('.ws-map-area')?.getBoundingClientRect() ?? null
    if (maps === null || tools === null || map === null) return null
    const list = document.querySelector('[data-testid="ws-exceptions"]')
    const listBox = list?.getBoundingClientRect() ?? null
    const warnings = list === null ? [] : [...list.querySelectorAll('button')].map((item) => {
      const r = item.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      const inside = r.left >= map.left - 1 && r.right <= map.right + 1 && r.top >= map.top - 1 && r.bottom <= map.bottom + 1
      return { text: (item.textContent ?? '').trim().slice(0, 60), readable: inside && hit !== null && item.contains(hit) }
    })
    return {
      dx: Math.round(tools.left - maps.left),
      dy: Math.round(tools.top - maps.top),
      mapWidth: Math.round(map.width),
      meetsWarnings: listBox !== null && tools.left < listBox.right && listBox.left < tools.right && tools.top < listBox.bottom && listBox.top < tools.bottom,
      warnings,
    }
  })
  if (reading === null) throw new NotTested('Maps or Map Tools could not be read on the map')
  return reading
}

/**
 * Compares Map Tools before any warning showed with a reading while warnings
 * show. Findings are product failures; `notTested` names why the comparison
 * proves nothing (no warnings, warnings already at the baseline, or a
 * different map width), so it is reported as missing evidence, not a pass.
 * @param {MapToolsPlace} before
 * @param {MapToolsPlace} during
 * @param {string} label
 * @returns {{ findings: string[], notTested: string | null }}
 */
export function compareMapToolsPlace(before, during, label) {
  if (before.warnings.length > 0) return { findings: [], notTested: `${label}: warnings already showed when the baseline was read` }
  if (during.warnings.length === 0) return { findings: [], notTested: `${label}: no warnings were named on the map` }
  if (Math.abs(before.mapWidth - during.mapWidth) > 1) {
    return { findings: [], notTested: `${label}: the map was ${during.mapWidth} px wide, not ${before.mapWidth} px as at the baseline` }
  }
  const findings = []
  if (Math.abs(before.dx - during.dx) > 1 || Math.abs(before.dy - during.dy) > 1) {
    findings.push(`${label}: Map Tools moved from (${before.dx}, ${before.dy}) to (${during.dx}, ${during.dy}) px from Maps with the warnings showing (DON-381)`)
  }
  if (during.meetsWarnings) findings.push(`${label}: Map Tools meets the warnings named on the map (DON-381)`)
  for (const warning of during.warnings.filter((entry) => !entry.readable)) {
    findings.push(`${label}: the warning "${warning.text}" is covered or off the map (DON-381)`)
  }
  return { findings, notTested: null }
}
