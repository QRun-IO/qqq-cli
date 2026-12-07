/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { formatSize } from '@qrun-io/qqq-core'
import type { Key } from '../keys'
import { charOf } from '../keys'
import type { AppStore } from '../store'
import { theme } from '../theme'
import type { FKeyLabels, MenuEntry, Screen } from '../types'
import type { TextFormat } from '../viewer/detect'
import { viewerLines } from '../viewer/text'
import { hintLine, pad } from '../util/text'
import { Panel } from './list'

/** Formats whose lines are columns or indentation: kept as they are and scrolled sideways; prose is wrapped. */
const NO_WRAP: TextFormat[] = ['json', 'csv', 'tsv', 'xml', 'yaml']

/** A text file value shown read-only and scrollable (JSON pretty-printed, CSV as columns); nothing here edits or saves. */
export class ViewerScreen implements Screen {
  readonly kind = 'viewer'
  readonly id: string
  readonly lines: string[]
  top = 0
  left = 0
  height = 10
  private width = 100
  private wrapped?: { width: number; lines: string[] }

  constructor(private store: AppStore, readonly name: string, text: string, readonly format: TextFormat, readonly size: number, private save?: () => void) {
    this.id = `viewer:${Date.now()}:${name}`
    this.lines = viewerLines(text, format)
  }

  title(): string {
    return `View ${this.name}`
  }

  private wrap(): boolean {
    return !NO_WRAP.includes(this.format)
  }

  /** The lines on screen: wrapped to the width for prose, as they are for JSON, CSV and the like. */
  shown(): string[] {
    if (!this.wrap()) return this.lines
    const width = Math.max(10, this.width - 3)
    if (this.wrapped?.width === width) return this.wrapped.lines
    const out: string[] = []
    for (const line of this.lines) {
      const chars = [...line]
      if (chars.length <= width) out.push(line)
      else for (let i = 0; i < chars.length; i += width) out.push(chars.slice(i, i + width).join(''))
    }
    this.wrapped = { width, lines: out }
    return out
  }

  fkeys(): FKeyLabels {
    return { 3: null, 4: null, 6: null, 7: null, 8: null, 5: null }
  }

  onKey(raw: Key): boolean {
    const key: Key = raw.name === 'space' ? { name: raw.shift ? 'pageup' : 'pagedown', sequence: '' } : raw
    const max = Math.max(0, this.shown().length - this.height)
    switch (key.name) {
      case 'down': this.top = Math.min(max, this.top + 1); return true
      case 'up': this.top = Math.max(0, this.top - 1); return true
      case 'pagedown': this.top = Math.min(max, this.top + this.height - 1); return true
      case 'pageup': this.top = Math.max(0, this.top - this.height + 1); return true
      case 'home': this.top = 0; this.left = 0; return true
      case 'end': this.top = max; return true
      case 'right': if (!this.wrap()) this.left += 8; return true
      case 'left': this.left = Math.max(0, this.left - 8); return true
      case 'return': this.store.back(); return true
      default: break
    }
    if (this.store.singleKeys && charOf(key) === 'q') {
      this.store.back()
      return true
    }
    if (this.store.singleKeys && charOf(key) === 's' && this.save) {
      this.save()
      return true
    }
    return false
  }

  menu(): MenuEntry[] {
    return this.save ? [{ section: 'Context', label: 'Save this file…', key: 's', run: () => this.save?.() }] : []
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    this.width = width
    this.height = height - 3
    const all = this.shown()
    const rows = all.slice(this.top, this.top + this.height).map((l, i) => <text flexShrink={0} wrapMode="none" key={i} fg={t.fg}>{pad([...l].slice(this.left).join(''), width - 2)}</text>)
    while (rows.length < this.height) rows.push(<text flexShrink={0} wrapMode="none" key={`p${rows.length}`}>{pad('', width - 2)}</text>)
    const status = `${all.length} line${all.length === 1 ? '' : 's'} · ${formatSize(this.size)} · ↑↓ PgUp PgDn scroll${this.wrap() ? '' : ' · ←→ sideways'}${this.save ? ' · s saves' : ''} · Enter or Esc closes`
    return (
      <Panel title={this.name} width={width} height={height} focused={focused}>
        {rows}
        <text flexShrink={0} wrapMode="none" fg={t.dim}>{hintLine(status, width - 2)}</text>
      </Panel>
    )
  }
}
