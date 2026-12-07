/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Update checker for `qqq` and `qqq ui`: compares the installed CLI_VERSION against the latest
 * published release (Gitea primary, GitHub mirror fallback), caches the result on disk for 12 hours
 * so commands stay instant and work offline, and recommends the exact upgrade command for the user's
 * install method (Scoop, Homebrew, npm or standalone binary).
 *
 * Disabled when QQQ_NO_UPDATE_CHECK=1, CI=true, or `ui.updateCheck: false` in config.json.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig, writeFileAtomic } from '@qrun-io/qqq-core'
import { BUILD_TARGET, CLI_VERSION } from './version.js'

export const DEFAULT_UPDATE_URLS = [
  'https://git.kof22.com/api/v1/repos/QRun-IO/qqq-cli/releases/latest',
  'https://api.github.com/repos/QRun-IO/qqq-cli/releases/latest',
]

export const DEFAULT_UPDATE_TTL_MS = 12 * 60 * 60 * 1000
export const DEFAULT_UPDATE_TIMEOUT_MS = 3_000

export type InstallMethod = 'scoop' | 'homebrew' | 'npm' | 'binary'

export interface UpdateCache {
  checkedAt: string
  latestVersion: string
  publishedAt?: string
  releaseUrl?: string
  releaseNotes?: string
  source?: string
}

export interface UpdateStatus {
  current: string
  latest: string
  updateAvailable: boolean
  publishedAt?: string
  releaseUrl?: string
  releaseNotes?: string
  upgradeCommand: string
  installMethod: InstallMethod
  checkedAt: string
  fromCache: boolean
  source?: string
  error?: string
}

export interface UpdateCheckOptions {
  current?: string
  force?: boolean
  ttlMs?: number
  timeoutMs?: number
  fetch?: typeof fetch
  urls?: string[]
  cacheDir?: string
  env?: NodeJS.ProcessEnv
  execPath?: string
  platform?: NodeJS.Platform
  buildTarget?: string
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<number | string>
}

/** Parses `v1.2.3` or `1.2.3-rc.1` into numeric major/minor/patch and prerelease identifiers. */
export function parseSemver(raw: string): ParsedSemver | undefined {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(raw)
  if (!m) return undefined
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  }
}

/** Semver comparison: >0 if a > b, <0 if a < b, 0 if equal (final releases outrank prereleases). */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (!aPre.length && !bPre.length) return 0
  if (!aPre.length) return 1
  if (!bPre.length) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const x = aPre[i]
    const y = bPre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x.localeCompare(y)
  }
  return 0
}

/** True when `latest` is a valid semver strictly greater than `current`. */
export function isNewerVersion(latest: string | undefined, current: string = CLI_VERSION): boolean {
  if (!latest) return false
  if (!parseSemver(latest) || !parseSemver(current)) return false
  return compareSemver(latest, current) > 0
}

/** Infers how this qqq installation was installed so upgrade instructions match the user's setup. */
export function detectInstallMethod(options: {
  execPath?: string
  argv1?: string
  platform?: NodeJS.Platform
  buildTarget?: string
} = {}): InstallMethod {
  const execPath = (options.execPath ?? process.execPath ?? '').replace(/\\/g, '/').toLowerCase()
  const argv1 = (options.argv1 ?? process.argv[1] ?? '').replace(/\\/g, '/').toLowerCase()
  const target = options.buildTarget !== undefined ? options.buildTarget : BUILD_TARGET
  if (execPath.includes('/scoop/apps/qqq/') || execPath.includes('/scoop/shims/') || argv1.includes('/scoop/')) return 'scoop'
  if (execPath.includes('/cellar/qqq/') || execPath.includes('/homebrew/') || execPath.includes('/linuxbrew/')) return 'homebrew'
  if (!target) return 'npm'
  return 'binary'
}

/** Exact upgrade command (or download URL) for the detected install method. */
export function upgradeCommandFor(method: InstallMethod, releaseUrl?: string): string {
  switch (method) {
    case 'scoop': return 'scoop update; scoop update qqq'
    case 'homebrew': return 'brew update && brew upgrade qrun-io/tap/qqq'
    case 'npm': return 'npm update -g @qrun-io/qqq-cli'
    case 'binary': return `Download from ${releaseUrl ?? 'https://git.kof22.com/QRun-IO/qqq-cli/releases/latest'}`
  }
}

function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.QQQ_CACHE_DIR ?? join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'qqq')
}

export function updateCacheFile(options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return join(options.cacheDir ?? defaultCacheDir(options.env), 'update-check.json')
}

/** Whether automatic update checks are enabled (honours QQQ_NO_UPDATE_CHECK, CI, and config.ui.updateCheck). */
export function updateCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const noCheck = (env.QQQ_NO_UPDATE_CHECK ?? '').trim().toLowerCase()
  if (noCheck === '1' || noCheck === 'true' || noCheck === 'yes') return false
  const ci = (env.CI ?? '').trim().toLowerCase()
  if (ci === '1' || ci === 'true') return false
  try {
    const saved = (readConfig(env).ui as { updateCheck?: unknown } | undefined)?.updateCheck
    if (saved === false) return false
  } catch {
    // default on when config is unreadable
  }
  return true
}

/** Persists `ui.updateCheck` in config.json. */
export function writeUpdateCheckEnabled(on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, updateCheck: on } as typeof config.ui
  writeConfig(config, env)
}

/** Reads the cached update check, or undefined if missing or corrupt. */
export function readCachedUpdate(options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {}): UpdateCache | undefined {
  const file = updateCacheFile(options)
  if (!existsSync(file)) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<UpdateCache>
    if (typeof raw.checkedAt !== 'string' || typeof raw.latestVersion !== 'string') return undefined
    return {
      checkedAt: raw.checkedAt,
      latestVersion: raw.latestVersion,
      ...(typeof raw.publishedAt === 'string' ? { publishedAt: raw.publishedAt } : {}),
      ...(typeof raw.releaseUrl === 'string' ? { releaseUrl: raw.releaseUrl } : {}),
      ...(typeof raw.releaseNotes === 'string' ? { releaseNotes: raw.releaseNotes } : {}),
      ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
    }
  } catch {
    return undefined
  }
}

/** Best-effort atomic write of the update-check cache file. */
export function writeCachedUpdate(cache: UpdateCache, options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {}): void {
  try {
    writeFileAtomic(updateCacheFile(options), JSON.stringify(cache, null, 2) + '\n')
  } catch {
    // best-effort: never fail a command if the cache cannot be written
  }
}

/** Converts a cache record into an UpdateStatus relative to the running binary. */
export function statusFromCache(
  cache: UpdateCache,
  options: Pick<UpdateCheckOptions, 'current' | 'execPath' | 'platform' | 'buildTarget'> = {},
  fromCache = true,
): UpdateStatus {
  const current = options.current ?? CLI_VERSION
  const method = detectInstallMethod(options)
  const latest = cache.latestVersion.replace(/^v(?=\d)/i, '')
  return {
    current,
    latest,
    updateAvailable: isNewerVersion(latest, current),
    ...(cache.publishedAt ? { publishedAt: cache.publishedAt } : {}),
    ...(cache.releaseUrl ? { releaseUrl: cache.releaseUrl } : {}),
    ...(cache.releaseNotes ? { releaseNotes: cache.releaseNotes } : {}),
    upgradeCommand: upgradeCommandFor(method, cache.releaseUrl),
    installMethod: method,
    checkedAt: cache.checkedAt,
    fromCache,
    ...(cache.source ? { source: cache.source } : {}),
  }
}

/** Returns whether a cached check is still within the TTL. */
export function isCacheFresh(cache: UpdateCache | undefined, ttlMs = DEFAULT_UPDATE_TTL_MS, now = Date.now()): boolean {
  if (!cache) return false
  const at = Date.parse(cache.checkedAt)
  return Number.isFinite(at) && now - at < ttlMs
}

interface ReleaseApiPayload {
  tag_name?: string
  name?: string
  body?: string
  published_at?: string
  html_url?: string
  draft?: boolean
  prerelease?: boolean
}

async function fetchRelease(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  current: string,
): Promise<UpdateCache> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `qqq-cli/${current}`,
      },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
    const data = (await res.json()) as ReleaseApiPayload
    const tag = (data.tag_name ?? data.name ?? '').trim()
    const version = tag.replace(/^v(?=\d)/i, '')
    if (!parseSemver(version)) throw new Error(`unexpected release tag "${tag}" from ${url}`)
    return {
      checkedAt: new Date().toISOString(),
      latestVersion: version,
      ...(typeof data.published_at === 'string' && data.published_at ? { publishedAt: data.published_at } : {}),
      ...(typeof data.html_url === 'string' && data.html_url ? { releaseUrl: data.html_url } : {}),
      ...(typeof data.body === 'string' && data.body.trim() ? { releaseNotes: data.body.trim() } : {}),
      source: url,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Checks whether a newer release of qqq is available. Uses the on-disk cache when fresh (unless
 * `force: true`), tries the configured/default release APIs with a short timeout, and never throws
 * on network failure (surfaces `error` on the returned status instead).
 */
export async function checkForUpdate(options: UpdateCheckOptions = {}): Promise<UpdateStatus> {
  const env = options.env ?? process.env
  const current = options.current ?? CLI_VERSION
  const ttlMs = options.ttlMs ?? DEFAULT_UPDATE_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS
  const fetchFn = options.fetch ?? fetch
  const cached = readCachedUpdate({ cacheDir: options.cacheDir, env })

  if (!options.force && cached && isCacheFresh(cached, ttlMs)) {
    return statusFromCache(cached, options, true)
  }

  const urls = options.urls ?? (env.QQQ_UPDATE_URL ? [env.QQQ_UPDATE_URL] : DEFAULT_UPDATE_URLS)
  const errors: string[] = []
  for (const url of urls) {
    try {
      const fresh = await fetchRelease(url, fetchFn, timeoutMs, current)
      writeCachedUpdate(fresh, { cacheDir: options.cacheDir, env })
      return statusFromCache(fresh, options, false)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  const method = detectInstallMethod(options)
  if (cached) {
    return {
      ...statusFromCache(cached, options, true),
      error: errors.join('; '),
    }
  }
  return {
    current,
    latest: current,
    updateAvailable: false,
    upgradeCommand: upgradeCommandFor(method),
    installMethod: method,
    checkedAt: new Date().toISOString(),
    fromCache: false,
    error: errors.join('; ') || 'could not check for updates',
  }
}

/** One-line update notice for CLI stderr, flashes, and summaries. */
export function formatUpdateNotice(status: UpdateStatus): string {
  return `Update available: qqq ${status.current} → ${status.latest} (${status.upgradeCommand})`
}
