const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { isRendererFaultReason } = require('./crash-log.cjs')

const readers = new WeakSet()
const LOAD_TIMEOUT_MS = 15_000
const ERR_ABORTED = -3
// Keep attribution readable and section links usable. The navigation guards
// below enforce isolation independently of these desktop-only affordances.
const OFFLINE_STYLE = `
  a[href]:not([href^="#"]) {
    interactivity: inert;
    pointer-events: none;
    color: inherit;
    text-decoration: none;
  }
  a[href]:not([href^="#"])::after { content: " (online only)"; }
`

/** Help has no application bridge and cannot answer mission teardown requests. */
function isManualWindow(window) {
  return readers.has(window)
}

/**
 * The ordinary browser link is a signal only. Never let the renderer create
 * the window, set its preferences or supply the file that Electron reads.
 */
function installOperatorManual({ owner, BrowserWindow, rendererUrl, development, reportFailure }) {
  const link = new URL('./manual/index.html', rendererUrl).href
  const file = path.join(__dirname, '..', development ? 'public' : 'dist', 'manual', 'index.html')
  const source = pathToFileURL(file).href
  let reader = null
  let loading = false

  /** Clear ownership first so a cancelled load cannot report against a later reader. */
  function dispose() {
    const previous = reader
    reader = null
    if (previous && !previous.isDestroyed()) previous.destroy()
  }

  /** A failed or crashed reader must leave the map available for another try. */
  function fail(window) {
    if (window !== reader || owner.isDestroyed()) return
    dispose()
    reportFailure()
  }

  /** Internal fragment jumps stay in the document and do not trigger navigation. */
  async function open() {
    let window = reader
    try {
      if (window) {
        if (loading) return
        if (window.isMinimized()) window.restore()
        window.focus()
        return
      }
      window = new BrowserWindow({
        title: 'SAR Tracker Operator Manual',
        width: 1100,
        height: 800,
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
          partition: 'operator-manual',
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
        },
      })
      reader = window
      loading = true
      readers.add(window)
      window.once('closed', () => {
        if (reader === window) reader = null
      })
      const contents = window.webContents
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
        contents.on(name, (event) => event.preventDefault())
      }
      contents.on('render-process-gone', (_event, details) => {
        if (isRendererFaultReason(details?.reason)) fail(window)
      })
      contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
        // A second reload cancels the previous one. An aborted first open
        // still needs a visible failure because there is no manual on screen.
        if (isMainFrame && (loading || code !== ERR_ABORTED)) fail(window)
      })
      // A stalled local read must not leave every later Help click waiting forever.
      const deadline = setTimeout(() => fail(window), LOAD_TIMEOUT_MS)
      try {
        await window.loadURL(source)
        if (window === reader) await contents.insertCSS(OFFLINE_STYLE)
      } finally {
        clearTimeout(deadline)
      }
      if (window !== reader) return
      // Reload replaces the document and its injected CSS. A stale insertion
      // must not close a newer document if the operator reloads twice.
      let revision = 0
      contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
        if (isMainFrame && !isSameDocument) revision++
      })
      contents.on('dom-ready', async () => {
        if (window !== reader) return
        const current = revision
        try {
          await contents.insertCSS(OFFLINE_STYLE)
        } catch {
          if (current === revision) fail(window)
        }
      })
      loading = false
      window.show()
    } catch {
      fail(window)
    }
  }

  owner.once('closed', dispose)
  owner.webContents.setWindowOpenHandler(({ url }) => {
    if (url === link) void open()
    return { action: 'deny' }
  })
}

module.exports = { installOperatorManual, isManualWindow }
