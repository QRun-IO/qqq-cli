/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Automatic retries of idempotent reads. A flaky connection (a reset, a refused connection, a proxy
 * answering 502/503/504 while the server restarts) should cost the person a short wait, not a
 * failed screen. Only operations on an explicit allow-list are retried; a write is never sent twice,
 * and a 4xx answer is the server's real answer. This works on the fetch itself, so everything that
 * reads through the client (the kernel's metadata cache, result cursors, possible values) gets it.
 */

/** The wait before each retry, in ms; its length is the number of retries. */
export const RETRY_DELAYS = [300, 1000, 2000]

/** HTTP statuses that mean "try again": a gateway or the server is briefly not there. */
export const RETRY_STATUSES = new Set([502, 503, 504])

/**
 * Reads, by method and the path after `/qqq/v1`. queryTable, countTable, getWidgetData and the
 * possible-value searches are POSTs only because they carry a body; they change nothing.
 * getVersion is not listed: ping times it, and a retry would hide the very trouble it measures.
 */
const READS: Array<{ method: 'GET' | 'POST'; path: RegExp }> = [
  { method: 'GET', path: /^\/metaData$/ },
  { method: 'GET', path: /^\/metaData\/table\/[^/]+$/ },
  { method: 'GET', path: /^\/metaData\/process\/[^/]+$/ },
  { method: 'GET', path: /^\/table\/[^/]+\/[^/]+$/ }, // getRecord, listTableVariants
  { method: 'POST', path: /^\/table\/[^/]+\/(query|count)$/ },
  { method: 'POST', path: /^\/widget\/[^/]+$/ },
  { method: 'POST', path: /^\/possibleValues\/[^/]+$/ },
  { method: 'POST', path: /^\/table\/[^/]+\/possibleValues\/[^/]+$/ },
  { method: 'POST', path: /^\/processes\/[^/]+\/possibleValues\/[^/]+$/ },
  { method: 'POST', path: /^\/search$/ },
]

/** True when a request is one of the idempotent reads that may be sent again. */
export function isRetryableRead(method: string, url: string): boolean {
  let pathname: string
  try {
    pathname = new URL(url).pathname
  } catch {
    return false
  }
  const rest = /(?:^|\/)qqq\/v1(\/.*)$/.exec(pathname)?.[1]
  if (!rest) return false
  const m = method.toUpperCase()
  return READS.some((r) => r.method === m && r.path.test(rest))
}

export interface RetryInfo {
  /** The retry about to be made, from 1. */
  attempt: number
  max: number
  /** What went wrong: the thrown error, or the HTTP status. */
  error: string
  method: string
  url: string
}

export interface RetryOptions {
  delays?: number[]
  /** Random extra wait, up to this many ms. */
  jitter?: number
  onRetry?: (info: RetryInfo) => void
  /** Stops waiting and retrying when it aborts, for a fetch that carries its signal itself (withSignal). */
  signal?: AbortSignal
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason ?? new DOMException('aborted', 'AbortError')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isAbort(e: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) || (e as { name?: string } | undefined)?.name === 'AbortError'
}

/** A fetch that sends the allow-listed reads again after a network failure or a 502/503/504. */
export function retryingFetch(base: typeof fetch, options: RetryOptions | (() => RetryOptions) = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const opts = typeof options === 'function' ? options() : options
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (!isRetryableRead(method, url)) return base(input, init)
    const delays = opts.delays ?? RETRY_DELAYS
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? opts.signal
    for (let attempt = 0; ; attempt++) {
      let failure: string
      try {
        const response = await base(input, init)
        if (!RETRY_STATUSES.has(response.status) || attempt >= delays.length) return response
        failure = `HTTP ${response.status}`
        await response.body?.cancel().catch(() => undefined)
      } catch (e) {
        if (isAbort(e, signal) || attempt >= delays.length) throw e
        failure = e instanceof Error ? e.message : String(e)
      }
      opts.onRetry?.({ attempt: attempt + 1, max: delays.length, error: failure, method, url })
      await sleep(delays[attempt]! + Math.random() * (opts.jitter ?? 100), signal)
    }
  }) as typeof fetch
}
