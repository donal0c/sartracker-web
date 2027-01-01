const NEW_DRAWING_FIELDS = new Set([
  'id', 'mission_id', 'type', 'name', 'description', 'color', 'label', 'geometry_json', 'metadata_json',
  'width', 'distance_m', 'display_order', 'temporary_measure', 'search_day_ids_json',
])

/**
 * Registers the one IPC call that saves a new drawing and shows its layer
 * [DON-406]. The store does both in one transaction, keyed by the drawing's
 * own mission, so the renderer never orders a reveal and a save itself. The
 * input is only the drawing: anything else is refused before the store is
 * asked, and the store checks every value.
 */
function registerNewDrawingSaveIpcHandler(input) {
  input.ipcMain.handle(input.channel, (event, drawing) => {
    input.validateIpcSender(event)
    if (drawing === null || typeof drawing !== 'object' || Array.isArray(drawing)) {
      throw new Error('New drawing input is invalid.')
    }
    for (const key of Object.keys(drawing)) {
      if (!NEW_DRAWING_FIELDS.has(key)) throw new Error(`New drawing input has an unsupported field: ${key}.`)
    }
    return input.missionStore.createDrawingShown(drawing)
  })
}

module.exports = { registerNewDrawingSaveIpcHandler }
