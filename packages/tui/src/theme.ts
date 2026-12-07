/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Themes as token sets, and glyph sets (Unicode or ASCII). Every color the TUI draws comes from the
 * current token set; nothing else names a color. The choice is saved in ~/.config/qqq/config.json
 * through the kernel (readTheme / writeTheme).
 */

import type { BorderCharacters } from '@opentui/core'

export interface ThemeTokens {
  name: string
  label: string
  /** Normal text. */
  fg: string
  /** Inactive text (unfocused sidebar entries, hints): readable on the background, never dark grey on black. */
  dim: string
  /** Accent: headings, column headers. */
  acc: string
  /** Second accent: keys, highlights. */
  acc2: string
  ok: string
  warn: string
  err: string
  titleBg: string
  titleFg: string
  selBg: string
  selFg: string
  /** The selected row when its pane does not have focus. */
  selInactiveBg: string
  focusBorder: string
  border: string
  keyNum: string
  keyLabelBg: string
  keyLabelFg: string
  overlayBg: string
  statusBg: string
  statusFg: string
  zebraBg: string
  inputBg: string
  inputFg: string
  /** Marked (Space-selected) rows. */
  markFg: string
  /** Whether alternating rows are shaded unless the view settings say otherwise. */
  zebraByDefault: boolean
  /** The screen's background, painted behind everything; undefined keeps the terminal's own. */
  bg: string | undefined
}

export const THEMES: Record<string, ThemeTokens> = {
  'high-contrast': {
    name: 'high-contrast', label: 'High contrast (bright text, strong accents)',
    fg: '#ffffff', dim: '#c6cbd1', acc: '#5fd7ff', acc2: '#ffd75f', ok: '#5fff87', warn: '#ffd75f', err: '#ff6b6b',
    titleBg: '#005f87', titleFg: '#ffffff', selBg: '#ffd75f', selFg: '#000000', selInactiveBg: '#4e4e4e',
    focusBorder: '#ffd75f', border: '#a8b0b8', keyNum: '#ffffff', keyLabelBg: '#005f87', keyLabelFg: '#ffff87',
    overlayBg: '#121212', statusBg: '#262626', statusFg: '#eeeeee', zebraBg: '#1c1c1c', inputBg: '#3a3a3a', inputFg: '#ffffff',
    markFg: '#5fff87', zebraByDefault: false, bg: undefined,
  },
  classic: {
    name: 'classic', label: 'Classic (cyan title, yellow keys)',
    fg: '#d5dce5', dim: '#a0a8b0', acc: '#7cc2e8', acc2: '#ffd98a', ok: '#8bd49b', warn: '#f1c86e', err: '#ff9088',
    titleBg: '#1b6587', titleFg: '#ffffff', selBg: '#2d5f7c', selFg: '#ffffff', selInactiveBg: '#2a3540',
    focusBorder: '#7cc2e8', border: '#5a6a7a', keyNum: '#ffffff', keyLabelBg: '#1b6587', keyLabelFg: '#ffd98a',
    overlayBg: '#161d26', statusBg: '#10151b', statusFg: '#c0c8d0', zebraBg: '#18202a', inputBg: '#24313d', inputFg: '#ffffff',
    markFg: '#8bd49b', zebraByDefault: true, bg: undefined,
  },
  light: {
    name: 'light', label: 'Light (for light terminal backgrounds)',
    fg: '#1a1a1a', dim: '#4e4e4e', acc: '#005f87', acc2: '#875f00', ok: '#1e7b34', warn: '#875f00', err: '#b00020',
    titleBg: '#005f87', titleFg: '#ffffff', selBg: '#005f87', selFg: '#ffffff', selInactiveBg: '#c6c6c6',
    focusBorder: '#005f87', border: '#6c6c6c', keyNum: '#000000', keyLabelBg: '#005f87', keyLabelFg: '#ffffff',
    overlayBg: '#f4f4f4', statusBg: '#dadada', statusFg: '#1a1a1a', zebraBg: '#ececec', inputBg: '#e0e0e0', inputFg: '#000000',
    markFg: '#1e7b34', zebraByDefault: true, bg: undefined,
  },
  // the themes below paint their own background, whatever the terminal's colours are
  black: {
    name: 'black', label: 'Black (white on black, blue accents)',
    fg: '#e8e8e8', dim: '#b0b0b0', acc: '#4fc3ff', acc2: '#ffcc33', ok: '#4ee28a', warn: '#ffcc33', err: '#ff6b6b',
    titleBg: '#1f3a5f', titleFg: '#ffffff', selBg: '#4fc3ff', selFg: '#000000', selInactiveBg: '#3a3a3a',
    focusBorder: '#4fc3ff', border: '#7a7a7a', keyNum: '#ffffff', keyLabelBg: '#1f3a5f', keyLabelFg: '#ffcc33',
    overlayBg: '#0e0e0e', statusBg: '#1c1c1c', statusFg: '#e0e0e0', zebraBg: '#141414', inputBg: '#2a2a2a', inputFg: '#ffffff',
    markFg: '#4ee28a', zebraByDefault: false, bg: '#000000',
  },
  paper: {
    name: 'paper', label: 'Paper (black on white)',
    fg: '#1a1a1a', dim: '#505050', acc: '#0057a3', acc2: '#9a4700', ok: '#1a7f37', warn: '#8a5a00', err: '#c62828',
    titleBg: '#0057a3', titleFg: '#ffffff', selBg: '#0057a3', selFg: '#ffffff', selInactiveBg: '#d0d7de',
    focusBorder: '#0057a3', border: '#7d8590', keyNum: '#000000', keyLabelBg: '#0057a3', keyLabelFg: '#ffffff',
    overlayBg: '#f6f8fa', statusBg: '#e1e4e8', statusFg: '#1a1a1a', zebraBg: '#f2f4f6', inputBg: '#e8ecf0', inputFg: '#000000',
    markFg: '#1a7f37', zebraByDefault: true, bg: '#ffffff',
  },
  'vt-green': {
    name: 'vt-green', label: 'VT green (green phosphor on black)',
    fg: '#33ff66', dim: '#22c24d', acc: '#7dffa6', acc2: '#c8ffd9', ok: '#33ff66', warn: '#d4ff66', err: '#ff6655',
    titleBg: '#0f3d1c', titleFg: '#7dffa6', selBg: '#33ff66', selFg: '#000000', selInactiveBg: '#145c27',
    focusBorder: '#7dffa6', border: '#1f9a40', keyNum: '#c8ffd9', keyLabelBg: '#0f3d1c', keyLabelFg: '#7dffa6',
    overlayBg: '#030c05', statusBg: '#0a1f0f', statusFg: '#33ff66', zebraBg: '#06150a', inputBg: '#0f2d17', inputFg: '#c8ffd9',
    markFg: '#d4ff66', zebraByDefault: false, bg: '#000000',
  },
  'vt-amber': {
    name: 'vt-amber', label: 'VT amber (amber phosphor on black)',
    fg: '#ffb000', dim: '#cc8d00', acc: '#ffcc4d', acc2: '#ffe3a6', ok: '#ffd24d', warn: '#fff066', err: '#ff5f3d',
    titleBg: '#3d2a00', titleFg: '#ffcc4d', selBg: '#ffb000', selFg: '#000000', selInactiveBg: '#5c3f00',
    focusBorder: '#ffcc4d', border: '#a06e00', keyNum: '#ffe3a6', keyLabelBg: '#3d2a00', keyLabelFg: '#ffcc4d',
    overlayBg: '#0c0700', statusBg: '#1f1500', statusFg: '#ffb000', zebraBg: '#140d00', inputBg: '#2d1f00', inputFg: '#ffe3a6',
    markFg: '#fff066', zebraByDefault: false, bg: '#000000',
  },
  'vt-white': {
    name: 'vt-white', label: 'VT white (paper-white phosphor on black)',
    fg: '#d8e0e8', dim: '#a4acb4', acc: '#ffffff', acc2: '#ffffff', ok: '#d8ffe0', warn: '#fff4c0', err: '#ffb0a8',
    titleBg: '#d8e0e8', titleFg: '#000000', selBg: '#d8e0e8', selFg: '#000000', selInactiveBg: '#4a5058',
    focusBorder: '#ffffff', border: '#8a929a', keyNum: '#ffffff', keyLabelBg: '#3a4048', keyLabelFg: '#ffffff',
    overlayBg: '#0a0c0e', statusBg: '#1a1e22', statusFg: '#d8e0e8', zebraBg: '#101316', inputBg: '#2a2f34', inputFg: '#ffffff',
    markFg: '#ffffff', zebraByDefault: false, bg: '#000000',
  },
  'retro-blue': {
    name: 'retro-blue', label: 'Retro blue (white on navy, DOS-era)',
    fg: '#ffffff', dim: '#c8c8c8', acc: '#55ffff', acc2: '#ffff55', ok: '#55ff55', warn: '#ffff55', err: '#ff7777',
    titleBg: '#00a8a8', titleFg: '#000000', selBg: '#00a8a8', selFg: '#000000', selInactiveBg: '#3030b0',
    focusBorder: '#ffff55', border: '#a8a8a8', keyNum: '#ffffff', keyLabelBg: '#00a8a8', keyLabelFg: '#000000',
    overlayBg: '#0000a8', statusBg: '#00a8a8', statusFg: '#000000', zebraBg: '#00008f', inputBg: '#000050', inputFg: '#ffff55',
    markFg: '#55ff55', zebraByDefault: false, bg: '#000080',
  },
  'solarized-dark': {
    name: 'solarized-dark', label: 'Solarized dark (teal-black, soft contrast)',
    fg: '#c3cdcd', dim: '#93a1a1', acc: '#4ea6e6', acc2: '#d6a100', ok: '#a3b800', warn: '#d6a100', err: '#ff5c57',
    titleBg: '#1b6a9e', titleFg: '#ffffff', selBg: '#1b6a9e', selFg: '#ffffff', selInactiveBg: '#0b4655',
    focusBorder: '#2aa198', border: '#6b8288', keyNum: '#fdf6e3', keyLabelBg: '#073642', keyLabelFg: '#d6a100',
    overlayBg: '#073642', statusBg: '#073642', statusFg: '#c3cdcd', zebraBg: '#04313c', inputBg: '#0a4250', inputFg: '#fdf6e3',
    markFg: '#a3b800', zebraByDefault: false, bg: '#002b36',
  },
  'solarized-light': {
    name: 'solarized-light', label: 'Solarized light (dark text on cream)',
    fg: '#073642', dim: '#4e6168', acc: '#1a62a0', acc2: '#a8400f', ok: '#566300', warn: '#7d5a00', err: '#c0241f',
    titleBg: '#1a62a0', titleFg: '#fdf6e3', selBg: '#1a62a0', selFg: '#ffffff', selInactiveBg: '#e4dcc4',
    focusBorder: '#1a62a0', border: '#8a9a9a', keyNum: '#002b36', keyLabelBg: '#1a62a0', keyLabelFg: '#fdf6e3',
    overlayBg: '#eee8d5', statusBg: '#eee8d5', statusFg: '#073642', zebraBg: '#f5efdc', inputBg: '#e9e2cc', inputFg: '#002b36',
    markFg: '#566300', zebraByDefault: true, bg: '#fdf6e3',
  },
}

export const DEFAULT_THEME = 'high-contrast'

export interface Glyphs {
  ellipsis: string
  up: string
  down: string
  bar: string
  spark: string
  pointer: string
  closed: string
  open: string
  mark: string
  unmark: string
  check: string
  uncheck: string
  radioOn: string
  radioOff: string
  sep: string
  rule: string
  process: string
  report: string
  app: string
  link: string
  border?: BorderCharacters
}

const UNICODE: Glyphs = {
  ellipsis: '…', up: '▲', down: '▼', bar: '█', spark: '▁▂▃▄▅▆▇█', pointer: '▶', closed: '▸', open: '▾', mark: '●', unmark: ' ',
  check: '[x]', uncheck: '[ ]', radioOn: '(•)', radioOff: '( )', sep: '│', rule: '─', process: '▷', report: '≡', app: '◆', link: '↗',
}

const ASCII_BORDER: BorderCharacters = { topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+', horizontal: '-', vertical: '|', topT: '+', bottomT: '+', leftT: '+', rightT: '+', cross: '+' }

const ASCII: Glyphs = {
  ellipsis: '~', up: '^', down: 'v', bar: '#', spark: ' .:-=+*#', pointer: '>', closed: '+', open: '-', mark: '*', unmark: ' ',
  check: '[x]', uncheck: '[ ]', radioOn: '(*)', radioOff: '( )', sep: '|', rule: '-', process: '>', report: '=', app: '*', link: '->', border: ASCII_BORDER,
}

let currentTheme: ThemeTokens = THEMES[DEFAULT_THEME]!
let currentGlyphs: Glyphs = UNICODE

export function theme(): ThemeTokens {
  return currentTheme
}

export function glyphs(): Glyphs {
  return currentGlyphs
}

/** Switches the theme; unknown names fall back to the default. Returns the theme in effect. */
export function setTheme(name: string | undefined): ThemeTokens {
  currentTheme = (name && THEMES[name]) || THEMES[DEFAULT_THEME]!
  return currentTheme
}

export function setAscii(ascii: boolean): void {
  currentGlyphs = ascii ? ASCII : UNICODE
}

export function isAscii(): boolean {
  return currentGlyphs === ASCII
}

/** Box border props for the current glyph set. */
export function borderProps(focused: boolean): { border: true; borderColor: string; customBorderChars?: BorderCharacters } {
  return { border: true, borderColor: focused ? currentTheme.focusBorder : currentTheme.border, ...(currentGlyphs.border ? { customBorderChars: currentGlyphs.border } : {}) }
}
