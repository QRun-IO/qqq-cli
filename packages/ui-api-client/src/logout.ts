/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * POST /qqq/v1/logout answers (LogoutResponseV1, UI API 1.14.0): `status: "LOGGED_OUT"` only after
 * the server session is invalidated, an optional provider `endSessionUrl` for a company /
 * switch-user sign-out, and `nativeLogoutData` only when the request asked for native logout.
 * Servers before 1.14.0 answer an empty 200 (`{}` or no body) or 204; both still mean logged out.
 * {@link parseLogoutResponse} is the one check every client runs instead of casting the body.
 */

/** Sensitive native provider logout data (asked for with `nativeLogout`; never printed). */
export interface NativeLogoutData {
  issuer?: string
  endSessionEndpoint?: string
  postLogoutRedirectUri?: string
  idTokenHint?: string
}

/** A validated logout answer. */
export interface LogoutResponse {
  /** `LOGGED_OUT` from a 1.14.0 server; undefined for a legacy empty answer. */
  status?: 'LOGGED_OUT'
  endSessionUrl?: string
  nativeLogoutData?: NativeLogoutData
  /** True for a legacy empty 200/204 answer (no `status`). */
  legacy: boolean
}

/** The optional request of POST /logout (1.14.0): query `postLogoutRedirectUri`, or the body. */
export interface LogoutRequest {
  postLogoutRedirectUri?: string
  nativeLogout?: { postLogoutRedirectUri?: string }
}

/** A logout answer that contradicts a logged-out session, or a malformed one. */
export class LogoutResponseError extends Error {}

const NATIVE_FIELDS = ['issuer', 'endSessionEndpoint', 'postLogoutRedirectUri', 'idTokenHint'] as const

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Validates a logout answer. Accepts a legacy empty answer (204, no body, `{}`), and a 1.14.0
 * body whose `status` is `LOGGED_OUT` with an http(s) `endSessionUrl` and an object
 * `nativeLogoutData` of strings when present. Throws {@link LogoutResponseError} for any other
 * status (the server did not say the session is gone), a non-object body, or malformed fields.
 * Error messages never include field values.
 *
 * @param httpStatus - The HTTP status of a successful (2xx) answer.
 * @param body - The parsed JSON body (undefined, null or '' when there was none).
 */
export function parseLogoutResponse(httpStatus: number, body: unknown): LogoutResponse {
  if (httpStatus < 200 || httpStatus > 299) throw new LogoutResponseError(`The logout answer has HTTP status ${httpStatus}, not success`)
  if (httpStatus === 204 || body === undefined || body === null || (typeof body === 'string' && body.trim() === '')) return { legacy: true }
  if (typeof body !== 'object' || Array.isArray(body)) throw new LogoutResponseError('The logout answer is not a JSON object')
  const data = body as Record<string, unknown>
  const result: LogoutResponse = { legacy: true }
  if (Object.hasOwn(data, 'status') && data.status !== undefined && data.status !== null) {
    if (data.status !== 'LOGGED_OUT') throw new LogoutResponseError('The server did not confirm the logout (status is not LOGGED_OUT)')
    result.status = 'LOGGED_OUT'
    result.legacy = false
  }
  if (data.endSessionUrl !== undefined && data.endSessionUrl !== null) {
    if (typeof data.endSessionUrl !== 'string' || !isHttpUrl(data.endSessionUrl)) throw new LogoutResponseError('The logout answer has a malformed endSessionUrl')
    result.endSessionUrl = data.endSessionUrl
  }
  if (data.nativeLogoutData !== undefined && data.nativeLogoutData !== null) {
    const native = data.nativeLogoutData
    if (typeof native !== 'object' || Array.isArray(native)) throw new LogoutResponseError('The logout answer has malformed nativeLogoutData')
    const out: NativeLogoutData = {}
    for (const field of NATIVE_FIELDS) {
      const value = (native as Record<string, unknown>)[field]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw new LogoutResponseError(`The logout answer has a malformed nativeLogoutData.${field}`)
      out[field] = value
    }
    result.nativeLogoutData = out
  }
  return result
}
