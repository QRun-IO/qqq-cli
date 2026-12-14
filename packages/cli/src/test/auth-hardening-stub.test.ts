/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Auth hardening of the CLI against a stub: X-QQQ-CSRF on every cookie-bearing mutation (logout,
 * record writes, uploads, process runs; sessionUUID and sessionId cookies), provider logout
 * without exposing ID tokens, separate local and remote logout outcomes with distinct exit codes
 * and JSON, logout bound to the stored session when QQQ_TOKEN is set, and a failed local removal
 * that is never reported as signed out.
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { StubResponse, startStub, type J, type Stub, type StubRequest } from './stub.js'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = `${b64({ alg: 'none' })}.${b64({ email: 'dev@x.test', sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 })}.x`
const ID_TOKEN = `${b64({ alg: 'none' })}.${b64({ sub: 'u1', nonce: 'ID-TOKEN-SECRET' })}.ID-TOKEN-SIGNATURE`

interface State { type: string; values: J; features: string[]; sessions: Set<string>; logoutAnswer: () => unknown }

describe('auth hardening against a stub', () => {
  let stub: Stub
  let box: ReturnType<typeof sandbox> | undefined
  const state: State = { type: 'MOCK', values: {}, features: [], sessions: new Set(), logoutAnswer: () => ({ status: 'LOGGED_OUT' }) }
  const qqq = (args: string[], env: Record<string, string> = {}) => runCli(['--server', stub.url, ...args], { ...box!.env, ...env })
  const authorized = (r: StubRequest) => {
    const cookie = String(r.headers.cookie ?? '')
    return String(r.headers.authorization ?? '') === `Bearer ${jwt}` || [...state.sessions].some((s) => cookie.includes(`sessionUUID=${s}`) || cookie.includes(`sessionId=${s}`))
  }
  const guarded = (answer: (r: StubRequest) => unknown) => (r: StubRequest) => (authorized(r) ? answer(r) : new StubResponse(401, { code: 'UNAUTHENTICATED', message: 'Session not found.' }))
  const mutations = () => stub.requests.filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) && r.headers.cookie)

  before(async () => {
    const order = { name: 'order', label: 'Order', primaryKeyField: 'id', readPermission: true, insertPermission: true, editPermission: true, deletePermission: true, capabilities: ['TABLE_COUNT'], fields: { id: { name: 'id', label: 'Id', type: 'INTEGER' }, name: { name: 'name', label: 'Name', type: 'STRING' } } }
    stub = await startStub([
      [/^GET \/version$/, () => ({ apiVersion: '1.14.0', supportedMajorVersions: [1], features: state.features, extensions: [] })],
      [/^GET \/metaData\/authentication$/, () => ({ type: state.type, name: state.type.toLowerCase(), values: state.values })],
      [/^POST \/manageSession$/, () => {
        if (state.type !== 'MOCK') return new StubResponse(404, { message: 'no route' })
        const id = `su-${state.sessions.size + 1}`
        state.sessions.add(id)
        return { uuid: id, values: { user: { name: 'Mo' } } }
      }],
      [/^GET \/metaData$/, (r) => {
        const basic = String(r.headers.authorization ?? '')
        if (basic.startsWith('Basic ')) {
          const id = `si-${state.sessions.size + 1}`
          state.sessions.add(id)
          return new StubResponse(200, { tables: {} }, { 'set-cookie': `sessionId=${id}; Path=/; HttpOnly` })
        }
        return guarded(() => ({ tables: { order }, processes: {}, apps: {} }))(r)
      }],
      [/^GET \/metaData\/table\/order$/, guarded(() => order)],
      [/^POST \/table\/order\/count$/, guarded(() => ({ count: 2 }))],
      [/^POST \/table\/order$/, guarded(() => ({ record: { values: { id: 9 } } }))],
      [/^PATCH \/table\/order\/1$/, guarded(() => ({ record: { values: { id: 1 } } }))],
      [/^DELETE \/table\/order\/1$/, guarded(() => ({}))],
      [/^POST \/processes\/greet\/init$/, guarded(() => ({ processUUID: 'p-1', values: {} }))],
      [/^POST \/logout$/, (r) => {
        const answer = state.logoutAnswer()
        if (!(answer instanceof StubResponse) || answer.status < 300) for (const s of [...state.sessions]) if (String(r.headers.cookie ?? '').includes(`=${s}`)) state.sessions.delete(s)
        return answer
      }],
      // the provider (issuer = the stub), for the device flow
      [/^GET \/\.well-known\/openid-configuration$/, () => ({ issuer: stub.url, token_endpoint: `${stub.url}/oauth/token`, device_authorization_endpoint: `${stub.url}/oauth/device`, end_session_endpoint: `${stub.url}/oauth/end-session`, revocation_endpoint: `${stub.url}/oauth/revoke` })],
      [/^POST \/oauth\/device$/, () => ({ device_code: 'dc', user_code: 'DEVI-CODE', verification_uri: `${stub.url}/activate`, expires_in: 300, interval: 1 })],
      [/^POST \/oauth\/token$/, () => ({ access_token: jwt, refresh_token: 'REFRESH-SECRET', id_token: ID_TOKEN, expires_in: 3600, token_type: 'Bearer' })],
      [/^POST \/oauth\/revoke$/, () => ({})],
    ])
  })
  after(async () => {
    await stub.close()
    box?.dispose()
  })
  beforeEach(() => {
    box?.dispose()
    box = sandbox()
    stub.requests.length = 0
    state.sessions.clear()
    state.type = 'MOCK'
    state.values = {}
    state.features = []
    state.logoutAnswer = () => ({ status: 'LOGGED_OUT' })
  })

  const loginFor = async (cookie: 'sessionUUID' | 'sessionId') => {
    state.type = cookie === 'sessionUUID' ? 'MOCK' : 'TABLE_BASED'
    const r = await qqq(cookie === 'sessionUUID' ? ['login'] : ['login', '--username', 'ann'], { QQQ_PASSWORD: 's3cret' })
    assert.equal(r.code, 0, r.stderr)
  }

  for (const cookie of ['sessionUUID', 'sessionId'] as const) {
    test(`${cookie} session: X-QQQ-CSRF on record mutations, uploads, process runs, typed-client POSTs and logout; not on reads`, async () => {
      await loginFor(cookie)
      stub.requests.length = 0
      const dir = join(box!.env.HOME!, 'up')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'a.txt'), 'hello')
      for (const args of [
        ['api', 'insertRecord', '--path', 'tableName=order', '-b', '{"values":{"name":"x"}}'],
        ['api', 'updateRecord', '--path', 'tableName=order', 'primaryKey=1', '-b', '{"values":{"name":"y"}}'],
        ['api', 'deleteRecord', '--path', 'tableName=order', 'primaryKey=1'],
        ['api', 'insertRecord', '--path', 'tableName=order', '-F', `file=@${join(dir, 'a.txt')}`, '-F', 'values={"name":"z"}'],
        ['api', 'initProcess', '--path', 'processName=greet', '-F', 'values={}'],
        ['table', 'count', 'order', '-O', 'json'],
      ]) {
        const r = await qqq(args)
        assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`)
      }
      const out = await qqq(['logout'])
      assert.equal(out.code, 0, out.stderr)
      const sent = mutations()
      assert.deepEqual(sent.map((r) => `${r.method} ${r.path}`), ['POST /table/order', 'PATCH /table/order/1', 'DELETE /table/order/1', 'POST /table/order', 'POST /processes/greet/init', 'POST /table/order/count', 'POST /logout'])
      for (const r of sent) {
        assert.equal(r.headers['x-qqq-csrf'], '1', `${r.method} ${r.path}`)
        assert.match(String(r.headers.cookie), new RegExp(`${cookie}=`))
      }
      const upload = sent[3]!
      assert.match(String(upload.headers['content-type']), /multipart\/form-data/)
      for (const r of stub.requests.filter((q) => q.method === 'GET')) assert.equal(r.headers['x-qqq-csrf'], undefined, `GET ${r.path}`)
    })
  }

  test('bearer (OAuth2) mutations do not carry X-QQQ-CSRF; provider logout never shows or launches the ID token', async () => {
    state.type = 'OAUTH2'
    state.values = { nativeClientId: 'qqq-cli', baseUrl: stub.url }
    const login = await qqq(['login', '--device'])
    assert.equal(login.code, 0, login.stderr)
    const insert = await qqq(['api', 'insertRecord', '--path', 'tableName=order', '-b', '{"values":{}}'])
    assert.equal(insert.code, 0, insert.stderr)
    const sent = stub.requests.find((r) => r.method === 'POST' && r.path === '/table/order')!
    assert.equal(sent.headers['x-qqq-csrf'], undefined)
    const out = await qqq(['logout', '--provider-logout', '--no-open', '-O', 'json'])
    assert.equal(out.code, 0, out.stderr)
    for (const text of [out.stderr, out.stdout]) {
      assert.ok(!text.includes('ID-TOKEN'), text)
      assert.ok(!text.includes(ID_TOKEN), text)
      assert.ok(!text.includes('id_token_hint'), text)
      assert.ok(!text.includes('REFRESH-SECRET'), text)
    }
    assert.ok(out.stderr.includes(`${stub.url}/oauth/end-session?client_id=qqq-cli`), out.stderr)
    const revoke = stub.requests.find((r) => r.path === '/oauth/revoke')
    assert.ok(revoke, 'the refresh token was revoked')
    const json = JSON.parse(out.stdout) as J
    assert.equal((json.provider as J).revoked, true)
    assert.equal((json.local as J).outcome, 'deleted')
  })

  test('a server endSessionUrl with an id_token_hint is printed redacted', async () => {
    await loginFor('sessionUUID')
    // turn the stored sign-in into a session-based OAUTH2 one (as the terminal login stores it)
    state.type = 'OAUTH2'
    const secrets = join(box!.env.QQQ_CONFIG_DIR!, 'secrets.json')
    const [account] = Object.keys(JSON.parse(readFileSync(secrets, 'utf8')) as J)
    state.sessions.add('tl-1')
    writeFileSync(secrets, JSON.stringify({ [account!]: JSON.stringify({ kind: 'session', authType: 'OAUTH2', sessionUUID: 'tl-1', createdAt: '' }) }))
    state.logoutAnswer = () => ({ status: 'LOGGED_OUT', endSessionUrl: `https://idp.test/logout?client_id=web&id_token_hint=${ID_TOKEN}` })
    const out = await qqq(['logout', '--provider-logout', '--no-open'])
    assert.equal(out.code, 0, out.stderr)
    assert.ok(!out.stderr.includes('ID-TOKEN'), out.stderr)
    assert.match(out.stderr, /https:\/\/idp\.test\/logout\?client_id=web&id_token_hint=\[REDACTED\]/)
    const logout = stub.requests.find((r) => r.path === '/logout')!
    assert.equal(logout.headers['x-qqq-csrf'], '1')
  })

  test('remote logout failure: local sign-in still removed, exit 7, separate outcomes in JSON', async () => {
    await loginFor('sessionUUID')
    state.logoutAnswer = () => new StubResponse(500, { message: 'Logout backend down' })
    const out = await qqq(['logout', '-O', 'json'])
    assert.equal(out.code, 7, out.stderr)
    assert.match(out.stderr, /warning: server logout failed/i)
    assert.match(out.stderr, /Removed local sign-in/)
    const json = JSON.parse(out.stdout) as J
    assert.equal((json.local as J).outcome, 'deleted')
    assert.equal((json.remote as J).outcome, 'failed')
    assert.equal((json.remote as J).status, 500)
    assert.equal(json.exitCode, 7)
    assert.match((await qqq(['logout'])).stderr, /Not signed in/)
  })

  test('a contradictory logout status is a remote failure, never a confirmed logout', async () => {
    await loginFor('sessionUUID')
    state.logoutAnswer = () => ({ status: 'STILL_ACTIVE' })
    const out = await qqq(['logout'])
    assert.equal(out.code, 7, out.stderr)
    assert.match(out.stderr, /did not confirm the logout/)
    assert.doesNotMatch(out.stderr, /Signed out of/)
  })

  test('legacy empty logout answers still sign out with exit 0', async () => {
    await loginFor('sessionUUID')
    state.logoutAnswer = () => new StubResponse(204, '')
    const out = await qqq(['logout'])
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stderr, /Signed out of/)
  })

  test('with QQQ_TOKEN set, logout ends the stored session (its cookie, not the env token) and says the override stays', async () => {
    await loginFor('sessionUUID')
    stub.requests.length = 0
    const out = await qqq(['logout'], { QQQ_TOKEN: 'ENV-TOKEN' })
    assert.equal(out.code, 0, out.stderr)
    const logout = stub.requests.find((r) => r.path === '/logout')!
    assert.match(String(logout.headers.cookie), /sessionUUID=su-1/)
    assert.equal(logout.headers.authorization, undefined)
    assert.match(out.stderr, /QQQ_TOKEN is set; that environment override stays active/)
    assert.equal(state.sessions.size, 0)
    const again = await qqq(['logout'], { QQQ_TOKEN: 'ENV-TOKEN' })
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stderr, /Not signed in/)
    assert.ok(!stub.requests.some((r) => r.path === '/logout' && String(r.headers.authorization ?? '').includes('ENV-TOKEN')), 'the env token was never sent to /logout')
  })

  test('a local removal that fails exits 1 and is never reported as signed out', async () => {
    mkdirSync(box!.env.QQQ_CONFIG_DIR!, { recursive: true })
    writeFileSync(join(box!.env.QQQ_CONFIG_DIR!, 'secrets.json'), '{ not json')
    const out = await qqq(['logout', '-O', 'json'])
    assert.equal(out.code, 1, out.stderr)
    assert.match(out.stderr, /could not be removed/)
    assert.doesNotMatch(out.stderr, /Signed out of|Not signed in/)
    assert.equal(((JSON.parse(out.stdout) as J).local as J).outcome, 'failed')
  })
})
