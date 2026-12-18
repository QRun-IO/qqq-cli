/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Signing out, shared by both heads, as separate outcomes that are never merged into one
 * "signed out":
 *
 * - remote: POST /logout with exactly the stored server session (its own cookie, never QQQ_TOKEN
 *   or another credential), the answer checked with `parseLogoutResponse`;
 * - local: the stored sign-in removed from the profile's store and from any fallback secrets file
 *   that still holds it, each removal checked, as `deleted`, `absent` or `failed`.
 *
 * QQQ_TOKEN is an environment override that no sign-out can remove: callers say it stays active.
 */

import { existsSync } from 'node:fs'
import { invalidateMetaData } from '../metadata/cache.js'
import { join } from 'node:path'
import { LogoutResponseError, parseLogoutResponse, redactedErrorText, withCsrfHeader, type LogoutResponse } from '@qrun-io/qqq-ui-api-client'
import { callOperation } from '../api/call.js'
import { DpapiFileStore, FileStore, type SecretStore } from './keyring.js'
import { loginAccount, sessionCookieHeader, type StoredLogin } from './login.js'
import { configDir, type ResolvedProfile } from './profiles.js'

/** What happened to a stored sign-in in one store, or overall. */
export type CredentialRemoval = 'deleted' | 'absent' | 'failed'

export interface StoreRemoval {
  /** The store's kind (macos-keychain, secret-service, windows-dpapi, file, …). */
  store: string
  outcome: CredentialRemoval
  /** Why it failed (no secrets). */
  error?: string
}

/** The local half of a sign-out. */
export interface LocalLogoutResult {
  /** failed when any store failed; else deleted when any store held it; else absent. */
  outcome: CredentialRemoval
  stores: StoreRemoval[]
}

/**
 * The secrets files that may still hold a sign-in besides the profile's store: the plain file
 * (QQQ_KEYRING=file, headless hosts) and the Windows DPAPI file, each only when it exists and is
 * not the store itself.
 */
export function fallbackSecretStores(primary: SecretStore, env: NodeJS.ProcessEnv = process.env): SecretStore[] {
  const dir = configDir(env)
  const primaryFile = (primary as { file?: unknown }).file
  const out: SecretStore[] = []
  const file = join(dir, 'secrets.json')
  if (primary.kind !== 'file' && primaryFile !== file && existsSync(file)) out.push(new FileStore(file))
  const dpapi = join(dir, 'secrets.dpapi.json')
  if (primary.kind !== 'windows-dpapi' && primaryFile !== dpapi && existsSync(dpapi)) out.push(new DpapiFileStore(dpapi))
  return out
}

async function removeFrom(store: SecretStore, account: string): Promise<StoreRemoval> {
  try {
    const had = await store.delete(account)
    // never take the store's word for it: the sign-in must be unreadable now
    if ((await store.get(account)) !== undefined) return { store: store.kind, outcome: 'failed', error: 'the sign-in is still stored after removing it' }
    return { store: store.kind, outcome: had ? 'deleted' : 'absent' }
  } catch (error) {
    return { store: store.kind, outcome: 'failed', error: redactedErrorText(error) }
  }
}

/**
 * Removes the profile's sign-in from its store and every fallback store, each attempted on its own
 * (one failing does not skip the others) and checked afterwards.
 *
 * @param options.fallbacks - The other stores to clean (default {@link fallbackSecretStores}).
 */
export async function removeStoredLogin(store: SecretStore, target: Pick<ResolvedProfile, 'name' | 'server'>, options: { fallbacks?: SecretStore[]; env?: NodeJS.ProcessEnv } = {}): Promise<LocalLogoutResult> {
  const account = loginAccount(target)
  const stores = [store, ...(options.fallbacks ?? fallbackSecretStores(store, options.env))]
  const results: StoreRemoval[] = []
  for (const s of stores) results.push(await removeFrom(s, account))
  invalidateMetaData(target.server)
  const outcome: CredentialRemoval = results.some((r) => r.outcome === 'failed') ? 'failed' : results.some((r) => r.outcome === 'deleted') ? 'deleted' : 'absent'
  return { outcome, stores: results }
}

/** One line about a failed local removal (which stores, why). */
export function describeLocalFailure(result: LocalLogoutResult): string {
  return result.stores.filter((s) => s.outcome === 'failed').map((s) => `${s.store}: ${s.error ?? 'failed'}`).join('; ')
}

/**
 * A fetch that sends exactly one stored server session: its cookie (`sessionUUID` or TABLE_BASED
 * `sessionId`), the client channel and X-QQQ-CSRF, and no other credential (QQQ_TOKEN is ignored),
 * so revoking a session can never revoke a different credential.
 */
export function storedSessionFetch(login: StoredLogin & { kind: 'session' }, clientChannel: string, base: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init)
    request.headers.delete('Authorization')
    request.headers.set('X-QQQ-Client', clientChannel)
    request.headers.set('Cookie', sessionCookieHeader(login))
    return base(withCsrfHeader(request))
  }) as typeof fetch
}

/** The remote half of a sign-out. */
export interface RemoteLogoutResult {
  /** logged-out (confirmed or legacy empty answer), already-expired (401), failed, or skipped (no server session). */
  outcome: 'logged-out' | 'already-expired' | 'failed' | 'skipped'
  response?: LogoutResponse
  /** Why it failed (redacted). */
  error?: string
  /** The HTTP status of a failed answer, when there was one. */
  status?: number
}

/**
 * POST /logout for a stored server session, through {@link storedSessionFetch}; the answer is
 * validated (a contradictory status or a malformed 1.14.0 body is a failure, not a logout).
 */
export async function endStoredSession(server: string, login: StoredLogin & { kind: 'session' }, clientChannel: string, base: typeof fetch = fetch): Promise<RemoteLogoutResult> {
  try {
    const result = await callOperation(server, 'logout', {}, storedSessionFetch(login, clientChannel, base))
    return { outcome: 'logged-out', response: parseLogoutResponse(result.status, result.data) }
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : undefined
    if (status === 401) return { outcome: 'already-expired', status }
    if (error instanceof LogoutResponseError) return { outcome: 'failed', error: error.message }
    return { outcome: 'failed', error: redactedErrorText(error), status }
  }
}
