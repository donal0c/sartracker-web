'use strict'

// More than any real request has. One that has more is refused, never cut short.
const MAX_LINES = 60
const MAX_VALUE = 500
// With the reason and both admins, one approval still fits the 64 KB an archive allows each record.
const MAX_LINES_BYTES = 48 * 1024
const MAX_NAMES_BYTES = 16 * 1024
const MAX_NAMED_PEOPLE = 100
const NOT_RECORDED = 'not recorded'
const SUMMARY_MISMATCH = 'Warning: the saved summary of this removal does not match its breadcrumbs. Who, when and how many above come from the recorded positions. The reason and how they were chosen may be wrong.'
const BREADCRUMB_CHOICES = {
  outside_areas: 'outside search areas', inside_areas: 'inside search areas',
  inside_shape: 'inside a shape drawn on the map', points: 'clicked one by one on the map',
}
// Bookkeeping the admins did not choose and cannot judge.
const HIDDEN = new Set(['id', 'mission_id', 'updated_at', 'created_at', 'day_revision', 'version_sequence', 'updated_by'])
/** Fields that point at another saved record, and what that record is. */
const REFERENCES = {
  outing_id: ['search day', 'outings'],
  received_day_id: ['received day', 'outings'],
  search_day_ids_json: ['search days', 'outings'],
  search_area_id: ['search area', 'search_areas'],
  assignment_id: ['assignment', 'search_assignments'],
  legacy_drawing_id: ['drawing', 'drawings'],
  participant_ids: ['participants', 'mission_participants'],
  clue_ids: ['clues', 'markers'],
  track_evidence_ids: ['tracks', 'gpx_track_imports'],
}
const NAMES = { team_id: 'team' }

/**
 * Every request that may change a closed search, in words. Anything else is
 * refused outright. Importing GPX files and photos is left out on purpose: the
 * request names a file, and the file could change after the admins approved it.
 */
const CLOSED_EDITS = Object.freeze({
  upsertMarker: { title: 'Save a marker', table: 'markers' },
  deleteMarker: { title: 'Delete a marker', table: 'markers' },
  upsertDrawing: { title: 'Save a drawing', table: 'drawings' },
  createDrawingShown: { title: 'Add a drawing', table: 'drawings' },
  deleteDrawing: { title: 'Delete a drawing', table: 'drawings' },
  upsertHelicopter: { title: 'Save a helicopter', table: 'helicopters' },
  deleteHelicopter: { title: 'Delete a helicopter', table: 'helicopters' },
  upsertSearchArea: { title: 'Save a search area', table: 'search_areas' },
  retireSearchArea: { title: 'Remove a search area', table: 'search_areas' },
  upsertSearchAssignment: { title: 'Save a search assignment', table: 'search_assignments' },
  upsertSearchPass: { title: 'Save a search pass', table: 'search_passes' },
  endOuting: { title: 'End a search day', table: 'outings' },
  renameOuting: { title: 'Rename a search day', table: 'outings' },
  editOutingBoundaries: { title: 'Change the times of a search day', table: 'outings' },
  assignGpxImportToOuting: { title: 'Move a GPX track to another search day', table: 'gpx_track_imports' },
  updateGpxImportPresentation: { title: 'Change how a GPX track is shown', table: 'gpx_track_imports' },
  deleteGpxImport: { title: 'Remove a GPX track', table: 'gpx_track_imports' },
  restoreGpxImport: { title: 'Put back a removed GPX track', table: 'gpx_track_imports' },
  confirmBreadcrumbRemoval: { title: 'Remove breadcrumbs from the map', table: 'breadcrumb_removal', describe: describeBreadcrumbRemoval, ownReason: true },
  restoreBreadcrumbRemoval: { title: 'Put breadcrumbs back on the map', table: 'breadcrumb_restore', describe: describeBreadcrumbRestore },
  // These carry their own reason, which the store checks before it asks for approval.
  unlockFinalizedMission: { title: 'Reopen a locked search', ownReason: true },
  restoreMissionForCorrection: { title: 'Restore an archived search for correction', ownReason: true },
  // Changes no saved evidence, so one admin's own signature is enough.
  acknowledgeIngestEvidenceLoss: { title: 'Accept that some evidence is missing, so the search can be archived', needed: 1, ownReason: true, maxReasonBytes: 8_000 },
})

/**
 * Describes one proposed change from the request itself and what is saved now,
 * so that the admins approve what will happen and not what a screen claims.
 *
 * @param {string} method
 * @param {readonly unknown[]} args
 * @param {{ missionName: string, readSubject: (table: string, id: string) => Promise<object | null> }} source
 */
async function describeClosedEdit(method, args, { missionName, readSubject }) {
  const { title, table, describe, needed = 2, ownReason = false, maxReasonBytes } = CLOSED_EDITS[method]
  const input = args[0] !== null && typeof args[0] === 'object' ? args[0] : {}
  const lines = [`Search: ${show(missionName)}`]
  if (describe === undefined) await describeFields(lines, { args, input, table, ownReason, readSubject })
  else lines.push(...describe(await readSubject(table, input)))
  if (lines.length > MAX_LINES || sizeOf(lines) > MAX_LINES_BYTES) throw new Error('This change has too many parts to show for approval, so it was not saved.')
  return {
    title, needed, lines, maxReasonBytes,
    reason: ownReason && typeof input.reason === 'string' ? input.reason.trim() : null,
  }
}

/** Adds a line for the saved record and for each field the request would change. */
async function describeFields(lines, { args, input, table, ownReason, readSubject }) {
  const subjectKey = table === 'outings' ? 'outing_id' : table === 'gpx_track_imports' ? ['import_id', 'importId', 'id'].find((key) => key in input) : 'id'
  const id = typeof args[0] === 'string' ? args[0] : input[subjectKey]
  const read = async (from, key) => typeof key === 'string' ? await readSubject(from, key) : null
  const saved = table === undefined ? null : await read(table, id)
  const label = saved === null ? null : await nameOf(table, saved, read)
  if (label !== null) lines.push(`Item: ${show(label)}`)
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || HIDDEN.has(key) || key === subjectKey || key.startsWith('expected') || (ownReason && key === 'reason')) continue
    // Ids of this one attempt, and of the archive the store has already checked.
    if (table === undefined && /(?:^|_)id$|Id$/u.test(key)) continue
    const [savedKey, before] = savedValue(saved, key)
    if (same(value, before)) continue
    const reference = REFERENCES[key]
    if (reference !== undefined) {
      const names = (part) => nameAll(reference[1], part, read)
      const now = await names(value)
      lines.push(savedKey === null ? `${reference[0]}: ${now}` : `${reference[0]}: ${await names(before)} → ${now}`)
      continue
    }
    const name = NAMES[key] ?? key.replace(/_json$/u, '').replace(/_/gu, ' ')
    // A changed shape or list means nothing as text; saying that it changes does.
    const readable = (part) => part === null || part === undefined || part === '' ? 'blank'
      : /_at$|^last_update$/u.test(key) ? showTime(part) : show(part)
    lines.push(key.endsWith('_json') || (value !== null && typeof value === 'object')
      ? `${name}: ${saved ? 'changed' : 'set'}`
      : savedKey === null ? `${name}: ${readable(value)}` : `${name}: ${readable(before)} → ${readable(value)}`)
  }
}

/** What would leave the map: how many, which, when and whose. */
function describeBreadcrumbRemoval(removal) {
  const people = removal.people.length > MAX_NAMED_PEOPLE ? null : listPeople(removal.people)
  const choice = describeChoice(removal.selection)
  if (people === null || choice === null) {
    throw new Error('This removes breadcrumbs for too many people or areas for admins to check at once. Nothing was removed. Choose fewer people or areas at a time.')
  }
  return [
    `Breadcrumbs: ${removal.positionCount.toLocaleString('en-IE')}, hidden on the map only. No recorded position changes.`,
    `Chosen: ${choice}`, `Recorded: ${showTime(removal.from)} to ${showTime(removal.to)}`, `People: ${people}`,
    ...removal.searchPassCount > 0 ? [`Search passes using these positions as evidence: ${removal.searchPassCount}. Those records do not change.`] : [],
  ]
}

/** What would return to the map. Never refused for its size, or a large removal could not be undone. */
function describeBreadcrumbRestore(removal) {
  if (removal === null) return ['Saved removal: damaged. It hides no breadcrumbs now. Putting it back only clears the warning.']
  const { positionCount, people, selection } = removal
  const time = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? showTime(value) : NOT_RECORDED
  // An earlier version saved control characters, which take six times their size in the approval.
  const reason = removal.reasonThen.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim()
  return [
    `Breadcrumbs: ${positionCount.toLocaleString('en-IE')}, shown on the map again. No recorded position changes.`,
    `Removed: ${time(removal.removedAt)}`, `Reason given then: ${reason}`,
    `Chosen: ${describeChoice(selection) ?? `${describeMode(selection)}, ${selection.areas.length} of them`}`,
    `Recorded: ${time(removal.from)} to ${time(removal.to)}`,
    `People: ${people.length === 0 ? NOT_RECORDED : listPeople(people) ?? people.length}`,
    ...removal.summaryMatches ? [] : [SUMMARY_MISMATCH],
  ]
}

/** How the breadcrumbs were chosen, or null when there are too many areas to name. */
function describeChoice(selection) {
  const how = describeMode(selection)
  if (!Array.isArray(selection?.areas)) return how
  const areas = listNames(selection.areas.map((area) => show(area?.name ?? NOT_RECORDED)))
  return areas === null ? null : `${how}${how === NOT_RECORDED ? ', areas' : ''} ${areas}`
}

/** The way of choosing, without the areas. */
function describeMode(selection) {
  return Object.hasOwn(BREADCRUMB_CHOICES, selection?.mode ?? '') ? BREADCRUMB_CHOICES[selection.mode] : NOT_RECORDED
}

/** Each person and how many breadcrumbs are theirs, or null when there are too many to name. */
function listPeople(people) {
  return listNames(people.map(({ name, count }) => `${show(name)} (${count.toLocaleString('en-IE')})`))
}

/** Every name, or null when together they are too long for one record. */
function listNames(names) {
  const text = names.join(', ')
  return sizeOf(text) > MAX_NAMES_BYTES ? null : text
}

/** Bytes this takes in a saved record. */
function sizeOf(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Where the saved record keeps this field, and what it holds. */
function savedValue(saved, key) {
  const savedKey = [key, `${key}_json`].find((candidate) => saved !== null && candidate in saved)
  return savedKey === undefined ? [null, undefined] : [savedKey, saved[savedKey]]
}

/** The name an operator knows a saved record by, or null. */
async function nameOf(table, row, read) {
  const area = async () => await nameAll('search_areas', row.search_area_id, read)
  if (table === 'search_assignments') return `${row.team_id}, ${await area()}, ${await nameAll('outings', row.outing_id, read)}`
  if (table === 'search_passes') return `${await area()}, ${showTime(row.started_at)}`
  return [row.name, row.label, row.display_name, row.call_sign].find((name) => typeof name === 'string' && name !== '') ?? null
}

/** Names one referenced record, or each in a list. One that cannot be found keeps its id, so it is never hidden. */
async function nameAll(table, value, read) {
  const ids = listIds(value)
  if (ids.length === 0) return 'blank'
  const names = []
  for (const id of ids) {
    const row = await read(table, id)
    names.push((row === null ? null : await nameOf(table, row, read)) ?? `unknown (${show(id)})`)
  }
  // Every one is named: who or what is linked is exactly what is being approved.
  return names.map(show).join(', ')
}

function listIds(value) {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined || value === '') return []
  if (typeof value !== 'string' || !value.startsWith('[')) return [value]
  try { return JSON.parse(value) } catch { return [value] }
}

function same(value, saved) {
  return value === saved || ((value === null || value === '') && (saved === null || saved === undefined || saved === ''))
    || (typeof value === 'boolean' && Number(value) === saved)
    || (Array.isArray(value) && JSON.stringify(value) === (saved ?? '[]'))
}

/** Text on one line. Anything cut says so, and how long it really is. */
function show(value) {
  const text = String(value).replace(/\s+/gu, ' ').trim()
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}… (${text.length} characters)` : text
}

/** Day and time on this computer's clock, to the second, with the month spelled out. */
function showTime(value) {
  const date = new Date(value)
  return typeof value !== 'string' || Number.isNaN(date.getTime()) ? show(value) : date.toLocaleString('en-IE', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

module.exports = { CLOSED_EDITS, describeClosedEdit, showTime }
