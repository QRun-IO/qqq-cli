/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { TuiClient } from '../src/client'
import { RETRY_DELAYS, isRetryableRead, retryingFetch, type RetryInfo } from '../src/retry'

const BASE = 'http://fake.test/qqq/v1'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A fetch that fails `failures` times (a thrown error, or the given status), then answers. */
function flaky(failures: number, how: number | 'throw' = 'throw') {
  const calls: Array<{ method: string; path: string }> = []
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(input)).pathname.replace('/qqq/v1', '') })
    if (calls.length <= failures) {
      if (how === 'throw') throw new TypeError('fetch failed: ECONNRESET')
      return json({ error: 'nope' }, how)
    }
    return json({ records: [], count: 7 })
  }) as typeof fetch
  return { fn, calls }
}

const fast = { delays: [1, 1, 1], jitter: 0 }

test('the policy: 300 ms, 1 s, 2 s; reads are listed explicitly, writes and ping are not', () => {
  expect(RETRY_DELAYS).toEqual([300, 1000, 2000])
  for (const [method, path] of [
    ['GET', '/metaData'], ['GET', '/metaData/table/person'], ['GET', '/metaData/process/doit'], ['GET', '/table/person/3'],
    ['POST', '/table/person/query'], ['POST', '/table/person/count'], ['POST', '/widget/dash'],
    ['POST', '/possibleValues/states'], ['POST', '/table/person/possibleValues/state'], ['POST', '/processes/doit/possibleValues/state'], ['POST', '/search'],
  ] as const) expect([method, path, isRetryableRead(method, BASE + path)]).toEqual([method, path, true])
  for (const [method, path] of [
    ['GET', '/version'], ['POST', '/table/person'], ['PATCH', '/table/person/3'], ['DELETE', '/table/person/3'], ['POST', '/table/person/export'],
    ['POST', '/processes/doit/init'], ['POST', '/processes/doit/u1/step/go'], ['POST', '/uploads'], ['POST', '/bulkLoad/person/validate'], ['POST', '/jobs/j1/cancel'],
    ['POST', '/table/person/relatedRecordPicker/p/add'], ['GET', '/realtime/stream'],
  ] as const) expect([method, path, isRetryableRead(method, BASE + path)]).toEqual([method, path, false])
  // a path outside the API is not ours to resend
  expect(isRetryableRead('GET', 'http://fake.test/metaData')).toBe(false)
})

test('a read that fails on the network is retried until it answers, and each retry is announced', async () => {
  const { fn, calls } = flaky(2)
  const seen: RetryInfo[] = []
  const client = new TuiClient({ server: 'http://fake.test', fetch: fn, useCache: false, retry: fast })
  client.onRetry = (i) => seen.push(i)
  expect(await client.count('person', { criteria: [] } as never)).toBe(7)
  expect(calls.length).toBe(3)
  expect(seen.map((i) => `${i.attempt}/${i.max}`)).toEqual(['1/3', '2/3'])
  expect(seen[0]!.error).toContain('ECONNRESET')
  // the query and the record read are retried the same way
  const second = flaky(1)
  const c2 = new TuiClient({ server: 'http://fake.test', fetch: second.fn, useCache: false, retry: fast })
  expect(await c2.query('person', { criteria: [] } as never)).toEqual([])
  expect(second.calls.length).toBe(2)
})

test('502, 503 and 504 are retried; after the last retry the answer is given as it is', async () => {
  for (const status of [502, 503, 504]) {
    const { fn, calls } = flaky(1, status)
    expect((await retryingFetch(fn, fast)(`${BASE}/table/person/count`, { method: 'POST', body: '{}' })).status).toBe(200)
    expect(calls.length).toBe(2)
  }
  const down = flaky(99, 503)
  const response = await retryingFetch(down.fn, fast)(`${BASE}/metaData`)
  expect(response.status).toBe(503)
  expect(down.calls.length).toBe(4)
  const refused = flaky(99)
  await expect(retryingFetch(refused.fn, fast)(`${BASE}/metaData`)).rejects.toThrow('ECONNRESET')
  expect(refused.calls.length).toBe(4)
})

test('4xx answers and other 5xx answers are the server’s answer: not retried', async () => {
  for (const status of [400, 401, 403, 404, 409, 500, 501]) {
    const { fn, calls } = flaky(99, status)
    expect((await retryingFetch(fn, fast)(`${BASE}/table/person/count`, { method: 'POST', body: '{}' })).status).toBe(status)
    expect(calls.length).toBe(1)
  }
})

test('writes are never sent twice, on a network failure or a 503', async () => {
  const writes: Array<[string, string]> = [['POST', '/table/person'], ['PATCH', '/table/person/3'], ['DELETE', '/table/person/3'], ['POST', '/processes/doit/init'], ['POST', '/processes/doit/u1/step/go'], ['POST', '/table/person/export'], ['POST', '/uploads'], ['GET', '/version']]
  for (const [method, path] of writes) {
    const thrown = flaky(99)
    await expect(retryingFetch(thrown.fn, fast)(BASE + path, { method })).rejects.toThrow()
    expect(thrown.calls.length).toBe(1)
    const busy = flaky(99, 503)
    expect((await retryingFetch(busy.fn, fast)(BASE + path, { method })).status).toBe(503)
    expect(busy.calls.length).toBe(1)
  }
  // through the client: insert, update, remove
  const { fn, calls } = flaky(99)
  const client = new TuiClient({ server: 'http://fake.test', fetch: fn, useCache: false, retry: fast })
  await expect(client.insert('person', { name: 'x' })).rejects.toThrow()
  await expect(client.update('person', 3, { name: 'x' })).rejects.toThrow()
  await expect(client.remove('person', 3)).rejects.toThrow()
  expect(calls.length).toBe(3)
  // ping measures the connection: one attempt
  await expect(client.ping()).rejects.toThrow()
  expect(calls.length).toBe(4)
})

test('a cancelled load stops retrying: during the wait, before it and through withSignal', async () => {
  const during = flaky(99)
  const controller = new AbortController()
  const pending = retryingFetch(during.fn, { delays: [10_000], jitter: 0 })(`${BASE}/metaData`, { signal: controller.signal })
  await new Promise((r) => setTimeout(r, 20))
  const started = performance.now()
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(performance.now() - started).toBeLessThan(500)
  expect(during.calls.length).toBe(1)
  // already aborted: the failure is not retried at all
  const before = flaky(99)
  const done = new AbortController()
  done.abort()
  const aborting = (async (_input: RequestInfo | URL, init?: RequestInit) => { before.calls.push({ method: 'GET', path: '' }); throw init?.signal?.reason ?? new Error('x') }) as unknown as typeof fetch
  await expect(retryingFetch(aborting, fast)(`${BASE}/metaData`, { signal: done.signal })).rejects.toThrow()
  expect(before.calls.length).toBe(1)
  // a screen's client: leaving the screen aborts a read that is waiting to be retried, and retries are not stacked
  const { fn, calls } = flaky(99)
  const client = new TuiClient({ server: 'http://fake.test', fetch: fn, useCache: false, retry: { delays: [50, 10_000], jitter: 0 } })
  const seen: RetryInfo[] = []
  client.onRetry = (i) => seen.push(i)
  const screen = new AbortController()
  const read = client.withSignal(screen.signal).count('person', { criteria: [] } as never)
  await new Promise((r) => setTimeout(r, 120))
  screen.abort()
  await expect(read).rejects.toThrow()
  expect(calls.length).toBe(2)
  expect(seen.map((i) => i.attempt)).toEqual([1, 2])
})
