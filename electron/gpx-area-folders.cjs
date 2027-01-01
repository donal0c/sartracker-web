'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { scanAreaTree } = require('./gpx-area-scan.cjs')

/** One plain folder name. Avoid normalized paths that would watch a different folder. */
function allowedName(root, name) {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 255
    && name === name.trim() && !name.startsWith('.') && !name.endsWith('.')
    && !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Cs}]/u.test(name)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name)
    && Buffer.byteLength(path.join(root, name)) <= 4096
}

/** Reject private application data and folders that could expose it. */
function contains(parent, child) {
  const relative = path.relative(parent, child)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

/** Inspect one explicitly saved root. No recursion, file reads or automatic watches. */
async function areaFolderOperation({ root, name, action, userDataPath, record }) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || root.trim() !== root) {
    throw new Error('Choose a plain absolute GPX folder path.')
  }
  const resolved = await fs.realpath(root)
  const profile = await fs.realpath(userDataPath)
  // macOS exposes temporary folders under both /var and /private/var.
  const systemAlias = process.platform === 'darwin' && (root.startsWith('/var/') || root.startsWith('/tmp/'))
    && resolved === '/private' + root
  if ((!systemAlias && resolved !== root) || !(await fs.lstat(root)).isDirectory()
    || contains(profile, resolved) || contains(resolved, profile)
    || path.parse(resolved).root === resolved) {
    throw new Error('Choose a dedicated local GPX folder outside application storage. Drive roots, links and redirected paths such as mapped drives cannot be verified.')
  }
  if (action === 'preview' || action === 'scan') return scanAreaTree(root, action === 'preview')
  if (action === 'list') {
    const names = []
    let incomplete = false
    let scanned = 0
    for await (const entry of await fs.opendir(resolved)) {
      if (++scanned > 5000) { incomplete = true; break }
      if (!entry.isDirectory()) {
        if (!entry.isFile()) incomplete = true
        continue
      }
      if (!allowedName(root, entry.name)) { incomplete = true; continue }
      if (names.length === 100) { incomplete = true; break }
      names.push(entry.name)
    }
    return { names: names.sort((a, b) => a.localeCompare(b)), incomplete }
  }
  if (!allowedName(root, name)) {
    throw new Error('Use one plain folder name up to 255 bytes without a path, leading dot or extra space. The full path must fit 4096 bytes.')
  }
  const child = path.join(root, name)
  if (action === 'create') {
    // Pin the checked directory for creation on the team's Linux desktop.
    const parent = process.platform === 'win32' ? null : await fs.open(resolved, 'r')
    try {
      const base = process.platform === 'linux' ? '/proc/self/fd/' + parent.fd : resolved
      try {
        await record('gpx_area_folder_requested')
      } catch {
        throw new Error('The change record could not be saved. No folder was created. Check disk space and permissions.')
      }
      try {
        if (await fs.realpath(base) !== resolved || await fs.realpath(root) !== resolved) {
          throw new Error('The watched folder changed. Check its location before creating a folder.')
        }
        await fs.mkdir(path.join(base, name), { mode: 0o700 })
      } catch (error) {
        const reason = error.code === 'ENAMETOOLONG' ? 'The folder path is too long. Choose a shorter name or location.' : error.code === 'EEXIST'
          ? 'That name is already in use. Refresh the list or choose another name.'
          : 'Could not create the folder. Check the watched location, disk space and permissions.'
        try {
          await record('gpx_area_folder_failed')
        } catch {
          throw new Error(reason + ' The failure record could not be saved either.')
        }
        throw new Error(reason)
      }
      try {
        // Windows cannot flush directories with fsync. Verify the actual child instead.
        await parent?.sync()
        await verifyAreaFolder(child, resolved, name)
        await record('gpx_area_folder_created')
        return child
      } catch {
        throw new Error('The folder was created but could not be confirmed on disk or in the audit. Check it before continuing.')
      }
    } finally {
      await parent?.close()
    }
  }
  return verifyAreaFolder(child, resolved, name)
}

/** Confirm the new or selected entry is the expected direct child, never a link. */
async function verifyAreaFolder(child, resolved, name) {
  if (!(await fs.lstat(child)).isDirectory() || await fs.realpath(child) !== path.join(resolved, name)) {
    throw new Error('That folder changed or is a link. Refresh the list and check the folder.')
  }
  return child
}

module.exports = { areaFolderOperation, allowedName }
