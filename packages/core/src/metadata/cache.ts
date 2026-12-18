/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * A per-server cache of GET /metaData on disk, so that listing tables, completing names and
 * walking the app tree costs nothing after the first call. Terminal clients partition permission-
 * filtered results by profile and bearer override, and invalidate them on metadata changes.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import { callOperation } from '../api/call.js'
import { writeFileAtomic } from '../session/profiles.js'

export interface CachedMetaData {
  fetchedAt: string
  apiVersion?: string
  metaDataGeneration?: number | string
  metaData: MetaDataDocument
}

export interface MetaDataDocument {
  metaDataGeneration?: number | string
  apps?: Record<string, { name: string; label: string; children?: unknown[] }>
  appTree?: unknown[]
  tables?: Record<string, { name: string; label: string; isHidden?: boolean; readPermission?: boolean }>
  processes?: Record<string, { name: string; label: string; isHidden?: boolean; tableName?: string }>
  widgets?: Record<string, { name: string; type?: string; label?: string }>
  reports?: Record<string, { name: string; label: string }>
  branding?: { appName?: string }
  [key: string]: unknown
}

export interface MetaDataCacheOptions {
  /** Directory for cache files (default: $XDG_CACHE_HOME/qqq or ~/.cache/qqq; QQQ_CACHE_DIR overrides). */
  dir?: string
  /** Seconds a cached document stays fresh without a generation check (default 300). */
  ttlSeconds?: number
  /** Optional profile/user scope so permission-filtered metadata is isolated per profile on the same server. */
  scope?: string
  /** Ignore late cache writes after a TUI refresh or identity change. */
  current?: () => boolean
}

function defaultDir(): string {
  return process.env.QQQ_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'qqq')
}

function serverKey(server: string): string {
  // Fixed width prevents a server or port prefix from matching a neighbor during eviction.
  return createHash('sha256').update(server).digest('hex').slice(0, 32)
}

/** The same partition for commands, offline completion and the TUI. Never use raw tokens in file names. */
export function terminalMetaDataScope(profile: string, env: NodeJS.ProcessEnv = process.env): string {
  return createHash('sha256').update(JSON.stringify([profile, env.QQQ_TOKEN || null])).digest('hex').slice(0, 32)
}

/** Cache maintenance must never turn a successful write into an apparently failed command. */
export function invalidateMetaData(server: string, options: MetaDataCacheOptions = {}): boolean {
  if (!server) return false
  try {
    clearMetaDataCache(server, options)
    return true
  } catch {
    return false
  }
}

function scopeSuffix(scope?: string): string {
  return scope ? `--${scope.replace(/[^A-Za-z0-9._-]+/g, '_')}` : ''
}

function fileFor(dir: string, server: string, scope?: string): string {
  return join(dir, `metadata-${serverKey(server)}${scopeSuffix(scope)}.json`)
}

/** Reads the cached document of a server, fresh or not; undefined when none. */
export function readCachedMetaData(server: string, options: MetaDataCacheOptions = {}): CachedMetaData | undefined {
  const file = fileFor(options.dir ?? defaultDir(), server, options.scope)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as CachedMetaData
  } catch {
    return undefined
  }
}

/** Writes a document to the cache. */
export function writeCachedMetaData(server: string, metaData: MetaDataDocument, apiVersion: string | undefined, options: MetaDataCacheOptions = {}): void {
  const dir = options.dir ?? defaultDir()
  const entry: CachedMetaData = { fetchedAt: new Date().toISOString(), apiVersion, metaDataGeneration: metaData.metaDataGeneration, metaData }
  writeFileAtomic(fileFor(dir, server, options.scope), JSON.stringify(entry), { mode: 0o600 })
}

/** Removes the cache of one server (including table caches and scoped caches), or of every server. */
export function clearMetaDataCache(server?: string, options: MetaDataCacheOptions = {}): void {
  const dir = options.dir ?? defaultDir()
  if (server) {
    const key = serverKey(server)
    rmSync(fileFor(dir, server, options.scope), { force: true })
    rmSync(versionFileFor(dir, server), { force: true })
    if (existsSync(dir)) {
      const metaPrefix = `metadata-${key}`
      const tablePrefix = `table-${key}-`
      for (const name of readdirSync(dir)) {
        if ((name.startsWith(metaPrefix) && name.endsWith('.json')) || (name.startsWith(tablePrefix) && name.endsWith('.json'))) {
          rmSync(join(dir, name), { force: true })
        }
      }
    }
  }
  else rmSync(dir, { recursive: true, force: true })
}

/** Offline fallback must never turn a server's explicit refusal into a successful read. */
function staleOrThrow<T>(server: string, options: MetaDataCacheOptions, cached: { metaData: T } | undefined, error: unknown): T {
  // Some hosts conceal unauthorized tables with 404. A removed definition is never an offline fallback.
  if (error instanceof UiApiError && [401, 403, 404, 410].includes(error.status)) {
    if (options.current?.() !== false) invalidateMetaData(server, options)
    throw error
  }
  if (!cached || options.current?.() === false) throw error
  return cached.metaData
}

/**
 * The server's metadata: from the cache when fresh (younger than the TTL), else fetched and cached.
 * With `offline`, a stale cache is used rather than the network (for completion, which must be quick).
 */
export async function getMetaData(server: string, fetchImpl: typeof fetch, options: MetaDataCacheOptions & { offline?: boolean; refresh?: boolean } = {}): Promise<MetaDataDocument> {
  const cached = options.refresh ? undefined : readCachedMetaData(server, options)
  const ttl = (options.ttlSeconds ?? 300) * 1000
  if (cached && (options.offline || Date.now() - Date.parse(cached.fetchedAt) < ttl)) return cached.metaData
  if (options.offline && !cached) throw new Error('No cached metadata for this server; run any qqq command once to fill the cache.')
  let version: string | undefined
  try {
    const v = (await callOperation(server, 'getVersion', {}, fetchImpl)).data as ServerVersion
    try { writeCachedVersion(server, v, options) } catch { /* best-effort cache write */ }
    version = v.apiVersion
    const metaData = (await callOperation(server, 'getMetaData', {}, fetchImpl)).data as MetaDataDocument
    if (options.current?.() !== false) {
      try { writeCachedMetaData(server, metaData, version, options) } catch { /* best-effort cache write */ }
    }
    return metaData
  } catch (error) {
    return staleOrThrow(server, options, cached, error)
  }
}

function tableFileFor(dir: string, server: string, table: string, scope?: string): string {
  return join(dir, `table-${serverKey(server)}${scopeSuffix(scope)}-${table.replace(/[^A-Za-z0-9_.-]+/g, '_')}.json`)
}

/** A cached table definition (fields and sections), for completion and offline use. */
export function readCachedTableMeta<T = unknown>(server: string, table: string, options: MetaDataCacheOptions = {}): T | undefined {
  const file = tableFileFor(options.dir ?? defaultDir(), server, table, options.scope)
  if (!existsSync(file)) return undefined
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { metaData: T }).metaData
  } catch {
    return undefined
  }
}

/** Caches a table definition after it was fetched. */
export function writeCachedTableMeta(server: string, table: string, metaData: unknown, options: MetaDataCacheOptions = {}): void {
  const dir = options.dir ?? defaultDir()
  writeFileAtomic(tableFileFor(dir, server, table, options.scope), JSON.stringify({ fetchedAt: new Date().toISOString(), metaData }), { mode: 0o600 })
}

/** A table definition, from the cache when fresh, else fetched and cached. */
export async function getTableMetaData<T = unknown>(server: string, table: string, fetchImpl: typeof fetch, options: MetaDataCacheOptions & { offline?: boolean; refresh?: boolean } = {}): Promise<T> {
  const file = tableFileFor(options.dir ?? defaultDir(), server, table, options.scope)
  let cached: { fetchedAt: string; metaData: T } | undefined
  if (!options.refresh && existsSync(file)) {
    try {
      cached = JSON.parse(readFileSync(file, 'utf8')) as { fetchedAt: string; metaData: T }
      if (options.offline || Date.now() - Date.parse(cached.fetchedAt) < (options.ttlSeconds ?? 300) * 1000) return cached.metaData
    } catch {
      cached = undefined
    }
  }
  if (options.offline && !cached) throw new Error(`No cached metadata for table "${table}"; run any qqq command once to fill the cache.`)
  try {
    const metaData = (await callOperation(server, 'getTableMetaData', { path: { tableName: table } }, fetchImpl)).data as T
    if (options.current?.() !== false) {
      try { writeCachedTableMeta(server, table, metaData, options) } catch { /* best-effort cache write */ }
    }
    return metaData
  } catch (error) {
    return staleOrThrow(server, options, cached, error)
  }
}

/** GET /version: the API semver, core features, registered extensions and accepted client channels. */
export interface ServerVersion {
  apiVersion?: string
  basePath?: string
  supportedMajorVersions?: number[]
  features?: string[]
  extensions?: { name: string; version?: string; pathPrefix?: string; description?: string }[]
  clientChannels?: string[]
  [key: string]: unknown
}

function versionFileFor(dir: string, server: string): string {
  return join(dir, `version-${serverKey(server)}.json`)
}

function writeCachedVersion(server: string, version: ServerVersion, options: MetaDataCacheOptions = {}): void {
  const dir = options.dir ?? defaultDir()
  writeFileAtomic(versionFileFor(dir, server), JSON.stringify({ fetchedAt: new Date().toISOString(), version }), { mode: 0o600 })
}

/**
 * The server's GET /version, cached next to its metadata with the same TTL (it is unsecured and
 * small, but listings and completion should not wait for it). `offline` uses a stale copy.
 */
export async function getServerVersion(server: string, fetchImpl: typeof fetch, options: MetaDataCacheOptions & { offline?: boolean; refresh?: boolean } = {}): Promise<ServerVersion> {
  const file = versionFileFor(options.dir ?? defaultDir(), server)
  let cached: { fetchedAt: string; version: ServerVersion } | undefined
  if (!options.refresh && existsSync(file)) {
    try {
      cached = JSON.parse(readFileSync(file, 'utf8')) as { fetchedAt: string; version: ServerVersion }
    } catch {
      cached = undefined
    }
  }
  if (cached && (options.offline || Date.now() - Date.parse(cached.fetchedAt) < (options.ttlSeconds ?? 300) * 1000)) return cached.version
  if (options.offline && !cached) throw new Error('No cached version for this server; run any qqq command once to fill the cache.')
  try {
    const version = (await callOperation(server, 'getVersion', {}, fetchImpl)).data as ServerVersion
    try { writeCachedVersion(server, version, options) } catch { /* best-effort cache write */ }
    return version
  } catch (error) {
    if (cached) return cached.version
    throw error
  }
}
