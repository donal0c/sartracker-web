import Database from 'better-sqlite3'

import { NotTested } from './results.mjs'

/** SQL assignment and the later readback must agree on every fix by time. */
export function assertLongTrailOrder(times) {
  if (times.some((time, i) => !Number.isFinite(time) || (i > 0 && time <= times[i - 1]))) {
    throw new NotTested('Switchback fixes must have distinct, valid timestamps in strictly increasing order.')
  }
}

/** Require a measured, degraded bound for the seeded live trail on reload. */
export function disclosesLongTrailError(text) {
  const normal = text.replace(/(\d)[,.\s](?=\d{3}\b)/gu, '$1').replace(/\s+/gu, ' ')
  const error = /Displayed route error may be up to (\d+) metres/u.exec(normal)
  return normal.includes('showing 5000 of at least 25000 known fixes') && Number(error?.[1]) > 25
}

/**
 * Synthetic 25k-fix mission. A walker makes six switchbacks between two
 * long noisy stops. Deliberately keep both stops away from the test bends.
 */
export function longTrail() {
  let state = 23
  const jitter = () => (state = state * 16807 % 2147483647) / 2147483647 - 0.5
  return Array.from({ length: 25_000 }, (_, i) => {
    const step = i - 12_000
    const walking = step >= 0 && step <= 960
    return {
      walking,
      lat: 52 + (walking ? step / 100_000 : (step < 0 ? 0 : 0.0096) + jitter() * 0.004),
      lon: -9.75 + (walking ? (80 - Math.abs(80 - step % 160)) / 10_000 : jitter() * 0.006),
    }
  })
}

/** Moves the 25,000 recorded fixes of a disposable seeded store onto the switchback route. */
export function placeLongTrail(file) {
  const route = longTrail()
  const db = new Database(file)
  try {
    const rows = db.prepare("SELECT rowid AS key, timestamp FROM positions WHERE timestamp_source = 'fix' ORDER BY timestamp").all()
    if (rows.length !== route.length) throw new NotTested('Unexpected switchback fixture size.')
    assertLongTrailOrder(rows.map(row => Date.parse(row.timestamp)))
    const move = db.prepare('UPDATE positions SET lat = ?, lon = ? WHERE rowid = ?')
    db.transaction(() => {
      rows.forEach(({ key }, i) => move.run(route[i].lat, route[i].lon, key))
    })()
  } finally {
    db.close()
  }
  return route
}
