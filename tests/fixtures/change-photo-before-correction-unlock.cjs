'use strict'

const fs = require('node:fs')
const path = require('node:path')

// Remove, replace, overwrite or move the first restored photo once the real utility has checked it:
// after it was copied, while the custody record is cleared, or in the final check before the unlock,
// once that has reached the second photo.
const capability = require('../../electron/archive-correction-directory-capability.cjs')
const custody = require('../../electron/archive-correction-custody.cjs')
const change = process.env.SARTRACKER_TEST_PHOTO_CHANGE
const duringFinalCheck = change.endsWith('during the final check')
const duringClear = change.endsWith('while its custody is cleared')
const { clearCorrectionAttachmentCustody } = custody
const { createCorrectionAttachmentPair, revalidateCorrectionAttachmentResidue } = capability
let first
let changed = false

/** Makes the requested change once, when another photo or the custody clear is reached. */
function changeFirstPhoto(input) {
  if (changed || input?.targetName === first.targetName) return
  changed = true
  if (change.startsWith('moved')) {
    const folder = process.cwd()
    fs.renameSync(folder, `${folder}-moved`)
    fs.mkdirSync(folder)
  } else if (change.startsWith('overwritten')) {
    fs.writeFileSync(first.targetName, Buffer.alloc(first.expected.sizeBytes, 'x'))
  } else {
    fs.unlinkSync(first.targetName)
    if (change === 'replaced') {
      fs.writeFileSync(first.targetName, Buffer.alloc(first.expected.sizeBytes, 'x'), { mode: 0o600 })
    } else if (change.startsWith('removed and its hidden copy')) {
      // A shorter file is what an interrupted copy would leave; a longer one never is.
      const size = first.expected.sizeBytes + (change.endsWith('shorter file') ? -1 : 1)
      fs.unlinkSync(first.peerName)
      fs.writeFileSync(first.peerName, Buffer.alloc(size, 'x'), { mode: 0o600 })
    }
  }
  fs.writeFileSync(path.join(path.dirname(first.sourcePath), 'photo-changed'), '')
}

capability.createCorrectionAttachmentPair = async (input) => {
  const pair = await createCorrectionAttachmentPair(input)
  first ??= input
  if (!duringFinalCheck && !duringClear) changeFirstPhoto(input)
  return pair
}
capability.revalidateCorrectionAttachmentResidue = (input, observation) => {
  const state = revalidateCorrectionAttachmentResidue(input, observation)
  if (duringFinalCheck) changeFirstPhoto(input)
  return state
}
custody.clearCorrectionAttachmentCustody = (...input) => {
  clearCorrectionAttachmentCustody(...input)
  if (duringClear) changeFirstPhoto()
}
require('../../electron/archive-correction-worker.cjs')
