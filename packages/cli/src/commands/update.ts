/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * `qqq update` (checks whether a newer release is available and prints how to upgrade) and
 * `qqq changelog` (prints the running release notes compiled into this binary).
 */

import type { Command } from 'commander'
import { io, type Context } from '../context.js'
import { combinedReleaseNotes, formatReleaseNotesText } from '../release-notes.js'
import { checkForUpdate, readCachedUpdate, statusFromCache } from '../updates.js'
import { CLI_VERSION } from '../version.js'

export function registerUpdate(program: Command, ctx: () => Context): void {
  program.command('update')
    .description('Check whether a newer version of qqq is available and how to upgrade.')
    .option('--notes', 'include the release notes of the latest version')
    .option('--cached', 'use the cached check without contacting the release server')
    .option('--url <url>', 'override the release API URL to check')
    .action(async (options: { notes?: boolean; cached?: boolean; url?: string }) => {
      const c = ctx()
      const status = await checkForUpdate({
        force: !options.cached,
        ...(options.url ? { urls: [options.url] } : {}),
      })
      if (c.format === 'json') {
        io.out(JSON.stringify(status, null, 2) + '\n')
        return
      }
      if (status.error && !status.updateAvailable) {
        io.err(`Could not check for updates: ${status.error}\n`)
        io.out(`Installed: qqq ${status.current}\n`)
        process.exitCode = 1
        return
      }
      if (status.updateAvailable) {
        io.out(`Update available: qqq ${status.current} → ${status.latest}${status.publishedAt ? ` (released ${status.publishedAt.slice(0, 10)})` : ''}\n`)
        io.out(`Upgrade:  ${status.upgradeCommand}\n`)
        if (status.releaseUrl) io.out(`Release:  ${status.releaseUrl}\n`)
        if (options.notes || status.releaseNotes) {
          const entries = combinedReleaseNotes(status)
          io.out('\n' + formatReleaseNotesText(entries, { currentVersion: status.current, version: status.latest }) + '\n')
        }
        return
      }
      io.out(`qqq ${status.current} is up to date (latest: ${status.latest}).\n`)
      if (options.notes) {
        const entries = combinedReleaseNotes(status)
        io.out('\n' + formatReleaseNotesText(entries, { currentVersion: status.current, limit: 1 }) + '\n')
      }
    })

  program.command('changelog [version]')
    .description('Show the running release notes for qqq (pass a version like 1.2.0 to show just that release).')
    .option('-n, --limit <count>', 'number of releases to show (default 5)', '5')
    .option('--all', 'show every release in the changelog')
    .action((version: string | undefined, options: { limit?: string; all?: boolean }) => {
      const c = ctx()
      const cached = readCachedUpdate()
      const update = cached ? statusFromCache(cached, { current: CLI_VERSION }, true) : undefined
      const entries = combinedReleaseNotes(update)
      const limit = options.all ? undefined : Math.max(1, Number.parseInt(options.limit ?? '5', 10) || 5)
      if (c.format === 'json') {
        const needle = version?.replace(/^v(?=\d)/i, '')
        const selected = needle ? entries.filter((e) => e.version === needle) : limit ? entries.slice(0, limit) : entries
        io.out(JSON.stringify({ current: CLI_VERSION, ...(update?.updateAvailable ? { updateAvailable: update.latest } : {}), releases: selected }, null, 2) + '\n')
        return
      }
      io.out(formatReleaseNotesText(entries, { currentVersion: CLI_VERSION, version, limit }) + '\n')
    })
}
