/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { TuiClient, type TableMetaData } from '../src/client'
import { LoadProgress } from '../src/loading'
import { loadingLines } from '../src/overlays/loading'
import { ProcessScreen } from '../src/screens/process'
import { TableScreen } from '../src/screens/table'
import { fakeFetch } from './fake-server'
import { isolate, startTui, waitFor, type Harness } from './helpers'

beforeAll(() => isolate())

const f = (name: string, label: string, type = 'STRING') => ({ name, label, type }) as never
const project: TableMetaData = { name: 'project', label: 'Project', primaryKeyField: 'id', fields: { id: f('id', 'Id', 'INTEGER'), name: f('name', 'Name') } } as never

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(ok: () => boolean, tries = 100): Promise<void> {
  for (let i = 0; i < tries && !ok(); i++) await wait(5)
}

/** A store stand-in with a client whose query, count and process calls the test answers by hand. */
function stubStore(handlers: Record<string, () => Promise<Response>>, extra: Record<string, unknown> = {}) {
  const fetchStub = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace('/qqq/v1', '')
    const handler = handlers[`${init?.method ?? 'GET'} ${path}`]
    if (!handler) throw new Error(`unexpected request ${init?.method} ${path}`)
    return handler()
  }) as typeof fetch
  const client = new TuiClient({ server: 'http://fake.test', fetch: fetchStub, useCache: false, retry: false })
  client.tableMeta = async () => project
  client.processMeta = async (name: string) => ({ name, label: 'Do It', frontendSteps: [{ name: 'result', label: 'Result', components: [{ type: 'VIEW_FORM' }] }] }) as never
  return {
    client,
    meta: { tables: { project: { name: 'project', label: 'Project' } }, processes: {} },
    extensions: { has: () => false, registry: undefined, all: () => [] },
    width: 120, status: { profile: '' }, singleKeys: true, liveTimers: false, settings: {},
    remember: () => undefined, bump: () => undefined, flash: () => undefined, message: () => undefined, run: (p: Promise<unknown>, then?: (v: never) => void) => p.then(then as never, () => undefined),
    ...extra,
  }
}

test('a grid load names its parts: definition, the page of records, the count; paging is a new, smaller load', async () => {
  const pending: Record<string, (r: Response) => void> = {}
  const hold = (key: string) => () => new Promise<Response>((resolve) => { pending[key] = resolve })
  const store = stubStore({ 'POST /table/project/query': hold('query'), 'POST /table/project/count': hold('count') })
  const screen = new TableScreen(store as never, 'project')
  await until(() => Boolean(pending.query && pending.count))
  const p = screen.loadProgress()!
  expect(p.title).toBe('Project')
  expect(p.parts.map((x) => `${x.label}:${x.state}`)).toEqual(['Table definition:done', 'Records 1-20:loading', 'Count:loading'])
  expect(p.finished).toBe(false)
  pending.query!(json({ records: Array.from({ length: 20 }, (_, i) => ({ values: { id: i + 1, name: `n${i + 1}` } })) }))
  await wait(10)
  expect(p.finished).toBe(false)
  pending.count!(json({ count: 50 }))
  await until(() => p.finished)
  expect(p.finished).toBe(true)
  expect(screen.rows.length).toBe(20)
  // the next page: a new load with its records only (the total is known), the old one stays finished
  screen.moveTo(25)
  const next = screen.loadProgress()!
  expect(next).not.toBe(p)
  await until(() => Boolean(pending.query))
  expect(next.parts.map((x) => `${x.label}:${x.state}`)).toEqual(['Records 21-40:loading'])
  pending.query!(json({ records: [] }))
  await until(() => next.finished)
  expect(next.finished).toBe(true)
  // a refresh counts again; leaving the screen drops the load
  screen.load(true)
  const third = screen.loadProgress()!
  expect(third.parts.map((x) => x.label)).toEqual(['Records 21-40', 'Count'])
  screen.dispose()
  expect(third.finished).toBe(true)
})

test('a failing request fails its part and the load still finishes', async () => {
  const store = stubStore({ 'POST /table/project/query': async () => new Response('{"error":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } }), 'POST /table/project/count': async () => json({ count: 0 }) })
  const screen = new TableScreen(store as never, 'project')
  await until(() => Boolean(screen.loadProgress()?.finished))
  const p = screen.loadProgress()!
  expect(p.finished).toBe(true)
  expect(p.parts.map((x) => `${x.label}:${x.state}`)).toEqual(['Table definition:done', 'Records 1-20:failed', 'Count:done'])
})

test('a process names the requests before its first step and leaves a running step to its own progress', async () => {
  const pending: Record<string, (r: Response) => void> = {}
  const hold = (key: string) => () => new Promise<Response>((resolve) => { pending[key] = resolve })
  const store = stubStore({ 'POST /processes/doit/init': hold('init'), 'GET /processes/doit/u1/status/j1': hold('status') })
  const screen = new ProcessScreen(store as never, 'doit')
  await until(() => Boolean(pending.init))
  const p = screen.loadProgress()!
  expect(p.title).toBe('Do It')
  expect(p.parts.map((x) => `${x.label}:${x.state}`)).toEqual(['Process definition:done', 'Starting Do It:loading'])
  expect(p.finished).toBe(false)
  // init answers: the step runs as a job; the load closes, the job's progress is the screen's own
  pending.init!(json({ type: 'JOB_STARTED', processUUID: 'u1', jobUUID: 'j1' }))
  await until(() => Boolean(pending.status))
  pending.status!(json({ type: 'RUNNING', processUUID: 'u1', message: 'working', current: 1, total: 4 }))
  await until(() => screen.phase === 'running')
  await until(() => p.finished)
  expect(p.finished).toBe(true)
  expect(p.parts.length).toBe(2)
  screen.dispose()
})

let h: Harness | undefined
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

test('in the app: a slow grid shows the dialog with its parts, and it goes when the page has arrived', async () => {
  h = await startTui(120, 36)
  const base = fakeFetch(h.log)
  const slow = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    return /\/table\/person\/(query|count)$/.test(path) ? wait(500).then(() => base(input, init)) : base(input, init)
  }) as typeof fetch
  h.store.client = new TuiClient({ server: h.store.client!.server, fetch: slow, useCache: false, retry: false })
  h.store.settings.loading = { mode: 'modal', onlyWhenSlow: false, slowMs: 750 }
  h.store.push(new TableScreen(h.store, 'person'))
  let frame = await waitFor(h, (fr) => fr.includes('Records 1-20'))
  expect(frame).toContain('Loading Person')
  expect(frame).toContain('Count')
  frame = await waitFor(h, (fr) => !fr.includes('Records 1-20') && fr.includes('First1'), 5000)
  expect(frame).not.toContain('Esc hides this')
})

test('connection trouble shows on the status line and on the parts still loading', async () => {
  h = await startTui(120, 36)
  const progress = new LoadProgress('Project', () => undefined)
  const endA = progress.begin('Table definition')
  progress.begin('Records 1-20')
  endA()
  h.store.push({ kind: 'test', id: 'test-retry', title: () => 'Retry', onKey: () => false, render: () => <text>{'page'}</text>, loadProgress: () => progress })
  h.store.client!.onRetry!({ attempt: 2, max: 3, error: 'ECONNRESET', method: 'POST', url: 'http://fake.test/qqq/v1/table/project/query' })
  expect(h.store.flashText?.text).toBe('connection trouble · retrying (2/3)…')
  const lines = loadingLines(progress, 70, 10, Date.now()).map((l) => l.text)
  expect(lines.find((l) => l.includes('Records 1-20'))).toContain('Records 1-20 (retry 2/3)')
  expect(lines.find((l) => l.includes('Table definition'))).not.toContain('retry')
})
