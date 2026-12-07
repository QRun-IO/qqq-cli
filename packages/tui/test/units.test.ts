/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { parseOptions } from '../src/commands'
import { LineEditor } from '../src/line-editor'
import { layoutColumns, visibleFrom } from '../src/screens/table'
import { THEMES } from '../src/theme'
import { shellSplit } from '../src/util/text'

const fields = [
  { name: 'id', label: 'Id', type: 'INTEGER' },
  { name: 'email', label: 'Email', type: 'STRING' },
  { name: 'note', label: 'Note', type: 'TEXT' },
]
const rows = [{ values: { id: 1, email: 'a-rather-long-address@example.invalid', note: 'x'.repeat(80) } }]

test('columns start at content width (capped at 40) and truncated ones get the spare width', () => {
  const tight = layoutColumns(fields, rows, 50, {})
  expect(tight.map((c) => c.width)).toEqual([3, 37, 40])
  const wide = layoutColumns(fields, rows, 200, {})
  expect(wide.find((c) => c.name === 'note')!.width).toBe(80)
  expect(layoutColumns(fields, rows, 200, { widths: { note: 12 } }).find((c) => c.name === 'note')!.width).toBe(12)
  expect(visibleFrom(tight, 0, 50).map((c) => c.name)).toEqual(['id', 'email'])
  expect(visibleFrom(tight, 2, 10).map((c) => c.name)).toEqual(['note'])
})

test('the line editor applies a burst of keys in order, from its own state', () => {
  const ed = new LineEditor('')
  for (const ch of 'Morgan') ed.handle({ name: ch, sequence: ch })
  ed.handle({ name: 'left', sequence: '' })
  ed.handle({ name: 'backspace', sequence: '' })
  expect(ed.value).toBe('Morgn')
  ed.handle({ name: 'u', sequence: '', ctrl: true })
  expect([ed.value, ed.cursor]).toEqual(['n', 0])
})

test('command lines split like a shell and options collect repeated values', () => {
  expect(shellSplit('table query person -w "lastName = O\'Neil" -o -id')).toEqual(['table', 'query', 'person', '-w', "lastName = O'Neil", '-o', '-id'])
  expect(parseOptions(['-w', 'a = 1', '-w', 'b = 2', '--or', '-o', 'x'])).toEqual({ w: ['a = 1', 'b = 2'], or: ['true'], o: ['x'] })
  expect(parseOptions(['-w', 'lastName = Sample', '-o', '-id', 'firstName'])).toEqual({ w: ['lastName = Sample'], o: ['-id', 'firstName'] })
})

test('every theme defines every token, and high-contrast has no dark grey text', () => {
  const keys = Object.keys(THEMES['high-contrast']!)
  for (const t of Object.values(THEMES)) expect(Object.keys(t).sort()).toEqual([...keys].sort())
  const lum = (hex: string) => { const n = parseInt(hex.slice(1), 16); return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 }
  expect(lum(THEMES['high-contrast']!.dim)).toBeGreaterThan(0.6)
  expect(lum(THEMES.classic!.dim)).toBeGreaterThan(0.55)
})

test('a theme that paints its own background keeps every text readable on it (WCAG contrast)', () => {
  const channel = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  const lum = (hex: string) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * channel(n >> 16) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255) }
  const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05) }
  const painted = Object.values(THEMES).filter((t) => t.bg)
  expect(painted.map((t) => t.name)).toEqual(['black', 'paper', 'vt-green', 'vt-amber', 'vt-white', 'retro-blue', 'solarized-dark', 'solarized-light'])
  const low: string[] = []
  for (const t of painted) {
    const pairs: Array<[string, string, string, number]> = [
      ['fg', t.fg, t.bg!, 7], ['dim', t.dim, t.bg!, 4.5], ['acc', t.acc, t.bg!, 4.5], ['acc2', t.acc2, t.bg!, 4.5], ['ok', t.ok, t.bg!, 4.5], ['warn', t.warn, t.bg!, 4.5], ['err', t.err, t.bg!, 4.5], ['markFg', t.markFg, t.bg!, 4.5],
      ['selFg/selBg', t.selFg, t.selBg, 4.5], ['titleFg/titleBg', t.titleFg, t.titleBg, 4.5], ['keyLabelFg/keyLabelBg', t.keyLabelFg, t.keyLabelBg, 4.5],
      ['statusFg/statusBg', t.statusFg, t.statusBg, 4.5], ['inputFg/inputBg', t.inputFg, t.inputBg, 4.5], ['fg/zebraBg', t.fg, t.zebraBg, 4.5], ['fg/overlayBg', t.fg, t.overlayBg, 4.5],
    ]
    for (const [what, fg, bg, min] of pairs) if (contrast(fg, bg) < min) low.push(`${t.name} ${what} ${contrast(fg, bg).toFixed(2)} < ${min}`)
  }
  expect(low).toEqual([])
})
