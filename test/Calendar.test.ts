/* Copyright © 2024–2026 Seneca Project Contributors, MIT License. */

import { isDeepStrictEqual } from 'node:util'
import { describe, test, mock } from 'node:test'
import assert from 'node:assert/strict'

import Seneca from 'seneca'

import CalendarDoc from '../src/CalendarDoc'
import Calendar from '../src/Calendar'

const nextDue = (Calendar as any).nextDue
const crossedStages = (Calendar as any).crossedStages
const buildIcs = (Calendar as any).buildIcs

const MS_DAY = 24 * 60 * 60 * 1000
const MS_HOUR = 60 * 60 * 1000


describe('Calendar', () => {
  test('load-plugin', async () => {
    assert.notEqual(CalendarDoc, undefined)
    const seneca = Seneca({ legacy: false })
      .test()
      .use('@seneca/entity')
      .use(Calendar)
    await seneca.ready()
  })


  test('add-get-list-update-remove', async () => {
    const seneca = makeSeneca()

    const due = Date.UTC(2026, 5, 1)
    const add0 = await seneca.post('sys:calendar,add:event', {
      key: 'tls-api',
      kind: 'tls',
      title: 'API cert renewal',
      description: 'Renew api.example.com',
      due,
      remindBefore: [7 * MS_DAY, MS_DAY],
      severity: 'warn',
      tags: ['infra'],
      meta: { host: 'api.example.com' },
    })
    assert.partialDeepStrictEqual(add0, {
      ok: true,
      event: {
        key: 'tls-api',
        kind: 'tls',
        title: 'API cert renewal',
        due,
        status: 'active',
        notifiedStages: [],
        recurrence: 'none',
      },
    })
    assert.deepEqual(add0.event.notifiedStages, [])

    const addDup = await seneca.post('sys:calendar,add:event', {
      key: 'tls-api',
      due: due + 1,
    })
    assert.partialDeepStrictEqual(addDup, { ok: false, why: 'key-exists' })

    const addExisting = await seneca.post('sys:calendar,add:event', {
      key: 'tls-api',
      due: due + 1,
      existing: true,
    })
    assert.partialDeepStrictEqual(addExisting, {
      ok: true,
      why: 'existing',
      event: { key: 'tls-api', due },
    })

    const get0 = await seneca.post('sys:calendar,get:event,key:tls-api')
    assert.partialDeepStrictEqual(get0, { ok: true, event: { key: 'tls-api' } })

    const getMissing = await seneca.post('sys:calendar,get:event,key:nope')
    assert.partialDeepStrictEqual(getMissing, { ok: false, event: undefined })

    const list0 = await seneca.post('sys:calendar,list:event')
    assert.equal(list0.ok, true)
    assert.equal(list0.list.length, 1)

    const upd0 = await seneca.post('sys:calendar,update:event', {
      key: 'tls-api',
      title: 'API cert renewal (prod)',
      severity: 'critical',
    })
    assert.partialDeepStrictEqual(upd0, {
      ok: true,
      event: { title: 'API cert renewal (prod)', severity: 'critical' },
    })

    const updMissing = await seneca.post('sys:calendar,update:event', {
      key: 'missing',
      title: 'x',
    })
    assert.partialDeepStrictEqual(updMissing, {
      ok: false,
      why: 'key-not-found',
    })

    const rem0 = await seneca.post('sys:calendar,remove:event,key:tls-api')
    assert.partialDeepStrictEqual(rem0, { ok: true, event: { key: 'tls-api' } })

    const rem1 = await seneca.post('sys:calendar,remove:event,key:tls-api')
    assert.partialDeepStrictEqual(rem1, { ok: false, why: 'key-not-found' })

    const list1 = await seneca.post('sys:calendar,list:event')
    assert.equal(list1.list.length, 0)
  })


  test('invalid-key-rejected-valid-roundtrips', async () => {
    const seneca = makeSeneca()
    const due = Date.UTC(2026, 0, 1)

    const bad = await seneca.post('sys:calendar,add:event', {
      key: 'tls/api#1',
      due,
    })
    assert.partialDeepStrictEqual(bad, { ok: false, why: 'invalid-key' })

    const badQ = await seneca.post('sys:calendar,add:event', {
      key: 'has?query',
      due,
    })
    assert.partialDeepStrictEqual(badQ, { ok: false, why: 'invalid-key' })

    const good = await seneca.post('sys:calendar,add:event', {
      key: 'tls.api_v1:prod-2',
      due,
    })
    assert.partialDeepStrictEqual(good, {
      ok: true,
      event: { key: 'tls.api_v1:prod-2', id: 'tls.api_v1:prod-2' },
    })

    const got = await seneca.post('sys:calendar,get:event', {
      key: 'tls.api_v1:prod-2',
    })
    assert.partialDeepStrictEqual(got, {
      ok: true,
      event: { key: 'tls.api_v1:prod-2' },
    })
  })


  test('due-events-with-injected-now', async () => {
    const due = Date.UTC(2026, 0, 15)
    let now = due - 10 * MS_DAY
    const seneca = makeSeneca({ now: () => now })

    await seneca.post('sys:calendar,add:event', {
      key: 'secret-a',
      due,
      remindBefore: [7 * MS_DAY, MS_DAY],
    })

    let dueRes = await seneca.post('sys:calendar,due:events')
    assert.partialDeepStrictEqual(dueRes, { ok: true, list: [] })
    assert.deepEqual(dueRes.list, [])

    now = due - 7 * MS_DAY
    dueRes = await seneca.post('sys:calendar,due:events')
    assert.equal(dueRes.list.length, 1)
    assert.equal(dueRes.list[0].key, 'secret-a')

    dueRes = await seneca.post('sys:calendar,due:events', {
      now: due - 10 * MS_DAY,
    })
    assert.equal(dueRes.list.length, 0)
  })


  test('notify-due-stage-dedupe', async () => {
    const due = Date.UTC(2026, 2, 1)
    let now = due - 30 * MS_DAY
    const notified: any[] = []

    const seneca = makeSeneca({
      now: () => now,
      notifyCallback: function (data: any) {
        notified.push(data)
      },
    })

    await seneca.post('sys:calendar,add:event', {
      key: 'token-rot',
      due,
      remindBefore: [30 * MS_DAY, 7 * MS_DAY, MS_DAY],
    })

    now = due - 30 * MS_DAY
    let res = await seneca.post('sys:calendar,notify:due')
    assert.equal(res.notified.length, 1)
    assert.deepEqual(res.notified[0].stages, [30 * MS_DAY])
    assert.equal(notified.length, 1)

    res = await seneca.post('sys:calendar,notify:due')
    assert.equal(res.notified.length, 0)
    assert.equal(notified.length, 1)

    now = due - 7 * MS_DAY
    res = await seneca.post('sys:calendar,notify:due')
    assert.equal(res.notified.length, 1)
    assert.deepEqual(res.notified[0].stages, [7 * MS_DAY])
    assert.equal(notified.length, 2)

    now = due
    res = await seneca.post('sys:calendar,notify:due')
    assert.deepEqual(
      res.notified[0].stages.sort((a: number, b: number) => b - a),
      [MS_DAY, 0],
    )
  })


  test('notify-delivery-failure-does-not-mark-stages', async () => {
    const due = Date.UTC(2026, 3, 1)
    const now = due
    let failA = true

    const seneca = makeSeneca({ now: () => now, record: true })

    seneca.message('sys:calendar,hook:notify', async function (msg: any) {
      if (msg.event && msg.event.key === 'ev-a' && failA) {
        throw new Error('boom')
      }
      if (msg.event && msg.event.key === 'ev-b') {
        return { ok: false, why: 'channel-down' }
      }
      return { ok: true }
    })

    await seneca.post('sys:calendar,add:event', {
      key: 'ev-a',
      due,
      remindBefore: [],
    })
    await seneca.post('sys:calendar,add:event', {
      key: 'ev-b',
      due,
      remindBefore: [],
    })
    await seneca.post('sys:calendar,add:event', {
      key: 'ev-c',
      due,
      remindBefore: [],
    })

    const res = await seneca.post('sys:calendar,notify:due')
    assert.deepEqual(res.notified.map((n: any) => n.key).sort(), ['ev-c'])
    assert.deepEqual(res.failed.map((f: any) => f.key).sort(), ['ev-a', 'ev-b'])

    const a = await seneca.post('sys:calendar,get:event,key:ev-a')
    const b = await seneca.post('sys:calendar,get:event,key:ev-b')
    const c = await seneca.post('sys:calendar,get:event,key:ev-c')
    assert.deepEqual(a.event.notifiedStages, [])
    assert.deepEqual(b.event.notifiedStages, [])
    assert.deepEqual(c.event.notifiedStages, [0])

    let notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 3)
    const byKey: any = {}
    for (const n of notes.list) byKey[n.event_key] = n
    assert.equal(byKey['ev-a'].delivered, false)
    assert.equal(byKey['ev-a'].attempts, 1)
    assert.equal(byKey['ev-b'].delivered, false)
    assert.equal(byKey['ev-c'].delivered, true)

    // Re-poll while still failing: upsert same rows (no unbounded growth)
    await seneca.post('sys:calendar,notify:due')
    notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 3)
    for (const n of notes.list) byKey[n.event_key] = n
    assert.equal(byKey['ev-a'].attempts, 2)
    assert.equal(byKey['ev-b'].attempts, 2)
    assert.equal(byKey['ev-c'].attempts, 1) // success not retried

    // Retry after fixing A — stage should fire once and stick
    failA = false
    const retry = await seneca.post('sys:calendar,notify:due')
    assert.deepEqual(retry.notified.map((n: any) => n.key).sort(), ['ev-a'])
    assert.ok(retry.failed.map((f: any) => f.key).includes('ev-b'))

    const a2 = await seneca.post('sys:calendar,get:event,key:ev-a')
    assert.deepEqual(a2.event.notifiedStages, [0])

    notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 3)
    for (const n of notes.list) byKey[n.event_key] = n
    assert.equal(byKey['ev-a'].delivered, true)
    assert.equal(byKey['ev-a'].attempts, 3)

    const retry2 = await seneca.post('sys:calendar,notify:due')
    assert.equal(
      retry2.notified.find((n: any) => n.key === 'ev-a'),
      undefined,
    )
  })


  test('notify-digest-failure-leaves-stages-unmarked', async () => {
    const due = Date.UTC(2026, 7, 2)
    const now = due
    let fail = true

    const seneca = makeSeneca({ now: () => now, record: true })
    seneca.message('sys:calendar,hook:notify', async function () {
      if (fail) return { ok: false, why: 'digest-down' }
      return { ok: true }
    })

    await seneca.post('sys:calendar,add:event', {
      key: 'dg-a',
      due,
      remindBefore: [],
    })
    await seneca.post('sys:calendar,add:event', {
      key: 'dg-b',
      due,
      remindBefore: [],
    })

    const bad = await seneca.post('sys:calendar,notify:due', { digest: true })
    assert.equal(bad.notified.length, 0)
    assert.deepEqual(bad.failed.map((f: any) => f.key).sort(), ['dg-a', 'dg-b'])

    const a0 = await seneca.post('sys:calendar,get:event,key:dg-a')
    assert.deepEqual(a0.event.notifiedStages, [])

    let notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 2)
    assert.equal(
      notes.list.every((n: any) => n.delivered === false),
      true,
    )

    // Second failed digest upserts, does not duplicate
    await seneca.post('sys:calendar,notify:due', { digest: true })
    notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 2)
    assert.equal(
      notes.list.every((n: any) => n.attempts === 2),
      true,
    )

    fail = false
    const ok = await seneca.post('sys:calendar,notify:due', { digest: true })
    assert.deepEqual(ok.notified.map((n: any) => n.key).sort(), ['dg-a', 'dg-b'])
    notes = await seneca.post('sys:calendar,list:notifications')
    assert.equal(notes.list.length, 2)
    assert.equal(
      notes.list.every((n: any) => n.delivered === true),
      true,
    )
  })


  test('notify-hook', async () => {
    const due = Date.UTC(2026, 3, 1)
    const now = due
    const hookPayloads: any[] = []

    const seneca = makeSeneca({ now: () => now })

    seneca.message('sys:calendar,hook:notify', async function (msg: any) {
      hookPayloads.push(msg)
      return { ok: true, via: 'hook' }
    })

    await seneca.post('sys:calendar,add:event', {
      key: 'hook-ev',
      due,
      remindBefore: [],
    })

    const res = await seneca.post('sys:calendar,notify:due')
    assert.equal(res.notified.length, 1)
    assert.equal(hookPayloads.length, 1)
    assert.equal(hookPayloads[0].event.key, 'hook-ev')
    assert.ok(hookPayloads[0].stages.includes(0))
  })


  test('ack-defaults-to-acknowledged-done-requires-flag', async () => {
    const due = Date.UTC(2026, 0, 10)
    let now = due
    const seneca = makeSeneca({ now: () => now })

    await seneca.post('sys:calendar,add:event', {
      key: 'weekly-check',
      due,
      recurrence: 'weekly',
      remindBefore: [MS_DAY],
    })

    await seneca.post('sys:calendar,notify:due')
    const ack0 = await seneca.post('sys:calendar,ack:event,key:weekly-check')
    assert.partialDeepStrictEqual(ack0, {
      ok: true,
      event: {
        status: 'active',
        due: due + 7 * MS_DAY,
        notifiedStages: [],
        lastNotified: null,
      },
    })
    assert.deepEqual(ack0.event.notifiedStages, [])

    await seneca.post('sys:calendar,add:event', {
      key: 'once',
      due,
      recurrence: 'none',
    })
    const ack1 = await seneca.post('sys:calendar,ack:event,key:once')
    assert.partialDeepStrictEqual(ack1, {
      ok: true,
      event: { status: 'acknowledged', notifiedStages: [] },
    })
    assert.deepEqual(ack1.event.notifiedStages, [])

    // acknowledged (non-active) is not due
    now = due + 1000
    let dueRes = await seneca.post('sys:calendar,due:events')
    assert.equal(
      dueRes.list.find((e: any) => e.key === 'once'),
      undefined,
    )

    await seneca.post('sys:calendar,add:event', {
      key: 'once-done',
      due,
      recurrence: 'none',
    })
    const ack2 = await seneca.post('sys:calendar,ack:event', {
      key: 'once-done',
      done: true,
    })
    assert.partialDeepStrictEqual(ack2, {
      ok: true,
      event: { status: 'done' },
    })
  })


  test('update-validates-before-assign', async () => {
    const due = Date.UTC(2026, 0, 1)
    const seneca = makeSeneca()
    await seneca.post('sys:calendar,add:event', {
      key: 'upd-me',
      due,
      severity: 'info',
      title: 'keep',
    })

    const bad = await seneca.post('sys:calendar,update:event', {
      key: 'upd-me',
      title: 'mutated',
      severity: 'nope',
    })
    assert.partialDeepStrictEqual(bad, { ok: false, why: 'invalid-severity' })

    const got = await seneca.post('sys:calendar,get:event,key:upd-me')
    assert.equal(got.event.title, 'keep')
    assert.equal(got.event.severity, 'info')
  })


  test('monthly-yearly-calendar-arithmetic', () => {
    const jan31 = Date.UTC(2026, 0, 31, 12, 0, 0)
    const feb = new Date(nextDue(jan31, 'monthly'))
    assert.equal(feb.getUTCFullYear(), 2026)
    assert.equal(feb.getUTCMonth(), 1)
    assert.equal(feb.getUTCDate(), 28)

    const feb28 = Date.UTC(2025, 1, 28, 12, 0, 0)
    const nextYear = new Date(nextDue(feb28, 'yearly'))
    assert.equal(nextYear.getUTCFullYear(), 2026)
    assert.equal(nextYear.getUTCMonth(), 1)
    assert.equal(nextYear.getUTCDate(), 28)

    assert.equal(nextDue(1000, 'interval-ms', 500), 1500)
    assert.equal(nextDue(1000, 'daily'), 1000 + MS_DAY)
  })


  test('monthly-ack-no-drift', async () => {
    const due = Date.UTC(2026, 0, 31, 15, 0, 0)
    const seneca = makeSeneca({ now: () => due })

    await seneca.post('sys:calendar,add:event', {
      key: 'monthly-cert',
      due,
      recurrence: 'monthly',
    })

    const ack0 = await seneca.post('sys:calendar,ack:event,key:monthly-cert')
    const rolled = new Date(ack0.event.due)
    assert.equal(rolled.getUTCMonth(), 1)
    assert.equal(rolled.getUTCDate(), 28)
    assert.equal(rolled.getUTCHours(), 15)
  })


  test('snooze-resets-stages-and-hides-from-due', async () => {
    const due = Date.UTC(2026, 4, 1)
    let now = due - MS_HOUR
    const seneca = makeSeneca({ now: () => now })

    await seneca.post('sys:calendar,add:event', {
      key: 'snooze-me',
      due,
      remindBefore: [2 * MS_HOUR],
    })

    await seneca.post('sys:calendar,notify:due')
    let get0 = await seneca.post('sys:calendar,get:event,key:snooze-me')
    assert.ok(get0.event.notifiedStages.length > 0)

    const until = due + 2 * MS_DAY
    const snooze0 = await seneca.post('sys:calendar,snooze:event', {
      key: 'snooze-me',
      until,
    })
    assert.partialDeepStrictEqual(snooze0, {
      ok: true,
      event: {
        status: 'snoozed',
        snoozeUntil: until,
        notifiedStages: [],
        lastNotified: null,
      },
    })
    assert.deepEqual(snooze0.event.notifiedStages, [])

    let dueRes = await seneca.post('sys:calendar,due:events')
    assert.equal(dueRes.list.length, 0)

    now = due + MS_DAY
    dueRes = await seneca.post('sys:calendar,due:events')
    assert.equal(dueRes.list.length, 0)

    now = until + 1
    dueRes = await seneca.post('sys:calendar,due:events')
    assert.equal(dueRes.list.length, 1)

    const notified: any[] = []
    seneca.message('sys:calendar,hook:notify', async function (msg: any) {
      notified.push(msg)
      return { ok: true }
    })

    const nres = await seneca.post('sys:calendar,notify:due')
    assert.equal(nres.notified.length, 1)
    assert.equal(notified.length, 1)
  })


  test('export-ics', async () => {
    const due = Date.UTC(2026, 6, 15, 12, 0, 0)
    const seneca = makeSeneca()

    await seneca.post('sys:calendar,add:event', {
      key: 'ics-yearly',
      title: 'Yearly cert',
      description: 'Line1\nLine2',
      due,
      kind: 'tls',
      severity: 'warn',
      recurrence: 'yearly',
    })
    await seneca.post('sys:calendar,add:event', {
      key: 'ics-once',
      title: 'One shot',
      due: due + MS_DAY,
      recurrence: 'none',
    })

    const res = await seneca.post('sys:calendar,export:ics')
    assert.equal(res.ok, true)
    assert.equal(res.count, 2)
    contains(res.ics, 'BEGIN:VCALENDAR')
    contains(res.ics, 'BEGIN:VEVENT')
    contains(res.ics, 'UID:ics-yearly')
    contains(res.ics, 'SUMMARY:Yearly cert')
    contains(res.ics, 'RRULE:FREQ=YEARLY')
    contains(res.ics, 'CATEGORIES:warn,tls')
    assert.doesNotMatch(res.ics, /UID:ics-once[\s\S]*RRULE/)

    // Helper round-trip of key fields
    const built = buildIcs([
      {
        key: 'x',
        title: 'T',
        due,
        severity: 'info',
        kind: 'secret',
        recurrence: 'weekly',
      },
    ])
    contains(built, 'UID:x')
    contains(built, 'RRULE:FREQ=WEEKLY')
    contains(built, 'DTSTART:20260715T120000Z')
  })


  test('notify-digest', async () => {
    const due = Date.UTC(2026, 7, 1)
    const now = due
    const payloads: any[] = []

    const seneca = makeSeneca({
      now: () => now,
      notifyCallback: function (data: any) {
        payloads.push(data)
      },
    })

    await seneca.post('sys:calendar,add:event', {
      key: 'd1',
      due,
      remindBefore: [],
    })
    await seneca.post('sys:calendar,add:event', {
      key: 'd2',
      due,
      remindBefore: [],
    })

    const res = await seneca.post('sys:calendar,notify:due', { digest: true })
    assert.equal(res.digest, true)
    assert.equal(payloads.length, 1)
    assert.equal(payloads[0].digest, true)
    assert.equal(payloads[0].events.length, 2)
    assert.deepEqual(res.notified.map((n: any) => n.key).sort(), ['d1', 'd2'])

    const d1 = await seneca.post('sys:calendar,get:event,key:d1')
    const d2 = await seneca.post('sys:calendar,get:event,key:d2')
    assert.deepEqual(d1.event.notifiedStages, [0])
    assert.deepEqual(d2.event.notifiedStages, [0])

    const again = await seneca.post('sys:calendar,notify:due', { digest: true })
    assert.equal(again.notified.length, 0)
    assert.equal(payloads.length, 1)
  })


  test('refresh-event-source-hook', async () => {
    const due = Date.UTC(2026, 8, 1)
    const now = due
    const seneca = makeSeneca({ now: () => now })

    await seneca.post('sys:calendar,add:event', {
      key: 'live-tls',
      kind: 'tls',
      due,
    })

    // No hook → no-op
    const noop = await seneca.post('sys:calendar,refresh:event,key:live-tls')
    assert.partialDeepStrictEqual(noop, {
      ok: true,
      changed: false,
      why: 'no-source-hook',
      event: { due },
    })

    const next = due + 30 * MS_DAY
    seneca.message('sys:calendar,hook:source', async function (msg: any) {
      if (msg.key === 'live-tls') {
        return { ok: true, due: next }
      }
      return { ok: true }
    })

    const refreshed = await seneca.post(
      'sys:calendar,refresh:event,key:live-tls',
    )
    assert.partialDeepStrictEqual(refreshed, {
      ok: true,
      changed: true,
      event: { due: next, notifiedStages: [] },
    })
    assert.deepEqual(refreshed.event.notifiedStages, [])

    const batch = await seneca.post('sys:calendar,refresh:events')
    assert.equal(batch.ok, true)
    assert.equal(batch.list[0].changed, false) // same due returned
  })


  test('crossedStages-helper', () => {
    const due = 1_000_000
    assert.deepEqual(crossedStages(due, [1000, 100], due - 2000), [])
    assert.deepEqual(crossedStages(due, [1000, 100], due - 1000), [1000])
    assert.deepEqual(crossedStages(due, [1000, 100], due - 50), [1000, 100])
    assert.deepEqual(crossedStages(due, [1000, 100], due), [1000, 100, 0])
  })


  test('tick-clears-on-close', async () => {
    const setSpy = mock.method(global, 'setInterval')
    const clearSpy = mock.method(global, 'clearInterval')

    try {
      const seneca = makeSeneca({
        tick: { active: true, interval: 60_000 },
      })
      await seneca.ready()

      const i = setSpy.mock.calls.findIndex(
        (call: any) => 60_000 === call.arguments[1],
      )
      assert.ok(i >= 0)
      const timer = setSpy.mock.calls[i].result
      assert.ok(!calledWith(clearSpy, [timer]))

      await new Promise<void>((resolve, reject) => {
        seneca.close((err: any) => (err ? reject(err) : resolve()))
      })
      assert.ok(calledWith(clearSpy, [timer]))
    } finally {
      setSpy.mock.restore()
      clearSpy.mock.restore()
    }
  })
})


function makeSeneca(opts: any = {}) {
  const seneca = Seneca({ legacy: false })
    .test()
    .use('@seneca/entity')
    .use(Calendar, opts)
  return seneca
}


// jest toContain on a string.
function contains(text: any, part: string) {
  assert.equal(typeof text, 'string')
  assert.ok(text.includes(part), 'expected to contain: ' + part)
}


// jest toHaveBeenCalledWith: some call has these arguments.
function calledWith(spy: any, args: any[]) {
  return spy.mock.calls.some((call: any) =>
    isDeepStrictEqual(call.arguments, args),
  )
}
