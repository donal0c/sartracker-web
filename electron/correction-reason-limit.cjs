'use strict'

/**
 * The longest correction reason, in UTF-8 bytes. The reason saved at unlock is
 * copied into the next archive, its registry row and the archive list, so all
 * of them use this limit: a shorter one would accept a reason and then refuse
 * to lock the search again.
 */
const MAX_CORRECTION_REASON_BYTES = 4_000

module.exports = { MAX_CORRECTION_REASON_BYTES }
