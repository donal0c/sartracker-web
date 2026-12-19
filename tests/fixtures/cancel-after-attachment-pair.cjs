'use strict'

// Hold the real utility at the first unpublished attachment until main cancels it.
const capability = require('../../electron/archive-correction-directory-capability.cjs')
const createPair = capability.createCorrectionAttachmentPair
capability.createCorrectionAttachmentPair = async (input) => {
  const cancelled = new Promise((resolve) => process.parentPort.once('message', resolve))
  const pair = await createPair(input)
  await cancelled
  return pair
}
require('../../electron/archive-correction-worker.cjs')
