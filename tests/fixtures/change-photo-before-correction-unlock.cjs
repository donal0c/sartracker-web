'use strict'

const fs = require('node:fs')
const path = require('node:path')

// Remove or replace the first restored photo once the real utility has checked it and moved on to the second.
const capability = require('../../electron/archive-correction-directory-capability.cjs')
const createPair = capability.createCorrectionAttachmentPair
let first
let changed = false
capability.createCorrectionAttachmentPair = async (input) => {
  const pair = await createPair(input)
  if (first === undefined) {
    first = input
  } else if (!changed) {
    changed = true
    fs.unlinkSync(first.targetName)
    if (process.env.SARTRACKER_TEST_PHOTO_CHANGE === 'replaced') {
      fs.writeFileSync(first.targetName, Buffer.alloc(first.expected.sizeBytes, 'x'), { mode: 0o600 })
    }
    fs.writeFileSync(path.join(path.dirname(first.sourcePath), 'photo-changed'), '')
  }
  return pair
}
require('../../electron/archive-correction-worker.cjs')
