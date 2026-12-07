/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Running release notes screen (`:whatsnew`, `:changelog`, F9 › Help › Release notes): shows the
 * bundled CHANGELOG history plus any newer remote release discovered by the update checker, with
 * version jumping (`]`/`[`, `v`), keyword filtering (`/`), live update checks (`u`), and clipboard
 * copy of the upgrade command (`c`).
 */

import {
  CLI_VERSION,
  combinedReleaseNotes,
  type ReleaseEntry,
  type UpdateStatus,
} from '@qrun-io/qqq-cli/program'
import { brand } from '../brand'
import type { Key } from '../keys'
import { charOf } from '../keys'
import { ChoiceOverlay, PromptOverlay } from '../overlays/basic'
import type { AppStore } from '../store'
import { glyphs, isAscii, theme } from '../theme'
import type { FKeyLabels, MenuEntry, Screen } from '../types'
import { runUpdateCheck } from '../updates'
import { hintLine, pad, trunc } from '../util/text'
import { Panel } from './list'

export interface NoteSegment {
  text: string
  tone: 'fg' | 'dim' | 'acc' | 'acc2' | 'ok' | 'warn' | 'err'
  bold?: boolean
}

export interface NoteLine {
  segments: NoteSegment[]
  /** Plain text for tests and width calculations. */
  text: string
  /** Set on the header line of each release. */
  version?: string
}

export interface VersionAnchor {
  version: string
  date?: string
  remote?: boolean
  line: number
}

/** Splits inline `**bold**` markers into styled segments (other markdown stays readable). */
export function inlineMarkdownSegments(text: string, baseTone: NoteSegment['tone'] = 'fg'): NoteSegment[] {
  const out: NoteSegment[] = []
  let i = 0
  const re = /\*\*([^*]+)\*\*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > i) out.push({ text: text.slice(i, m.index), tone: baseTone })
    out.push({ text: m[1]!, tone: baseTone, bold: true })
    i = m.index + m[0].length
  }
  if (i < text.length) out.push({ text: text.slice(i), tone: baseTone })
  return out.length ? out : [{ text, tone: baseTone }]
}

/** Word-wraps `text` into lines of at most `width` characters, preserving explicit line breaks. */
export function wrapProse(text: string, width: number): string[] {
  const max = Math.max(12, width)
  const out: string[] = []
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean)
    if (!words.length) {
      out.push('')
      continue
    }
    let cur = ''
    for (const w of words) {
      if (!cur) cur = w
      else if (cur.length + 1 + w.length <= max) cur += ` ${w}`
      else {
        out.push(cur)
        cur = w
      }
    }
    if (cur) out.push(cur)
  }
  return out
}

/** Filters release entries by case-insensitive substring match against version, summary, or items. */
export function filterReleaseEntries(entries: ReleaseEntry[], query: string): ReleaseEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return entries
  const out: ReleaseEntry[] = []
  for (const entry of entries) {
    const headerHit = entry.version.toLowerCase().includes(needle)
      || (entry.date?.toLowerCase().includes(needle) ?? false)
      || entry.summary.toLowerCase().includes(needle)
    if (headerHit) {
      out.push(entry)
      continue
    }
    const sections = entry.sections
      .map((sec) => ({
        heading: sec.heading,
        items: sec.items.filter((it) => it.toLowerCase().includes(needle) || sec.heading.toLowerCase().includes(needle)),
      }))
      .filter((sec) => sec.items.length > 0)
    if (sections.length) {
      out.push({ ...entry, summary: '', sections })
    }
  }
  return out
}

/** Builds the styled scrolling document and version jump anchors for a terminal width. */
export function buildReleaseLines(
  entries: ReleaseEntry[],
  width: number,
  options: { currentVersion?: string; update?: UpdateStatus; ascii?: boolean; filter?: string } = {},
): { lines: NoteLine[]; anchors: VersionAnchor[] } {
  const inner = Math.max(24, width)
  const rule = options.ascii ? '-' : glyphs().rule
  const bullet = options.ascii ? '*' : '•'
  const filtered = options.filter ? filterReleaseEntries(entries, options.filter) : entries
  const lines: NoteLine[] = []
  const anchors: VersionAnchor[] = []

  const pushSegs = (segments: NoteSegment[], version?: string) => {
    lines.push({ segments, text: segments.map((s) => s.text).join(''), ...(version ? { version } : {}) })
  }
  const pushPlain = (text: string, tone: NoteSegment['tone'] = 'fg', bold = false) => {
    pushSegs([{ text, tone, bold }])
  }

  if (!filtered.length) {
    pushPlain(options.filter ? `  No release notes match "${options.filter}". Press Esc to clear the filter.` : '  No release notes available.', 'dim')
    return { lines, anchors }
  }

  filtered.forEach((entry, idx) => {
    if (idx > 0) pushPlain('')
    anchors.push({ version: entry.version, date: entry.date, remote: entry.remote, line: lines.length })

    const badges: string[] = []
    if (entry.remote) badges.push('update available')
    if (options.currentVersion && entry.version === options.currentVersion) badges.push('installed')
    const headText = ` ${brand()} ${entry.version}${entry.date ? `  (${entry.date})` : ''}${badges.length ? `  [${badges.join(' · ')}]` : ''} `
    const ruleLen = Math.max(0, inner - headText.length - 1)
    pushSegs(
      [
        { text: headText, tone: entry.remote ? 'warn' : 'acc', bold: true },
        ...(ruleLen > 0 ? [{ text: rule.repeat(ruleLen), tone: 'dim' as const }] : []),
      ],
      entry.version,
    )

    if (entry.remote && options.update?.upgradeCommand) {
      pushSegs([
        { text: '  Upgrade: ', tone: 'warn', bold: true },
        { text: options.update.upgradeCommand, tone: 'fg', bold: true },
      ])
      if (entry.url) pushPlain(`  Release: ${entry.url}`, 'dim')
    }

    if (entry.summary) {
      for (const wrapped of wrapProse(entry.summary, inner - 3)) {
        pushSegs([{ text: '  ', tone: 'fg' }, ...inlineMarkdownSegments(wrapped, 'fg')])
      }
    }

    for (const sec of entry.sections) {
      pushPlain('')
      pushPlain(`  ${sec.heading}`, 'acc2', true)
      for (const item of sec.items) {
        const subLines = item.split('\n')
        const firstWrapped = wrapProse(subLines[0] ?? '', inner - 6)
        firstWrapped.forEach((part, k) => {
          const prefix = k === 0 ? `    ${bullet} ` : '      '
          pushSegs([{ text: prefix, tone: k === 0 ? 'acc' : 'fg' }, ...inlineMarkdownSegments(part, 'fg')])
        })
        for (const sub of subLines.slice(1)) {
          const clean = sub.replace(/^\s*[-*]\s+/, '').trim()
          const subWrapped = wrapProse(clean, inner - 9)
          subWrapped.forEach((part, k) => {
            const prefix = k === 0 ? '      - ' : '        '
            pushSegs([{ text: prefix, tone: 'dim' }, ...inlineMarkdownSegments(part, 'fg')])
          })
        }
      }
    }
  })

  return { lines, anchors }
}

/**
 * Full-screen viewer for qqq's running release notes and update status.
 */
export class ReleaseNotesScreen implements Screen {
  readonly kind = 'release-notes'
  readonly id = `release-notes:${Date.now()}`
  top = 0
  height = 12
  width = 100
  filter = ''
  private initialVersion?: string
  private jumpedInitial = false

  constructor(private store: AppStore, options: { version?: string } = {}) {
    this.initialVersion = options.version?.replace(/^v(?=\d)/i, '')
  }

  title(): string {
    return 'Release notes'
  }

  fkeys(): FKeyLabels {
    return { 3: null, 4: null, 5: 'Refresh', 6: null, 7: null, 8: null }
  }

  helpKeys(): Array<[string, string]> {
    return [
      ['↑ / ↓ / j / k', 'Scroll release notes'],
      ['PgUp / PgDn / Space', 'Scroll a page'],
      ['] / n  and  [ / p', 'Next / previous release'],
      ['v', 'Jump to a version'],
      ['/', 'Filter release notes'],
      ['u / r / F5', 'Check for updates now'],
      ['c', 'Copy upgrade command (when an update is available)'],
    ]
  }

  private entries(): ReleaseEntry[] {
    return combinedReleaseNotes(this.store.updateStatus)
  }

  private doc(inner = Math.max(24, this.width - 2)): { lines: NoteLine[]; anchors: VersionAnchor[] } {
    return buildReleaseLines(this.entries(), inner, {
      currentVersion: CLI_VERSION,
      update: this.store.updateStatus,
      ascii: isAscii(),
      filter: this.filter,
    })
  }

  private jumpToVersion(version: string): boolean {
    const { anchors } = this.doc()
    const target = anchors.find((a) => a.version === version)
    if (!target) return false
    this.top = target.line
    return true
  }

  private stepVersion(dir: 1 | -1): void {
    const { anchors } = this.doc()
    if (!anchors.length) return
    if (dir === 1) {
      const next = anchors.find((a) => a.line > this.top)
      if (next) this.top = next.line
      else this.store.flash('last release')
    } else {
      const prev = [...anchors].reverse().find((a) => a.line < this.top)
      if (prev) this.top = prev.line
      else this.top = 0
    }
  }

  private pickVersion(): void {
    const { anchors } = this.doc()
    if (!anchors.length) return this.store.flash('no versions to jump to')
    this.store.open(new ChoiceOverlay<string>(
      this.store,
      'Jump to release',
      anchors.map((a) => ({
        label: `qqq ${a.version}`,
        value: a.version,
        detail: [a.date, a.remote ? 'update available' : a.version === CLI_VERSION ? 'installed' : undefined].filter(Boolean).join(' · '),
      })),
      (ver) => {
        this.jumpToVersion(ver)
        this.store.bump()
      },
      'Enter jumps to that version',
    ))
  }

  private promptFilter(): void {
    this.store.open(new PromptOverlay(
      this.store,
      'Filter release notes',
      'Show releases and bullets matching text (empty clears).',
      (text) => {
        this.filter = text.trim()
        this.top = 0
        this.store.bump()
      },
      this.filter,
    ))
  }

  private copyUpgrade(): void {
    const u = this.store.updateStatus
    if (!u?.updateAvailable) return this.store.flash(`qqq ${CLI_VERSION} is already up to date`)
    const how = this.store.copyText(u.upgradeCommand)
    if (how) this.store.flash(`copied: ${u.upgradeCommand} (${how})`)
    else this.store.message(u.upgradeCommand, 'info', 'Upgrade command')
  }

  refresh(): void {
    void runUpdateCheck(this.store, { force: true, announce: true })
  }

  onKey(raw: Key): boolean {
    const key: Key = raw.name === 'space' ? { name: raw.shift ? 'pageup' : 'pagedown', sequence: '' } : raw
    const { lines } = this.doc()
    const max = Math.max(0, lines.length - this.height)
    const ch = charOf(key)

    if (key.name === 'escape' && this.filter) {
      this.filter = ''
      this.top = 0
      return true
    }

    switch (key.name) {
      case 'down': this.top = Math.min(max, this.top + 1); return true
      case 'up': this.top = Math.max(0, this.top - 1); return true
      case 'pagedown': this.top = Math.min(max, this.top + Math.max(1, this.height - 1)); return true
      case 'pageup': this.top = Math.max(0, this.top - Math.max(1, this.height - 1)); return true
      case 'home': this.top = 0; return true
      case 'end': this.top = max; return true
      case 'f5': this.refresh(); return true
      default: break
    }

    if (ch === '/') { this.promptFilter(); return true }
    if (ch === ']') { this.stepVersion(1); return true }
    if (ch === '[') { this.stepVersion(-1); return true }

    if (!this.store.singleKeys) return false
    switch (ch) {
      case 'j': this.top = Math.min(max, this.top + 1); return true
      case 'k': this.top = Math.max(0, this.top - 1); return true
      case 'n': this.stepVersion(1); return true
      case 'p': this.stepVersion(-1); return true
      case 'v': this.pickVersion(); return true
      case 'u': case 'r': this.refresh(); return true
      case 'c': this.copyUpgrade(); return true
      case 'q': this.store.back(); return true
      default: return false
    }
  }

  menu(): MenuEntry[] {
    const u = this.store.updateStatus
    return [
      { section: 'Context', label: 'Check for updates now', key: 'u', command: 'update', run: () => this.refresh() },
      { section: 'Context', label: 'Jump to release version…', key: 'v', run: () => this.pickVersion() },
      { section: 'Context', label: this.filter ? `Filter release notes (active: "${this.filter}")` : 'Filter release notes…', key: '/', run: () => this.promptFilter() },
      ...(this.filter ? [{ section: 'Context' as const, label: 'Clear filter', key: 'Esc', run: () => { this.filter = ''; this.top = 0; this.store.bump() } }] : []),
      ...(u?.updateAvailable ? [{ section: 'Context' as const, label: `Copy upgrade command (${u.upgradeCommand})`, key: 'c', run: () => this.copyUpgrade() }] : []),
    ]
  }

  private bannerText(): { text: string; tone: NoteSegment['tone'] } {
    const u = this.store.updateStatus
    const ascii = isAscii()
    const sep = ascii ? ' - ' : ' · '
    if (this.store.updateChecking) {
      return { text: ` Installed: ${brand()} ${CLI_VERSION}${sep}checking for updates${ascii ? '...' : '…'}`, tone: 'dim' }
    }
    if (u?.updateAvailable) {
      const arrow = ascii ? '->' : '→'
      return { text: ` Update available: ${brand()} ${u.current} ${arrow} ${u.latest}${sep}${u.upgradeCommand}`, tone: 'warn' }
    }
    if (u?.error) {
      return { text: ` Installed: ${brand()} ${CLI_VERSION}${sep}update check failed (press u to retry)`, tone: 'err' }
    }
    if (u) {
      const check = ascii ? 'ok' : '✓'
      return { text: ` Installed: ${brand()} ${u.current}${sep}${check} up to date`, tone: 'ok' }
    }
    return { text: ` Installed: ${brand()} ${CLI_VERSION}${sep}press u to check for updates`, tone: 'dim' }
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    const inner = Math.max(20, width - 2)
    this.width = width
    const headerRows = this.filter ? 3 : 2
    this.height = Math.max(1, height - 3 - headerRows)

    const { lines, anchors } = this.doc(inner)
    if (this.initialVersion && !this.jumpedInitial) {
      this.jumpedInitial = true
      const found = anchors.find((a) => a.version === this.initialVersion)
      if (found) this.top = found.line
    }
    const max = Math.max(0, lines.length - this.height)
    this.top = Math.max(0, Math.min(this.top, max))

    const toneColor = (tone: NoteSegment['tone']): string => {
      switch (tone) {
        case 'acc': return t.acc
        case 'acc2': return t.acc2
        case 'ok': return t.ok
        case 'warn': return t.warn
        case 'err': return t.err
        case 'dim': return t.dim
        default: return t.fg
      }
    }

    const banner = this.bannerText()
    const ruleChar = isAscii() ? '-' : glyphs().rule
    const shown = lines.slice(this.top, this.top + this.height)
    const rows = shown.map((line, i) => {
      let room = inner
      const spans = line.segments.map((seg, k) => {
        if (room <= 0) return null
        const clipped = seg.text.length <= room ? seg.text : trunc(seg.text, room)
        room -= clipped.length
        const fg = toneColor(seg.tone)
        return seg.bold ? <span key={k} fg={fg}><strong>{clipped}</strong></span> : <span key={k} fg={fg}>{clipped}</span>
      })
      return (
        <text flexShrink={0} wrapMode="none" key={i}>
          {spans}
          {room > 0 ? <span>{' '.repeat(room)}</span> : null}
        </text>
      )
    })
    while (rows.length < this.height) {
      rows.push(<text flexShrink={0} wrapMode="none" key={`p${rows.length}`}>{pad('', inner)}</text>)
    }

    const u = this.store.updateStatus
    const pct = lines.length <= this.height ? '' : ` · ${Math.round(((this.top + this.height) / lines.length) * 100)}%`
    const hints = [
      { text: `${anchors.length} release${anchors.length === 1 ? '' : 's'}${pct}`, drop: 2 },
      { text: '↑↓/PgDn scroll', drop: 1 },
      { text: ']/[ next/prev release', drop: 2 },
      { text: 'v versions', drop: 2 },
      { text: '/ filter', drop: 2 },
      { text: 'u check updates', drop: 1 },
      ...(u?.updateAvailable ? [{ text: 'c copy upgrade', drop: 1 }] : []),
      { text: this.filter ? 'Esc clears filter' : 'Esc back' },
    ]

    return (
      <Panel title={`Release notes · ${brand()} ${CLI_VERSION}`} width={width} height={height} focused={focused}>
        <text flexShrink={0} wrapMode="none" fg={toneColor(banner.tone)}>
          <strong>{pad(trunc(banner.text, inner), inner)}</strong>
        </text>
        {this.filter ? (
          <text flexShrink={0} wrapMode="none" fg={t.acc2}>
            {pad(trunc(` Filter: "${this.filter}"  (Esc clears)`, inner), inner)}
          </text>
        ) : null}
        <text flexShrink={0} wrapMode="none" fg={t.dim}>{ruleChar.repeat(inner)}</text>
        {rows}
        <text flexShrink={0} wrapMode="none" fg={t.dim}>{hintLine(hints, inner)}</text>
      </Panel>
    )
  }
}
