/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Dedicated split-pane Settings dialog: 5 categories, keyboard/mouse nav, inline toggles & cyclers, `/` search, `:settings`, and narrow 80×24 tab bar. */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { KeyCodes } from '@opentui/core/testing'
import { ACTIONS } from '../src/keys/actions'
import { SETTINGS_CATEGORIES, SettingsOverlay, formatIndicator, resolveSettingsCategory } from '../src/overlays/settings'
import { isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined

beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

function find(frame: string, needle: string): { x: number; y: number } {
  const lines = frame.split('\n')
  for (let y = 0; y < lines.length; y++) {
    const x = lines[y]!.indexOf(needle)
    if (x >= 0) return { x, y }
  }
  throw new Error(`"${needle}" not found in frame:\n${frame}`)
}

test('resolveSettingsCategory and formatIndicator handle aliases, numbers, Unicode and ASCII', () => {
  expect(SETTINGS_CATEGORIES.map((c) => c.id)).toEqual(['appearance', 'input', 'notifications', 'saver', 'startup'])
  expect(resolveSettingsCategory('appearance')).toBe('appearance')
  expect(resolveSettingsCategory('display')).toBe('appearance')
  expect(resolveSettingsCategory('keyboard')).toBe('input')
  expect(resolveSettingsCategory('live')).toBe('notifications')
  expect(resolveSettingsCategory('lock')).toBe('saver')
  expect(resolveSettingsCategory('files')).toBe('startup')
  expect(resolveSettingsCategory('4')).toBe('saver')
  expect(resolveSettingsCategory('noti')).toBe('notifications')
  expect(resolveSettingsCategory('does-not-exist')).toBeUndefined()

  const noop = () => undefined
  expect(formatIndicator({ id: 'a', category: 'appearance', label: 'A', kind: 'toggle', checked: true, description: '', activate: noop }, false)).toEqual({ text: '[● on]', tone: 'ok' })
  expect(formatIndicator({ id: 'a', category: 'appearance', label: 'A', kind: 'toggle', checked: false, description: '', activate: noop }, false)).toEqual({ text: '[○ off]', tone: 'dim' })
  expect(formatIndicator({ id: 'a', category: 'appearance', label: 'A', kind: 'toggle', checked: true, description: '', activate: noop }, true)).toEqual({ text: '[* on]', tone: 'ok' })
  expect(formatIndicator({ id: 'a', category: 'appearance', label: 'A', kind: 'toggle', checked: false, description: '', activate: noop }, true)).toEqual({ text: '[  off]', tone: 'dim' })
  expect(formatIndicator({ id: 'b', category: 'appearance', label: 'B', kind: 'cycle', value: 'auto', description: '', activate: noop }, false)).toEqual({ text: '‹ auto ›', tone: 'acc2' })
  expect(formatIndicator({ id: 'b', category: 'appearance', label: 'B', kind: 'cycle', value: 'auto', description: '', activate: noop }, true)).toEqual({ text: '< auto >', tone: 'acc2' })
  expect(formatIndicator({ id: 'c', category: 'appearance', label: 'C', kind: 'action', value: 'paper', description: '', activate: noop }, false)).toEqual({ text: 'paper ▸', tone: 'acc2' })
  expect(formatIndicator({ id: 'c', category: 'appearance', label: 'C', kind: 'action', value: 'paper', description: '', activate: noop }, true)).toEqual({ text: 'paper >', tone: 'acc2' })
})

test('wide split-pane SettingsOverlay: F9 handoff, rail live-preview, 1-5 jump, inline toggles/cyclers, detail strip, single Esc close', async () => {
  h = await startTui(110, 32)
  // F9 › Settings closes F9 and opens SettingsOverlay directly
  await press(h, () => h!.setup.mockInput.pressKey(KeyCodes.F9))
  await press(h, () => h!.setup.mockInput.typeText('s'))
  let f = await press(h, () => h!.setup.mockInput.pressEnter())
  expect(h.store.overlays.length).toBe(1)
  const dlg = h.store.overlays[0] as SettingsOverlay
  expect(dlg).toBeInstanceOf(SettingsOverlay)
  expect(dlg.focus).toBe('rail')

  // All 5 categories visible untruncated in the left rail
  for (const cat of SETTINGS_CATEGORIES) expect(f).toContain(cat.label)
  // Right pane live-previews Appearance immediately
  expect(f).toContain('Theme')
  expect(f).toContain('F-key bar')
  expect(f).toContain('Linear layout')
  expect(f).toContain('saved per profile or globally')

  // ↓ on rail live-previews Input & navigation
  f = await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(dlg.category.id).toBe('input')
  expect(f).toContain('Single-key shortcuts')
  expect(f).toContain('Mouse')

  // → enters the right settings list; ← returns to rail
  f = await press(h, () => h!.setup.mockInput.pressArrow('right'))
  expect(dlg.focus).toBe('list')
  f = await press(h, () => h!.setup.mockInput.pressArrow('left'))
  expect(dlg.focus).toBe('rail')

  // 1 jumps back to Appearance, Tab enters list, cycle F-key bar inline with Space (no modal!)
  await press(h, () => h!.setup.mockInput.typeText('1'))
  expect(dlg.category.id).toBe('appearance')
  await press(h, () => h!.setup.mockInput.pressTab())
  expect(dlg.focus).toBe('list')
  // Move down to F-key bar (index 2: Theme=0, View settings=1, F-key bar=2)
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  f = await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(dlg.selectedItem()?.id).toBe('appearance:fkeys')
  expect(f).toContain(':fkeys one|two|auto')
  expect(f).toContain('saved globally')
  const beforeFkey = h.store.settings.fkeyBar ?? 'auto'
  f = await press(h, () => h!.setup.mockInput.pressKey(' '))
  expect(h.store.overlays.length).toBe(1) // no modal popped!
  expect(h.store.settings.fkeyBar).not.toBe(beforeFkey)
  expect(f).toContain(`‹ ${h.store.settings.fkeyBar} ›`)

  // Move down to Linear layout (index 3) and toggle inline with Enter; verify session-only scope
  f = await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(dlg.selectedItem()?.id).toBe('appearance:linear')
  expect(f).toContain('this session only')
  const beforeLinear = h.store.settings.linear
  f = await press(h, () => h!.setup.mockInput.pressEnter())
  expect(h.store.settings.linear).toBe(!beforeLinear)
  expect(f).toContain(h.store.settings.linear ? '[● on]' : '[○ off]')

  // Move down to ASCII glyphs (index 4), turn it on, verify indicators switch to ASCII
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(dlg.selectedItem()?.id).toBe('appearance:ascii')
  f = await press(h, () => h!.setup.mockInput.pressKey(' '))
  expect(h.store.settings.ascii).toBe(true)
  expect(f).toContain('[* on]')
  // Restore ASCII off
  await press(h, () => h!.setup.mockInput.pressKey(' '))
  expect(h.store.settings.ascii).toBe(false)

  // Jump to Notifications & live via `3` and cycle Notifications inline
  await press(h, () => h!.setup.mockInput.typeText('3'))
  expect(dlg.category.id).toBe('notifications')
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(dlg.selectedItem()?.id).toBe('notifications:mode')
  const beforeNotify = h.store.settings.notifications ?? 'desktop'
  await press(h, () => h!.setup.mockInput.pressKey(' '))
  expect(h.store.overlays.length).toBe(1)
  expect(h.store.settings.notifications).not.toBe(beforeNotify)

  // Single Esc closes SettingsOverlay straight back to the screen
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(h.store.overlays.length).toBe(0)
})

test('cross-category / search, Esc clears search first, F9 search still finds Settings entries', async () => {
  h = await startTui(110, 32)
  h.store.commands().settings()
  const dlg = h.store.overlays[0] as SettingsOverlay
  // Press / to search across all 5 categories
  await press(h, () => h!.setup.mockInput.typeText('/'))
  expect(dlg.focus).toBe('search')
  let f = await press(h, () => h!.setup.mockInput.typeText('mouse'))
  expect(dlg.searching).toBe(true)
  expect(f).toContain('Mouse')
  expect(f).toContain('[Input]')
  // Enter toggles the matching setting directly
  const beforeMouse = h.store.settings.mouse
  await press(h, () => h!.setup.mockInput.pressEnter())
  expect(h.store.settings.mouse).toBe(!beforeMouse)
  // Restore original mouse state so later tests keep mouse enabled
  await press(h, () => h!.setup.mockInput.pressEnter())
  expect(h.store.settings.mouse).toBe(beforeMouse)
  // First Esc clears search without closing the dialog
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(dlg.searching).toBe(false)
  expect(h.store.overlays.length).toBe(1)
  // Second Esc closes the dialog
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(h.store.overlays.length).toBe(0)

  // F9 global search still finds Settings entries
  await press(h, () => h!.setup.mockInput.pressKey(KeyCodes.F9))
  f = await press(h, () => h!.setup.mockInput.typeText('mouse'))
  expect(f).toContain('Mouse: ')
})

test(':settings [category], last-category memory, and named settings action', async () => {
  h = await startTui(110, 32)
  // `:settings saver` jumps straight to Security & screen saver with focus in the settings list
  await h.store.commands().run('settings saver')
  let dlg = h.store.overlays.at(-1) as SettingsOverlay
  expect(dlg).toBeInstanceOf(SettingsOverlay)
  expect(dlg.category.id).toBe('saver')
  expect(dlg.focus).toBe('list')
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(h.store.overlays.length).toBe(0)

  // Reopening via plain `:settings` remembers the last category (`saver`)
  await h.store.commands().run('settings')
  dlg = h.store.overlays.at(-1) as SettingsOverlay
  expect(dlg.category.id).toBe('saver')
  expect(dlg.focus).toBe('rail')
  await press(h, () => h!.setup.mockInput.pressEscape())

  // Unknown category flashes an error without opening
  await h.store.commands().run('settings nonexistent')
  expect(h.store.overlays.length).toBe(0)
  expect(h.store.flashText?.kind).toBe('error')

  // Named action `settings` (for keys.json) works cleanly
  expect(ACTIONS.settings.unavailable()).toBeUndefined()
  ACTIONS.settings.run(h.store)
  expect(h.store.overlays.at(-1)).toBeInstanceOf(SettingsOverlay)
})

test('narrow terminal (80×24): switches to top category tabs and fits without overflow', async () => {
  h = await startTui(110, 32)
  h.setup.resize(80, 24)
  h.store.commands().settings()
  let f = await waitFor(h, (x) => x.includes('1 Appear') && x.includes('5 Files'))
  const dlg = h.store.overlays[0] as SettingsOverlay
  for (const l of f.split('\n')) expect(l.length).toBeLessThanOrEqual(80)
  expect(f).toContain('Theme')

  // `2` jumps to Input & navigation on narrow screens and keeps list usable
  f = await press(h, () => h!.setup.mockInput.typeText('2'))
  expect(dlg.category.id).toBe('input')
  expect(dlg.focus).toBe('list')
  expect(f).toContain('Single-key shortcuts')
  for (const l of f.split('\n')) expect(l.length).toBeLessThanOrEqual(80)
})

test('mouse in SettingsOverlay: click switches category, click selects row, double-click toggles inline, wheel scrolls', async () => {
  h = await startTui(110, 32)
  if (!h.store.settings.mouse) await h.store.commands().run('mouse on')
  h.store.commands().settings('appearance')
  const dlg = h.store.overlays[0] as SettingsOverlay
  let f = await waitFor(h, (x) => x.includes('Input & navigation') && x.includes('Linear layout'))
  const mouse = () => h!.setup.mockMouse

  // Click a category in the left rail to switch immediately
  let at = find(f, 'Input & navigation')
  await press(h, () => mouse().click(at.x, at.y))
  expect(dlg.category.id).toBe('input')
  f = await waitFor(h, (x) => x.includes('Single-key shortcuts') && x.includes('Mouse'))

  // Click Mouse row selects it and focuses list; double-click toggles it inline
  at = find(f, 'Mouse')
  await press(h, () => mouse().click(at.x, at.y))
  expect(dlg.focus).toBe('list')
  expect(dlg.selectedItem()?.id).toBe('input:mouse')
  const beforeMouse = h.store.settings.mouse
  await press(h, () => mouse().doubleClick(at.x, at.y))
  expect(h.store.settings.mouse).toBe(!beforeMouse)
  // Restore mouse on so wheel works
  if (!h.store.settings.mouse) await h.store.commands().run('mouse on')

  // Switch to Appearance (9 items) and test mouse wheel scrolling on the right pane
  await press(h, () => h!.setup.mockInput.typeText('1'))
  f = await waitFor(h, (x) => x.includes('F-key bar'))
  const beforeIdx = dlg.listIndex
  const rowPos = find(f, 'F-key bar')
  await press(h, () => mouse().scroll(rowPos.x, rowPos.y, 'down'))
  expect(dlg.listIndex).toBeGreaterThan(beforeIdx)
})
