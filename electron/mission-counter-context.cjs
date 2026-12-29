const { createHmac } = require('node:crypto')

/**
 * Bind observations to a SQLite-created random UUID without sending the row or its
 * identity into diagnostics. A new nonce per snapshot avoids a stable identifier.
 * This detects mixed-up checkpoints, not tampering by someone with the database.
 * Older non-random keys cannot safely be used for this comparison.
 */
function missionCounterContext({ id, start_time }) {
  const startedAt = start_time
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) {
    return { startedAt }
  }
  return {
    startedAt,
    checkCounters: (nonce, observations) =>
      createHmac('sha256', id).update(nonce).update(observations).digest('hex'),
  }
}

module.exports = { missionCounterContext }
