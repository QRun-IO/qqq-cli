/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * `qqq login` against stubs: Server-Mediated Terminal Login by default for OAUTH2 and AUTH_0 (no
 * nativeClientId needed), the provider device flow for --device and for servers that do not
 * advertise terminalLogin, and TABLE_BASED over manageSession (falling back to the legacy cookie).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { StubResponse, startStub, type J, type Stub, type StubHandler } from './stub.js'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = `${b64({ alg: 'none' })}.${b64({ email: 'device@x.test', sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 })}.x`

interface Server {
  stub: Stub
  /** What the server answers: its auth type and values, its features, and how terminal login polls end. */
  state: { type: string; values: J; features: string[]; pollAnswers: J[]; sessions: Set<string>; failLogout?: boolean }
}

async function startServer(): Promise<Server> {
  const state: Server['state'] = { type: 'OAUTH2', values: {}, features: ['terminalLogin'], pollAnswers: [], sessions: new Set(), failLogout: false }
  let challenge = ''
  let polls = 0
  let stub: Stub
  const routes: Array<[RegExp, StubHandler]> = [
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', supportedMajorVersions: [1], features: state.features, extensions: [] })],
    [/^GET \/metaData\/authentication$/, () => ({ type: state.type, name: state.type.toLowerCase(), values: state.values })],
    [/^POST \/terminalLogin$/, (r) => {
      const body = r.json as J
      if (body.codeChallengeMethod !== 'S256' || typeof body.codeChallenge !== 'string') return new StubResponse(400, { message: 'bad challenge' })
      challenge = body.codeChallenge
      polls = 0
      return { pollToken: 'pt-1', userCode: 'WXYZ-1234', verificationPath: '/terminal-login?code=WXYZ-1234', verificationUrl: 'http://elsewhere.invalid/terminal-login', expiresIn: 300, interval: 1 }
    }],
    [/^POST \/terminalLogin\/poll$/, (r) => {
      const body = r.json as J
      if (body.pollToken !== 'pt-1') return new StubResponse(400, { message: 'unknown poll token' })
      if (createHash('sha256').update(String(body.codeVerifier)).digest('base64url') !== challenge) return new StubResponse(400, { message: 'PKCE verification failed' })
      const answer = state.pollAnswers[Math.min(polls++, state.pollAnswers.length - 1)]!
      if (answer.status === 'APPROVED') state.sessions.add(String(answer.sessionUUID))
      return answer
    }],
    // the provider (issuer = the stub itself), for --device and older servers
    [/^GET \/\.well-known\/openid-configuration$/, () => ({ issuer: stub.url, token_endpoint: `${stub.url}/oauth/token`, device_authorization_endpoint: `${stub.url}/oauth/device`, end_session_endpoint: `${stub.url}/oauth/end-session` })],
    [/^POST \/oauth\/device$/, () => ({ device_code: 'dc', user_code: 'DEVI-CODE', verification_uri: `${stub.url}/activate`, expires_in: 300, interval: 1 })],
    [/^POST \/oauth\/token$/, () => ({ access_token: jwt, refresh_token: 'r1', expires_in: 3600, token_type: 'Bearer' })],
    [/^POST \/manageSession$/, (r) => {
      const basic = String(r.headers.authorization ?? '')
      if (state.type !== 'TABLE_BASED' || !basic.startsWith('Basic ')) return new StubResponse(404, { message: 'no route' })
      const [user, password] = Buffer.from(basic.slice(6), 'base64').toString('utf8').split(':')
      if (user !== 'ann' || password !== 's3cret') return new StubResponse(401, { code: 'UNAUTHENTICATED', message: 'nope' })
      const id = `ms-${state.sessions.size + 1}`
      state.sessions.add(id)
      return new StubResponse(200, { values: { user: { username: 'ann', displayName: 'Ann' } } }, { 'set-cookie': `sessionUUID=${id}; Path=/; HttpOnly` })
    }],
    [/^GET \/metaData$/, (r) => {
      const cookie = String(r.headers.cookie ?? '')
      const bearer = String(r.headers.authorization ?? '')
      if (bearer === `Bearer ${jwt}` || [...state.sessions].some((s) => cookie.includes(`sessionUUID=${s}`))) return { tables: {}, processes: {}, apps: {} }
      return new StubResponse(401, { code: 'UNAUTHENTICATED', message: 'Session not found.' })
    }],
    [/^POST \/logout$/, (r) => {
      if (state.failLogout) return new StubResponse(500, { message: 'Logout backend down' })
      for (const s of [...state.sessions]) if (String(r.headers.cookie ?? '').includes(`sessionUUID=${s}`)) state.sessions.delete(s)
      return {}
    }],
  ]
  stub = await startStub(routes)
  return { stub, state }
}

describe('qqq login: Server-Mediated Terminal Login by default', () => {
  let server: Server
  let box: ReturnType<typeof sandbox> | undefined
  const qqq = (args: string[], env: Record<string, string> = {}) => runCli(['--server', server.stub.url, ...args], { ...box!.env, ...env })
  const paths = () => server.stub.requests.map((r) => `${r.method} ${r.path}`)
  before(async () => {
    server = await startServer()
  })
  after(async () => {
    await server.stub.close()
  })
  beforeEach(() => {
    box?.dispose()
    box = sandbox()
    server.stub.requests.length = 0
    server.state.sessions.clear()
    server.state.features = ['terminalLogin']
    server.state.values = {}
    server.state.failLogout = false
  })
  after(() => box?.dispose())

  for (const type of ['OAUTH2', 'AUTH_0']) {
    test(`${type} without nativeClientId: URL and code printed, approval polled, session verified and kept; logout ends it`, async () => {
      server.state.type = type
      server.state.values = type === 'AUTH_0' ? { baseUrl: 'https://tenant.invalid/', clientId: 'spa', audience: 'https://api' } : { baseUrl: 'https://idp.invalid/' }
      server.state.pollAnswers = [{ status: 'PENDING' }, { status: 'APPROVED', authType: type, sessionUUID: `tl-${type}`, user: { email: 'pat@x.test', name: 'Pat' } }]
      const r = await qqq(['login', '--no-open'])
      assert.equal(r.code, 0, r.stderr)
      // the verification path on the origin the user connected to, and the code
      assert.ok(r.stderr.includes(`${server.stub.url}/terminal-login?code=WXYZ-1234`), r.stderr)
      assert.match(r.stderr, /confirm the code WXYZ-1234/)
      assert.match(r.stderr, /Signed in .* as pat@x\.test .*browser approval/)
      const start = server.stub.requests.find((q) => q.path === '/terminalLogin')!
      assert.equal((start.json as J).clientName, 'qqq-cli')
      assert.equal(typeof (start.json as J).clientHost, 'string')
      assert.match(String(start.headers['x-qqq-client']), /^cli\/qqq-cli /)
      assert.equal(server.stub.requests.filter((q) => q.path === '/terminalLogin/poll').length, 2)
      // the provider was never asked
      assert.ok(!paths().some((p) => /openid-configuration|oauth\//.test(p)), paths().join('\n'))
      const verify = server.stub.requests.find((q) => q.path === '/metaData')!
      assert.equal(verify.headers.cookie, `sessionUUID=tl-${type}`)
      const who = await qqq(['whoami', '-O', 'json'])
      assert.equal(who.code, 0, who.stderr)
      const data = JSON.parse(who.stdout) as J
      assert.equal(data.auth, `${type.toLowerCase()} session`)
      assert.equal(data.user, 'pat@x.test')
      const out = await qqq(['logout'])
      assert.equal(out.code, 0, out.stderr)
      assert.ok(server.stub.requests.some((q) => q.path === '/logout' && q.headers.cookie === `sessionUUID=tl-${type}`))
      assert.equal(server.state.sessions.size, 0)
      assert.match((await qqq(['logout'])).stderr, /Not signed in/)
    })
  }

  test('a denied or expired approval fails with exit 3 and stores nothing', async () => {
    server.state.type = 'OAUTH2'
    server.state.pollAnswers = [{ status: 'DENIED' }]
    const denied = await qqq(['login', '--no-open'])
    assert.equal(denied.code, 3)
    assert.match(denied.stderr, /Sign-in was denied/)
    server.state.pollAnswers = [{ status: 'EXPIRED' }]
    const expired = await qqq(['login', '--no-open'])
    assert.equal(expired.code, 3)
    assert.match(expired.stderr, /expired/)
    assert.match((await qqq(['logout'])).stderr, /Not signed in/)
  })

  test('--device keeps the provider device flow even when the server offers terminal login', async () => {
    server.state.type = 'OAUTH2'
    server.state.values = { nativeClientId: 'qqq-cli', baseUrl: server.stub.url }
    const r = await qqq(['login', '--device'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /DEVI-CODE/)
    assert.match(r.stderr, /as device@x\.test .*device sign-in/)
    assert.ok(!paths().some((p) => p.includes('/terminalLogin')), paths().join('\n'))
    assert.ok(paths().includes('POST /oauth/token'))
  })

  test('an older server without terminalLogin falls back to the provider device flow', async () => {
    server.state.type = 'OAUTH2'
    server.state.features = []
    server.state.values = { nativeClientId: 'qqq-cli', baseUrl: server.stub.url }
    const r = await qqq(['login', '--no-open'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /DEVI-CODE/)
    assert.ok(!paths().some((p) => p.includes('/terminalLogin')))
    assert.ok(paths().includes('GET /version'))
  })

  test('an older server without terminalLogin or a native client explains what is missing', async () => {
    server.state.type = 'OAUTH2'
    server.state.features = []
    server.state.values = { baseUrl: 'https://idp.invalid/' }
    const r = await qqq(['login', '--no-open'])
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /nativeClientId/)
  })

  test('TABLE_BASED signs in over manageSession (HTTP Basic once, sessionUUID cookie after)', async () => {
    server.state.type = 'TABLE_BASED'
    const wrong = await qqq(['login', '--username', 'ann'], { QQQ_PASSWORD: 'bad' })
    assert.equal(wrong.code, 3)
    assert.match(wrong.stderr, /not accepted/)
    const r = await qqq(['login', '--username', 'ann'], { QQQ_PASSWORD: 's3cret' })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /as ann \(table-based authentication\)/)
    const session = server.stub.requests.filter((q) => q.path === '/manageSession').at(-1)!
    assert.equal(session.headers.authorization, `Basic ${Buffer.from('ann:s3cret').toString('base64')}`)
    // no legacy GET /metaData with Basic credentials
    assert.ok(!server.stub.requests.some((q) => q.path === '/metaData' && String(q.headers.authorization ?? '').startsWith('Basic')))
    const who = await qqq(['whoami', '-O', 'json'])
    assert.equal(who.code, 0, who.stderr)
    assert.equal((JSON.parse(who.stdout) as J).auth, 'table_based session')
    const later = server.stub.requests.filter((q) => q.path === '/metaData').at(-1)!
    assert.match(String(later.headers.cookie), /sessionUUID=ms-\d/)
    assert.equal(later.headers.authorization, undefined)
  })

  test('logout warns when server logout fails while still clearing local credentials', async () => {
    server.state.type = 'OAUTH2'
    server.state.pollAnswers = [{ status: 'APPROVED', authType: 'OAUTH2', sessionUUID: 'tl-fail', user: { email: 'pat@x.test' } }]
    const login = await qqq(['login', '--no-open'])
    assert.equal(login.code, 0, login.stderr)
    server.state.failLogout = true
    const out = await qqq(['logout'])
    // local cleanup kept, then a distinct nonzero exit for the server session that is still valid
    assert.equal(out.code, 7, out.stderr)
    assert.match(out.stderr, /warning: server logout failed/i)
    assert.match(out.stderr, /Removed local sign-in/i)
    assert.equal(server.state.sessions.has('tl-fail'), true)
    assert.match((await qqq(['logout'])).stderr, /Not signed in/)
  })

  test('logout --provider-logout works for OAUTH2 Server-Mediated Terminal Login sessions', async () => {
    server.state.type = 'OAUTH2'
    server.state.values = { baseUrl: server.stub.url, clientId: 'qqq-web' }
    server.state.pollAnswers = [{ status: 'APPROVED', authType: 'OAUTH2', sessionUUID: 'tl-prov', user: { email: 'pat@x.test' } }]
    const login = await qqq(['login', '--no-open'])
    assert.equal(login.code, 0, login.stderr)
    const out = await qqq(['logout', '--provider-logout', '--no-open'])
    assert.equal(out.code, 0, out.stderr)
    assert.ok(out.stderr.includes(`${server.stub.url}/oauth/end-session`), out.stderr)
    assert.equal(server.state.sessions.size, 0)
  })
})
