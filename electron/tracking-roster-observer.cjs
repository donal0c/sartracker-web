'use strict'

/**
 * Remembers the latest device list the tracking server returned, as seen by
 * the main process on its way to the renderer. Every roster the picker shows
 * was fetched through the main-process Traccar proxy, so the main process has
 * each one first. The mission store uses it to refuse a Start whose radios
 * the server has since changed, without waiting to be told by the renderer
 * [DON-402].
 */
function createTrackingRosterObserver() {
  // The reply is kept as text and read only when a Start needs it, so a poll costs nothing here.
  let latest = null

  return {
    /**
     * Called by the Traccar proxy for each reply. Only a successful, whole
     * `/api/devices` read counts. Never throws: observing must not break tracking.
     */
    observe(request, reply) {
      try {
        if (request?.method !== 'GET' || reply?.status !== 200 || typeof reply.body !== 'string') return
        const url = new URL(request.url)
        if (!url.pathname.endsWith('/api/devices') || url.search !== '') return
        latest = { origin: url.origin, body: reply.body, roster: undefined }
      } catch {
        // An unreadable request is simply not a device list.
      }
    },

    /**
     * The latest device list: which server it came from and each radio's
     * group. Null when none was seen, or when it gives no verdict: it could
     * not be read whole, or it was empty (the tracker keeps its previous
     * roster then, and so does the picker).
     */
    latest() {
      if (latest === null) return null
      if (latest.roster === undefined) latest.roster = readDeviceList(latest.origin, latest.body)
      return latest.roster
    },
  }
}

/** Reads `[{ id, groupId }]` the way the renderer's roster does; null unless every row is readable. */
function readDeviceList(origin, body) {
  let rows
  try {
    rows = JSON.parse(body)
  } catch {
    return null
  }
  if (!Array.isArray(rows) || rows.length === 0) return null
  const groupByDevice = new Map()
  for (const row of rows) {
    const deviceId = readPositiveInteger(row?.id)
    const rawGroup = row?.groupId
    const ungrouped = rawGroup === null || rawGroup === undefined || rawGroup === '' || rawGroup === 0 || rawGroup === '0'
    const groupId = ungrouped ? null : readPositiveInteger(rawGroup)
    if (deviceId === null || (!ungrouped && groupId === null)) return null
    groupByDevice.set(deviceId, groupId)
  }
  return { origin, groupByDevice }
}

/** A positive whole number as its decimal string, or null. */
function readPositiveInteger(value) {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : null
}

module.exports = { createTrackingRosterObserver }
