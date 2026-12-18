/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Live updates and notifications: the subscription hub, a fake realtime stream, the screens that follow it, the notification list. */

import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { readConfig } from '@qrun-io/qqq-core'
import type { RealtimeMessage } from '@qrun-io/qqq-ui-api-client'
import { LiveHub, liveTiming, readLiveUpdates } from '../src/live'
import { isTerminalJobStatus, osc9Text, readNotifyMode } from '../src/notify'
import { openForm, openRecord } from '../src/nav'
import { act } from 'react'
import type { TableScreen } from '../src/screens/table'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined

beforeAll(() => isolate())
beforeEach(() => {
  liveTiming.debounce = 60
  liveTiming.gap = 400
})
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
  liveTiming.debounce = 1000
  liveTiming.gap = 2000
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A realtime stream the test feeds. */
function fakeStream() {
  const queue: RealtimeMessage[] = []
  let wake: (() => void) | undefined
  return {
    push(event: string, data: unknown) {
      queue.push({ event, data })
      wake?.()
    },
    source: (signal: AbortSignal): AsyncIterable<RealtimeMessage> => ({
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) {
          if (queue.length) yield queue.shift()!
          else await new Promise<void>((resolve) => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
        }
      },
    }),
  }
}

type Call = { connectionId: string; add: string[]; remove: string[] }

/** Starts the TUI with a fake stream and a recording subscription sender. */
async function live(): Promise<{ stream: ReturnType<typeof fakeStream>; calls: Call[] }> {
  h = await startTui(120, 30)
  const stream = fakeStream()
  const calls: Call[] = []
  h.store.live.sender = async (connectionId, add, remove) => { calls.push({ connectionId, add, remove }) }
  h.store.streamSource = stream.source
  h.store.startStream()
  stream.push('hello', { connectionId: 'conn-1', heartbeatSeconds: 30 })
  await press(h, () => undefined, 60)
  return { stream, calls }
}

const queries = () => h!.log.requests.filter((r) => r.path === '/table/person/query').length
const gets = (pk: string) => h!.log.requests.filter((r) => r.path === `/table/person/${pk}` && r.method === 'GET').length

test('the hub counts channels: one subscribe for two listeners, one unsubscribe when the last stops', async () => {
  const hub = new LiveHub()
  const calls: Call[] = []
  hub.sender = async (connectionId, add, remove) => { calls.push({ connectionId, add, remove }) }
  hub.setConnection('c1')
  const a = hub.listen(['table:person'], () => undefined)
  const b = hub.listen(['table:person', 'record:person:1'], () => undefined)
  await hub.idle()
  expect(calls).toEqual([{ connectionId: 'c1', add: ['record:person:1', 'table:person'], remove: [] }])
  expect(hub.refCount('table:person')).toBe(2)
  a()
  a()
  await hub.idle()
  expect(calls).toHaveLength(1)
  expect(hub.refCount('table:person')).toBe(1)
  b()
  await hub.idle()
  expect(calls[1]).toEqual({ connectionId: 'c1', add: [], remove: ['record:person:1', 'table:person'] })
  expect(hub.subscribed()).toEqual([])
})

test('the hub subscribes everything again after a new hello, and nothing while the setting is off', async () => {
  const hub = new LiveHub()
  const calls: Call[] = []
  hub.sender = async (connectionId, add, remove) => { calls.push({ connectionId, add, remove }) }
  hub.listen(['table:person'], () => undefined)
  hub.listen(['record:jobs_job:5'], () => undefined, { always: true })
  await hub.idle()
  expect(calls).toHaveLength(0)
  hub.setConnection('c1')
  await hub.idle()
  expect(calls[0]!.add).toEqual(['record:jobs_job:5', 'table:person'])
  hub.setConnection('c2')
  await hub.idle()
  expect(calls[1]).toEqual({ connectionId: 'c2', add: ['record:jobs_job:5', 'table:person'], remove: [] })
  hub.setEnabled(false)
  await hub.idle()
  expect(calls[2]).toEqual({ connectionId: 'c2', add: [], remove: ['table:person'] })
  const seen: string[] = []
  hub.listen(['table:x'], (e) => seen.push(e))
  hub.listen([], (e) => seen.push(`always ${e}`), { always: true })
  hub.dispatch('table.changed', { table: 'x' })
  expect(seen).toEqual(['always table.changed'])
  hub.setEnabled(true)
  await hub.idle()
  expect(hub.subscribed()).toEqual(['record:jobs_job:5', 'table:person', 'table:x'])
})

test('a refused or failed subscription call does not break the hub; the next change tries again', async () => {
  const hub = new LiveHub()
  let fail = true
  const calls: Call[] = []
  hub.sender = async (connectionId, add, remove) => {
    calls.push({ connectionId, add, remove })
    if (fail) throw new Error('network')
  }
  hub.setConnection('c1')
  hub.listen(['table:person'], () => undefined)
  await hub.idle()
  expect(hub.subscribed()).toEqual([])
  fail = false
  hub.listen(['record:person:1'], () => undefined)
  await hub.idle()
  expect(calls.at(-1)!.add).toEqual(['record:person:1', 'table:person'])
  expect(hub.subscribed()).toEqual(['record:person:1', 'table:person'])
})

test('opening a grid and a record subscribes, closing them unsubscribes, a new hello subscribes again', async () => {
  const { stream, calls } = await live()
  await command(h!, 'table query person')
  await waitFor(h!, (f) => f.includes('30 records'))
  await h!.store.live.idle()
  expect(calls.at(-1)).toEqual({ connectionId: 'conn-1', add: ['table:person'], remove: [] })
  await press(h!, () => h!.setup.mockInput.pressEnter())
  await waitFor(h!, (f) => f.includes('record 1 of 30'))
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).toEqual(['record:person:1', 'table:person'])
  await press(h!, () => h!.setup.mockInput.pressEscape())
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).toEqual(['table:person'])
  stream.push('hello', { connectionId: 'conn-2', heartbeatSeconds: 30 })
  await press(h!, () => undefined, 60)
  await h!.store.live.idle()
  expect(calls.at(-1)).toEqual({ connectionId: 'conn-2', add: ['table:person'], remove: [] })
  await press(h!, () => h!.setup.mockInput.pressEscape())
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).toEqual([])
})

test('a record view reloads when someone else changes it and says who; its own saves show nothing', async () => {
  const { stream } = await live()
  act(() => openRecord(h!.store, 'person', '2'))
  await waitFor(h!, (f) => f.includes('First2'))
  const before = gets('2')
  stream.push('record.changed', { table: 'person', pk: 2, changedBy: 'Dana Reyes', fields: ['firstName'] })
  const frame = await waitFor(h!, (f) => f.includes('Changed by Dana Reyes just now'))
  expect(frame).toContain('reloaded')
  await waitFor(h!, () => gets('2') > before)
  // an event for another record is not this record's business
  const after = gets('2')
  stream.push('record.changed', { table: 'person', pk: 9, changedBy: 'Someone' })
  await sleep(600)
  expect(gets('2')).toBe(after)
  // a change this client made (it said so itself) shows no notice
  h!.store.status.userId = 'me@fake.test'
  h!.store.screen && ((h!.store.screen as unknown as { liveNotice?: unknown }).liveNotice = undefined)
  stream.push('record.changed', { table: 'person', pk: 2, changedBy: 'me@fake.test' })
  await sleep(100)
  expect((h!.store.screen as unknown as { liveNotice?: unknown }).liveNotice).toBeUndefined()
})

test('without a changedBy, a change within 3 s of this client saving the record is its own', async () => {
  const { stream } = await live()
  act(() => openRecord(h!.store, 'person', '2'))
  await waitFor(h!, (f) => f.includes('First2'))
  h!.store.noteWrite('person', '2')
  stream.push('record.changed', { table: 'person', pk: 2 })
  await sleep(150)
  expect((h!.store.screen as unknown as { liveNotice?: unknown }).liveNotice).toBeUndefined()
  stream.push('record.changed', { table: 'person', pk: 3 })
  act(() => openRecord(h!.store, 'person', '3'))
  await waitFor(h!, (f) => f.includes('First3'))
  stream.push('record.changed', { table: 'person', pk: 3 })
  await waitFor(h!, (f) => f.includes('Changed by someone just now'))
})

test('a delete by someone else is shown on the record and turns editing off', async () => {
  const { stream } = await live()
  act(() => openRecord(h!.store, 'person', '2'))
  await waitFor(h!, (f) => f.includes('First2'))
  stream.push('record.deleted', { table: 'person', pk: '2' })
  await waitFor(h!, (f) => f.includes('Deleted by someone else'))
  await press(h!, () => h!.setup.mockInput.pressKey('F4'))
  expect(h!.store.screen?.kind).toBe('record')
})

test('a form is not reloaded under the user; it shows the notice', async () => {
  const { stream } = await live()
  act(() => openForm(h!.store, 'person', { mode: 'edit', primaryKey: '2' }))
  await waitFor(h!, (f) => f.includes('Edit Person 2') && f.includes('First2'))
  await press(h!, () => h!.setup.mockInput.typeText('X'))
  const before = gets('2')
  stream.push('record.changed', { table: 'person', pk: 2, changedBy: 'Dana Reyes' })
  const frame = await waitFor(h!, (f) => f.includes('Changed by Dana Reyes just now'))
  expect(frame).toContain('conflict check')
  await sleep(600)
  expect(gets('2')).toBe(before)
  expect(frame).toContain('First2X')
})

test('a burst of ten table.changed events refreshes the grid once, keeps the cursor on its record, then again after the gap', async () => {
  const { stream } = await live()
  await command(h!, 'table query person')
  await waitFor(h!, (f) => f.includes('30 records'))
  const grid = h!.store.screen as TableScreen
  for (let i = 0; i < 2; i++) await press(h!, () => h!.setup.mockInput.pressArrow('down'))
  expect(grid.cursor!.index).toBe(2)
  const before = queries()
  for (let i = 0; i < 10; i++) stream.push('table.changed', { table: 'person' })
  await sleep(300)
  await press(h!, () => undefined, 60)
  expect(queries()).toBe(before + 1)
  expect(grid.cursor!.index).toBe(2)
  // other tables' events do nothing
  stream.push('table.changed', { table: 'address' })
  await sleep(500)
  expect(queries()).toBe(before + 1)
  // later events refresh again, but not before the gap since the last refresh has passed
  stream.push('record.changed', { table: 'person', pk: 4, changedBy: 'Dana' })
  await sleep(700)
  expect(queries()).toBe(before + 2)
})

test('a grid with a dialog open waits; resync refreshes the visible grid', async () => {
  const { stream } = await live()
  await command(h!, 'table query person')
  await waitFor(h!, (f) => f.includes('30 records'))
  const before = queries()
  await press(h!, () => h!.setup.mockInput.pressKey('F1'))
  expect(h!.store.overlays.length).toBe(1)
  stream.push('table.changed', { table: 'person' })
  await sleep(300)
  expect(queries()).toBe(before)
  await press(h!, () => h!.setup.mockInput.pressEscape())
  await sleep(300)
  expect(queries()).toBe(before + 1)
  await sleep(450)
  stream.push('resync', {})
  await sleep(300)
  expect(queries()).toBe(before + 2)
})

test('Live updates off: screens ignore events and their channels are not subscribed; the setting is saved and applies at once', async () => {
  const { stream, calls } = await live()
  await command(h!, 'table query person')
  await waitFor(h!, (f) => f.includes('30 records'))
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).toEqual(['table:person'])
  await command(h!, 'live off')
  await waitFor(h!, (f) => f.includes('live updates off'))
  await h!.store.live.idle()
  expect(readConfig().ui).toMatchObject({ liveUpdates: false })
  expect(readLiveUpdates()).toBe(false)
  expect(calls.at(-1)).toEqual({ connectionId: 'conn-1', add: [], remove: ['table:person'] })
  const before = queries()
  stream.push('table.changed', { table: 'person' })
  await sleep(300)
  expect(queries()).toBe(before)
  await command(h!, 'live on')
  await h!.store.live.idle()
  expect(readLiveUpdates()).toBe(true)
  expect(h!.store.live.subscribed()).toEqual(['table:person'])
})

test('metadata.changed updates navigation and search without leaving the current screen', async () => {
  const { stream } = await live()
  const store = h!.store
  const screen = store.screen
  const sidebar = store.sidebar
  const original = store.meta!
  const pallet = { name: 'pallet', label: 'Warehouse pallets' }
  store.client!.metaData = async refresh => {
    expect(refresh).toBe(true)
    return { ...original, tables: { pallet }, appTree: [{ ...pallet, type: 'TABLE' }] }
  }
  stream.push('metadata.changed', { generation: 5 })
  await waitFor(h!, () => Boolean(store.meta?.tables?.pallet))
  expect(store.meta?.appTree).toEqual([{ ...pallet, type: 'TABLE' }])
  expect(store.index!.search('pallet').entries.length).toBeGreaterThan(0)
  expect(store.sidebar).toBe(sidebar)
  expect(store.screen).toBe(screen)
  store.client!.metaData = async () => original
  // A missed change can arrive as a general resync after reconnect.
  stream.push('resync', {})
  await waitFor(h!, () => !store.meta?.tables?.pallet)
  expect(store.index!.search('pallet').entries).toHaveLength(0)
})

test('a failed refresh hides stale navigation and Ctrl+R restores the current authorized menu', async () => {
  const { stream } = await live()
  const store = h!.store
  const original = store.meta!
  store.client!.metaData = async () => { throw new Error('denied') }
  stream.push('metadata.changed', { generation: 7 })
  await waitFor(h!, () => Boolean(store.flashText?.text.includes('Ctrl+R retries')))
  expect(store.meta).toEqual({})
  expect(store.index!.search('person').entries).toHaveLength(0)
  store.client!.metaData = async () => original
  await press(h!, () => h!.setup.mockInput.pressKey('r', { ctrl: true }))
  await waitFor(h!, () => Boolean(store.meta?.tables?.person))
  expect(store.index!.search('person').entries.length).toBeGreaterThan(0)
})

test('a burst of metadata changes discards the old snapshot and a replaced session cannot restore it', async () => {
  await live()
  const store = h!.store
  const reads: Array<(m: NonNullable<typeof store.meta>) => void> = []
  store.client!.metaData = () => new Promise(resolve => reads.push(resolve))
  store.reloadMetadata()
  store.reloadMetadata()
  store.reloadMetadata()
  expect(reads).toHaveLength(1)
  const original = store.meta
  reads[0]!({ metaDataGeneration: 'stale' })
  await waitFor(h!, () => reads.length === 2)
  expect(store.meta).toBe(original)
  store.authGeneration++
  reads[1]!({ metaDataGeneration: 'old-user' })
  await press(h!, () => undefined)
  expect(store.meta).toBe(original)
})

// ---- notifications ----

test('a job that finishes is a notification: in the list, flashed, and delivered to the terminal per the setting', async () => {
  const { stream } = await live()
  const writes: string[] = []
  h!.store.notifications.write = (text) => writes.push(text)
  // the poll saw job 7 running: its channel is subscribed so its end arrives on the stream
  h!.store.notifications.pollJobs([{ jobId: 7, label: 'Nightly import', status: 'RUNNING' }], async () => [])
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).toContain('record:jobs_job:7')
  stream.push('job.progress', { jobId: 7, status: 'RUNNING', percent: 40 })
  await sleep(80)
  expect(h!.store.notifications.list).toHaveLength(0)
  stream.push('job.status', { jobId: 7, status: 'COMPLETE' })
  const frame = await waitFor(h!, (f) => f.includes('Job Nightly import finished'))
  expect(frame).toContain('Job Nightly import finished')
  expect(writes).toEqual(['\x1b]9;Job Nightly import finished\x07\x07'])
  expect(h!.store.notifications.list.map((n) => n.title)).toEqual(['Job Nightly import finished'])
  expect(h!.store.notifications.unread()).toBe(1)
  // the same end reported again (the poll) is not announced twice, and the channel is released
  stream.push('job.status', { jobId: 7, status: 'COMPLETE' })
  await sleep(80)
  expect(h!.store.notifications.list).toHaveLength(1)
  await h!.store.live.idle()
  expect(h!.store.live.subscribed()).not.toContain('record:jobs_job:7')
  // bell only rings
  await command(h!, 'notify bell')
  await waitFor(h!, (f) => f.includes('notifications: bell (saved)'))
  expect(readConfig().ui).toMatchObject({ notifications: 'bell' })
  expect(readNotifyMode()).toBe('bell')
  stream.push('job.status', { jobId: 8, status: 'FAILED', message: 'boom' })
  await waitFor(h!, () => h!.store.notifications.list.length === 2)
  expect(writes.at(-1)).toBe('\x07')
  expect(h!.store.notifications.list[0]).toMatchObject({ title: 'Job #8 failed', detail: 'boom' })
  // off keeps only the list; a focused terminal gets only the in-app flash
  await command(h!, 'notify off')
  const count = writes.length
  stream.push('job.status', { jobId: 9, status: 'CANCELLED' })
  await waitFor(h!, () => h!.store.notifications.list.length === 3)
  expect(writes).toHaveLength(count)
  await command(h!, 'notify desktop')
  h!.store.notifications.focused = true
  stream.push('job.status', { jobId: 10, status: 'COMPLETE' })
  await waitFor(h!, () => h!.store.notifications.list.length === 4)
  expect(writes).toHaveLength(count)
  expect(h!.store.notifications.list[0]!.title).toBe('Job #10 finished')
})

test('the job poll alone finds a finished job: it left the active list', async () => {
  h = await startTui(120, 30)
  const writes: string[] = []
  h.store.notifications.write = (text) => writes.push(text)
  h.store.notifications.pollJobs([{ jobId: 3, label: 'Export', status: 'RUNNING' }, { jobId: 4, label: 'Other', status: 'RUNNING' }], async () => [])
  h.store.notifications.pollJobs([{ jobId: 4, label: 'Other', status: 'RUNNING' }], async () => [{ jobId: 3, status: 'FAILED', message: 'disk full' }])
  await waitFor(h, () => h!.store.notifications.list.length === 1)
  expect(h.store.notifications.list[0]).toMatchObject({ title: 'Job Export failed', detail: 'disk full', target: { kind: 'job', jobId: '3' } })
  expect(writes[0]).toBe('\x1b]9;Job Export failed: disk full\x07\x07')
})

test('the notifications list: F9 shows the unread count, Enter opens the target', async () => {
  const { stream } = await live()
  stream.push('comment.added', { table: 'person', pk: 2, authorDisplayName: 'Dana Reyes' })
  await waitFor(h!, () => h!.store.notifications.list.length === 1)
  expect(h!.store.notifications.list[0]).toMatchObject({ title: 'New comment', target: { kind: 'record', table: 'person', pk: '2' } })
  const menu = h!.store.commands() as unknown as { entries: (t: string) => Array<{ section: string; label: string; detail?: string; command?: string }> }
  const entry = menu.entries('').find((e) => e.section === 'Work' && e.label === 'Notifications')!
  expect(entry).toMatchObject({ detail: '1 unread', command: 'notifications' })
  expect(menu.entries('').find((e) => e.section === 'Settings' && e.label === 'Notifications: desktop')).toBeDefined()
  expect(menu.entries('').find((e) => e.section === 'Settings' && e.label === 'Live updates: on')).toBeDefined()
  await command(h!, 'notifications')
  await waitFor(h!, (f) => f.includes('New comment') && f.includes('Dana Reyes commented on Person 2'))
  expect(h!.store.notifications.unread()).toBe(0)
  await press(h!, () => h!.setup.mockInput.pressEnter())
  await waitFor(h!, (f) => f.includes('First2') && h!.store.screen?.kind === 'record')
  // a comment by the signed-in user is not news
  h!.store.status.user = 'Me Myself'
  stream.push('comment.added', { table: 'person', pk: 2, authorDisplayName: 'me myself' })
  await sleep(100)
  expect(h!.store.notifications.list).toHaveLength(1)
})

test('the notifications list is capped at 50, newest first; an empty list says so', async () => {
  h = await startTui(120, 30)
  await command(h, 'notifications')
  await waitFor(h, (f) => f.includes('No notifications yet'))
  await press(h, () => h!.setup.mockInput.pressEnter())
  h.store.notifications.mode = 'off'
  for (let i = 0; i < 60; i++) h.store.notifications.add(`n${i}`, '')
  expect(h.store.notifications.list).toHaveLength(50)
  expect(h.store.notifications.list[0]!.title).toBe('n59')
})

test('terminal text is safe: control characters cannot end or start a sequence; job end states', () => {
  expect(osc9Text('a\x07b\x1b]0;x\x1b\\c\nd')).toBe('a b ]0;x \\c d')
  expect(osc9Text('x'.repeat(500))).toHaveLength(200)
  for (const s of ['COMPLETE', 'FAILED', 'CANCELLED', 'canceled', 'completed']) expect(isTerminalJobStatus(s)).toBe(true)
  for (const s of ['RUNNING', 'QUEUED', 'PAUSED', undefined]) expect(isTerminalJobStatus(s)).toBe(false)
})
