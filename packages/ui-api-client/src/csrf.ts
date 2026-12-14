/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The CSRF header of cookie-bearing mutations. A QQQ server with the CSRF guard (QJavalinCsrfGuard)
 * refuses a state-changing request that carries a session cookie (`sessionUUID`, or `sessionId`
 * from TABLE_BASED sign-in) unless it sends `X-QQQ-CSRF: 1` (browsers cannot set it cross-site).
 * Every transport that sends a session cookie calls {@link applyCsrfHeader} after the cookie is
 * set, on every attempt (retries included), whatever the body (JSON, multipart uploads, bytes).
 * Bearer-only requests and reads do not need it and do not get it.
 */

/** The header name. */
export const CSRF_HEADER = 'X-QQQ-CSRF'

/** The header value. */
export const CSRF_HEADER_VALUE = '1'

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** True for POST, PUT, PATCH and DELETE (any case). */
export function isMutatingMethod(method: string | undefined): boolean {
  return MUTATING.has(String(method ?? 'GET').toUpperCase())
}

/**
 * Sets `X-QQQ-CSRF: 1` on a mutating request that carries a Cookie header (a `sessionUUID` or
 * `sessionId` session); leaves reads and bearer-only requests alone. Returns the same headers.
 */
export function applyCsrfHeader(headers: Headers, method: string | undefined): Headers {
  if (isMutatingMethod(method) && headers.has('Cookie')) headers.set(CSRF_HEADER, CSRF_HEADER_VALUE)
  return headers
}

/** {@link applyCsrfHeader} on a Request, in place; returns the request. */
export function withCsrfHeader(request: Request): Request {
  applyCsrfHeader(request.headers, request.method)
  return request
}
