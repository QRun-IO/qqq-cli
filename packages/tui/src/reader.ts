/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Screen-reader mode (`:reader on|off`, ui.screenReader, `--screen-reader`, QQQ_SCREEN_READER=1).
 * A screen reader follows the terminal's real text cursor and announces what changes on screen, so
 * the mode (1) puts the cursor at the start of the focused row or field and shows it, (2) stops
 * everything that repaints by itself (splash, screen saver, spinners, the per-second clock) and
 * (3) writes a short description of the focused item to the status line on every focus change.
 * It also turns the linear layout and ASCII glyphs on for the run, without touching the saved
 * values of those two settings (store.linear, store.setAscii).
 */

import { readConfig, writeConfig } from '@qrun-io/qqq-core'

let on = false

/** Whether the mode is on (set by the store; read by drawing code that must not animate). */
export function readerMode(): boolean {
  return on
}

export function setReaderMode(value: boolean): void {
  on = value
}

/** The saved setting (ui.screenReader, off unless on). */
export function readScreenReader(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return (readConfig(env).ui as { screenReader?: unknown } | undefined)?.screenReader === true
  } catch {
    return false
  }
}

export function writeScreenReader(value: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, screenReader: value } as never
  writeConfig(config, env)
}

// ---- the real cursor ----

export interface CellRect {
  x: number
  y: number
  width: number
  height: number
}

const anchors: Array<() => CellRect | undefined> = []

/**
 * Registers an element the cursor may rest on (a focused row: `<Zone cursor>`); `rect` is read when
 * the cursor is placed, after layout. The most recently mounted anchor wins. Returns the remover.
 */
export function addCursorAnchor(rect: () => CellRect | undefined): () => void {
  anchors.push(rect)
  return () => {
    const i = anchors.indexOf(rect)
    if (i >= 0) anchors.splice(i, 1)
  }
}

/** Where the cursor belongs now: the start of the focused row (0-based cell), or undefined. */
export function readerCursor(): { x: number; y: number } | undefined {
  if (!on) return undefined
  for (let i = anchors.length - 1; i >= 0; i--) {
    const r = anchors[i]!()
    if (r) return { x: r.x, y: r.y }
  }
  return undefined
}

/** What the renderer takes (OpenTUI CliRenderer.setCursorPosition: 1-based cells). */
export interface CursorTarget {
  setCursorPosition(x: number, y: number, visible?: boolean): void
}

/**
 * Puts the terminal cursor on the focused row and shows it, or hides it when nothing is focused or
 * the mode is off (OpenTUI draws no cursor of its own here: the TUI's inputs paint theirs as text).
 * Called after every frame by the app; returns where it put the cursor (for tests).
 */
export function syncReaderCursor(target: CursorTarget, last: { shown: boolean } = shownState): { x: number; y: number } | undefined {
  const at = readerCursor()
  if (at) {
    target.setCursorPosition(at.x + 1, at.y + 1, true)
    last.shown = true
  } else if (last.shown) {
    target.setCursorPosition(0, 0, false)
    last.shown = false
  }
  return at
}
const shownState = { shown: false }

// ---- what a focus change says ----

/** `row 3 of 25: SO-1001, Acme, Open`: columns of the grid text become a comma list. */
export function describeRow(position: number, total: number, text: string): string {
  const cells = text.trim().split(/\s{2,}/).filter(Boolean).join(', ')
  return `row ${position} of ${total}: ${cells || 'empty'}`
}

interface ListLike {
  rows: Array<{ text: string; action?: unknown }>
  cursor: number
}

/** What a screen says about its focus: the text, and an id that changes only when the focus moves (a typed value does not re-announce). */
export interface Focus {
  id: string
  text: string
}
type Described = string | Focus | undefined

/**
 * The description of the focused item of a screen: its own `describeFocus`, else its form editor's,
 * else the row under the cursor of its list (selectable rows are counted; headings are not).
 */
export function describeFocus(screen: unknown): Focus | undefined {
  const s = screen as { describeFocus?: () => Described; editor?: { describeFocus?: () => Described }; list?: ListLike } | undefined
  if (!s) return undefined
  const own = s.describeFocus ? s.describeFocus() : s.editor?.describeFocus ? s.editor.describeFocus() : undefined
  if (own !== undefined) return typeof own === 'string' ? { id: own, text: own } : own
  if (s.describeFocus || s.editor?.describeFocus) return undefined
  const list = s.list
  if (!list?.rows?.length) return undefined
  const row = list.rows[list.cursor]
  if (!row?.action) return undefined
  const selectable = list.rows.filter((r) => r.action)
  const text = describeRow(selectable.indexOf(row) + 1, selectable.length, row.text)
  return { id: text, text }
}
