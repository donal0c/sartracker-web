/** Accept only the renderer's random request identifiers. */
function requestKey(id) {
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
    throw new Error('Invalid Traccar request id.')
  }
  return id
}

/** Scope unfinished downloads and one destruction listener to each webContents. */
function createTraccarRequests() {
  const owners = new WeakMap()

  /** Register synchronously before provider validation yields to a cancellation. */
  function register(sender, id, controller) {
    // Older direct proxy callers have no cancellation handle.
    if (id === undefined) return () => {}
    const key = requestKey(id)
    let owner = owners.get(sender)
    if (!owner) {
      const requests = new Map()
      const destroy = () => {
        owners.delete(sender)
        for (const active of requests.values()) active.abort()
        requests.clear()
      }
      owner = { requests, destroy }
      sender.once('destroyed', destroy)
      owners.set(sender, owner)
    }
    if (owner.requests.has(key)) throw new Error('Traccar request id already in use.')
    owner.requests.set(key, controller)
    return () => {
      owner.requests.delete(key)
      if (owner.requests.size === 0 && owners.get(sender) === owner) {
        sender.removeListener('destroyed', owner.destroy)
        owners.delete(sender)
      }
    }
  }

  /** A completed response is already on its way and must remain deliverable. */
  function cancel(sender, id) {
    const key = requestKey(id)
    const controller = owners.get(sender)?.requests.get(key)
    if (!controller || controller.signal.aborted) return false
    controller.abort()
    return true
  }

  return { register, cancel }
}

module.exports = { createTraccarRequests }
