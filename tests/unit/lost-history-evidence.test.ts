import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it } from 'vitest'

import { fix, goodReply } from './helpers/synthetic-tracking-server'

type Check = {
  check(input: object, signed?: unknown): Promise<{ ready: boolean; blocked: string | null; evidence?: unknown }>
  isCurrent(evidence: unknown): boolean
  note(url: string, status: number, text?: string): void
  end(): void
}
const require = createRequire(import.meta.url)
const { createLostHistoryCheck } = require('../../electron/lost-history-check.cjs') as { createLostHistoryCheck(options: object): Check }

const MINUTE = 60_000
const START = '2027-01-02T08:00:00.000Z'
const at = (hours: number) => new Date(Date.parse(START) + hours * 60 * MINUTE).toISOString()
const part = (deviceId: string, from: number, to: number) => `/api/positions?deviceId=${deviceId}&from=${at(from)}&to=${at(to)}`
const ROSTER = [{ id: 5, name: 'Lost' }, { id: 6, name: 'Base' }, { id: 7, name: 'Second base' }]
const QUESTION = { missing: [{ deviceId: '5', missingFrom: at(0), missingTo: at(5) }], trackers: [{ device_id: '5', name: 'Lost' }, { device_id: '6', name: 'Base' }] }

/** Everything ordinary tracking can ask while the permission is there, except for the missing period itself. */
const QUESTIONS = {
  'everyone’s positions': '/api/positions', 'the list of trackers': '/api/devices', 'the list of groups': '/api/groups', 'the login': '/api/session',
  'the comparison tracker': part('6', 0, 2), 'another tracker': part('7', 6, 7), 'the missing tracker at another time': part('5', 6, 7),
}
const LIST_FAULTS = [
  '<html>Log in</html>', '', ' ', '[{]', '[<html></html>]', '[{"id":1},]', '[{"id":1,"deviceId":6', '[][]', '[] x', 'null', 'true', '1', '"[]"', '{}', '{"error":"down"}',
  '[1,2]', '[null]', '[[]]', '[{}]', '[{"error":"down"}]', '[{"id":"x"}]', '[{"id":0,"deviceId":0}]',
]

describe('what a permission to finish without lost history rests on [DON-220]', () => {
  let clock: number
  let checker: Check
  let evidence: unknown
  const url = (route: string) => `http://synthetic.invalid${route}`
  const good = (route: string) => goodReply(url(route), ROSTER, START)
  /** As the desktop app does it. */
  const hear = (route: string, status: number, text = good(route)) => {
    checker.note(url(route), status)
    if (status === 200) checker.note(url(route), 200, text)
  }
  const allowed = () => checker.isCurrent(evidence)
  async function permit() {
    for (let count = 0; count < 4; count += 1) {
      const report = await checker.check(QUESTION)
      evidence = report.evidence
      if (report.ready) return
      clock += 8 * MINUTE
    }
    throw new Error('The synthetic server never allowed it.')
  }
  beforeEach(async () => {
    clock = 0
    checker = createLostHistoryCheck({
      readConnection: async () => ({ baseUrl: 'http://synthetic.invalid', token: 'synthetic' }), monotonic: () => clock,
      fetchFn: async (input: string) => new URL(input).searchParams.get('deviceId') === '5' ? new Response('', { status: 400 }) : new Response(goodReply(input, ROSTER, START)),
    })
    await permit()
    expect(allowed()).toBe(true)
  })
  const expectEnded = (why: string) => {
    expect(allowed(), why).toBe(false)
    for (const route of Object.values(QUESTIONS)) hear(route, 200)
    expect(allowed(), `${why}, and then everything works`).toBe(false)
  }

  it('lasts through any number of good replies and more refusals of the lost history', () => {
    for (let count = 0; count < 3; count += 1) {
      for (const [name, route] of Object.entries(QUESTIONS)) { hear(route, 200); expect(allowed(), name).toBe(true) }
      for (const status of [400, 404, 410]) { hear(part('5', 0, 2), status); hear(part('5', 6, 7), status) }
      for (const status of [400, 403, 404, 410]) hear('/api/groups', status)
      hear(part('7', 6, 7), 200, '[]')
      expect(allowed()).toBe(true)
    }
  })

  it.each(Object.entries(QUESTIONS))('ends on every reply about %s that is not a good one', async (name, route) => {
    const faults = name === 'the login' ? LIST_FAULTS.filter((text) => !text.startsWith('{')).concat('{', '[]') : LIST_FAULTS
    for (const text of faults) {
      await permit()
      hear(route, 200, text)
      expectEnded(text)
    }
    const harmless = name === 'the list of groups' ? [400, 403, 404, 410] : name === 'the missing tracker at another time' ? [400, 404, 410] : []
    for (const status of [0, 201, 204, 206, 301, 304, 400, 401, 403, 404, 408, 410, 418, 429, 500, 502, 503, 504].filter((code) => !harmless.includes(code))) {
      await permit()
      hear(route, status)
      expectEnded(String(status))
    }
  })

  it.each(Object.entries(QUESTIONS))('ends on a good reply about %s that is cut short anywhere, or loses any mark', async (_name, route) => {
    const text = good(route)
    for (let index = 0; index < text.length; index += 1) {
      for (const broken of [text.slice(0, index), ...'[]{}":'.includes(text[index]!) ? [text.slice(0, index) + text.slice(index + 1)] : []]) {
        await permit()
        hear(route, 200, broken)
        expect(allowed(), broken).toBe(false)
      }
    }
  })

  it('ends on every refusal, also of something that was refused before the check', async () => {
    for (const route of [part('8', 0, 2), part('8', 6, 7)]) {
      hear(route, 400)
      await permit()
      expect(allowed()).toBe(true)
      hear(route, 400)
      expectEnded(route)
    }
  })

  it.each<[string, string, string]>([
    ['a position it relied on is gone', part('6', -1, 2), '[]'],
    ['only other positions are there', part('6', -1, 2), JSON.stringify([fix('6', at(1))])],
    ['all positions are unusable', part('7', 6, 7), JSON.stringify([{ ...fix('7', at(6.5)), latitude: 999 }])],
    ['the positions are from another time', part('7', 6, 7), JSON.stringify([fix('7', at(8))])],
    ['the positions are another tracker’s', part('7', 6, 7), JSON.stringify([fix('6', at(6.5))])],
    ['one of many rows is another tracker’s', part('7', 6, 7), JSON.stringify([fix('7', at(6.5)), fix('6', at(6.5))])],
    ['nobody has a current position', '/api/positions', '[]'],
    ['the comparison tracker left the list', '/api/devices', JSON.stringify([ROSTER[0], ROSTER[2]])],
    ['the lost tracker left the list', '/api/devices', JSON.stringify(ROSTER.slice(1))],
    ['the list is another server’s', '/api/devices', JSON.stringify(ROSTER.map(({ id }) => ({ id, name: 'Other' })))],
  ])('ends on a readable reply when %s', (name, route, text) => {
    hear(route, 200, text)
    expectEnded(name)
  })

  it.each(['/api/server', '/api/positions?deviceId=6', '/api/positions?id=1', `/api/positions?deviceId=6&from=soon`, '/elsewhere'])('takes no reply to %s as proof', (route) => {
    hear(route, 200, '[]')
    expectEnded(route)
  })

  describe('from the start of the last check until Finish', () => {
    const HOURS = [[0, 1.67], [0, 5], [3, 4], [4, 5], [-1, 6]] as const
    /** What may come at any moment, and has to end everything whenever it comes. */
    const ENDS: [string, () => void][] = [
      ['an empty list of trackers', () => hear('/api/devices', 200, '[]')],
      ['a list without the comparison tracker', () => hear('/api/devices', 200, JSON.stringify([ROSTER[0], ROSTER[2]]))],
      ['a list without the lost tracker', () => hear('/api/devices', 200, JSON.stringify(ROSTER.slice(1)))],
      ['a renamed comparison tracker', () => hear('/api/devices', 200, JSON.stringify([ROSTER[0], { id: 6, name: 'Other' }, ROSTER[2]]))],
      ...HOURS.map(([from, to]): [string, () => void] => [`no comparison history from ${from} h to ${to} h`, () => hear(part('6', from, to), 200, '[]')]),
      ['one position fewer', () => hear(part('6', 0, 5), 200, JSON.stringify((JSON.parse(good(part('6', 0, 5))) as object[]).filter((_row, index) => index !== 8)))],
      ['only other comparison history', () => hear(part('6', 0, 5), 200, JSON.stringify([fix('6', at(0.01))]))],
      ['a broken reply', () => hear('/api/positions', 200, '[{]')],
      ['no current positions', () => hear('/api/positions', 200, '[]')],
      ['a refusal of the comparison tracker', () => hear(part('6', 6, 7), 400)],
      ['a refusal of a tracker not on the list', () => hear(part('8', 6, 7), 404)],
      ['a refused login', () => hear('/api/session', 401)],
      ['no answer', () => hear('/api/devices', 0)],
      ['part of the lost history', () => checker.note(url(part('5', 3, 4)), 200)],
      ['sleep', () => checker.end()],
    ]
    const HARMLESS: [string, () => void][] = [
      ['nothing', () => undefined],
      ['good replies to everything', () => { for (const route of Object.values(QUESTIONS)) hear(route, 200) }],
      ['all the comparison history', () => hear(part('6', -1, 6), 200)],
      ['another refusal of the lost history', () => hear(part('5', 0, 2), 400)],
      ['a new tracker on the list', () => hear('/api/devices', 200, JSON.stringify([...ROSTER, { id: 9, name: 'New' }]))],
    ]
    const CONTRADICTS = ENDS.filter(([name]) => /list|comparison history|renamed|fewer/u.test(name))
    /** Runs something at one moment of the next check: as a question goes out, or just after its answer. */
    let moment: { index: number; when: 'before' | 'after'; happens: () => void } | null
    let index: number
    let answer: (input: string) => Response
    const working = (input: string) => new URL(input).searchParams.get('deviceId') === '5' ? new Response('', { status: 400 }) : new Response(goodReply(input, ROSTER, START))
    beforeEach(async () => {
      moment = null
      answer = working
      checker = createLostHistoryCheck({
        readConnection: async () => ({ baseUrl: 'http://synthetic.invalid', token: 'synthetic' }), monotonic: () => clock,
        fetchFn: async (input: string) => {
          const mine = index++
          if (mine === moment?.index && moment.when === 'before') moment.happens()
          const reply = answer(input)
          if (mine === moment?.index && moment.when === 'after') queueMicrotask(moment.happens)
          return reply
        },
      })
      index = 0
      await permit()
    })
    /** The last check, going on from what was signed, as the desktop app does it. */
    async function confirm() {
      index = 0
      const report = await checker.check(QUESTION, evidence)
      evidence = report.evidence
      return report
    }

    it.each(ENDS)('%s ends it at every moment of the last check, and right before or after', async (name, happens) => {
      await confirm()
      const questions = index
      expect(questions).toBe(7)
      const again = async () => { moment = null; await permit() }
      for (let at = 0; at < questions; at += 1) {
        for (const when of ['before', 'after'] as const) {
          await again()
          moment = { index: at, when, happens }
          const report = await confirm()
          expect(report.ready, `${name}, ${when} question ${at}`).toBe(false)
          expect(report.evidence).toBeUndefined()
        }
      }
      await again()
      happens()
      expect((await confirm()).ready, `${name}, between signing and the last check`).toBe(false)
      await again()
      expect((await confirm()).ready).toBe(true)
      happens()
      expect(allowed(), `${name}, after the last check`).toBe(false)
    })

    it.each(CONTRADICTS)('%s also ends the first check, before anything is signed', async (name, happens) => {
      for (let at = 0; at < 7; at += 1) {
        await permit()
        moment = { index: at, when: 'before', happens }
        index = 0
        expect((await checker.check(QUESTION)).ready, `${name}, question ${at}`).toBe(false)
        moment = null
      }
    })

    it.each(HARMLESS)('%s ends it at no moment', async (name, happens) => {
      for (let at = 0; at < 7; at += 1) {
        for (const when of ['before', 'after'] as const) {
          moment = { index: at, when, happens }
          expect((await confirm()).ready, `${name}, ${when} question ${at}`).toBe(true)
          happens()
          expect(allowed()).toBe(true)
        }
      }
    })

    it('judges a reply that comes in the same breath as the check ends', async () => {
      // Every microtask after the last answer, whichever side of the decision it falls on.
      for (let wait = 0; wait < 60; wait += 1) {
        moment = null
        await permit()
        moment = { index: 6, when: 'after', happens: () => {
          let left = wait
          const next = () => { if (left-- > 0) queueMicrotask(next); else hear('/api/devices', 200, '[]') }
          next()
        } }
        const report = await confirm()
        await new Promise((resolve) => setImmediate(resolve))
        expect(report.ready && allowed(), `after ${wait} steps`).toBe(false)
      }
    })

    it.each<[string, (input: string) => Response | null]>([
      ['the comparison tracker’s history has gone, though another has some', (input) => new URL(input).searchParams.get('deviceId') === '6' ? new Response('[]') : null],
      ['the comparison tracker has left the list, though another has history', (input) => input.endsWith('/api/devices') ? new Response(JSON.stringify([ROSTER[0], ROSTER[2]])) : null],
      ['the lost tracker has left the list', (input) => input.endsWith('/api/devices') ? new Response(JSON.stringify(ROSTER.slice(1))) : null],
    ])('the last check itself finds that %s', async (_name, change) => {
      answer = (input) => change(input) ?? working(input)
      expect((await confirm()).ready).toBe(false)
      // A new first check may rely on what is there now. It needs a new signature.
      await permit()
      expect(allowed()).toBe(true)
    })

    it('ends when the server answers differently about the lost history itself in the last check', async () => {
      // For a tracker the search has no record of, an empty answer is also an answer that it is gone.
      const question = { ...QUESTION, trackers: [QUESTION.trackers[1]!] }
      const signed = (await checker.check(question)).evidence
      answer = (input) => new URL(input).searchParams.get('deviceId') === '5' ? new Response('[]') : working(input)
      expect((await checker.check(question, signed)).ready).toBe(false)
      // An empty answer is signed only once it, too, has been the same for long enough.
      expect((await checker.check(question)).blocked).toMatch(/So far: 1\./u)
      clock += 8 * MINUTE
      await checker.check(question)
      clock += 8 * MINUTE
      const empty = (await checker.check(question)).evidence
      expect((await checker.check(question, empty)).ready).toBe(true)
    })

    it('ends when the trackers that showed it is the right server leave, whoever gave the comparison history', async () => {
      // The search knows tracker 6, which has no history. Tracker 7, not in the search, has.
      answer = (input) => new URL(input).searchParams.get('deviceId') === '6' ? new Response('[]') : working(input)
      await permit()
      expect(allowed()).toBe(true)
      hear('/api/devices', 200)
      expect(allowed()).toBe(true)
      const without = JSON.stringify([ROSTER[0], ROSTER[2]])
      hear('/api/devices', 200, without)
      expect(allowed()).toBe(false)
      await permit()
      moment = { index: 3, when: 'before', happens: () => hear('/api/devices', 200, without) }
      expect((await confirm()).ready).toBe(false)
    })

    it('ends when a position at the very edge of a period is missing, whichever period it was given for', async () => {
      const without = (route: string, hour: number) => JSON.stringify((JSON.parse(good(route)) as { fixTime: string }[]).filter(({ fixTime }) => fixTime !== at(hour)))
      for (const [route, hour] of [[part('6', 4, 5), 5], [part('6', 5, 6), 5], [part('6', -1, 0), 0], [part('6', 1, 5 / 3), 5 / 3], [part('6', 5 / 3, 2), 5 / 3]] as const) {
        await permit()
        hear(route, 200)
        expect(allowed(), route).toBe(true)
        hear(route, 200, without(route, hour))
        expect(allowed(), route).toBe(false)
      }
    })

    it('ends when more is said during one check than it can remember', async () => {
      const many = JSON.stringify(Array.from({ length: 30_000 }, (_, row) => ({ ...fix('7', new Date(Date.parse(at(6)) + row * 100).toISOString()), id: row + 1 })))
      moment = { index: 1, when: 'before', happens: () => { for (let count = 0; count < 17; count += 1) hear(part('7', 6, 7), 200, many) } }
      expect((await confirm()).ready).toBe(false)
    })
  })

  it('takes a reply too large to read quickly as no proof', () => {
    hear('/api/positions', 200, ' '.repeat(8 * 1024 * 1024) + good('/api/positions'))
    expectEnded('too large')
  })

  it('ends as soon as any part of the missing period starts to arrive, and starts the wait again', async () => {
    for (const route of [part('5', 0, 2), part('5', 2, 4), part('5', 4.9, 9), part('5', -2, 9), `/api/positions?deviceId=5&from=${at(3)}`]) {
      checker.note(url(route), 200)
      expect(allowed(), route).toBe(false)
      expect((await checker.check(QUESTION)).blocked, route).toMatch(/So far: 1\./u)
      await permit()
    }
  })

  it('ends by itself after five minutes, on sleep, and with every new check', async () => {
    clock += 5 * MINUTE + 1
    expectEnded('time')
    await permit()
    checker.end()
    expectEnded('sleep')
    await permit()
    const first = evidence
    await permit()
    expect(checker.isCurrent(first)).toBe(false)
    expect(allowed()).toBe(true)
  })

  it('a broken reply, or one cut off after it began, never clears an earlier refusal', async () => {
    // The check asks everyone's positions itself only while that refusal stands.
    let live = 0
    checker = createLostHistoryCheck({
      readConnection: async () => ({ baseUrl: 'http://synthetic.invalid', token: 'synthetic' }), monotonic: () => clock,
      fetchFn: async (input: string) => {
        if (new URL(input).searchParams.get('deviceId') === '5') return new Response('', { status: 400 })
        if (input.endsWith('/api/positions')) { live += 1; return new Response('', { status: 404 }) }
        return new Response(goodReply(input, ROSTER, START))
      },
    })
    hear('/api/positions', 404)
    for (const text of LIST_FAULTS) hear('/api/positions', 200, text)
    checker.note(url('/api/positions'), 200)
    checker.note(url('/api/positions'), 0)
    expect((await checker.check(QUESTION)).blocked).toMatch(/everyone’s current positions/u)
    expect(live).toBe(1)
  })
})
