const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { writeFileDurably, removeFileDurably } = require('./durable-file.cjs')

const allowed = new Set([
  'render_process_gone', 'renderer_unresponsive', 'renderer_drain_overdue',
  'renderer_teardown_blocked', 'renderer_restore_blocked', 'fatal_restart_blocked',
  'uncaught_exception', 'unhandled_rejection', 'startup_failure', 'operator_manual_failed',
  'clean_exit_marker_unavailable', 'app_quit_refused', 'external_url_open_failed',
  'archive_cleanup_restart_failed', 'map_import_cleanup_failed', 'map_import_blocked_active_mission',
  'map_preview_failed', 'map_preparation_failed', 'renderer_lazy_screen_failed',
  'renderer_tracking_cache_write_failed', 'renderer_tracking_deferred_persistence_failure',
  'renderer_tracking_mission_persistence_failed', 'renderer_tracking_source_update_failed',
  'renderer_map_renderer_unavailable', 'renderer_map_overlay_sync_failed',
  'renderer_replay_map_render_failed', 'renderer_exact_dot_read_failed',
  'renderer_exact_dot_history_draw_failed', 'renderer_participant_history_unavailable',
  'renderer_operational_shell_render_failed', 'gpx_watched_folders_backup_failed',
  'gpx_watched_folders_load_failed', 'gpx_watched_folders_save_failed', 'renderer_drain_escalation_failed',
  'archive_cleanup_restart_lease_failed', 'startup_failure_window_failed',
])

const lifetime = 48 * 60 * 60 * 1000
// Public, write-only Sentry client key. Never send local logs or SDK context.
const endpoint = 'https://o4512690405703680.ingest.de.sentry.io/api/4512690428117072/envelope/'

/** One destination, no cookies, credentials, redirects or automatic context. */
async function deliver(body, signal) {
  if (process.env.SARTRACKER_ELECTRON_BLOCK_NETWORK === '1') return 503
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', credentials: 'omit', body, signal,
    headers: {
      'Content-Type': 'application/x-sentry-envelope',
      'X-Sentry-Auth': 'Sentry sentry_version=7, sentry_key=bedbfefd38def065ffa22718b725071a',
    },
  })
  await response.body?.cancel().catch(() => {})
  return response.status
}

/** Rebuild persisted entries field by field. Never forward arbitrary file data. */
function clean(row, now) {
  if (!allowed.has(row?.code) || !Number.isSafeInteger(row.time) ||
      row.time > now + 300000 || now - row.time >= lifetime ||
      typeof row.id !== 'string' || !/^[a-f0-9]{32}$/u.test(row.id) ||
      typeof row.version !== 'string' || row.version.length > 50 ||
      !/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.\d+)+)?$/u.test(row.version)) return []
  return [{ code: row.code, time: row.time, id: row.id, warning: row.warning === true, version: row.version }]
}

/** Only an approved code, time and build metadata can leave this process. */
function envelope(row, packaged) {
  const event = {
    event_id: row.id, message: row.code, timestamp: row.time / 1000,
    level: row.warning ? 'warning' : 'error', platform: 'node',
    environment: packaged ? 'production' : 'development',
    release: 'sar-tracker-desktop@' + row.version,
    tags: { component: 'desktop', os: process.platform },
    fingerprint: ['desktop', row.code],
  }
  return [{ event_id: row.id }, { type: 'event' }, event].map(item => JSON.stringify(item)).join('\n') + '\n'
}

/** Local logging never waits for the optional, bounded delivery queue. */
function createReporting({ dir, local, version, packaged, send = deliver }) {
  const file = path.join(dir, 'error-reporting.json')
  let enabled = false
  let stopped = false
  let queue = []
  let retry
  let pending
  let controller
  let delay = 60000
  let unreadable = false
  let loaded = false
  let closing = false
  const early = new Map()
  const last = new Map()
  const ready = (async () => {
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.size > 16384) throw Error()
      const state = JSON.parse(await fs.readFile(file, 'utf8'))
      if (state.enabled !== true || !Array.isArray(state.queue)) throw Error()
      queue = state.queue.slice(-30).flatMap(row => clean(row, Date.now()))
      enabled = true
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable = true
    } finally { loaded = true }
  })()
  let writes = ready
  /** Serialize atomic snapshots so stale work cannot undo withdrawal. */
  function save() {
    const snapshot = enabled ? JSON.stringify({ enabled, queue }) : null
    const write = writes.then(() => snapshot ? writeFileDurably(file, snapshot) : removeFileDurably(file))
    writes = write.catch(() => console.warn('Could not save error reporting state.'))
    return write
  }
  /** One request at a time. Never hold a settings write open across the network. */
  async function drain() {
    while (enabled && !stopped && !closing && queue.length) {
      await writes
      if (!enabled || stopped || closing || !queue.length) return
      const row = queue[0]
      let status = null
      if (clean(row, Date.now()).length) {
        controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 10000)
        try { status = await send(envelope(row, packaged), controller.signal) }
        catch { status = 503 }
        finally { clearTimeout(timeout) }
      }
      if (!enabled || stopped || closing) return
      if (queue[0] !== row) continue
      if (status === 429 || status === 408 || status >= 500) {
        retry = setTimeout(() => { retry = undefined; pump() }, delay)
        retry.unref()
        delay = Math.min(delay * 2, 3600000)
        return
      }
      delay = 60000
      if (status !== null && status >= 400) {
        void Promise.resolve().then(() => local.append({
          level: 'warn', event: 'error_report_rejected', fields: { status },
        })).catch(() => {})
      }
      queue.shift()
      await save().catch(() => {})
    }
  }
  function pump() {
    if (!pending && !retry && !stopped && !closing && enabled && queue.length) {
      pending = drain().finally(() => { pending = undefined; pump() })
    }
  }
  void ready.then(() => {
    for (const [code, entry] of early) enqueue(code, entry.level, entry.time)
    early.clear()
    pump()
  })
  function stop() {
    stopped = true
    clearTimeout(retry)
    retry = undefined
    controller?.abort()
  }
  let changing = false
  async function set(value) {
    await ready
    if (changing || typeof value !== 'boolean') throw Error('Invalid reporting change')
    changing = true
    try {
      if (value && enabled) return true
      stop()
      enabled = value
      queue = []
      last.clear()
      delay = 60000
      await save()
      unreadable = false
      stopped = false
      return enabled
    } catch {
      enabled = false
      unreadable = true
      throw Error('Could not save reporting choice')
    } finally { changing = false }
  }
  /** Queue only if the saved choice was already on before the event. */
  function enqueue(code, level, time) {
    if (enabled && !stopped) {
      if (!last.has(code) || time - last.get(code) >= 60000) {
        last.set(code, time)
        queue = [...queue.slice(-29), { code, time, id: randomUUID().replaceAll('-', ''),
          warning: level === 'warn', version }]
        void save().catch(() => {})
        pump()
      }
    }
  }
  function append(method, input) {
    const result = local[method](input)
    const code = input?.event
    if (allowed.has(code) && ['error', 'warn'].includes(input.level)) {
      if (!loaded) early.set(code, { level: input.level, time: Date.now() })
      else enqueue(code, input.level, Date.now())
    }
    return result
  }
  /** Give local queue writes a short deadline. Never wait for an upload on exit. */
  async function beforeExit() {
    closing = true
    clearTimeout(retry)
    controller?.abort()
    let timer
    try {
      await Promise.race([
        ready.then(() => writes),
        new Promise(resolve => { timer = setTimeout(resolve, 300) }),
      ])
    } finally { clearTimeout(timer) }
  }
  return {
    log: Object.freeze({ ...local, append: input => append('append', input),
      appendDurable: input => append('appendDurable', input) }),
    set, stop, beforeExit,
    status: async () => { await ready; return unreadable ? null : enabled },
    flush: async () => { await ready; pump(); await pending; await writes },
  }
}

/** Cancellation is normal. Distinguish invalid inputs from a failed read or write. */
function mapFailure(error, preview) {
  const reason = typeof error?.message === 'string' ? error.message : ''
  if (/^(Official map package import cancelled|Discovery: Cancelled)\./u.test(reason)) {
    return { level: 'info', event: 'map_import_cancelled', fields: {} }
  }
  const active = reason === 'Discovery: Prepare and save maps outside an active mission.'
  const validation = /Ask for |Choose |must be a regular file|journal sidecar|Preview this Discovery|Finish the current map/u.test(reason)
  return {
    level: active || validation ? 'warn' : 'error',
    event: active ? 'map_import_blocked_active_mission' : preview ? 'map_preview_failed' : 'map_preparation_failed',
    fields: {},
  }
}

/** Grant only after explicit confirmation in the requesting desktop window. */
function reportingHandler({ reporting, validateIpcSender, BrowserWindow, dialog }) {
  let confirming = false
  return async (event, choice) => {
    validateIpcSender(event)
    if (choice === undefined) return reporting.status()
    if (typeof choice !== 'boolean' || confirming) throw Error('Invalid reporting request')
    if (!choice) return reporting.set(false)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.isDestroyed()) return reporting.status()
    confirming = true
    try {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'question', title: 'Error reporting', message: 'Share error reports from this computer?',
        detail: 'Everyone using this SAR Tracker profile will share selected error codes, times, app version and operating system with SAR Tracker support through Sentry in the EU. Sentry receives the network address and is configured to remove it. No mission details or log files are included. Turn off in Settings → Advanced to clear unsent reports.',
        buttons: ['Cancel', 'Turn on reporting'], defaultId: 0, cancelId: 0,
      })
      if (response !== 1 || event.sender.isDestroyed() || owner.isDestroyed()) return reporting.status()
      validateIpcSender(event)
      return reporting.set(true)
    } finally { confirming = false }
  }
}

module.exports = { createReporting, reportingHandler, mapFailure }
