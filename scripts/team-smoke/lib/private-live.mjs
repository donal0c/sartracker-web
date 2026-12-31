import { fork } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const unavailable = { result: 'NOT TESTED', evidence: 'Live check unavailable. Check private inputs and connectivity.' }

/** Only fixed messages and validated aggregate counts may enter shared results. */
function publicRow(message) {
  if (message?.result === 'FAIL') {
    return { result: 'FAIL', evidence: 'Live startup, history or position comparison failed. Investigate privately.' }
  }
  const { total, late } = message?.counts ?? {}
  if (message?.result !== 'PASS' || !Number.isSafeInteger(total) || total < 1
    || !Number.isSafeInteger(late) || late < 0 || late > total) return unavailable
  return { result: 'PASS', evidence: total + '/' + total + ' provider positions stored exactly (' + late
    + ' uploaded late, none pending). 48 h roll back, device added after Start, 7 min live, GET only.' }
}

/** Run the live app and its driver in one owned POSIX process group. */
export async function runPrivateLive(options, timeoutMs) {
  const { app, appArgs, liveConfig, liveSelector } = options
  if (!liveConfig || !liveSelector || process.platform === 'win32') {
    return { result: 'NOT TESTED', evidence: 'Requires private --live-config and --live-selector on the Linux test box.' }
  }
  let runDir
  let child
  let spawned = false
  let exited
  let timer
  let interrupted = 0
  let row = unavailable
  let cleanupFailed = false
  const stop = Promise.withResolvers()
  const interrupt = signal => {
    interrupted = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129
    stop.resolve(unavailable)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) process.on(signal, interrupt)
  try {
    const temp = await realpath(os.tmpdir())
    const out = await realpath(options.out)
    const relative = path.relative(out, temp)
    if (!relative.startsWith('..' + path.sep) && relative !== '..') {
      return { result: 'NOT TESTED', evidence: 'Choose temporary storage outside the results directory.' }
    }
    runDir = await mkdtemp(path.join(temp, 'sartracker-private-live-'))
    child = fork(new URL('./live-worker.mjs', import.meta.url), [], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, TMPDIR: runDir },
    })
    child.on('error', () => stop.resolve(unavailable))
    exited = new Promise(resolve => child.once('exit', () => {
      stop.resolve(unavailable)
      resolve()
    }))
    child.once('message', message => stop.resolve(publicRow(message)))
    await new Promise(resolve => {
      child.once('error', resolve)
      child.once('spawn', () => { spawned = true; resolve() })
    })
    if (spawned && !interrupted) {
      timer = setTimeout(() => stop.resolve({ result: 'NOT TESTED', evidence: 'Live check timed out.' }), timeoutMs)
      child.send({ app, appArgs, runDir, options: { liveConfig, liveSelector } })
      row = await stop.promise
    }
  } catch {
    row = unavailable
  } finally {
    clearTimeout(timer)
    if (spawned) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        await exited
      } catch (error) {
        cleanupFailed = error.code !== 'ESRCH'
      }
    }
    if (runDir && !cleanupFailed) {
      try {
        await rm(runDir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        cleanupFailed = true
      }
    }
    for (const signal of signals) process.off(signal, interrupt)
  }
  if (interrupted) {
    process.exitCode = interrupted
    if (row.result !== 'FAIL') row = { result: 'NOT TESTED', evidence: 'Live check interrupted.' }
  }
  if (cleanupFailed) {
    process.exitCode ||= 1
    row = { result: row.result === 'FAIL' ? 'FAIL' : 'NOT TESTED',
      evidence: row.evidence + ' Private cleanup incomplete. Secure sartracker-private-live-* in temporary storage and check for running processes.' }
  }
  return { ...row }
}
