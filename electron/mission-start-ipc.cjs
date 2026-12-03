'use strict'

/**
 * The main-process IPC boundary for starting a mission: creating it, with
 * the Start selection captured at the click, and keeping the store told what
 * that selection currently stands on [DON-402].
 */

const MAX_MISSION_NAME_BYTES = 1_024
const MAX_MISSION_START_TIME_BYTES = 64
const MAX_MISSION_NOTES_BYTES = 2_000
const MAX_INITIAL_PARTICIPANT_ROWS = 10_000

/**
 * Registers mission creation and the Start selection basis report. The
 * report covers what only the Start screen knows (which boxes are ticked);
 * a change on the tracking server is caught by the store from the device
 * list the main process saw, whatever order these messages arrive in.
 */
function registerMissionStartIpcHandlers({ ipcMain, channels, missionStore, validateIpcSender }) {
  ipcMain.handle(channels.createMission, (event, input) => {
    validateIpcSender(event)
    return missionStore.createMission(normalizeMissionCreateForIpc(input))
  })
  ipcMain.handle(channels.noteStartSelectionBasis, (event, basis) => {
    validateIpcSender(event)
    return missionStore.noteStartSelectionBasis(basis)
  })
}

/** Validates the mission name at the main-process IPC boundary before dispatch. */
function normalizeMissionCreateForIpc(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Mission creation input is invalid.')
  }
  const allowedKeys = new Set(['name', 'start_time', 'notes', 'initial_participants'])
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new Error('Mission creation input contains an unsupported field.')
    }
  }
  const name = input.name
  if (typeof name !== 'string' || name.trim() === ''
    || Buffer.byteLength(name, 'utf8') > MAX_MISSION_NAME_BYTES
    || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error(`Mission name is required and must fit within ${MAX_MISSION_NAME_BYTES} UTF-8 bytes.`)
  }
  const output = { name }
  if (input.start_time !== undefined) {
    if (typeof input.start_time !== 'string'
      || Buffer.byteLength(input.start_time, 'utf8') > MAX_MISSION_START_TIME_BYTES
      || /[\u0000-\u001f\u007f]/u.test(input.start_time)) {
      throw new Error('Mission start time is invalid.')
    }
    output.start_time = input.start_time
  }
  if (input.notes !== undefined) {
    if (input.notes !== null && (typeof input.notes !== 'string'
      || Buffer.byteLength(input.notes, 'utf8') > MAX_MISSION_NOTES_BYTES
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.notes))) {
      throw new Error('Mission notes are invalid.')
    }
    output.notes = input.notes
  }
  if (input.initial_participants !== undefined) {
    output.initial_participants = normalizeInitialParticipantsForIpc(input.initial_participants)
  }
  return output
}

/**
 * Bounds the Start selection at the main-process IPC boundary. The store
 * validates each identifier and checks the basis is still current [DON-402].
 */
function normalizeInitialParticipantsForIpc(selection) {
  const isText = (value, limit) => typeof value === 'string' && value.length <= limit
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0
  const basis = selection?.basis
  if (selection === null || typeof selection !== 'object'
    || basis === null || typeof basis !== 'object'
    || !isText(basis.server_url, 2048) || !isText(basis.login, 512)
    || !isCount(basis.connection_number) || !isCount(basis.selection_version)
    || !isText(selection.selected_by, 512)
    || !Array.isArray(selection.groups) || selection.groups.length > MAX_INITIAL_PARTICIPANT_ROWS
    || !Array.isArray(selection.devices) || selection.devices.length > MAX_INITIAL_PARTICIPANT_ROWS) {
    throw new Error('Mission start selection is invalid.')
  }
  return {
    basis: {
      server_url: basis.server_url,
      login: basis.login,
      connection_number: basis.connection_number,
      selection_version: basis.selection_version,
    },
    selected_by: selection.selected_by,
    groups: selection.groups.map((group) => {
      if (group === null || typeof group !== 'object' || !isText(group.traccar_group_id, 256)
        || !isText(group.name, 1024) || !Array.isArray(group.member_device_ids)
        || group.member_device_ids.length > MAX_INITIAL_PARTICIPANT_ROWS
        || !group.member_device_ids.every((deviceId) => isText(deviceId, 256))) {
        throw new Error('Mission start selection is invalid.')
      }
      return {
        traccar_group_id: group.traccar_group_id,
        name: group.name,
        member_device_ids: [...group.member_device_ids],
      }
    }),
    devices: selection.devices.map((device) => {
      if (device === null || typeof device !== 'object' || !isText(device.traccar_device_id, 256)) {
        throw new Error('Mission start selection is invalid.')
      }
      return { traccar_device_id: device.traccar_device_id }
    }),
  }
}

module.exports = { registerMissionStartIpcHandlers }
