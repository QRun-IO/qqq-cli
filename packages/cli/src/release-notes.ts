/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Running release notes for `qqq` and `qqq ui`: parses the bundled CHANGELOG.md (Keep a Changelog
 * format) into structured releases, merges an available remote update at the top when newer than
 * the installed binary, and formats entries for both CLI text output and the TUI release-notes view.
 */

import { BUNDLED_CHANGELOG } from './changelog-data.js'
import type { UpdateStatus } from './updates.js'
import { compareSemver, parseSemver } from './updates.js'

export interface ReleaseSection {
  heading: string
  items: string[]
}

export interface ReleaseEntry {
  version: string
  date?: string
  summary: string
  sections: ReleaseSection[]
  /** True when fetched from the remote release feed for a version newer than this binary. */
  remote?: boolean
  url?: string
}

/**
 * Parses Keep-a-Changelog markdown (`## [1.2.0] - 2026-12-07`, optional intro paragraph,
 * `### Added` / `### Changed` / `### Fixed`, multi-line bullets and nested bullets) into entries.
 * Empty `[Unreleased]` sections are skipped.
 */
export function parseChangelog(markdown: string): ReleaseEntry[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const entries: ReleaseEntry[] = []
  let current: ReleaseEntry | undefined
  let section: ReleaseSection | undefined
  let summaryLines: string[] = []

  const flushSummary = () => {
    if (!current || !summaryLines.length) return
    const text = summaryLines.join(' ').replace(/\s+/g, ' ').trim()
    if (text) current.summary = current.summary ? `${current.summary}\n${text}` : text
    summaryLines = []
  }

  const flushEntry = () => {
    flushSummary()
    if (!current) return
    if (current.version.toLowerCase() === 'unreleased' && !current.summary && !current.sections.length) {
      current = undefined
      section = undefined
      return
    }
    entries.push(current)
    current = undefined
    section = undefined
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const versionMatch = /^##\s+\[?([^\]\s]+)\]?(?:\s+-\s+(\S+))?\s*$/.exec(line)
    if (versionMatch) {
      flushEntry()
      current = {
        version: versionMatch[1]!.replace(/^v(?=\d)/i, ''),
        ...(versionMatch[2] ? { date: versionMatch[2] } : {}),
        summary: '',
        sections: [],
      }
      section = undefined
      summaryLines = []
      continue
    }
    if (!current) continue

    const subMatch = /^###\s+(.+?)\s*$/.exec(line)
    if (subMatch) {
      flushSummary()
      section = { heading: subMatch[1]!, items: [] }
      current.sections.push(section)
      continue
    }

    const trimmed = line.trim()
    if (!trimmed) {
      flushSummary()
      continue
    }

    const topBullet = /^[-*]\s+(.+)$/.exec(line)
    if (topBullet) {
      flushSummary()
      if (!section) {
        section = { heading: 'Highlights', items: [] }
        current.sections.push(section)
      }
      section.items.push(topBullet[1]!.trim())
      continue
    }

    const nestedBullet = /^\s{2,}[-*]\s+(.+)$/.exec(line)
    if (nestedBullet && section && section.items.length) {
      section.items[section.items.length - 1] += `\n  - ${nestedBullet[1]!.trim()}`
      continue
    }

    if (section && section.items.length && /^\s{2,}\S/.test(line)) {
      section.items[section.items.length - 1] += ` ${trimmed}`
      continue
    }

    if (!section) {
      summaryLines.push(trimmed)
    } else if (section.items.length) {
      section.items[section.items.length - 1] += ` ${trimmed}`
    } else {
      section.items.push(trimmed)
    }
  }

  flushEntry()
  return entries
}

/** Parses a single remote release's markdown body (from Gitea/GitHub releases API) into a ReleaseEntry. */
export function parseRemoteRelease(
  version: string,
  body: string | undefined,
  options: { date?: string; url?: string } = {},
): ReleaseEntry {
  const cleanVersion = version.replace(/^v(?=\d)/i, '')
  const date = options.date ? options.date.slice(0, 10) : undefined
  const trimmed = (body ?? '').replace(/\r\n/g, '\n').trim()
  if (!trimmed) {
    return {
      version: cleanVersion,
      ...(date ? { date } : {}),
      summary: 'A newer release is available.',
      sections: [],
      remote: true,
      ...(options.url ? { url: options.url } : {}),
    }
  }
  const synthetic = `## [${cleanVersion}]${date ? ` - ${date}` : ''}\n\n${trimmed}\n`
  const parsed = parseChangelog(synthetic)[0]
  return {
    version: cleanVersion,
    ...(date ? { date } : {}),
    summary: parsed?.summary ?? '',
    sections: parsed?.sections ?? [],
    remote: true,
    ...(options.url ? { url: options.url } : {}),
  }
}

let cachedBundled: ReleaseEntry[] | undefined

/** All releases compiled into this qqq binary / package from CHANGELOG.md. */
export function bundledReleaseNotes(): ReleaseEntry[] {
  if (!cachedBundled) cachedBundled = parseChangelog(BUNDLED_CHANGELOG)
  return cachedBundled
}

/**
 * Bundled release notes, with a newer remote release prepended at the top when the update check
 * found a version newer than what is bundled here.
 */
export function combinedReleaseNotes(update?: UpdateStatus): ReleaseEntry[] {
  const local = bundledReleaseNotes()
  if (!update?.updateAvailable || !update.latest) return local
  // A populated Unreleased section is a heading, not a newer version.
  const alreadyIncluded = local.some((r) => parseSemver(r.version) && compareSemver(r.version, update.latest) >= 0)
  if (alreadyIncluded) return local
  return [
    parseRemoteRelease(update.latest, update.releaseNotes, { date: update.publishedAt, url: update.releaseUrl }),
    ...local,
  ]
}

/** Plain-text rendering of release entries for `qqq changelog` and `qqq update --notes`. */
export function formatReleaseNotesText(
  entries: ReleaseEntry[],
  options: { currentVersion?: string; limit?: number; version?: string } = {},
): string {
  let list = entries
  if (options.version) {
    const needle = options.version.replace(/^v(?=\d)/i, '')
    list = entries.filter((e) => e.version === needle)
  } else if (options.limit !== undefined && options.limit > 0) {
    list = entries.slice(0, options.limit)
  }
  if (!list.length) return options.version ? `No release notes found for version ${options.version}.` : 'No release notes available.'

  const out: string[] = []
  for (const entry of list) {
    const tags: string[] = []
    if (entry.remote) tags.push('update available')
    if (options.currentVersion && entry.version === options.currentVersion) tags.push('installed')
    const badge = tags.length ? ` [${tags.join(', ')}]` : ''
    out.push(`qqq ${entry.version}${entry.date ? ` (${entry.date})` : ''}${badge}`)
    out.push('─'.repeat(Math.min(72, Math.max(24, out[out.length - 1]!.length))))
    if (entry.summary) out.push(entry.summary)
    for (const sec of entry.sections) {
      out.push('')
      out.push(`  ${sec.heading}:`)
      for (const item of sec.items) {
        const parts = item.split('\n')
        out.push(`    • ${parts[0]}`)
        for (const sub of parts.slice(1)) out.push(`      ${sub.trim()}`)
      }
    }
    if (entry.url) {
      out.push('')
      out.push(`  Release: ${entry.url}`)
    }
    out.push('')
  }
  return out.join('\n').trimEnd()
}
