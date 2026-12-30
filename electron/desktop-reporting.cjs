// Development pilot. Do not forward the existing support files or renderer text.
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
])

/** Construct new events from the approved vocabulary, never spread an SDK event. */
function safeEvent(event, release) {
  if (!allowed.has(event.message)) return null
  return {
    message: event.message, event_id: event.event_id, timestamp: event.timestamp,
    level: event.level === 'error' ? 'error' : 'warning',
    platform: 'javascript', release, environment: 'development',
    tags: { component: 'desktop', os: process.platform },
    fingerprint: ['desktop', event.message],
  }
}

/** A local developer must supply both switches. No SDK load in distributed builds. */
function reportingLog(local, env, packaged, version, load = () => require('@sentry/electron/main')) {
  if (packaged || env.SARTRACKER_ERROR_REPORTING !== '1' ||
      !/^https:\/\/[a-f0-9]{32}@o4512690405703680\.ingest\.de\.sentry\.io\/4512690428117072$/u.test(env.SENTRY_DSN)) return local
  const release = 'sar-tracker-desktop@' + version
  let sdk
  try {
    sdk = load()
    sdk.init({
      dsn: env.SENTRY_DSN, release, environment: 'development',
      defaultIntegrations: false, ipcMode: 0, sendDefaultPii: false,
      enableOpenTelemetrySetup: false, sendClientReports: false,
      enableLogs: false, tracesSampleRate: 0, maxBreadcrumbs: 0,
      beforeSend: event => safeEvent(event, release),
      beforeSendTransaction: () => null,
      transportOptions: { maxAgeDays: 2, maxQueueSize: 30 },
    })
  } catch {
    console.warn('Desktop test reporting unavailable.')
    return local
  }
  const last = new Map()
  /** Never await remote delivery or replace a local failure. */
  function append(method, input) {
    const result = local[method](input)
    try {
      const code = input.event
      if (allowed.has(code) && (input.level === 'warn' || input.level === 'error')) {
        const now = performance.now()
        if (!last.has(code) || now - last.get(code) >= 60000) {
          last.set(code, now)
          sdk.captureMessage(code, input.level === 'warn' ? 'warning' : 'error')
        }
      }
    } catch {
      console.warn('Could not send desktop test report.')
    }
    return result
  }
  return Object.freeze({ ...local, append: input => append('append', input),
    appendDurable: input => append('appendDurable', input) })
}

module.exports = { reportingLog }
