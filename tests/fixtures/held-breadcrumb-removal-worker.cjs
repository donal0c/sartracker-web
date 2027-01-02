'use strict'

/** The real removal reader, held until the test creates a file, so cleanup can be caught overtaking it. */
const { existsSync } = require('node:fs')
const path = require('node:path')
const { workerData } = require('node:worker_threads')

const hold = path.join(path.dirname(workerData.databasePath), 'hold-removal-reader')
while (existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
require('../../electron/breadcrumb-removal-worker.cjs')
