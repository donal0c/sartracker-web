import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it } from 'vitest'

import { goodReply } from './helpers/synthetic-tracking-server'

type Report = { ready: boolean; blocked: string | null; evidence?: unknown }
type Check = {
  check(input: object, signed?: unknown): Promise<Report>
  isCurrent(evidence: unknown): boolean
  note(url: string, status: number, text?: string): void
}
const require = createRequire(import.meta.url)
const { createLostHistoryCheck } = require('../../electron/lost-history-check.cjs') as { createLostHistoryCheck(options: object): Check }

const MINUTE = 60_000
const START = '2027-01-02T08:00:00.000Z'
/** All times here are minutes from the start of the missing period. */
const at = (minutes: number) => new Date(Date.parse(START) + minutes * MINUTE).toISOString()
const minutesOf = (time: string | null) => time === null ? Infinity : (Date.parse(time) - Date.parse(START)) / MINUTE
const ROSTER = [{ id: 5, name: 'Lost' }, { id: 6, name: 'Base' }, { id: 7, name: 'Second base' }, { id: 8, name: 'Also lost' }]
const END = 300
/** The check asks about a 300-minute period in these three parts. */
const PARTS = [0, 100, 200]

type Answer = 'refused' | 'empty' | 'positions' | 'started' | 'partial'
type Lost = { deviceId: string; from: number; to: number; signed: 'refused' | 'empty'; isRecorded: boolean }
type Heard = { deviceId: string; from: number; to: number | null; answer: Answer; without?: number }
/** When something is heard: between the signature and the last check, around one of its questions, or after it. */
type Moment = 'signed' | 'checked' | { question: number; when: 'before' | 'after' }

/** One synthetic server and the real checker, which goes from a first check to the last one before Finish. */
function search(lost: readonly Lost[], holds: (deviceId: string, minute: number) => boolean = () => true) {
  let clock = 0
  let asked = 0
  let evidence: unknown
  let timed: { question: number; when: 'before' | 'after'; happens: () => void }[] = []
  const own = (deviceId: string, from: number): Answer => lost.find((gap) => gap.deviceId === deviceId && from >= gap.from && from < gap.to)!.signed
  const server = { lostAnswer: own }
  const positions = (input: string, without?: number) => (JSON.parse(goodReply(input, ROSTER, START)) as { deviceId: number; fixTime: string }[])
    .filter((row) => holds(String(row.deviceId), minutesOf(row.fixTime)) && minutesOf(row.fixTime) !== without)
  const reply = (input: string) => {
    const { searchParams } = new URL(input)
    const deviceId = searchParams.get('deviceId')
    if (deviceId === null) return new Response(goodReply(input, ROSTER, START))
    if (!lost.some((gap) => gap.deviceId === deviceId)) return new Response(JSON.stringify(positions(input)))
    const answer = server.lostAnswer(deviceId, minutesOf(searchParams.get('from')))
    if (answer === 'started') return new Response(new ReadableStream({ pull(controller) { controller.error(new Error('synthetic cut')) } }))
    if (answer === 'partial') return new Response('[]', { status: 206 })
    return answer === 'refused' ? new Response('', { status: 400 }) : new Response(answer === 'empty' ? '[]' : goodReply(input, ROSTER, START))
  }
  const checker = createLostHistoryCheck({
    readConnection: async () => ({ baseUrl: 'http://synthetic.invalid', token: 'synthetic' }), monotonic: () => clock,
    fetchFn: async (input: string) => {
      const mine = asked++
      for (const event of timed) if (event.question === mine && event.when === 'before') event.happens()
      const response = reply(input)
      for (const event of timed) if (event.question === mine && event.when === 'after') queueMicrotask(event.happens)
      return response
    },
  })
  const question = {
    missing: lost.map(({ deviceId, from, to }) => ({ deviceId, missingFrom: at(from), missingTo: at(to) })),
    trackers: [{ device_id: '6', name: 'Base' }, ...lost.filter((gap) => gap.isRecorded).map(({ deviceId }) => ({ device_id: deviceId, name: ROSTER.find(({ id }) => String(id) === deviceId)!.name }))],
  }
  function hear({ deviceId, from, to, answer, without }: Heard) {
    const url = `http://synthetic.invalid/api/positions?deviceId=${deviceId}&from=${at(from)}${to === null ? '' : `&to=${at(to)}`}`
    checker.note(url, answer === 'refused' ? 400 : answer === 'partial' ? 206 : 200)
    if (answer === 'empty') checker.note(url, 200, '[]')
    if (answer === 'positions') checker.note(url, 200, JSON.stringify(positions(url, without)))
  }
  async function first() {
    for (let count = 0; count < 4; count += 1) {
      const report = await checker.check(question)
      evidence = report.evidence
      if (report.ready || count === 3) return report
      clock += 8 * MINUTE
    }
    throw new Error('unreachable')
  }
  async function last() {
    asked = 0
    const report = await checker.check(question, evidence)
    evidence = report.evidence
    return { ...report, questions: asked }
  }
  /** Signs, hears everything at its moment, and says whether Finish would still be let through. */
  async function finishes(events: readonly { moment: Moment; heard: Heard }[]) {
    timed = []
    if (!(await first()).ready) throw new Error('The synthetic server never allowed it.')
    for (const { moment, heard } of events) if (moment === 'signed') hear(heard)
    timed = events.flatMap(({ moment, heard }) => typeof moment === 'string' ? [] : [{ ...moment, happens: () => hear(heard) }])
    const report = await last()
    timed = []
    for (const { moment, heard } of events) if (moment === 'checked') hear(heard)
    return report.ready && checker.isCurrent(evidence)
  }
  return { server, first, last, hear, finishes, isAllowed: () => checker.isCurrent(evidence), check: () => checker.check(question) }
}

/**
 * The rule, written down apart from the code: a reply about a signed period,
 * or that only touches it, must be the same answer. Once the server starts to
 * give something there, it is never the same: nobody knows yet what follows.
 */
function keeps(lost: readonly Lost[], { deviceId, from, to, answer }: Heard) {
  if (answer === 'partial') return false
  return lost.every((gap) => gap.deviceId !== deviceId || (to ?? Infinity) < gap.from || from > gap.to || (answer === 'refused' && gap.signed === 'refused'))
}

const EDGES = [-120, -1, 0, 1, 100, 150, 299, END, END + 1, 420]
const WINDOWS = EDGES.flatMap((from, index) => [...EDGES.slice(index + 1), null].map((to) => ({ from, to })))
const ANSWERS: Answer[] = ['refused', 'empty', 'positions', 'started', 'partial']
const SIGNED: [string, Lost][] = [
  ['a recorded tracker that was refused', { deviceId: '5', from: 0, to: END, signed: 'refused', isRecorded: true }],
  ['an unrecorded tracker that was refused', { deviceId: '5', from: 0, to: END, signed: 'refused', isRecorded: false }],
  ['an unrecorded tracker that was empty', { deviceId: '5', from: 0, to: END, signed: 'empty', isRecorded: false }],
]
const QUESTIONS = 7
const MOMENTS: Moment[] = ['signed', 'checked', ...Array.from({ length: QUESTIONS }, (_, question) => (['before', 'after'] as const).map((when) => ({ question, when }))).flat()]

describe('the exact answer about every signed period, until Finish is saved [DON-220]', () => {
  describe.each(SIGNED)('%s', (_name, gap) => {
    it.each(ANSWERS)('every window in which ordinary tracking hears "%s", at every moment', async (answer) => {
      const { finishes, last, first } = search([gap])
      await first()
      expect((await last()).questions).toBe(QUESTIONS)
      for (const window of WINDOWS) {
        const heard = { deviceId: '5', ...window, answer }
        for (const moment of MOMENTS) {
          expect(await finishes([{ moment, heard }]), JSON.stringify({ heard, moment })).toBe(keeps([gap], heard))
        }
      }
    })

    it('every mix of answers the last check can get, part by part', async () => {
      for (const one of ANSWERS) for (const two of ANSWERS) for (const three of ANSWERS) {
        const { server, first, last } = search([gap])
        expect((await first()).ready).toBe(true)
        const mix = [one, two, three]
        server.lostAnswer = (_deviceId, from) => mix[PARTS.indexOf(from)]!
        const report = await last()
        expect(report.ready, mix.join()).toBe(mix.every((answer) => answer === gap.signed))
        if (report.ready) continue
        // Whatever the server gave there, the wait starts again once it is back to the old answer.
        server.lostAnswer = () => gap.signed
        expect((await last()).ready).toBe(false)
      }
    })
  })

  it('every mix of answers from the start: only one and the same answer throughout can be signed', async () => {
    const gap = SIGNED[2]![1]
    for (const one of ANSWERS) for (const two of ANSWERS) for (const three of ANSWERS) {
      const { server, first } = search([gap])
      const mix = [one, two, three]
      server.lostAnswer = (_deviceId, from) => mix[PARTS.indexOf(from)]!
      const isSame = new Set(mix).size === 1 && (one === 'refused' || one === 'empty')
      expect((await first()).ready, mix.join()).toBe(isSame)
    }
  })

  it.each(ANSWERS.filter((answer) => answer !== 'refused'))('starts the wait again after the check itself met "%s" in any part', async (answer) => {
    for (const changed of PARTS) {
      const { server, first, check } = search([SIGNED[1]![1]])
      expect((await first()).ready).toBe(true)
      server.lostAnswer = (_deviceId, from) => from === changed ? answer : 'refused'
      expect((await check()).ready).toBe(false)
      server.lostAnswer = () => 'refused'
      expect((await check()).blocked, `${answer} from ${changed}`).toMatch(/So far: 1\./u)
    }
  })

  it('every position of both comparison trackers, missing from every window that should have it', async () => {
    // Tracker 6 stops after 90 minutes, so tracker 7 has to show the second and third part.
    const holds = (deviceId: string, minute: number) => deviceId !== '6' || minute <= 90
    const relied = (deviceId: string, minute: number) => deviceId === '6' ? minute >= 0 && minute <= 90 : minute >= 100 && minute <= END
    const gap = SIGNED[0]![1]
    const { first, hear, isAllowed } = search([gap], holds)
    for (const deviceId of ['6', '7']) {
      for (const { from, to } of WINDOWS) {
        if (to === null) continue
        for (let without = Math.ceil(from / 20) * 20; without <= to; without += 20) {
          if (!holds(deviceId, without)) continue
          expect((await first()).ready).toBe(true)
          hear({ deviceId, from, to, answer: 'positions' })
          expect(isAllowed(), `${deviceId} ${from}-${to}`).toBe(true)
          hear({ deviceId, from, to, answer: 'positions', without })
          expect(isAllowed(), `${deviceId} ${from}-${to} without ${without}`).toBe(!relied(deviceId, without))
        }
      }
    }
  })

  describe('several lost periods at once', () => {
    const LOST: Lost[] = [
      { deviceId: '5', from: 0, to: 200, signed: 'refused', isRecorded: true },
      { deviceId: '5', from: 300, to: 400, signed: 'refused', isRecorded: true },
      { deviceId: '8', from: 100, to: END, signed: 'empty', isRecorded: false },
    ]
    /** Small, seeded and the same on every run. */
    const dice = (seed: number) => (sides: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % sides
    }
    let questions: number
    beforeEach(async () => {
      const { first, last } = search(LOST)
      await first()
      questions = (await last()).questions
    })

    it('any order of up to four replies about any tracker, at any moments, in 1,500 seeded runs', async () => {
      const seen = { kept: 0, ended: 0 }
      for (let seed = 1; seed <= 1_500; seed += 1) {
        const roll = dice(seed * 7_919)
        const events = Array.from({ length: 1 + roll(4) }, () => {
          const from = -60 + 10 * roll(52)
          const heard: Heard = { deviceId: ['5', '8', '6', '7'][roll(4)]!, from, to: from + 10 * (1 + roll(20)), answer: 'positions' }
          const isLost = heard.deviceId === '5' || heard.deviceId === '8'
          if (isLost && roll(12) === 0) heard.to = null
          // Mostly more of the same, so that many runs also have to be let through.
          if (isLost) heard.answer = roll(3) > 0 ? 'refused' : ANSWERS[roll(ANSWERS.length)]!
          const spot = roll(questions + 2)
          const moment: Moment = spot === questions ? 'signed' : spot === questions + 1 ? 'checked' : { question: spot, when: roll(2) === 0 ? 'before' : 'after' }
          return { moment, heard }
        })
        const expected = events.every(({ heard }) => keeps(LOST, heard))
        seen[expected ? 'kept' : 'ended'] += 1
        expect(await search(LOST).finishes(events), `seed ${seed}: ${JSON.stringify(events)}`).toBe(expected)
      }
      expect(Math.min(seen.kept, seen.ended)).toBeGreaterThan(300)
    })
  })

  it('keeps one tracker’s answers apart from another’s', async () => {
    const { first, hear, isAllowed } = search([SIGNED[0]![1]])
    await first()
    hear({ deviceId: '7', from: 0, to: END, answer: 'positions' })
    hear({ deviceId: '8', from: 0, to: END, answer: 'positions' })
    expect(isAllowed()).toBe(true)
  })
})
