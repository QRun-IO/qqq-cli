/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import type { SignInScreen } from '../src/screens/signin'
import type { FakeAuth } from './fake-server'
import { isolate, memorySecrets, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
beforeAll(() => {
  isolate()
  delete process.env.QQQ_UI_SIGN_IN
  process.env.QQQ_UI_NO_BROWSER = '1'
})
afterAll(() => {
  delete process.env.QQQ_UI_NO_BROWSER
})
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

function server(type: string, polls: Array<Record<string, unknown>>, values: Record<string, unknown> = {}): FakeAuth {
  return { type, sessions: new Set(), values, terminalLogin: { polls, starts: [], pollBodies: [], clients: [] } }
}

for (const type of ['OAUTH2', 'AUTH_0']) {
  test(`${type} with terminalLogin: no choice dialog, URL and code shown, approval polled, the session kept`, async () => {
    const secrets = memorySecrets()
    // no nativeClientId: the server does the provider sign-in
    const auth = server(type, [{ status: 'PENDING' }, { status: 'APPROVED', authType: type, sessionUUID: `tl-${type}`, user: { email: 'pat@fake.test', name: 'Pat' } }], type === 'AUTH_0' ? { baseUrl: 'https://tenant.invalid/', clientId: 'spa' } : {})
    h = await startTui(120, 36, { auth, secrets, until: 'signin' })
    const shown = await waitFor(h, (x) => x.includes('TUIX-CODE'))
    // the verification path on the server origin the TUI connected to, and Esc to cancel
    expect(shown).toContain('http://fake.test/terminal-login?code=TUIX-CODE')
    expect(shown).toContain('Esc cancels')
    expect((h.store.screen as SignInScreen).device?.code).toBe('TUIX-CODE')
    await waitFor(h, (x) => x.includes('Apps') && h!.store.screen?.kind === 'home', 8000)
    const tl = auth.terminalLogin!
    expect(tl.starts[0]!.clientName).toBe('qqq-tui')
    expect(tl.starts[0]!.codeChallengeMethod).toBe('S256')
    expect(typeof tl.starts[0]!.clientHost).toBe('string')
    expect(tl.clients[0]).toMatch(/qqq-tui|tui/)
    expect(tl.pollBodies.length).toBe(2)
    const stored = JSON.parse(String(await secrets().get('fake@http://fake.test')))
    expect([stored.kind, stored.authType, stored.sessionUUID, stored.user.email]).toEqual(['session', type, `tl-${type}`, 'pat@fake.test'])
    expect(h.log.requests.find((r) => r.path === '/version' && r.cookie)!.cookie).toBe(`sessionUUID=tl-${type}`)
    // the provider was never asked
    expect(h.log.requests.some((r) => r.path === '/manageSession')).toBe(false)
  })
}

test('terminal login denied: the reason is shown and nothing is stored; Enter tries again', async () => {
  const secrets = memorySecrets()
  const auth = server('OAUTH2', [{ status: 'DENIED' }])
  h = await startTui(120, 36, { auth, secrets, until: 'signin' })
  await waitFor(h, (x) => x.includes('denied') && !(h!.store.screen as SignInScreen).connecting, 8000)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  auth.terminalLogin!.polls = [{ status: 'EXPIRED' }]
  await press(h, () => h!.setup.mockInput.pressEnter())
  await waitFor(h, (x) => x.includes('expired') && !(h!.store.screen as SignInScreen).connecting, 8000)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
})

test('Esc cancels a waiting terminal login', async () => {
  const secrets = memorySecrets()
  const auth = server('OAUTH2', [{ status: 'PENDING' }])
  h = await startTui(120, 36, { auth, secrets, until: 'signin' })
  await waitFor(h, (x) => x.includes('TUIX-CODE'))
  await press(h, () => h!.setup.mockInput.pressEscape())
  await waitFor(h, (x) => x.includes('cancelled') && !(h!.store.screen as SignInScreen).connecting)
  expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
})

test('QQQ_UI_SIGN_IN=device keeps the provider sign-in even when the server offers terminal login', async () => {
  process.env.QQQ_UI_SIGN_IN = 'device'
  try {
    const secrets = memorySecrets()
    // no provider reachable: the device flow fails at discovery, which proves terminal login was not used
    const auth = server('OAUTH2', [{ status: 'APPROVED', authType: 'OAUTH2', sessionUUID: 'never' }], { nativeClientId: 'qqq-cli', baseUrl: 'http://127.0.0.1:9/' })
    h = await startTui(120, 36, { auth, secrets, until: 'signin' })
    await waitFor(h, () => !(h!.store.screen as SignInScreen).connecting && (h!.store.screen as SignInScreen).status !== '' && !/connecting/.test((h!.store.screen as SignInScreen).status), 8000)
    expect(auth.terminalLogin!.starts.length).toBe(0)
    expect(await secrets().get('fake@http://fake.test')).toBeUndefined()
  } finally {
    delete process.env.QQQ_UI_SIGN_IN
  }
})
