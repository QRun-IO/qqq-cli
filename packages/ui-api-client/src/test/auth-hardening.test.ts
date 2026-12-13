/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Auth hardening of the client package: the CSRF header on cookie-bearing mutations (typed
 * client, retries, uploads), redaction of sensitive URL parameters, and the LogoutResponseV1
 * validator (UI API 1.14.0, with legacy empty answers).
 */

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CSRF_HEADER, LogoutResponseError, applyCsrfHeader, createUiApiClient, endSessionUrl, isMutatingMethod, parseLogoutResponse, redactSecrets, redactUrl, unwrap,
} from '../index.js'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('X-QQQ-CSRF on cookie-bearing mutations', () => {
  test('mutating methods are POST, PUT, PATCH and DELETE', () => {
    for (const m of ['POST', 'put', 'Patch', 'DELETE']) assert.equal(isMutatingMethod(m), true, m)
    for (const m of ['GET', 'HEAD', 'OPTIONS', undefined]) assert.equal(isMutatingMethod(m), false, String(m))
  })

  test('applyCsrfHeader needs a Cookie and a mutation', () => {
    assert.equal(applyCsrfHeader(new Headers({ Cookie: 'sessionUUID=s1' }), 'POST').get(CSRF_HEADER), '1')
    assert.equal(applyCsrfHeader(new Headers({ Cookie: 'sessionId=t1' }), 'DELETE').get(CSRF_HEADER), '1')
    assert.equal(applyCsrfHeader(new Headers({ Cookie: 'sessionUUID=s1' }), 'GET').get(CSRF_HEADER), null)
    assert.equal(applyCsrfHeader(new Headers({ Authorization: 'Bearer t' }), 'POST').get(CSRF_HEADER), null)
  })

  test('the typed client sends it on session-cookie mutations, also on the retry after a 401, never on reads', async () => {
    const seen: Request[] = []
    let calls = 0
    const client = createUiApiClient({
      baseUrl: 'https://app.example.com',
      sessionCookie: () => 'sess-1',
      onUnauthorized: () => true,
      fetch: async (input) => {
        seen.push(input as Request)
        calls += 1
        return calls === 1 ? json(401, { code: 'UNAUTHENTICATED', message: 'x' }) : json(200, {})
      },
    })
    await unwrap(client.POST('/qqq/v1/logout', {}))
    assert.equal(seen.length, 2)
    for (const r of seen) {
      assert.equal(r.headers.get('Cookie'), 'sessionUUID=sess-1')
      assert.equal(r.headers.get(CSRF_HEADER), '1')
    }
    await unwrap(client.GET('/qqq/v1/version'))
    assert.equal(seen[2]!.headers.get(CSRF_HEADER), null)
  })

  test('the typed client sends it on multipart uploads and on DELETE with a session cookie', async () => {
    const seen: Request[] = []
    const client = createUiApiClient({ baseUrl: 'https://app.example.com', sessionCookie: () => 's2', fetch: async (input) => { seen.push(input as Request); return json(200, {}) } })
    const form = new FormData()
    form.append('file', new Blob(['hello']), 'a.txt')
    await client.POST('/qqq/v1/table/{tableName}', { params: { path: { tableName: 'person' } }, body: form as never, bodySerializer: (b: unknown) => b as FormData })
    await client.DELETE('/qqq/v1/table/{tableName}/{primaryKey}', { params: { path: { tableName: 'person', primaryKey: '1' } } })
    assert.equal(seen.length, 2)
    assert.ok(/multipart\/form-data/.test(seen[0]!.headers.get('Content-Type') ?? ''), seen[0]!.headers.get('Content-Type') ?? '')
    assert.equal(seen[0]!.headers.get(CSRF_HEADER), '1')
    assert.equal(seen[1]!.method, 'DELETE')
    assert.equal(seen[1]!.headers.get(CSRF_HEADER), '1')
  })

  test('a bearer-only client does not send it', async () => {
    const seen: Request[] = []
    const client = createUiApiClient({ baseUrl: 'https://app.example.com', token: () => 'tok', fetch: async (input) => { seen.push(input as Request); return json(200, {}) } })
    await client.POST('/qqq/v1/logout', {})
    assert.equal(seen[0]!.headers.get(CSRF_HEADER), null)
  })
})

describe('redaction', () => {
  test('sensitive query and fragment values are replaced, others kept', () => {
    const url = 'https://idp.example.com/logout?client_id=web&id_token_hint=eyJhbGciOi.secret.sig&post_logout_redirect_uri=https%3A%2F%2Fapp#access_token=at1&state=s'
    const out = redactUrl(url)
    assert.ok(!out.includes('eyJhbGciOi'), out)
    assert.ok(!out.includes('at1'), out)
    assert.match(out, /client_id=web/)
    assert.match(out, /id_token_hint=\[REDACTED\]/)
    assert.match(out, /post_logout_redirect_uri=https%3A%2F%2Fapp/)
    assert.match(out, /#access_token=\[REDACTED\]&state=s$/)
    for (const p of ['refresh_token', 'token', 'sessionUUID', 'code']) assert.equal(redactUrl(`https://x.test/?${p}=v1`), `https://x.test/?${p}=[REDACTED]`)
  })

  test('free text: URLs, bearer tokens, cookies and token fields', () => {
    const text = 'failed GET https://x.test/a?id_token_hint=abc.def.ghi with Bearer tok.en.value and Cookie sessionUUID=s-123; id_token_hint: "zzz" refresh_token=rrr'
    const out = redactSecrets(text)
    for (const secret of ['abc.def.ghi', 'tok.en.value', 's-123', 'zzz', 'rrr']) assert.ok(!out.includes(secret), `${secret} in ${out}`)
  })

  test('endSessionUrl without an ID token has client_id and no id_token_hint', async () => {
    const provider: typeof fetch = async () => json(200, { issuer: 'https://idp.test', token_endpoint: 'https://idp.test/token', end_session_endpoint: 'https://idp.test/logout' })
    const url = (await endSessionUrl({ issuer: 'https://idp.test', clientId: 'qqq-cli', scope: '' }, {}, provider))!
    assert.match(url, /client_id=qqq-cli/)
    assert.ok(!url.includes('id_token_hint'), url)
  })
})

describe('parseLogoutResponse (LogoutResponseV1, 1.14.0)', () => {
  test('legacy empty answers are logged out', () => {
    assert.deepEqual(parseLogoutResponse(204, undefined), { legacy: true })
    assert.deepEqual(parseLogoutResponse(200, undefined), { legacy: true })
    assert.deepEqual(parseLogoutResponse(200, ''), { legacy: true })
    assert.deepEqual(parseLogoutResponse(200, {}), { legacy: true })
  })

  test('a 1.14.0 answer with status, endSessionUrl and nativeLogoutData', () => {
    const r = parseLogoutResponse(200, { status: 'LOGGED_OUT', endSessionUrl: 'https://idp.test/logout?client_id=w', nativeLogoutData: { issuer: 'https://idp.test', idTokenHint: 'h' }, extra: 1 })
    assert.equal(r.status, 'LOGGED_OUT')
    assert.equal(r.legacy, false)
    assert.equal(r.endSessionUrl, 'https://idp.test/logout?client_id=w')
    assert.deepEqual(r.nativeLogoutData, { issuer: 'https://idp.test', idTokenHint: 'h' })
  })

  test('contradictory statuses and malformed payloads are refused without echoing values', () => {
    for (const body of [{ status: 'FAILED' }, { status: 'logged_out' }, { status: 1 }, [], 'ok', 3, { endSessionUrl: 7 }, { endSessionUrl: 'javascript:alert(1)' }, { status: 'LOGGED_OUT', nativeLogoutData: 'x' }, { status: 'LOGGED_OUT', nativeLogoutData: { idTokenHint: 5 } }]) {
      assert.throws(() => parseLogoutResponse(200, body), LogoutResponseError, JSON.stringify(body))
    }
    assert.throws(() => parseLogoutResponse(500, {}), LogoutResponseError)
    try {
      parseLogoutResponse(200, { status: 'LOGGED_OUT', endSessionUrl: 'not a url with secret-xyz' })
      assert.fail('expected a refusal')
    } catch (error) {
      assert.ok(!(error as Error).message.includes('secret-xyz'))
    }
  })
})
