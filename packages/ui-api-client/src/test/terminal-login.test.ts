/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { serverSupportsTerminalLogin, terminalSignIn, type TerminalLoginPrompt } from '../index.js'

interface Call { method: string; url: string; headers: Headers; body: Record<string, unknown> }

/** A fake server for terminal login: the start answer, then one poll answer per poll. */
function fakeServer(start: { status?: number; body: unknown }, polls: Array<{ status?: number; body: unknown }>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  let i = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init)
    const text = await request.text()
    calls.push({ method: request.method, url: request.url, headers: request.headers, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
    const path = new URL(request.url).pathname
    if (path === '/qqq/v1/terminalLogin') return Response.json(start.body, { status: start.status ?? 200 })
    if (path === '/qqq/v1/terminalLogin/poll') {
      const answer = polls[Math.min(i++, polls.length - 1)]!
      return Response.json(answer.body, { status: answer.status ?? 200 })
    }
    return Response.json({ message: 'not found' }, { status: 404 })
  }
  return { fetch: fetchImpl, calls }
}

const START = { pollToken: 'pt-1', userCode: 'ABCD-EFGH', verificationPath: '/terminal-login?code=ABCD-EFGH', verificationUrl: 'http://internal:8080/terminal-login?code=ABCD-EFGH', expiresIn: 600, interval: 2 }
const noSleep = async () => undefined

test('feature discovery: terminalLogin in the version features; older or unreachable servers answer false', async () => {
  const answer = (features: unknown, status = 200): typeof fetch => async () => Response.json({ apiVersion: '1.8.0', features }, { status })
  assert.equal(await serverSupportsTerminalLogin('http://s.test', answer(['metaData', 'terminalLogin'])), true)
  assert.equal(await serverSupportsTerminalLogin('http://s.test', answer(['metaData'])), false)
  assert.equal(await serverSupportsTerminalLogin('http://s.test', answer(undefined)), false)
  assert.equal(await serverSupportsTerminalLogin('http://s.test', answer(['terminalLogin'], 500)), false)
  assert.equal(await serverSupportsTerminalLogin('http://s.test', async () => { throw new Error('ECONNREFUSED') }), false)
  const seen: string[] = []
  await serverSupportsTerminalLogin('http://s.test/', async (input) => { seen.push(String(input)); return Response.json({ features: [] }) })
  assert.deepEqual(seen, ['http://s.test/qqq/v1/version'])
})

test('happy path: PKCE S256 challenge, prompt on the connected origin, PENDING then APPROVED with the verifier', async () => {
  const server = fakeServer({ body: START }, [{ body: { status: 'PENDING', interval: 3 } }, { body: { status: 'PENDING' } }, { body: { status: 'APPROVED', authType: 'OAUTH2', sessionUUID: 'sess-9', user: { email: 'pat@x.test' } } }])
  const prompts: TerminalLoginPrompt[] = []
  const waits: number[] = []
  const result = await terminalSignIn('https://proxy.example.com', (p) => { prompts.push(p) }, { fetch: server.fetch, sleep: async (ms) => { waits.push(ms) }, clientName: 'qqq-cli', clientHost: 'box-1', clientChannel: 'cli/qqq-cli 1.0.0' })
  assert.deepEqual(result, { authType: 'OAUTH2', sessionUUID: 'sess-9', user: { email: 'pat@x.test' } })
  // the verification path is resolved against the origin the user connected to, not the server's own idea of its URL
  assert.deepEqual(prompts, [{ verificationUrl: 'https://proxy.example.com/terminal-login?code=ABCD-EFGH', userCode: 'ABCD-EFGH', expiresIn: 600 }])
  const [start, ...polls] = server.calls
  assert.equal(start!.method, 'POST')
  assert.equal(start!.url, 'https://proxy.example.com/qqq/v1/terminalLogin')
  assert.equal(start!.headers.get('content-type'), 'application/json')
  assert.equal(start!.headers.get('accept'), 'application/json')
  assert.equal(start!.headers.get('x-qqq-client'), 'cli/qqq-cli 1.0.0')
  assert.deepEqual(Object.keys(start!.body).sort(), ['clientHost', 'clientName', 'codeChallenge', 'codeChallengeMethod'])
  assert.equal(start!.body.codeChallengeMethod, 'S256')
  assert.equal(start!.body.clientName, 'qqq-cli')
  assert.equal(start!.body.clientHost, 'box-1')
  assert.equal(polls.length, 3)
  for (const poll of polls) {
    assert.equal(poll.url, 'https://proxy.example.com/qqq/v1/terminalLogin/poll')
    assert.equal(poll.headers.get('x-qqq-client'), 'cli/qqq-cli 1.0.0')
    assert.equal(poll.body.pollToken, 'pt-1')
    const verifier = String(poll.body.codeVerifier)
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(createHash('sha256').update(verifier).digest('base64url'), start!.body.codeChallenge)
  }
  // the start interval, then the interval a PENDING answer asked for
  assert.deepEqual(waits, [2000, 3000, 3000])
})

test('without a verificationPath the server verificationUrl is used; the host name is sent by default', async () => {
  const server = fakeServer({ body: { ...START, verificationPath: undefined } }, [{ body: { status: 'APPROVED', authType: 'AUTH_0', sessionUUID: 's' } }])
  let url = ''
  const result = await terminalSignIn('http://s.test', (p) => { url = p.verificationUrl }, { fetch: server.fetch, sleep: noSleep })
  assert.equal(url, START.verificationUrl)
  assert.equal(result.user, undefined)
  assert.equal(typeof server.calls[0]!.body.clientHost, 'string')
  assert.equal(server.calls[0]!.body.clientName, 'qqq-cli')
})

test('DENIED and EXPIRED are clear errors', async () => {
  const denied = fakeServer({ body: START }, [{ body: { status: 'PENDING' } }, { body: { status: 'DENIED' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: denied.fetch, sleep: noSleep }), /Sign-in was denied/)
  const expired = fakeServer({ body: START }, [{ body: { status: 'EXPIRED' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: expired.fetch, sleep: noSleep }), /expired; sign in again/)
  const weird = fakeServer({ body: START }, [{ body: { status: 'WHAT' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: weird.fetch, sleep: noSleep }), /unexpected status "WHAT"/)
})

test('the deadline ends the polling as expired', async () => {
  const server = fakeServer({ body: { ...START, expiresIn: 0 } }, [{ body: { status: 'PENDING' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: server.fetch, sleep: noSleep }), /expired/)
  assert.equal(server.calls.length, 1)
})

test('HTTP errors at start and poll are reported; APPROVED without a session is refused', async () => {
  const start = fakeServer({ status: 404, body: { message: 'no such endpoint' } }, [])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: start.fetch, sleep: noSleep }), /Starting the terminal sign-in failed: HTTP 404 no such endpoint/)
  const poll = fakeServer({ body: START }, [{ status: 400, body: { message: 'bad verifier' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: poll.fetch, sleep: noSleep }), /Terminal sign-in failed: HTTP 400 bad verifier/)
  const empty = fakeServer({ body: START }, [{ body: { status: 'APPROVED', authType: 'OAUTH2' } }])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: empty.fetch, sleep: noSleep }), /no sessionUUID/)
  const noToken = fakeServer({ body: { ...START, pollToken: undefined } }, [])
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: noToken.fetch, sleep: noSleep }), /no pollToken/)
})

test('aborting cancels the wait (Esc, Ctrl+C) with the real sleep, before the next poll', async () => {
  const server = fakeServer({ body: { ...START, interval: 30 } }, [{ body: { status: 'PENDING' } }])
  const abort = new AbortController()
  const started = Date.now()
  await assert.rejects(terminalSignIn('http://s.test', () => { setTimeout(() => abort.abort(), 20) }, { fetch: server.fetch, signal: abort.signal }), /Sign-in cancelled/)
  assert.ok(Date.now() - started < 5000)
  assert.equal(server.calls.length, 1)
  const already = new AbortController()
  already.abort()
  await assert.rejects(terminalSignIn('http://s.test', () => undefined, { fetch: server.fetch, signal: already.signal }), /Sign-in cancelled/)
})
