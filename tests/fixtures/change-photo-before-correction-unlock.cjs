'use strict'

const fs = require('node:fs')
const path = require('node:path')

// Remove, replace or move the first restored photo once the real utility has checked it: either
// after it was copied, or in the final check before the unlock, once that has reached the second.
const capability = require('../../electron/archive-correction-directory-capability.cjs')
const change = process.env.SARTRACKER_TEST_PHOTO_CHANGE
const duringFinalCheck = change.endsWith('during the final check')
const { createCorrectionAttachmentPair, revalidateCorrectionAttachmentResidue } = capability
let first
let changed = false

/** Makes the requested change the first time that another photo is reached. */
function changeFirstPhoto(input) {
  if (changed || input.targetName === first.targetName) return
  changed = true
  if (change.startsWith('moved')) {
    const folder = process.cwd()
    fs.renameSync(folder, `${folder}-moved`)
    fs.mkdirSync(folder)
  } else {
    fs.unlinkSync(first.targetName)
    if (change === 'replaced') {
      fs.writeFileSync(first.targetName, Buffer.alloc(first.expected.sizeBytes, 'x'), { mode: 0o600 })
    }
  }
  fs.writeFileSync(path.join(path.dirname(first.sourcePath), 'photo-changed'), '')
}

capability.createCorrectionAttachmentPair = async (input) => {
  const pair = await createCorrectionAttachmentPair(input)
  first ??= input
  if (!duringFinalCheck) changeFirstPhoto(input)
  return pair
}
capability.revalidateCorrectionAttachmentResidue = (input, observation) => {
  const state = revalidateCorrectionAttachmentResidue(input, observation)
  if (duringFinalCheck) changeFirstPhoto(input)
  return state
}
require('../../electron/archive-correction-worker.cjs')
