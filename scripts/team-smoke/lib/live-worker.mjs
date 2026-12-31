import liveChecks from '../checks/live-traccar.mjs'
import { ProductFailure } from './results.mjs'

// If the supervisor dies without a catchable signal, stop the private group.
// Its owner-only directory must remain restricted for manual recovery.
process.once('disconnect', () => process.kill(-process.pid, 'SIGKILL'))

// The supervisor owns this entire process group. Stay alive until it has
// received the verdict and can stop every writer before removing the profile.
process.on('message', async (input) => {
  process.umask(0o077)
  try {
    const counts = await liveChecks[0].run({ ...input, privateLive: true, running: new Set() })
    process.send({ result: 'PASS', counts })
  } catch (error) {
    process.send({ result: error instanceof ProductFailure ? 'FAIL' : 'NOT TESTED' })
  }
})
