'use strict'

const { createHash } = require('node:crypto')

const { showTime } = require('./closed-edit-description.cjs')
const { fetchFromSameServer } = require('./traccar-fetch.cjs')
const { MAX_REPLY_BYTES, answersRequest, describeTrackingRequest, hasUsablePosition, parseTrackingReply } = require('./tracking-reply.cjs')
const { readUsablePositionTime } = require('./usable-position.cjs')

const MINUTE = 60_000
const NEEDED_TRIES = 3
const NEEDED_MS = 15 * MINUTE
/** Retries within one attempt are one try. */
const TRY_GAP_MS = MINUTE
/** No wider than an ordinary history request, so a refusal is not about its size. */
const PIECE_MS = 2 * 60 * MINUTE
const MAX_PIECES = 1_000
/** Other trackers asked about one period before giving up on it. */
const MAX_COMPARED = 10
const REQUEST_MS = 10_000
const CHECK_MS = 3 * MINUTE
const MAX_LEDGER = 500
/** Names and position times kept from the replies during one check. More than this ends it. */
const MAX_REMEMBERED = 500_000
/** How long a check's answer can be relied on. Ordinary replies are read in full only during this time. */
const GRANTED_MS = 5 * MINUTE
/** The server understood the request and will not give this tracker's history. */
const REFUSED = new Set([400, 404, 410])
/** What is refused when the server will not give everyone's positions now, or its list of trackers. */
const POSITIONS = 'every position'
const ROSTER = 'the list of trackers'
const CHANGED = 'The tracking server or its login failed, changed its answers or refused something else, during this check or since the last one. Check again.'
const SUBJECTS = { positions: POSITIONS, roster: ROSTER }

/**
 * Asks the tracking server, from the main process, whether missing history can
 * still be had. Refusals do not prove a loss: a tracker hidden from this
 * account is refused in the same way. They only show that normal recovery has
 * been tried for long enough, by a server that works for other trackers. What
 * was lost, and how that is known, stays the admin's own statement [DON-220].
 *
 * @param {{
 *   readConnection: () => Promise<{ baseUrl: string, token?: string, email?: string, password?: string } | null>,
 *   fetchFn?: typeof fetch, monotonic?: () => number, now?: () => Date,
 * }} options
 */
function createLostHistoryCheck({ readConnection, fetchFn = (...request) => fetch(...request), monotonic = () => performance.now(), now = () => new Date() }) {
  // Refusals so far, by tracker and start of the missing period, or how often it was said to be empty. Kept in memory:
  // after a restart the server has to be asked again.
  const ledger = new Map()
  // Counts what happened, in order. Two things can share one reading of the clock.
  let step = 0
  // Trackers, and the two lists above, that were refused: null until a check has read a good answer
  // from them, then the step at which it did. A refusal from before then may have been about the whole server.
  const doubts = new Map()
  // The trackers whose history the latest check was about. Being refused those is no news.
  let lost = new Set()
  // The step at which the server last gave something it had refused.
  let changedItsMind = 0
  // Undefined until the server is first asked here; refusals already counted then still hold.
  let login
  // The check that is asking now: what was relied on before it, and what was said during it.
  let asking = null
  // Moves on with every check and everything that is not proof, so that what an
  // earlier check found can never be used after.
  let generation = 0
  // What the latest check that allowed something relies on.
  let granted = null

  /**
   * Hears everything ordinary tracking was told. Call it when a reply starts,
   * and for a 200 again with the whole text; 0 means that there was no complete
   * answer, whoever gave up. What an earlier check allowed lasts only while
   * every reply either proves again that the server works, or is one more
   * refusal of the lost history itself. Anything else ends it, for good.
   */
  function note(url, status, text) {
    const request = describeTrackingRequest(url)
    const isRefusal = REFUSED.has(status)
    // Taken at its word before the rest arrives, because history that may be back must stop Finish at once.
    if (request.kind === 'history' && status >= 200 && status < 300) unsettle(request)
    if (status === 200 && text === undefined) return
    if (isRefusal && SUBJECTS[request.kind] !== undefined) refused(SUBJECTS[request.kind])
    if (isRefusal && request.kind === 'history') {
      refused(request.deviceId)
      unsettle(request, 'refused')
      count(request.deviceId, request.from, 'refused')
      if (lost.has(request.deviceId)) return
    }
    // An account may be kept from groups, and an older server may not have them.
    if (request.kind === 'groups' && (isRefusal || status === 403)) return
    // With nothing to end, a good reply is not read: only a check's own questions count as proof.
    if (status === 200 && asking === null && !isGranted()) return
    if (status === 200 && stillProves(request, parseTrackingReply(text))) return
    end()
  }

  /** True when a reply is what was asked for, and agrees with everything relied on so far. */
  function stillProves(request, value) {
    if (!answersRequest(request, value)) return false
    if (request.kind === 'positions') return hasUsablePosition(value)
    if (request.kind === 'history' && value.length > 0 && !hasUsablePosition(value)) return false
    const fact = readFact(request, value)
    if (asking === null) return agrees(fact, granted)
    // The check may rely on this only later, so it is held against the whole check at its end.
    asking.remember(fact)
    return agrees(fact, asking.before)
  }

  /** Ends whatever a check allowed, and spoils one that is still asking. */
  function end() {
    generation += 1
  }

  function isGranted() {
    return granted !== null && granted.generation === generation && monotonic() <= granted.until
  }

  function refused(subject) {
    if (doubts.size >= MAX_LEDGER && !doubts.has(subject)) doubts.delete(doubts.keys().next().value)
    doubts.set(subject, null)
  }

  /** Only for an answer a check asked for and read in full. */
  function worked(subject) {
    step += 1
    if (doubts.get(subject) === null) doubts.set(subject, step)
  }

  /**
   * Hears one answer about a period of one tracker. Every remembered answer that
   * it touches, even at one shared edge, and that is not the same one, no longer
   * holds. Without an `answer`, the server may have given history, which is the
   * same as nothing that is remembered.
   */
  function unsettle({ deviceId, from, to }, answer) {
    step += 1
    for (const [key, entry] of ledger) {
      if (entry.deviceId !== deviceId || to < entry.from || entry.answer === answer) continue
      if (from <= entry.from) {
        ledger.delete(key)
        changedItsMind = step
      } else {
        // Later than where the missing period starts. Only the period itself says whether it is inside.
        entry.changedFrom = Math.min(entry.changedFrom, from)
      }
    }
  }

  /** True when the server has answered differently about any of this missing period since this answer was first given. */
  function hasChanged(gap, entry) {
    return entry.changedFrom <= Date.parse(gap.missingTo)
  }

  /** Drops refusals from before the server changed its answer about anything. True when there were any. */
  function forgetDoubtful(missing) {
    const entries = missing.map((gap) => [gap, ledgerKey(gap.deviceId, gap.missingFrom)])
      .map(([gap, key]) => ({ gap, key, entry: ledger.get(key) })).filter(({ entry }) => entry !== undefined)
    if (entries.some(({ gap, entry }) => hasChanged(gap, entry))) changedItsMind = step += 1
    const until = Math.max(changedItsMind, ...[...doubts].map(([subject, at]) => lost.has(subject) ? 0 : at ?? 0))
    const old = entries.filter(({ entry }) => entry.step <= until)
    for (const { key } of old) ledger.delete(key)
    return old.length > 0
  }

  function forgetAll() {
    ledger.clear()
    doubts.clear()
  }

  function count(deviceId, from, answer) {
    const key = `${deviceId}|${from}`
    const at = monotonic()
    const entry = ledger.get(key)
    if (entry === undefined) {
      if (ledger.size >= MAX_LEDGER) ledger.delete(ledger.keys().next().value)
      step += 1
      const created = { deviceId, from, answer, changedFrom: Infinity, step, tries: 1, first: at, last: at, firstAt: now().toISOString() }
      ledger.set(key, created)
      return created
    }
    if (at - entry.last >= TRY_GAP_MS) {
      entry.tries += 1
      entry.last = at
    }
    return entry
  }

  /** Forgets every refusal when the server or login has changed, or may have. */
  async function settingsSaved() {
    end()
    if (login === undefined) forgetAll()
    await readCurrentConnection()
  }

  async function readCurrentConnection() {
    const connection = await readConnection()
    const next = connection === null ? null : createHash('sha256').update(JSON.stringify(connection)).digest('hex')
    if (login !== undefined && next !== login) forgetAll()
    login = next
    return connection
  }

  /**
   * With `signed`, this is the last check before Finish. It goes on from the
   * evidence that was signed: that has to hold until this starts, and every
   * reply from then on has to agree with it too.
   *
   * @param {{ missing: readonly object[], trackers: readonly { device_id: string, name: string }[] }} request
   * @param {object} [signed]
   * @returns {Promise<{ ready: boolean, blocked: string | null, evidence?: object }>}
   */
  async function check({ missing, trackers }, signed) {
    if (asking !== null) return blocked('The tracking server is already being asked. Wait a moment.')
    if (signed !== undefined && !isCurrent(signed)) return blocked(CHANGED)
    const facts = []
    let size = 0
    const mine = {
      before: signed === undefined ? null : granted, facts,
      remember(fact) {
        if (fact === null) return
        facts.push(fact)
        size += 1 + (fact.names ?? fact.times).size
        if (size > MAX_REMEMBERED) end()
      },
    }
    asking = mine
    try {
      return await ask(missing, trackers)
    } finally {
      if (asking === mine) asking = null
    }
  }

  async function ask(missing, trackers) {
    // Only this check's own success can allow anything from here on.
    end()
    const { before, facts, remember } = asking
    const started = generation
    lost = new Set(missing.map((gap) => gap.deviceId))
    const connection = await readCurrentConnection()
    if (connection === null) return blocked('Tracking is not connected. Check the tracking server in Settings.')
    const overall = AbortSignal.timeout(CHECK_MS)
    const request = (path, params) => send(connection, path, params, overall)

    const roster = await request('/api/devices')
    const problem = describeProblem(roster.status)
    if (problem !== null) return blocked(problem)
    worked(ROSTER)
    const names = readNames(roster.body)
    remember({ names })
    // These show that it is the right server, so they have to stay as they are.
    const matched = trackers.filter((tracker) => names.get(tracker.device_id) === plain(tracker.name)).map((tracker) => tracker.device_id)
    if (matched.length === 0) {
      return blocked('None of this search’s trackers are on this server. It may be a different or rebuilt server, so this cannot be treated as one lost tracker.')
    }

    const others = [...new Set([...trackers.map((tracker) => tracker.device_id), ...names.keys()])].filter((id) => names.has(id) && !lost.has(id))
    if (others.length === 0) {
      return blocked('There is no other tracker on this server to compare with, so SAR Tracker cannot tell one lost tracker from a server problem.')
    }
    /** Asks for another tracker's history. Answers why it does not work, or when it was usable. */
    async function askOther(deviceId, period) {
      const reply = await request('/api/positions', { deviceId, ...period })
      if (REFUSED.has(reply.status)) {
        refused(deviceId)
        return { fault: 'The server refuses history for other trackers too. That is a server problem, not one lost tracker.' }
      }
      const asked = { kind: 'history', deviceId, from: Date.parse(period.from), to: Date.parse(period.to) }
      if (reply.began) unsettle(asked)
      if (reply.status !== 200) return { fault: describeProblem(reply.status) }
      const fact = readFact(asked, reply.body)
      remember(fact)
      if (fact.times.size > 0 || reply.body.length === 0) worked(deviceId)
      return { fault: null, fact }
    }

    const comparedWith = new Set()
    const witnesses = []
    const compared = new Set()
    /**
     * Why the server cannot be shown to hold this period for any other tracker,
     * or null. An empty answer shows nothing: a server that lost everything
     * gives the same one.
     */
    async function compare(period) {
      const key = `${period.from}|${period.to}`
      if (compared.has(key)) return null
      for (const id of [...new Set([...comparedWith, ...others])].slice(0, MAX_COMPARED)) {
        const { fault, fact } = await askOther(id, period)
        if (fault !== null) return fault
        if (fact.times.size === 0) continue
        comparedWith.add(id)
        witnesses.push(fact)
        compared.add(key)
        return null
      }
      return `No other tracker that was asked has a usable position on the server from ${showTime(period.from)} to ${showTime(period.to)}. Without one, SAR Tracker cannot tell one lost tracker from a server that lost everyone’s history.`
    }

    const recorded = new Set(trackers.map((tracker) => tracker.device_id))
    const found = []
    // One answer for each lost tracker. Two may be the moment at which it comes back.
    const answers = new Map()
    let pieces = 0
    for (const gap of missing) {
      const who = `${gap.deviceName ?? 'Device'} (${gap.deviceId})`
      const periods = splitPeriod(gap.missingFrom, gap.missingTo)
      pieces += periods.length
      if (pieces > MAX_PIECES) return blocked('Too much history is missing to check this way. Contact SAR Tracker support.')
      const whole = { deviceId: gap.deviceId, from: Date.parse(gap.missingFrom), to: Date.parse(gap.missingTo) }
      for (const period of periods) {
        const reply = await request('/api/positions', { deviceId: gap.deviceId, ...period })
        // An empty answer finishes an ordinary download. One that cannot be saved,
        // because the search has no record of the tracker, would wait for ever.
        const none = reply.status === 200 && reply.body.length === 0 && !recorded.has(gap.deviceId)
        if (reply.status === 200 && !none) {
          unsettle(whole)
          return blocked(recorded.has(gap.deviceId)
            ? `The server now answers for ${who}. Press Try again and let the tracks load.`
            : `The server still has tracks for ${who}. Add them to this search again while the tracker is reporting.`)
        }
        // It gave something else or unreadable, so it may hold the history after all.
        if (reply.began && !none) unsettle(whole)
        if (!none && !REFUSED.has(reply.status)) return blocked(`${who}: ${describeProblem(reply.status)}`)
        const answer = none ? 'none' : 'refused'
        unsettle({ deviceId: gap.deviceId, from: Date.parse(period.from), to: Date.parse(period.to) }, answer)
        if ((answers.get(gap.deviceId) ?? answer) !== answer) {
          unsettle(whole)
          return blocked(`The server refuses some of the missing history of ${who} and answers for the rest, so its answer may be changing. Wait, then check again.`)
        }
        answers.set(gap.deviceId, answer)
        const fault = await compare(period)
        if (fault !== null) return blocked(fault)
      }
      if (periods.length === 0) return blocked(`The tracks for ${who} are about to finish loading. Press Try again.`)
      found.push({ ...gap, answer: answers.get(gap.deviceId), listed: names.has(gap.deviceId) })
    }

    // Every other tracker that was refused has to work again before refusals count.
    for (const id of others) {
      if (doubts.get(id) !== null) continue
      const { fault } = await askOther(id, splitPeriod(missing[0].missingFrom, missing[0].missingTo)[0])
      if (fault !== null) return blocked(fault)
      if (doubts.get(id) === null) return blocked(describeProblem(0))
    }
    if (doubts.get(POSITIONS) === null) {
      const { status, body } = await request('/api/positions')
      if (REFUSED.has(status)) return blocked('The server refuses everyone’s current positions. That is a server problem, not one lost tracker.')
      if (status !== 200 || !hasUsablePosition(body)) return blocked(describeProblem(status === 200 ? 0 : status))
      worked(POSITIONS)
    }
    // Nothing below waits, so ordinary tracking cannot be told anything else in between.
    const restarted = forgetDoubtful(missing)
    const gaps = found.map((gap) => {
      const entry = count(gap.deviceId, Date.parse(gap.missingFrom), gap.answer)
      return { ...gap, entry, tries: entry.tries, firstAt: entry.firstAt }
    })

    const waits = gaps.map(({ entry }) => Math.max(NEEDED_MS - (monotonic() - entry.first), entry.tries >= NEEDED_TRIES ? 0 : TRY_GAP_MS))
    const wait = Math.max(...waits)
    if (wait > 0) {
      const minutes = Math.ceil(wait / MINUTE)
      const tries = Math.min(...gaps.map((gap) => gap.tries))
      return blocked(`The server must refuse at least ${NEEDED_TRIES} times over ${NEEDED_MS / MINUTE} minutes, in case this is a passing fault. So far: ${tries}.${restarted ? ' The count started again, because the server had refused something else too or changed its answer.' : ''} Keep SAR Tracker running and check again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`)
    }
    const relied = {
      witnesses: [...before?.witnesses ?? [], ...witnesses],
      names: new Map([...before?.names ?? [], ...[...comparedWith, ...lost, ...matched].map((id) => [id, names.get(id)])]),
    }
    const isSteady = facts.every((fact) => agrees(fact, before) && agrees(fact, relied))
    if (generation !== started || !isSteady) return blocked(CHANGED)
    // Together, so that no reply in between is held against a check that is already over.
    granted = { ...relied, generation, until: monotonic() + GRANTED_MS }
    asking = null
    return { ready: true, blocked: null, evidence: { gaps, comparedWith: [...comparedWith], checkedAt: now().toISOString(), generation } }
  }

  /**
   * False once there has been another check or anything that is not proof, the
   * settings were saved, the computer slept, too long has passed, or the server
   * has answered differently about any part of these periods.
   */
  function isCurrent(evidence) {
    return isGranted() && evidence.generation === generation
      && evidence.gaps.every((gap) => ledger.get(ledgerKey(gap.deviceId, gap.missingFrom)) === gap.entry && !hasChanged(gap, gap.entry))
  }

  async function send(connection, path, params, overall) {
    const url = new URL(`${connection.baseUrl.replace(/\/+$/u, '')}${path}`)
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value)
    // Once it starts to give something, the server may hold what was asked for, even if the rest never comes.
    let began = false
    try {
      const response = await fetchFromSameServer(fetchFn, url.href, {
        headers: {
          Accept: 'application/json',
          Authorization: connection.token
            ? `Bearer ${connection.token}`
            : `Basic ${Buffer.from(`${connection.email}:${connection.password}`).toString('base64')}`,
        },
        signal: AbortSignal.any([overall, AbortSignal.timeout(REQUEST_MS)]),
      })
      began = response.status >= 200 && response.status < 300
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined)
        return { status: response.status, began }
      }
      // Success means exactly what was asked for. A login page or a cut-off reply is a fault.
      const body = parseTrackingReply(await readStart(response, MAX_REPLY_BYTES))
      return answersRequest(describeTrackingRequest(url.href), body) ? { status: 200, body, began } : { status: 0, began }
    } catch {
      return { status: 0, began }
    }
  }

  return { note, check, isCurrent, settingsSaved, end }
}

/** Reads at most this many bytes, then drops the rest of the reply. */
async function readStart(response, limit) {
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  while (size <= limit) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks).toString('utf8')
    chunks.push(value)
    size += value.byteLength
  }
  await reader.cancel().catch(() => undefined)
  return Buffer.concat(chunks).toString('utf8')
}

/** Equal parts, so that no sliver is left over that would be too short to hold a position. */
function splitPeriod(from, to) {
  const start = Date.parse(from)
  const length = Date.parse(to) - start
  const parts = Math.max(0, Math.ceil(length / PIECE_MS))
  const edge = (index) => new Date(start + Math.round(length * index / parts)).toISOString()
  return Array.from({ length: parts }, (_, index) => ({ from: edge(index), to: edge(index + 1) }))
}

/** What a good reply says about things a check can rely on, or null. */
function readFact({ kind, deviceId, from, to }, value) {
  if (kind === 'roster') return { names: readNames(value) }
  return kind === 'history' ? { deviceId, from, to, times: new Set(value.map(readUsablePositionTime).filter((at) => at !== null)) } : null
}

/** False when a reply contradicts what is relied on: another name in the list, or a position that has gone. */
function agrees(fact, relied) {
  if (fact === null || relied === null) return true
  if (fact.names !== undefined) return [...relied.names].every(([id, name]) => fact.names.get(id) === name)
  return relied.witnesses.every((witness) => {
    if (witness.deviceId !== fact.deviceId || witness.to < fact.from || witness.from > fact.to) return true
    for (const at of witness.times) {
      if (at >= fact.from && at <= fact.to && !fact.times.has(at)) return false
    }
    return true
  })
}

function readNames(roster) {
  return new Map(roster.map((device) => [String(device.id), plain(device.name)]))
}

/** Why an answer says nothing about one tracker, or null when the server answered. */
function describeProblem(status) {
  if (status === 200) return null
  return status === 401 || status === 403
    ? 'The tracking server refused the login, or this account may not see the tracker. That is not a lost track. Check the login in Settings.'
    : 'The tracking server could not be reached or reported a fault. Wait for it to work, then check again.'
}

function blocked(reason) {
  return { ready: false, blocked: reason }
}

function ledgerKey(deviceId, from) {
  return `${deviceId}|${Date.parse(from)}`
}

function plain(name) {
  return String(name ?? '').normalize('NFC').trim()
}

module.exports = { createLostHistoryCheck }
