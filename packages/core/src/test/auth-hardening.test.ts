/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Auth hardening of the kernel: secrets never on a command line (macOS Keychain through
 * `security -i` on stdin) nor in errors, credential removal as deleted / absent / failed across
 * every store, X-QQQ-CSRF on cookie-bearing mutations of the login fetch, and the session-bound
 * server logout with a validated answer.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { FileStore, KEYCHAIN_NOT_FOUND, KeychainStore, SecretServiceStore, SecretStoreError, keychainCommandArg, type CommandRunner, type SecretStore } from '../session/keyring.js'
import { loginFetch, type StoredLogin } from '../session/login.js'
import { endStoredSession, fallbackSecretStores, removeStoredLogin, storedSessionFetch } from '../session/logout.js'

const SECRET = JSON.stringify({ kind: 'oauth', tokens: { accessToken: 'at-SECRET-1', refreshToken: 'rt-SECRET-2', idToken: 'id-SECRET-3' } })
const SECRET_MARKERS = ['at-SECRET-1', 'rt-SECRET-2', 'id-SECRET-3']

interface Call { command: string; args: string[]; input?: string }

/** A fake `security`: a keychain in a map, every call recorded. */
function fakeSecurity(options: { failAdd?: boolean; failDelete?: number; keepAfterDelete?: boolean } = {}): { runner: CommandRunner; calls: Call[]; items: Map<string, string> } {
  const items = new Map<string, string>()
  const calls: Call[] = []
  const runner: CommandRunner = async (command, args, opts = {}) => {
    calls.push({ command, args, input: opts.input })
    const account = args[args.indexOf('-a') + 1] ?? ''
    if (args[0] === '-i') {
      if (options.failAdd) return { code: 1, stdout: '', stderr: `security: SecKeychainItemCreateFromContent: ${opts.input}` }
      const m = /^add-generic-password -U -s "qqq" -a "([^"]+)" -l "[^"]+" -X ([0-9a-f]+)\n$/.exec(opts.input ?? '')
      if (!m) return { code: 2, stdout: '', stderr: 'bad command' }
      items.set(m[1]!, Buffer.from(m[2]!, 'hex').toString('utf8'))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'find-generic-password') {
      if (!items.has(account)) return { code: KEYCHAIN_NOT_FOUND, stdout: '', stderr: 'The specified item could not be found in the keychain.' }
      return { code: 0, stdout: args.includes('-w') ? `${items.get(account)}\n` : 'keychain: ...', stderr: '' }
    }
    if (args[0] === 'delete-generic-password') {
      if (options.failDelete !== undefined) return { code: options.failDelete, stdout: '', stderr: `failed for ${items.get(account) ?? ''}` }
      if (!items.has(account)) return { code: KEYCHAIN_NOT_FOUND, stdout: '', stderr: 'not found' }
      if (!options.keepAfterDelete) items.delete(account)
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 127, stdout: '', stderr: '' }
  }
  return { runner, calls, items }
}

function assertNoSecretIn(text: string, where: string): void {
  for (const marker of SECRET_MARKERS) assert.ok(!text.includes(marker), `${marker} appeared in ${where}`)
  assert.ok(!text.includes(Buffer.from(SECRET, 'utf8').toString('hex')), `the hex secret appeared in ${where}`)
}

function memoryStore(kind = 'memory'): SecretStore & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { kind, map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) }, delete: async (k) => map.delete(k) }
}

describe('macOS Keychain: secrets only on stdin, never in argv or errors', () => {
  test('set writes add-generic-password with hex data to `security -i` stdin; argv holds no secret', async () => {
    const fake = fakeSecurity()
    const store = new KeychainStore(fake.runner)
    await store.set('p@https://q.test', SECRET)
    assert.equal(await store.get('p@https://q.test'), SECRET)
    const add = fake.calls.find((c) => c.args[0] === '-i')!
    assert.deepEqual(add.args, ['-i'])
    assert.match(add.input!, /^add-generic-password -U -s "qqq" -a "p@https:\/\/q\.test" -l "qqq: p@https:\/\/q\.test" -X [0-9a-f]+\n$/)
    for (const c of fake.calls) assertNoSecretIn(c.args.join(' '), `argv of security ${c.args[0]}`)
    // the plain secret is not on stdin either (only hex)
    for (const marker of SECRET_MARKERS) assert.ok(!add.input!.includes(marker))
  })

  test('a refused store throws without the tool output or the secret', async () => {
    const store = new KeychainStore(fakeSecurity({ failAdd: true }).runner)
    await assert.rejects(store.set('p@https://q.test', SECRET), (error: unknown) => {
      assert.ok(error instanceof SecretStoreError)
      assertNoSecretIn((error as Error).message, 'the error')
      assert.ok(!(error as Error).message.includes('SecKeychain'), (error as Error).message)
      return true
    })
  })

  test('account names with line delimiters, NUL, quotes or backslashes are refused before running anything', async () => {
    const fake = fakeSecurity()
    const store = new KeychainStore(fake.runner)
    for (const bad of ['a\nb', 'a\rb', 'a\u0000b', 'a"b', "a'b", 'a\\b', '']) {
      assert.throws(() => keychainCommandArg(bad), SecretStoreError, JSON.stringify(bad))
      await assert.rejects(store.set(bad, SECRET), SecretStoreError)
    }
    assert.equal(fake.calls.filter((c) => c.args[0] === '-i').length, 0)
  })

  test('delete: deleted, absent (exit 44) and failed are distinct', async () => {
    const fake = fakeSecurity()
    const store = new KeychainStore(fake.runner)
    await store.set('a@s', SECRET)
    assert.equal(await store.delete('a@s'), true)
    assert.equal(await store.delete('a@s'), false)
    const failing = new KeychainStore(fakeSecurity({ failDelete: 51 }).runner)
    await assert.rejects(failing.delete('a@s'), (error: unknown) => error instanceof SecretStoreError && /exited 51/.test((error as Error).message))
    const sticky = fakeSecurity({ keepAfterDelete: true })
    sticky.items.set('a@s', SECRET)
    await assert.rejects(new KeychainStore(sticky.runner).delete('a@s'), (error: unknown) => {
      assertNoSecretIn((error as Error).message, 'the error')
      return error instanceof SecretStoreError
    })
  })

  test('Secret Service: the secret goes on stdin; a failed clear of an existing item throws', async () => {
    const items = new Map<string, string>()
    const calls: Call[] = []
    let failClear = false
    const runner: CommandRunner = async (command, args, opts = {}) => {
      calls.push({ command, args, input: opts.input })
      const account = args[args.length - 1]!
      if (args[0] === 'store') { items.set(account, opts.input ?? ''); return { code: 0, stdout: '', stderr: '' } }
      if (args[0] === 'lookup') return items.has(account) ? { code: 0, stdout: items.get(account)!, stderr: '' } : { code: 1, stdout: '', stderr: '' }
      if (args[0] === 'clear') { if (failClear) return { code: 1, stdout: '', stderr: 'dbus' }; items.delete(account); return { code: 0, stdout: '', stderr: '' } }
      return { code: 127, stdout: '', stderr: '' }
    }
    const store = new SecretServiceStore(runner)
    await store.set('a@s', SECRET)
    for (const c of calls) assertNoSecretIn(c.args.join(' '), 'secret-tool argv')
    assert.equal(calls[0]!.input, SECRET)
    failClear = true
    await assert.rejects(store.delete('a@s'), SecretStoreError)
    failClear = false
    assert.equal(await store.delete('a@s'), true)
    assert.equal(await store.delete('a@s'), false)
  })
})

describe('removeStoredLogin: every store, checked, deleted / absent / failed', () => {
  const target = { name: 'p', server: 'https://q.test' }
  const account = 'p@https://q.test'

  test('deleted from the keyring and a stale fallback file; absent the second time', async () => {
    const primary = memoryStore()
    primary.map.set(account, SECRET)
    const dir = mkdtempSync(join(tmpdir(), 'qqq-logout-'))
    const file = new FileStore(join(dir, 'secrets.json'))
    await file.set(account, SECRET)
    const first = await removeStoredLogin(primary, target, { fallbacks: [file] })
    assert.equal(first.outcome, 'deleted')
    assert.deepEqual(first.stores.map((s) => s.outcome), ['deleted', 'deleted'])
    assert.equal(await file.get(account), undefined)
    const second = await removeStoredLogin(primary, target, { fallbacks: [file] })
    assert.equal(second.outcome, 'absent')
  })

  test('a failing store makes the outcome failed, and the other stores are still cleaned', async () => {
    const broken: SecretStore = { kind: 'macos-keychain', get: async () => SECRET, set: async () => undefined, delete: async () => { throw new SecretStoreError('The macOS Keychain did not remove the sign-in (security exited 51)') } }
    const file = memoryStore('file')
    file.map.set(account, SECRET)
    const result = await removeStoredLogin(broken, target, { fallbacks: [file] })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.stores[0]!.outcome, 'failed')
    assert.match(result.stores[0]!.error!, /exited 51/)
    assert.equal(result.stores[1]!.outcome, 'deleted')
    assert.equal(file.map.has(account), false)
  })

  test('a store that says "deleted" but still returns the sign-in is a failure', async () => {
    const liar: SecretStore = { kind: 'liar', get: async () => SECRET, set: async () => undefined, delete: async () => true }
    const result = await removeStoredLogin(liar, target, { fallbacks: [] })
    assert.equal(result.outcome, 'failed')
    assertNoSecretIn(JSON.stringify(result), 'the result')
  })

  test('FileStore.delete of a missing account does not create the file; fallbacks are only files that exist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqq-logout-'))
    const file = new FileStore(join(dir, 'secrets.json'))
    assert.equal(await file.delete(account), false)
    assert.equal(existsSync(join(dir, 'secrets.json')), false)
    const env = { QQQ_CONFIG_DIR: dir }
    assert.deepEqual(fallbackSecretStores(memoryStore('macos-keychain'), env), [])
    writeFileSync(join(dir, 'secrets.json'), '{}')
    assert.deepEqual(fallbackSecretStores(memoryStore('macos-keychain'), env).map((s) => s.kind), ['file'])
    assert.deepEqual(fallbackSecretStores(file, env), [])
  })
})

describe('X-QQQ-CSRF on cookie-bearing requests of the login fetch', () => {
  const target = { name: 'p', server: 'https://q.test' }

  for (const cookieName of ['sessionUUID', 'sessionId'] as const) {
    test(`${cookieName} session: mutations (and their retry-safe clones) carry it, reads do not`, async () => {
      const store = memoryStore()
      await store.set('p@https://q.test', JSON.stringify({ kind: 'session', authType: 'TABLE_BASED', sessionUUID: 's-1', cookieName, createdAt: '' }))
      const seen: Request[] = []
      const f = loginFetch({ store, target, clientChannel: 'test', env: {}, fetch: (async (input: Request) => { seen.push(input); return new Response('{}', { status: 200 }) }) as typeof fetch })
      await f('https://q.test/qqq/v1/logout', { method: 'POST' })
      await f('https://q.test/qqq/v1/table/person/1', { method: 'PATCH', body: '{}' })
      await f('https://q.test/qqq/v1/table/person/1', { method: 'DELETE' })
      const form = new FormData()
      form.append('file', new Blob(['x']), 'x.txt')
      await f('https://q.test/qqq/v1/processes/upload/init', { method: 'POST', body: form })
      await f('https://q.test/qqq/v1/metaData')
      assert.deepEqual(seen.map((r) => r.headers.get('X-QQQ-CSRF')), ['1', '1', '1', '1', null])
      for (const r of seen) assert.equal(r.headers.get('Cookie'), `${cookieName}=s-1`)
    })
  }

  test('a bearer (QQQ_TOKEN or OAuth2) mutation does not need it', async () => {
    const seen: Request[] = []
    const f = loginFetch({ store: memoryStore(), target, clientChannel: 'test', env: { QQQ_TOKEN: 'tok' }, fetch: (async (input: Request) => { seen.push(input); return new Response('{}') }) as typeof fetch })
    await f('https://q.test/qqq/v1/table/person', { method: 'POST', body: '{}' })
    assert.equal(seen[0]!.headers.get('X-QQQ-CSRF'), null)
  })
})

describe('endStoredSession: bound to the stored session, answer validated', () => {
  const login = { kind: 'session', authType: 'OAUTH2', sessionUUID: 'stored-1', createdAt: '' } as StoredLogin & { kind: 'session' }

  test('sends only the stored cookie with X-QQQ-CSRF (never another credential)', async () => {
    const seen: Request[] = []
    const base = (async (input: Request) => { seen.push(input); return new Response(JSON.stringify({ status: 'LOGGED_OUT', endSessionUrl: 'https://idp.test/logout?client_id=w' }), { status: 200, headers: { 'content-type': 'application/json' } }) }) as typeof fetch
    const r = await endStoredSession('https://q.test', login, 'cli/test', base)
    assert.equal(r.outcome, 'logged-out')
    assert.equal(r.response?.endSessionUrl, 'https://idp.test/logout?client_id=w')
    assert.equal(seen[0]!.method, 'POST')
    assert.equal(seen[0]!.headers.get('Cookie'), 'sessionUUID=stored-1')
    assert.equal(seen[0]!.headers.get('Authorization'), null)
    assert.equal(seen[0]!.headers.get('X-QQQ-CSRF'), '1')
    const wrapped = storedSessionFetch({ ...login, cookieName: 'sessionId' }, 'c', base)
    await wrapped('https://q.test/x', { method: 'POST', headers: { Authorization: 'Bearer env-token' } })
    assert.equal(seen[1]!.headers.get('Cookie'), 'sessionId=stored-1')
    assert.equal(seen[1]!.headers.get('Authorization'), null)
  })

  test('legacy empty 200/204 are logged out; 401 is already expired; contradictory or malformed answers fail', async () => {
    const answer = (status: number, body?: string) => (async () => new Response(body ?? null, { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    assert.equal((await endStoredSession('https://q.test', login, 'c', answer(204))).outcome, 'logged-out')
    assert.equal((await endStoredSession('https://q.test', login, 'c', answer(200, '{}'))).outcome, 'logged-out')
    assert.equal((await endStoredSession('https://q.test', login, 'c', answer(401, '{"code":"UNAUTHENTICATED"}'))).outcome, 'already-expired')
    const failed = await endStoredSession('https://q.test', login, 'c', answer(200, '{"status":"STILL_ACTIVE"}'))
    assert.equal(failed.outcome, 'failed')
    assert.match(failed.error!, /did not confirm/)
    assert.equal((await endStoredSession('https://q.test', login, 'c', answer(200, '{"status":"LOGGED_OUT","endSessionUrl":42}'))).outcome, 'failed')
    const down = await endStoredSession('https://q.test', login, 'c', answer(500, '{"message":"down at https://x.test/?token=abc"}'))
    assert.equal(down.outcome, 'failed')
    assert.equal(down.status, 500)
    assert.ok(!down.error!.includes('abc'), String(down.error))
  })
})
