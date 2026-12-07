/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Tabs: several navigation stacks, one in front. The store owns the stacks (store.ts); this file is
 * the behaviour on top of them: the keys, the `:tab` command, opening something in a new tab, and
 * the tab strip's layout (a pure function, so the drawing and the mouse hit test agree).
 *
 * Keys. Alt+1..9 is not available: the store already reads Alt/Esc+digit as F-keys for terminals
 * that take F1..F10 (a fallback people rely on). So the tab in front is changed with Ctrl+PageDown and
 * Ctrl+PageUp (next, previous) and Alt+Right and Alt+Left, which no screen uses; `:tab N` jumps to a
 * number and a click on the strip does too. Ctrl+T (new) and Ctrl+W (close) are handled after the
 * screen has had the key: a text field's Ctrl+W (delete word) and a form's Ctrl+T (bulk edit) win.
 */

import type { Key } from './keys'
import { HomeScreen } from './screens/home'
import { MAX_TABS, type AppStore, type Tab } from './store'
import type { RestoreTarget } from './types'
import { trunc } from './util/text'

/** What a restored tab that has not been opened yet is called in the strip (from its saved top target). */
function pendingTitle(store: AppStore, target: RestoreTarget | undefined): string {
  if (!target || target.kind === 'home') return 'Home'
  if (target.kind === 'app') return (store.meta?.apps as Record<string, { label?: string }> | undefined)?.[target.name]?.label ?? target.name
  if (target.kind === 'table') return store.meta?.tables?.[target.table]?.label ?? target.table
  return target.label ?? target.pk
}

/** The strip label of a tab: its top screen's title. */
export function tabTitle(store: AppStore, tab: Tab): string {
  if (tab.pending) return pendingTitle(store, tab.pending[tab.pending.length - 1])
  const top = tab.routes[tab.routes.length - 1]
  return top?.title() || 'Home'
}

export interface StripSpan {
  /** 0-based tab index. */
  index: number
  from: number
  to: number
}

export interface StripLayout {
  text: string
  spans: StripSpan[]
}

/**
 * Lays out `1 Home │ 2 SO-1001 │ 3 Person` in `width` cells. Labels shrink together (down to 4
 * cells) until it fits; when even that is too wide the active tab is kept and the line is clipped.
 */
export function layoutStrip(labels: string[], width: number, separator = '│'): StripLayout {
  const build = (max: number) => {
    let text = ' '
    const spans: StripSpan[] = []
    labels.forEach((label, index) => {
      if (index > 0) text += ` ${separator} `
      const from = text.length
      text += `${index + 1} ${trunc(label, max)}`
      spans.push({ index, from, to: text.length })
    })
    return { text: `${text} `, spans }
  }
  let layout = build(26)
  for (let max = 25; layout.text.length > width && max >= 4; max--) layout = build(max)
  if (layout.text.length > width) layout = { text: trunc(layout.text, width), spans: layout.spans.filter((s) => s.from < width).map((s) => ({ ...s, to: Math.min(s.to, width) })) }
  return layout
}

/** The tab under column x of the strip, or undefined. */
export function tabAt(layout: StripLayout, x: number): number | undefined {
  return layout.spans.find((s) => x >= s.from && x < s.to)?.index
}

/** A tab on Home in front of the others; at most nine. */
export function newTab(store: AppStore): void {
  if (store.tabs.length >= MAX_TABS) return store.flash(`at most ${MAX_TABS} tabs; close one first (Ctrl+W)`, 'error')
  store.addTab([new HomeScreen(store)])
  store.flash(`tab ${store.tabs.length}`)
}

/** Whether a tab has a form with unsaved changes or a running process. */
function unsettled(tab: Tab): string | undefined {
  if (tab.routes.some((s) => s.dirty?.())) return 'A form in this tab has unsaved changes that will be lost.'
  if (tab.routes.some((s) => s.busy?.())) return 'A process in this tab is still running; it continues on the server.'
  return undefined
}

/** Closes a tab (the one in front by default), asking first when a screen in it has unsaved work. The last tab stays. */
export function closeTab(store: AppStore, index = store.activeTab): void {
  const tab = store.tabs[index]
  if (!tab) return store.flash(`no tab ${index + 1}`, 'error')
  if (store.tabs.length <= 1) return store.flash('this is the only tab (F10 quits)')
  const close = () => {
    const at = store.tabs.indexOf(tab)
    if (at >= 0) store.removeTab(at)
  }
  const warn = unsettled(tab)
  if (warn) store.confirm(`${warn} Close the tab anyway?`, close)
  else close()
}

/** Next or previous tab, wrapping. */
export function stepTab(store: AppStore, by: number): void {
  const n = store.tabs.length
  if (n > 1) store.selectTab((store.activeTab + by + n) % n)
}

/** Brings tab number n (1-based) to the front. */
export function gotoTab(store: AppStore, n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > store.tabs.length) return store.flash(`no tab ${n}: there ${store.tabs.length === 1 ? 'is 1 tab' : `are ${store.tabs.length} tabs`}`, 'error')
  store.selectTab(n - 1)
}

/**
 * Runs `open` (a navigation helper from nav.ts) in a new tab that starts on Home, so Esc from the
 * opened screen lands there. When nothing opened (unknown table, no permission: the helper said why)
 * the tab is dropped again and the tab it came from stays in front.
 */
export function openInNewTab(store: AppStore, open: () => void): void {
  if (store.tabs.length >= MAX_TABS) return store.flash(`at most ${MAX_TABS} tabs; close one first (Ctrl+W)`, 'error')
  const from = store.activeTab
  store.addTab([new HomeScreen(store)])
  open()
  if (store.routes.length > 1) return
  store.removeTab(store.activeTab)
  store.selectTab(from)
}

/** `:tab new|close [N]|N|next|prev|list`. */
export function tabCommand(store: AppStore, rest: string[], fail: (text: string) => void): void {
  const [what, arg] = rest
  switch (what) {
    case undefined: case 'list': {
      const lines = store.tabs.map((t, i) => `${i === store.activeTab ? '>' : ' '} ${i + 1}  ${tabTitle(store, t)}${t.routes.length > 1 ? `  (${t.routes.length} screens)` : ''}`)
      return store.message(`${lines.join('\n')}\n\nCtrl+T new · Ctrl+W close · Ctrl+PgUp/PgDn or Alt+←/→ switch · :tab N`, 'info', 'Tabs')
    }
    case 'new': return newTab(store)
    case 'close': {
      if (arg === undefined) return closeTab(store)
      const n = Number(arg)
      return Number.isInteger(n) ? closeTab(store, n - 1) : fail('tab close [N]')
    }
    case 'next': return stepTab(store, 1)
    case 'prev': case 'previous': return stepTab(store, -1)
    default: {
      const n = Number(what)
      return Number.isInteger(n) ? gotoTab(store, n) : fail('tab new | close [N] | N | next | prev | list')
    }
  }
}

/** The tab keys (see the file comment); wired as store.tabKeys. */
export function tabKey(store: AppStore, key: Key, phase: 'before' | 'after'): boolean {
  if (phase === 'before') {
    if (store.tabs.length < 2) return false
    if (key.ctrl && key.name === 'pagedown') return stepTab(store, 1), true
    if (key.ctrl && key.name === 'pageup') return stepTab(store, -1), true
    if (key.meta && !key.ctrl && key.name === 'right') return stepTab(store, 1), true
    if (key.meta && !key.ctrl && key.name === 'left') return stepTab(store, -1), true
    return false
  }
  if (!key.ctrl || key.meta) return false
  if (key.name === 't') return newTab(store), true
  if (key.name === 'w') return closeTab(store), true
  return false
}

/** Installs the tab keys on the store. */
export function installTabs(store: AppStore): void {
  store.tabKeys = (key, phase) => tabKey(store, key, phase)
}
