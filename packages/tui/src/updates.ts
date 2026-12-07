/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * TUI update-check integration: seeds status from the on-disk cache immediately on boot, refreshes
 * in the background when enabled (never blocking startup or tests), and exposes the toggle saved in
 * `ui.updateCheck`.
 */

import {
  CLI_VERSION,
  checkForUpdate,
  formatUpdateNotice,
  readCachedUpdate,
  statusFromCache,
  updateCheckEnabled,
  writeUpdateCheckEnabled,
  type UpdateCheckOptions,
  type UpdateStatus,
} from '@qrun-io/qqq-cli/program'
import type { AppStore } from './store'

const notifiedVersions = new WeakMap<AppStore, Set<string>>()

function seen(store: AppStore): Set<string> {
  let set = notifiedVersions.get(store)
  if (!set) {
    set = new Set()
    notifiedVersions.set(store, set)
  }
  return set
}

/** Populates `store.updateStatus` synchronously from the disk cache, if one exists. */
export function seedCachedUpdate(store: AppStore, options: Pick<UpdateCheckOptions, 'cacheDir' | 'env' | 'current'> = {}): UpdateStatus | undefined {
  const cached = readCachedUpdate(options)
  if (!cached) return undefined
  const status = statusFromCache(cached, { current: options.current ?? CLI_VERSION }, true)
  store.updateStatus = status
  return status
}

/**
 * Runs an update check and stores the result on `store.updateStatus`.
 * Passive boot checks (`force: false`) respect `updateCheckEnabled()` and stay silent on errors;
 * explicit checks (`force: true`) always run and flash the outcome.
 */
export async function runUpdateCheck(
  store: AppStore,
  options: UpdateCheckOptions & { announce?: boolean } = {},
): Promise<UpdateStatus | undefined> {
  if (!options.force && !updateCheckEnabled(options.env)) return undefined
  if (!options.force) seedCachedUpdate(store, options)
  store.updateChecking = true
  store.bump()
  try {
    const status = await checkForUpdate({ current: CLI_VERSION, ...options })
    store.updateStatus = status
    if (options.announce) {
      if (status.error && !status.updateAvailable) {
        store.flash(`update check failed: ${status.error}`, 'error')
      } else if (status.updateAvailable) {
        store.flash(`${formatUpdateNotice(status)} · :whatsnew`)
      } else {
        store.flash(`qqq ${status.current} is up to date`)
      }
    } else if (status.updateAvailable && !seen(store).has(status.latest)) {
      seen(store).add(status.latest)
    }
    return status
  } finally {
    store.updateChecking = false
    store.bump()
  }
}

/** Toggles automatic update checks (`ui.updateCheck` in config.json). */
export function setUpdateCheckSetting(store: AppStore, on: boolean): void {
  store.settings.updateCheck = on
  try {
    writeUpdateCheckEnabled(on)
  } catch (e) {
    store.error(e)
    return
  }
  store.bump()
  store.flash(on ? 'automatic update checks on (saved)' : 'automatic update checks off (saved)')
}
