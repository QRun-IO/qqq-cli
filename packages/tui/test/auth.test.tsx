/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { upsertProfile } from '@qrun-io/qqq-core'
import type { FakeAuth } from './fake-server'
import { command, isolate, memorySecrets, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

const type = (t: string) => press(h!, () => h!.setup.mockInput.typeText(t))
const enter = () => press(h!, () => h!.setup.mockInput.pressEnter())
const key = (k: string) => press(h!, () => h!.setup.mockInput.pressKey(k))
const down = () => press(h!, () => h!.setup.mockInput.pressArrow('down'))

test('TABLE_BASED sign-in: username and password under the app name; a refusal stores nothing; the password is never kept', async () => {
  const auth: FakeAuth = { type: 'TABLE_BASED', users: { pat: 'secret' }, sessions: new Set() }
  const secrets = memorySecrets()
  h = await startTui(120, 36, { auth, secrets, until: 'signin' })
  // the default profile signs in at once: the username is asked first
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  await type('pat')
  await enter()
  await waitFor(h, (x) => x.includes('Password for pat'))
  await type('wrong')
  await enter()
  await waitFor(h, (x) => x.includes('The username or password was not accepted'))
  expect(auth.sessions.size).toBe(0)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  await enter()
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  await type('pat')
  await enter()
  await type('secret')
  await enter()
  await waitFor(h, (x) => x.includes('Apps') && h!.store.screen?.kind === 'home')
  const session = h.log.requests.filter((r) => r.path === '/manageSession')
  expect(session.length).toBe(2)
  expect(session[1]!.auth).toBe(`Basic ${Buffer.from('pat:secret').toString('base64')}`)
  // data requests carry the session cookie, never the password
  const later = h.log.requests.filter((r) => r.path === '/metaData')
  expect(later.at(-1)!.cookie).toBe('sessionUUID=s-1')
  expect(later.every((r) => !r.auth)).toBe(true)
})

test('session expiry mid-use: a 401 opens sign-in on top; afterwards the same screen is back and refreshed', async () => {
  const auth: FakeAuth = { type: 'TABLE_BASED', users: { pat: 'secret' }, sessions: new Set() }
  h = await startTui(120, 36, { auth })
  await command(h, 'table query person')
  await waitFor(h, (x) => x.includes('records'))
  auth.expire = true
  await key('r')
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  expect(h.store.routes.map((r) => r.kind)).toEqual(['home', 'table', 'signin'])
  await type('pat')
  await enter()
  await type('secret')
  await enter()
  const f = await waitFor(h, (x) => x.includes('signed in again') && h!.store.screen?.kind === 'table')
  expect(f).toContain('records')
})

test('sign out ends the server session (POST /logout with the cookie) and returns to sign-in', async () => {
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['test-session']) }
  h = await startTui(120, 36, { auth })
  await command(h, 'signout')
  await waitFor(h, (x) => x.includes('Sign out of'))
  await key('y')
  await waitFor(h, () => h!.store.screen?.kind === 'signin')
  const logout = h.log.requests.find((r) => r.path === '/logout')!
  expect(logout.cookie).toBe('sessionUUID=test-session')
  expect(auth.sessions.size).toBe(0)
})

test('sign out reports a warning when server logout fails while still clearing local credentials', async () => {
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['test-session']), failLogout: true }
  const secrets = memorySecrets()
  h = await startTui(120, 36, { auth, secrets })
  await command(h, 'signout')
  await waitFor(h, (x) => x.includes('Sign out of'))
  await key('y')
  const frame = await waitFor(h, (x) => h!.store.screen?.kind === 'signin' && /server logout failed/i.test(x))
  expect(frame).toMatch(/warning: server logout failed/i)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  expect(auth.sessions.has('test-session')).toBe(true)
})

test('OAUTH2 server-session sign out offers two-tier choice (app-only vs provider logout)', async () => {
  const auth: FakeAuth = { type: 'OAUTH2', sessions: new Set(['tl-session']) }
  const secrets = memorySecrets()
  await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'session', authType: 'OAUTH2', sessionUUID: 'tl-session', user: { email: 'pat@fake.test' }, createdAt: '2026-12-12T00:00:00Z' }))
  h = await startTui(120, 36, { auth, secrets })
  await command(h, 'signout')
  const overlay = await waitFor(h, (x) => x.includes('Sign out here') && x.includes('Sign out and end the provider session'))
  expect(overlay).toContain('Sign out and end the provider session')
  await enter()
  await waitFor(h, () => h!.store.screen?.kind === 'signin')
  expect(auth.sessions.size).toBe(0)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
})

// ---- auth hardening: CSRF header, credential removal outcomes, ID tokens never shown, env override ----

test('cookie-bearing mutations carry X-QQQ-CSRF (logout, record writes, uploads, process runs); reads do not', async () => {
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['test-session']) }
  h = await startTui(120, 36, { auth })
  const client = h.store.client!
  const attempt = (p: Promise<unknown>) => p.catch(() => undefined)
  await attempt(client.call('updateRecord', { path: { tableName: 'person', primaryKey: '1' }, json: { values: { firstName: 'x' } } }))
  await attempt(client.call('deleteRecord', { path: { tableName: 'person', primaryKey: '1' } }))
  await attempt(client.call('insertRecord', { path: { tableName: 'person' }, form: { values: '{}' } }))
  await attempt(client.call('initProcess', { path: { processName: 'greet' }, form: { values: '{}' } }))
  await command(h, 'signout')
  await waitFor(h, (x) => x.includes('Sign out of'))
  await key('y')
  await waitFor(h, () => h!.store.screen?.kind === 'signin')
  const writes = h.log.requests.filter((r) => r.method !== 'GET' && r.cookie)
  for (const path of ['/table/person/1', '/table/person', '/processes/greet/init', '/logout']) expect(writes.some((r) => r.path === path)).toBe(true)
  for (const r of writes) expect(`${r.method} ${r.path} ${r.csrf}`).toBe(`${r.method} ${r.path} 1`)
  const reads = h.log.requests.filter((r) => r.method === 'GET')
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.every((r) => r.csrf === undefined)).toBe(true)
})

test('a stored sign-in that cannot be removed is shown as an incomplete sign-out, not hidden', async () => {
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['test-session']) }
  const login = JSON.stringify({ kind: 'session', authType: 'MOCK', sessionUUID: 'test-session', user: { name: 'Tester' }, createdAt: '2026-12-12T00:00:00Z' })
  const stuck = () => ({ kind: 'macos-keychain', get: async () => login, set: async () => undefined, delete: async () => { throw new Error('The macOS Keychain did not remove the sign-in (security exited 51)') } })
  h = await startTui(120, 36, { auth, secrets: stuck })
  await command(h, 'signout')
  await waitFor(h, (x) => x.includes('Sign out of'))
  await key('y')
  const frame = await waitFor(h, (x) => h!.store.screen?.kind === 'signin' && x.includes('Sign-out incomplete'))
  expect(frame).toMatch(/could not be removed/)
  expect(frame).toMatch(/exited 51/)
  // the server session was still ended
  expect(auth.sessions.size).toBe(0)
})

test('provider sign-out of an OAuth2 sign-in never shows or sends the ID token (client_id only, redacted)', async () => {
  process.env.QQQ_UI_NO_BROWSER = '1'
  try {
    const auth: FakeAuth = { type: 'OAUTH2', sessions: new Set(), provider: { revoked: [] } }
    const secrets = memorySecrets()
    await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'oauth', config: { issuer: 'http://fake.test', clientId: 'qqq-tui', scope: 'openid' }, tokens: { accessToken: `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"email":"pat@fake.test"}').toString('base64url')}.x`, refreshToken: 'REFRESH-SECRET', idToken: 'ID-TOKEN-SECRET', expiresAt: Date.now() + 3_600_000 } }))
    h = await startTui(120, 36, { auth, secrets })
    await command(h, 'signout')
    await waitFor(h, (x) => x.includes('Sign out and end the provider session'))
    await down()
    await enter()
    const frame = await waitFor(h, (x) => h!.store.screen?.kind === 'signin' && x.includes('end-session'))
    expect(frame).not.toContain('ID-TOKEN-SECRET')
    expect(frame).not.toContain('id_token_hint')
    expect(frame).toContain('client_id=qqq-tui')
    expect(auth.provider!.revoked).toEqual(['REFRESH-SECRET'])
    expect(h.log.requests.some((r) => JSON.stringify(r).includes('ID-TOKEN-SECRET'))).toBe(false)
    expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  } finally {
    delete process.env.QQQ_UI_NO_BROWSER
  }
})

test('a server endSessionUrl carrying an id_token_hint is shown redacted', async () => {
  process.env.QQQ_UI_NO_BROWSER = '1'
  try {
    const auth: FakeAuth = { type: 'OAUTH2', sessions: new Set(['tl-session']), logoutAnswer: { status: 'LOGGED_OUT', endSessionUrl: 'https://idp.fake.test/logout?client_id=web&id_token_hint=ID-TOKEN-SECRET' } }
    const secrets = memorySecrets()
    await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'session', authType: 'OAUTH2', sessionUUID: 'tl-session', user: { email: 'pat@fake.test' }, createdAt: '2026-12-12T00:00:00Z' }))
    h = await startTui(160, 36, { auth, secrets })
    await command(h, 'signout')
    await waitFor(h, (x) => x.includes('Sign out and end the provider session'))
    await down()
    await enter()
    const frame = await waitFor(h, (x) => h!.store.screen?.kind === 'signin' && x.includes('idp.fake.test'))
    expect(frame).not.toContain('ID-TOKEN-SECRET')
    expect(frame).toContain('[REDACTED]')
  } finally {
    delete process.env.QQQ_UI_NO_BROWSER
  }
})

test('a contradictory logout status is a server logout failure; with QQQ_TOKEN set the stored session is ended and the override is named', async () => {
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['test-session']), logoutAnswer: { status: 'STILL_ACTIVE' } }
  const secrets = memorySecrets()
  await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'session', authType: 'MOCK', sessionUUID: 'test-session', user: { name: 'Tester' }, createdAt: '2026-12-12T00:00:00Z' }))
  h = await startTui(160, 36, { auth, secrets })
  process.env.QQQ_TOKEN = 'ENV-TOKEN'
  try {
    await command(h, 'signout')
    await waitFor(h, (x) => x.includes('Sign out of'))
    await key('y')
    const frame = await waitFor(h, (x) => h!.store.screen?.kind === 'signin' && /server logout failed/.test(x))
    expect(frame).toMatch(/did not confirm/)
    expect(frame).toMatch(/QQQ_TOKEN is set and stays active/)
    const logout = h.log.requests.find((r) => r.path === '/logout')!
    expect(logout.cookie).toBe('sessionUUID=test-session')
    expect(logout.auth).toBeUndefined()
    expect(logout.csrf).toBe('1')
    expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  } finally {
    delete process.env.QQQ_TOKEN
  }
})

test('a rejected QQQ_TOKEN does not launch a login that cannot replace the override', async () => {
  isolate()
  process.env.QQQ_TOKEN = 'synthetic-override'
  try {
    h = await startTui(120, 36, {
      auth: { type: 'MOCK', sessions: new Set() }, secrets: memorySecrets(), until: 'signin',
      wrapFetch: (base) => (async (input, init) => {
        const request = new Request(input, init)
        if (new URL(request.url).pathname.endsWith('/metaData')) return Response.json({}, { status: 401 })
        return base(request)
      }) as typeof fetch,
    })
    await waitFor(h, (x) => x.includes('QQQ_TOKEN was rejected'))
    expect(h.log.requests.some((r) => r.path === '/manageSession')).toBe(false)
  } finally {
    delete process.env.QQQ_TOKEN
  }
})

test('a token rejected mid-use explains the override and does not prompt for a password', async () => {
  isolate()
  process.env.QQQ_TOKEN = 'synthetic-override'
  try {
    const auth: FakeAuth = { type: 'TABLE_BASED', sessions: new Set() }
    h = await startTui(120, 36, { auth, secrets: memorySecrets() })
    const { store } = h
    auth.expire = true
    await command(h, 'table query person')
    await waitFor(h, () => Boolean(store.flashText?.text.includes('QQQ_TOKEN was rejected')))
    expect(store.routes.some((r) => r.kind === 'signin')).toBe(false)
  } finally {
    delete process.env.QQQ_TOKEN
  }
})

test('choosing a different profile after cancelling reauthentication opens its Home instead of resuming the old table', async () => {
  isolate()
  upsertProfile('other', { server: 'http://other.test' })
  const auth: FakeAuth = { type: 'TABLE_BASED', sessions: new Set() }
  h = await startTui(120, 36, { auth })
  const { store } = h
  await command(h, 'table query person')
  await waitFor(h, (x) => x.includes('records'))
  auth.expire = true
  await key('r')
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  await press(h, () => h?.setup.mockInput.pressEscape())
  await waitFor(h, (x) => x.includes('sign-in cancelled'))
  await down()
  await enter()
  await waitFor(h, () => store.screen?.kind === 'home')
  expect(store.client?.server).toBe('http://other.test')
  expect(store.routes.map((r) => r.kind)).toEqual(['home'])
})

test('a late jobs 401 cannot replace the resumed table or its new job count, but the next expiry still prompts', async () => {
  isolate()
  const auth: FakeAuth = { type: 'TABLE_BASED', users: { pat: 'secret' }, sessions: new Set(['old']) }
  const secrets = memorySecrets()
  await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'session', authType: auth.type, sessionUUID: 'old' }))
  const delayed = Promise.withResolvers<Response>()
  const jobs: Array<string | null> = []
  const streams: AbortSignal[] = []
  h = await startTui(120, 36, {
    auth, secrets, timers: true,
    wrapFetch: (base) => (async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path.endsWith('/version')) return Response.json({ apiVersion: '1.8.0', features: ['durableJobs'] })
      if (path.endsWith('/jobs')) {
        const cookie = request.headers.get('cookie')
        jobs.push(cookie)
        if (jobs.length === 1) return delayed.promise
        if (auth.sessions.has('old') && cookie === 'sessionUUID=old') return Response.json({ activeCount: 1 })
        return cookie === 'sessionUUID=s-1' ? Response.json({ activeCount: 3 }) : Response.json({}, { status: 401 })
      }
      return base(request)
    }) as typeof fetch,
  })
  const { store, log } = h
  store.streamSource = async function* (signal) {
    streams.push(signal)
    yield { event: 'hello', data: { connectionId: String(streams.length) } }
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  store.startStream()
  await command(h, 'table query person')
  await waitFor(h, (x) => x.includes('records'))
  const table = store.screen
  // The footer polls jobs and Home loads its own work panel.
  expect(jobs).toEqual(['sessionUUID=old', 'sessionUUID=old'])
  auth.expire = true
  await key('r')
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  expect(store.routes.map((r) => r.kind)).toEqual(['home', 'table', 'signin'])
  await type('pat')
  await enter()
  await type('secret')
  await enter()
  await waitFor(h, (x) => x.includes('signed in again') && store.screen === table)
  expect(log.requests.filter((r) => r.path === '/table/person/query').at(-1)?.cookie).toBe('sessionUUID=s-1')
  expect(jobs).toEqual(['sessionUUID=old', 'sessionUUID=old', 'sessionUUID=s-1'])
  expect(streams.map((s) => s.aborted)).toEqual([true, false])
  expect(store.status.jobs).toBe('3')

  // Complete the old poll after the replacement poll, then drive another full request and render.
  delayed.resolve(Response.json({ message: 'expired' }, { status: 401 }))
  await key('r')
  await waitFor(h, (x) => x.includes('records'))
  expect(store.screen).toBe(table)
  expect(store.status.jobs).toBe('3')
  auth.expire = true
  await key('r')
  await waitFor(h, (x) => x.includes('Sign in to Fake Corp'))
  expect(store.routes.map((r) => r.kind)).toEqual(['home', 'table', 'signin'])
})

test('a refused replacement session stays on one prompt without announcing success or retrying automatically', async () => {
  isolate()
  const auth: FakeAuth = { type: 'MOCK', sessions: new Set(['old']) }
  const secrets = memorySecrets()
  await secrets().set('fake@http://fake.test', JSON.stringify({ kind: 'session', authType: auth.type, sessionUUID: 'old' }))
  h = await startTui(120, 36, {
    auth, secrets,
    wrapFetch: (base) => (async (input, init) => {
      const request = new Request(input, init)
      if (new URL(request.url).pathname.endsWith('/metaData') && request.headers.get('cookie') !== 'sessionUUID=old') {
        return Response.json({ message: 'Session refused' }, { status: 401 })
      }
      return base(request)
    }) as typeof fetch,
  })
  await command(h, 'table query person')
  await waitFor(h, (x) => x.includes('records'))
  auth.expire = true
  await key('r')
  const { store, log } = h
  await waitFor(h, () => log.requests.some((r) => r.path === '/manageSession'))
  expect(store.routes.map((r) => r.kind)).toEqual(['home', 'table', 'signin'])
  expect(store.flashText?.text).not.toBe('signed in again')
  expect(log.requests.filter((r) => r.path === '/manageSession')).toHaveLength(1)
})
