'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { isManagedPackagePath } = require('./official-map-install.cjs')
const { isPackageIdentityCurrent, verifyPackageAttestation } = require('./official-map-package.cjs')

const MAX_AGE_MS = 5 * 60 * 1000
// Linux statfs magic numbers for ext, XFS, btrfs and tmpfs. Unknown storage
// (including network mounts) and platforms with birth-time ctime rehash every time.
const LOCAL_TYPES = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994])

/** Only a managed, singly linked local Discovery file can reuse a recent hash. */
function proofKey(directory, pack) {
  const { packagePath, attestation } = pack
  if (!directory || os.platform() !== 'linux' || pack.mapId !== 'official_discovery_topo' ||
      pack.sourceType !== 'mbtiles' || !isPackageIdentityCurrent(packagePath, attestation) ||
      !isManagedPackagePath(directory, pack) || typeof attestation.sha256 !== 'string') return null
  try {
    const stat = fs.lstatSync(packagePath, { bigint: true })
    // Consecutive writes within one filesystem clock tick may share ctime.
    if (stat.nlink !== 1n || stat.ino <= 0n || stat.dev <= 0n || stat.ctimeNs <= 0n ||
        Date.now() - Number(stat.ctimeMs) < 1000 ||
        stat.mtimeNs <= 0n || fs.realpathSync.native(packagePath) !== packagePath ||
        !LOCAL_TYPES.has(fs.statfsSync(packagePath).type)) return null
    return JSON.stringify([packagePath, pack.id, attestation.version, attestation.schemaVersion,
      attestation.decoderPolicy, attestation.identity, attestation.sha256])
  } catch {
    return null
  }
}

/** One successful whole-file SHA per proxy, never a saved view or an on-disk proof. */
function createDiscoveryPackageProof(userDataPath) {
  const directory = userDataPath && path.resolve(userDataPath, 'official-map-packages')
  let proof = null

  /** Fixed lifetime on both clocks. A wall clock rollback also withdraws the proof. */
  function fresh(entry, key) {
    const now = Date.now()
    if (!entry || entry.key !== key || now < entry.lastSeen || now - entry.wall >= MAX_AGE_MS ||
        performance.now() - entry.start >= MAX_AGE_MS) return false
    entry.lastSeen = now
    return true
  }

  return {
    clear() { proof = null },
    current(pack, entry) {
      return entry ? fresh(entry, proofKey(directory, pack)) : isPackageIdentityCurrent(pack.packagePath, pack.attestation)
    },
    async verify(pack, viewSignal, packageSignal) {
      const key = proofKey(directory, pack)
      if (key && fresh(proof, key)) return proof
      proof = null
      // A newer view may use this hash once complete, after loading its own
      // settings and matching the live identity again. Mutation cancels both.
      const signal = key ? packageSignal : viewSignal
      const verified = await verifyPackageAttestation(pack.packagePath, pack.attestation, signal)
      signal.throwIfAborted()
      if (!verified || (key && key !== proofKey(directory, pack))) {
        throw new Error('Official map package no longer matches its validation. Save Settings to validate it again.')
      }
      if (key) {
        const wall = Date.now()
        proof = { key, wall, lastSeen: wall, start: performance.now() }
      }
      return proof
    },
  }
}

module.exports = { createDiscoveryPackageProof }
