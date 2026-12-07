/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { TextFormat } from './detect'

/** How many lines of one file the viewer builds (a cap, not a promise of reading all of a huge log). */
export const MAX_LINES = 20000

/** Parses CSV or TSV (quoted fields, doubled quotes, newlines inside quotes) into rows. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"' && field === '') quoted = true
    else if (c === delimiter) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      if (rows.length >= MAX_LINES) return rows
    } else field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** CSV or TSV as aligned columns (each at most `maxColumn` cells; the header underlined). */
export function tableLines(rows: string[][], maxColumn = 40): string[] {
  const flat = rows.map((r) => r.map((c) => c.replace(/\s+/g, ' ').trim()))
  const widths: number[] = []
  for (const r of flat) r.forEach((c, i) => { widths[i] = Math.min(maxColumn, Math.max(widths[i] ?? 0, [...c].length)) })
  const cut = (c: string, w: number) => ([...c].length > w ? [...c].slice(0, w - 1).join('') + '…' : c)
  const line = (r: string[]) => widths.map((w, i) => cut(r[i] ?? '', w).padEnd(w)).join('  ').trimEnd()
  const out = flat.map(line)
  if (out.length > 1) out.splice(1, 0, widths.map((w) => '─'.repeat(w)).join('  '))
  return out
}

/** The lines a text file shows: JSON pretty-printed, CSV and TSV as columns, anything else as it is (tabs spaced). */
export function viewerLines(text: string, format: TextFormat): string[] {
  const clean = text.replace(/^﻿/, '')
  let body = clean
  if (format === 'json') {
    try {
      body = JSON.stringify(JSON.parse(clean), null, 2)
    } catch {
      // not valid JSON (or JSON lines): shown as it is
    }
  } else if (format === 'csv' || format === 'tsv') {
    const rows = parseDelimited(clean, format === 'csv' ? (clean.split('\n', 1)[0]!.includes(';') && !clean.split('\n', 1)[0]!.includes(',') ? ';' : ',') : '\t')
    if (rows.length) return tableLines(rows)
  }
  const lines = body.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\t/g, '    ').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '·'))
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `… ${lines.length - MAX_LINES} more lines not shown`] : lines
}
