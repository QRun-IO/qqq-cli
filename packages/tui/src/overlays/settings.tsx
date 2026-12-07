/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The Settings dialog (`F9 › Settings`, `:settings [category]`, palette, `settings` action):
 * a split-pane dialog (left category rail + right settings list on wide terminals ≥ 88 cols;
 * compact horizontal top category tabs on narrow terminals including 80×24) with `/` cross-category
 * search, inline boolean toggles and small-enum cycling, modal pickers for structured choices, and
 * a 2-line detail strip showing description, `:command`, and persistence scope.
 */

import { updateCheckEnabled } from '@qrun-io/qqq-cli/program'
import { hasPin, readFilePreferences, readIdleMinutes, startDirForSave, startDirForUpload, writeFilePreferences } from '@qrun-io/qqq-core'
import { readSplash, setSplashSetting } from '../boot-plan'
import type { Key } from '../keys'
import { charOf } from '../keys'
import { FKEY_BAR_MODES, describeFKeyBar, setFKeyBar, type FKeyBarMode } from '../keys/shift-bank'
import { LineEditor } from '../line-editor'
import { setLiveSetting } from '../live'
import { DEFAULT_LOAD_SETTINGS, LOAD_MODES, describeLoadMode, formatMs, parseSlowMs, type LoadMode, type LoadSettings } from '../loading'
import { pickRow } from '../mouse/keys'
import { Zone } from '../mouse/zone'
import { NOTIFY_MODES, describeNotifyMode, setNotifyMode, type NotifyMode } from '../notify'
import { readerMode } from '../reader'
import { readRestoreSetting, setRestoreSetting } from '../session'
import type { AppStore } from '../store'
import { glyphs, theme } from '../theme'
import type { Overlay } from '../types'
import { setUpdateCheckSetting } from '../updates'
import { fitKeyLine, pad, padLeft, trunc, type KeyToken } from '../util/text'
import { IMAGE_SETTINGS, type ImageSetting } from '../viewer/images'
import { describeImages, readImageSetting, setImageSetting } from '../viewer/settings'
import { setMouseSetting } from '../mouse/settings'
import { ChoiceOverlay, EditorLine, PromptOverlay, overlayId } from './basic'
import { chooseFolder } from './files-helpers'
import { Frame, Line } from './frame'
import { DIM_CHOICES, REFRESH_CHOICES, SAVER_STYLES, STYLE_LABELS, readSaverSettings, writeSaverSettings, type SaverStyleSetting } from '../saver/settings'
import { saverCommand } from './saver'

export type SettingsCategoryId = 'appearance' | 'input' | 'notifications' | 'saver' | 'startup'

export interface SettingsCategory {
  id: SettingsCategoryId
  num: number
  label: string
  short: string
  aliases: string[]
}

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = [
  { id: 'appearance', num: 1, label: 'Appearance', short: 'Appear', aliases: ['appearance', 'display', 'layout', 'theme', 'loading', 'images', 'fkeys'] },
  { id: 'input', num: 2, label: 'Input & navigation', short: 'Input', aliases: ['input', 'keyboard', 'navigation', 'mouse', 'keys', 'shortcuts', 'reader'] },
  { id: 'notifications', num: 3, label: 'Notifications & live', short: 'Live', aliases: ['notifications', 'notify', 'live', 'realtime'] },
  { id: 'saver', num: 4, label: 'Security & screen saver', short: 'Saver', aliases: ['saver', 'security', 'lock', 'pin', 'idle', 'screensaver'] },
  { id: 'startup', num: 5, label: 'Startup, files & server', short: 'Files', aliases: ['startup', 'files', 'server', 'clipboard', 'downloads', 'uploads', 'prefs', 'preferences', 'session', 'updates'] },
]

/** Minimum terminal width for the side-by-side split pane; narrower terminals use top tabs. */
export const SETTINGS_WIDE_MIN = 88

export type SettingKind = 'toggle' | 'cycle' | 'action'
export type SettingScope = 'saved globally' | 'per profile' | 'saved per profile or globally' | 'this session only' | 'on server'

export interface SettingItem {
  id: string
  category: SettingsCategoryId
  label: string
  kind: SettingKind
  value?: string
  checked?: boolean
  key?: string
  description: string
  command?: string
  scope?: SettingScope
  disabled?: string
  activate(): void
}

/** Command callbacks the Settings dialog delegates to so commands.ts stays the single source of truth. */
export interface SettingsActions {
  themePicker(): void
  viewSettings(): void
  setLoading(next: LoadSettings): void
  setShortcuts(on: boolean): void
  setReader(on: boolean): void
  setCopyCli(on: boolean): void
  lock(): void
  setPin(): void
  removePin(): void
  prefs(): void
  run(line: string): Promise<void>
}

/** Resolves a `:settings <category>` argument (name, alias, prefix, or 1–5) to a category id. */
export function resolveSettingsCategory(raw?: string): SettingsCategoryId | undefined {
  const q = raw?.trim().toLowerCase()
  if (!q) return undefined
  const num = Number(q)
  if (Number.isInteger(num) && num >= 1 && num <= SETTINGS_CATEGORIES.length) return SETTINGS_CATEGORIES[num - 1]!.id
  const exact = SETTINGS_CATEGORIES.find((c) => c.id === q || c.label.toLowerCase() === q || c.aliases.includes(q))
  if (exact) return exact.id
  const prefix = SETTINGS_CATEGORIES.find((c) => c.id.startsWith(q) || c.label.toLowerCase().startsWith(q) || c.aliases.some((a) => a.startsWith(q)))
  if (prefix) return prefix.id
  return SETTINGS_CATEGORIES.find((c) => c.label.toLowerCase().includes(q) || c.aliases.some((a) => a.includes(q)))?.id
}

function nextIn<T>(values: readonly T[], current: T): T {
  const idx = values.indexOf(current)
  return values[(idx + 1) % values.length]!
}

/** Formats the right-aligned value/control indicator for a setting item (Unicode or ASCII). */
export function formatIndicator(item: SettingItem, ascii: boolean): { text: string; tone: 'ok' | 'dim' | 'acc2' | 'acc' } {
  const arrow = ascii ? '>' : '▸'
  if (item.disabled) {
    return { text: item.value ? `${item.value}` : '(n/a)', tone: 'dim' }
  }
  if (item.kind === 'toggle') {
    if (item.checked) return { text: ascii ? '[* on]' : '[● on]', tone: 'ok' }
    return { text: ascii ? '[  off]' : '[○ off]', tone: 'dim' }
  }
  if (item.kind === 'cycle') {
    const v = item.value ?? ''
    return { text: ascii ? `< ${v} >` : `‹ ${v} ›`, tone: 'acc2' }
  }
  const keyPrefix = item.key ? `${item.key} ` : ''
  if (item.value) return { text: `${keyPrefix}${item.value} ${arrow}`, tone: 'acc2' }
  return { text: `${keyPrefix}${arrow}`, tone: 'acc' }
}

/** Builds the live list of all settings across the 5 categories. */
export function buildSettingsItems(store: AppStore, actions: SettingsActions, closeSelf: () => void): SettingItem[] {
  const s = store
  const items: SettingItem[] = []

  // 1. Appearance
  items.push({
    id: 'appearance:theme',
    category: 'appearance',
    label: 'Theme',
    kind: 'action',
    value: s.settings.theme,
    command: 'theme <name>',
    scope: 'saved per profile or globally',
    description: 'Color theme for the TUI (high-contrast, dark, light, paper, classic, solarized).',
    activate: () => actions.themePicker(),
  })
  const hasView = Boolean(s.screen?.viewSettings)
  items.push({
    id: 'appearance:view',
    category: 'appearance',
    label: 'View settings for this screen',
    kind: 'action',
    key: 'v',
    command: 'view',
    scope: 'per profile',
    disabled: hasView ? undefined : 'this screen has no view settings',
    description: 'Columns, density, sorting, and layout options for the active screen.',
    activate: () => actions.viewSettings(),
  })
  const fkeyMode: FKeyBarMode = s.settings.fkeyBar ?? 'auto'
  items.push({
    id: 'appearance:fkeys',
    category: 'appearance',
    label: 'F-key bar',
    kind: 'cycle',
    value: fkeyMode,
    command: 'fkeys one|two|auto',
    scope: 'saved globally',
    description: `Function-key bar layout: ${describeFKeyBar(fkeyMode)}.`,
    activate: () => setFKeyBar(s, nextIn(FKEY_BAR_MODES, fkeyMode)),
  })
  items.push({
    id: 'appearance:linear',
    category: 'appearance',
    label: 'Linear layout',
    kind: 'toggle',
    checked: s.settings.linear,
    command: `linear ${s.settings.linear ? 'off' : 'on'}`,
    scope: 'this session only',
    description: 'Show one region at a time with no sidebar (helpful on narrow terminals).',
    activate: () => {
      s.settings.linear = !s.settings.linear
      s.flash(`linear layout ${s.settings.linear ? 'on' : 'off'}`)
      s.bump()
    },
  })
  items.push({
    id: 'appearance:ascii',
    category: 'appearance',
    label: 'ASCII glyphs',
    kind: 'toggle',
    checked: s.settings.ascii,
    command: `ascii ${s.settings.ascii ? 'off' : 'on'}`,
    scope: 'this session only',
    description: 'Use plain ASCII borders and symbols instead of Unicode box-drawing glyphs.',
    activate: () => {
      s.setAscii(!s.settings.ascii)
      s.flash(`ASCII glyphs ${s.settings.ascii ? 'on' : 'off'}`)
    },
  })
  const images = readImageSetting()
  items.push({
    id: 'appearance:images',
    category: 'appearance',
    label: 'Image display',
    kind: 'cycle',
    value: images,
    command: 'images auto|kitty|iterm|off',
    scope: 'saved globally',
    description: describeImages(images),
    activate: () => setImageSetting(s, nextIn(IMAGE_SETTINGS, images)),
  })
  const loading = s.settings.loading ?? DEFAULT_LOAD_SETTINGS
  items.push({
    id: 'appearance:loading-style',
    category: 'appearance',
    label: 'Loading progress style',
    kind: 'cycle',
    value: loading.mode === 'modal' ? 'dialog' : loading.mode,
    command: 'loading dialog|bar|off',
    scope: 'saved globally',
    description: `While a screen loads its parts: ${describeLoadMode(loading.mode)}.`,
    activate: () => actions.setLoading({ ...loading, mode: nextIn(LOAD_MODES, loading.mode) as LoadMode }),
  })
  items.push({
    id: 'appearance:loading-when',
    category: 'appearance',
    label: 'Show loading progress',
    kind: 'cycle',
    value: loading.onlyWhenSlow ? 'when slow' : 'always',
    command: 'loading always|slow',
    scope: 'saved globally',
    disabled: loading.mode === 'off' ? 'loading progress is off' : undefined,
    description: loading.onlyWhenSlow
      ? `Only shown when a page load exceeds ${formatMs(loading.slowMs)}.`
      : 'Shown from the first request while a screen loads.',
    activate: () => actions.setLoading({ ...loading, onlyWhenSlow: !loading.onlyWhenSlow }),
  })
  items.push({
    id: 'appearance:loading-slow',
    category: 'appearance',
    label: 'Slow page threshold',
    kind: 'action',
    value: `over ${formatMs(loading.slowMs)}`,
    command: 'loading slow <ms>',
    scope: 'saved globally',
    disabled: loading.mode === 'off' ? 'loading progress is off' : !loading.onlyWhenSlow ? 'only applies when Show loading progress is "when slow"' : undefined,
    description: 'How long to wait before showing loading progress in "when slow" mode.',
    activate: () => s.open(new PromptOverlay(s, 'A page is slow after', 'milliseconds (750) or seconds (1.5s)', (v) => {
      const ms = parseSlowMs(v)
      if (ms === undefined) return s.flash('a number of milliseconds (750) or seconds (1.5s)', 'error')
      actions.setLoading({ ...loading, onlyWhenSlow: true, slowMs: ms })
    }, String(loading.slowMs))),
  })

  // 2. Input & navigation
  items.push({
    id: 'input:shortcuts',
    category: 'input',
    label: 'Single-key shortcuts',
    kind: 'toggle',
    checked: s.settings.singleKeys,
    command: `shortcuts ${s.settings.singleKeys ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Allow single-letter shortcuts (e, n, d, v, j/k) without modifier keys.',
    activate: () => actions.setShortcuts(!s.settings.singleKeys),
  })
  items.push({
    id: 'input:mouse',
    category: 'input',
    label: 'Mouse',
    kind: 'toggle',
    checked: s.settings.mouse,
    command: `mouse ${s.settings.mouse ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: s.settings.mouse
      ? 'Clicks and scroll wheel active (turn off to restore plain terminal text selection).'
      : 'Plain terminal text selection active (turn on for clicks and scroll wheel).',
    activate: () => setMouseSetting(s, !s.settings.mouse),
  })
  items.push({
    id: 'input:keys',
    category: 'input',
    label: 'Key bindings (keys.json)',
    kind: 'action',
    value: `${s.userKeys.bindings.length} bound`,
    command: 'keys',
    scope: 'saved globally',
    description: 'Inspect custom key bindings (:keys reload to apply edits, :keys edit to open).',
    activate: () => void actions.run('keys'),
  })
  const sr = readerMode()
  items.push({
    id: 'input:reader',
    category: 'input',
    label: 'Screen reader mode',
    kind: 'toggle',
    checked: sr,
    command: `reader ${sr ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Linear layout, ASCII glyphs, no animation, and real cursor on the focused row.',
    activate: () => actions.setReader(!sr),
  })

  // 3. Notifications & live
  const live = Boolean(s.settings.liveUpdates)
  items.push({
    id: 'notifications:live',
    category: 'notifications',
    label: 'Live updates',
    kind: 'toggle',
    checked: live,
    command: `live ${live ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Open grids and records automatically refresh when remote changes arrive.',
    activate: () => setLiveSetting(s, !live),
  })
  const notifyMode: NotifyMode = s.settings.notifications ?? 'desktop'
  items.push({
    id: 'notifications:mode',
    category: 'notifications',
    label: 'Notifications',
    kind: 'cycle',
    value: notifyMode,
    command: 'notify desktop|bell|off',
    scope: 'saved globally',
    description: describeNotifyMode(notifyMode),
    activate: () => setNotifyMode(s, nextIn(NOTIFY_MODES, notifyMode)),
  })

  // 4. Security & screen saver
  items.push({
    id: 'saver:lock',
    category: 'saver',
    label: 'Lock screen now',
    kind: 'action',
    command: 'lock',
    description: 'Immediately engage the screen saver / lock screen.',
    activate: () => {
      closeSelf()
      actions.lock()
    },
  })
  let idle = 0
  try { idle = readIdleMinutes() } catch { idle = 0 }
  items.push({
    id: 'saver:idle',
    category: 'saver',
    label: 'Idle timeout',
    kind: 'action',
    value: idle ? `${idle} min` : 'off',
    command: 'idle <minutes>',
    scope: 'saved globally',
    description: 'Minutes of inactivity before the screen saver engages (0 turns it off).',
    activate: () => s.open(new PromptOverlay(s, 'Screen saver after idle minutes', '0 turns it off.', (v) => void actions.run(`idle ${v}`), String(idle))),
  })
  const pinSet = hasPin()
  items.push({
    id: 'saver:pin',
    category: 'saver',
    label: pinSet ? 'Change lock PIN' : 'Set lock PIN',
    kind: 'action',
    value: pinSet ? 'set' : 'none',
    command: 'pin',
    scope: 'saved globally',
    description: pinSet ? 'Update the PIN required to unlock the screen saver.' : 'Require a PIN to wake the screen saver.',
    activate: () => actions.setPin(),
  })
  if (pinSet) {
    items.push({
      id: 'saver:pin-remove',
      category: 'saver',
      label: 'Remove lock PIN',
      kind: 'action',
      command: 'pin remove',
      scope: 'saved globally',
      description: 'Remove the lock PIN so any key or click wakes the screen saver.',
      activate: () => actions.removePin(),
    })
  }
  const profile = s.status.profile || s.target?.name
  const saver = readSaverSettings(profile)
  const saverStyles: SaverStyleSetting[] = ['auto', ...SAVER_STYLES]
  items.push({
    id: 'saver:style',
    category: 'saver',
    label: 'Screen saver style',
    kind: 'action',
    value: saver.style,
    command: 'saver style <style>',
    scope: 'saved globally',
    description: `Current style: ${STYLE_LABELS[saver.style]}. Use :saver <style> to preview any style.`,
    activate: () => s.open(new ChoiceOverlay<SaverStyleSetting>(s, 'Screen saver style', saverStyles.map((v) => ({ label: STYLE_LABELS[v], value: v })), (v) => {
      writeSaverSettings({ style: v })
      s.flash(`screen saver style ${v} (saved)`)
    }, 'Enter chooses · :saver <style> previews', Math.max(0, saverStyles.indexOf(saver.style)))),
  })
  items.push({
    id: 'saver:refresh',
    category: 'saver',
    label: 'Screen saver refresh',
    kind: 'cycle',
    value: `${saver.refreshSeconds} s`,
    command: 'saver refresh <seconds>',
    scope: 'saved globally',
    description: 'How often the screen saver refreshes live tile counts.',
    activate: () => {
      const next = nextIn(REFRESH_CHOICES, saver.refreshSeconds)
      writeSaverSettings({ refreshSeconds: next })
      s.flash(`screen saver tiles refresh every ${next} s (saved)`)
      s.bump()
    },
  })
  items.push({
    id: 'saver:burnin',
    category: 'saver',
    label: 'Screen saver burn-in guard',
    kind: 'toggle',
    checked: saver.burnin,
    command: `saver burnin ${saver.burnin ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Gently drifts screen saver elements to prevent burn-in.',
    activate: () => {
      const next = !saver.burnin
      writeSaverSettings({ burnin: next })
      s.flash(`screen saver burn-in guard ${next ? 'on' : 'off'} (saved)`)
      s.bump()
    },
  })
  items.push({
    id: 'saver:dim',
    category: 'saver',
    label: 'Screen saver dim',
    kind: 'action',
    value: saver.dimMinutes ? `${saver.dimMinutes} min` : 'off',
    command: 'saver dim <minutes|off>',
    scope: 'saved globally',
    description: 'Dim the screen saver after this many minutes of inactivity.',
    activate: () => s.open(new ChoiceOverlay<number>(s, 'Dim the screen saver after', DIM_CHOICES.map((n) => ({ label: n ? `${n} minutes` : 'never', value: n })), (n) => {
      writeSaverSettings({ dimMinutes: n })
      s.flash(n ? `screen saver dims after ${n} min (saved)` : 'screen saver dimming off (saved)')
    }, 'Enter chooses · :saver dim <minutes|off> for another time', Math.max(0, (DIM_CHOICES as readonly number[]).indexOf(saver.dimMinutes)))),
  })
  items.push({
    id: 'saver:preview',
    category: 'saver',
    label: 'Preview the screen saver',
    kind: 'action',
    command: 'saver',
    description: 'Launch a preview of the screen saver immediately.',
    activate: () => saverCommand(s, [], (t) => s.flash(t, 'error')),
  })

  // 5. Startup, files & server
  const splash = readSplash()
  items.push({
    id: 'startup:splash',
    category: 'startup',
    label: 'Splash on start',
    kind: 'toggle',
    checked: splash,
    command: `splash ${splash ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Show the Query animation and boot steps while qqq ui starts.',
    activate: () => setSplashSetting(s, !splash),
  })
  const restore = readRestoreSetting()
  items.push({
    id: 'startup:restore',
    category: 'startup',
    label: 'Reopen last session on start',
    kind: 'toggle',
    checked: restore,
    command: `restore ${restore ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Restore open tabs and screens from the previous run (--fresh skips it once).',
    activate: () => setRestoreSetting(s, !restore),
  })
  const updCheck = s.settings.updateCheck ?? updateCheckEnabled()
  items.push({
    id: 'startup:updates',
    category: 'startup',
    label: 'Check for updates on start',
    kind: 'toggle',
    checked: updCheck,
    command: `updates ${updCheck ? 'off' : 'on'}`,
    scope: 'saved globally',
    description: 'Check in the background whether a newer qqq release is available.',
    activate: () => setUpdateCheckSetting(s, !updCheck),
  })
  const fp = readFilePreferences()
  items.push({
    id: 'startup:download-dir',
    category: 'startup',
    label: 'Download folder',
    kind: 'action',
    value: fp.downloadDir ?? '~/Downloads',
    scope: 'saved globally',
    description: fp.downloadDir ? `Default destination for saved files: ${fp.downloadDir}.` : 'Uses the last used folder, otherwise ~/Downloads.',
    activate: () => chooseFolder(s, 'Default download folder', startDirForSave(fp), (dir) => {
      writeFilePreferences({ downloadDir: dir })
      s.flash(`downloads go to ${dir}`)
    }),
  })
  const dlMode = fp.downloadMode === 'silent' ? 'silent' : 'ask'
  items.push({
    id: 'startup:download-mode',
    category: 'startup',
    label: 'Download mode',
    kind: 'cycle',
    value: dlMode,
    scope: 'saved globally',
    description: dlMode === 'silent' ? 'Saves downloads straight to the download folder without prompting.' : 'Prompts for a destination path on each download.',
    activate: () => {
      const next = dlMode === 'silent' ? 'ask' : 'silent'
      writeFilePreferences({ downloadMode: next })
      s.flash(`download mode: ${next} (saved)`)
      s.bump()
    },
  })
  items.push({
    id: 'startup:upload-dir',
    category: 'startup',
    label: 'Upload folder',
    kind: 'action',
    value: fp.uploadDir ?? '(current)',
    scope: 'saved globally',
    description: fp.uploadDir ? `File uploads start in ${fp.uploadDir}.` : 'Starts in the last used folder, otherwise your working directory.',
    activate: () => chooseFolder(s, 'Default upload folder', startDirForUpload(fp), (dir) => {
      writeFilePreferences({ uploadDir: dir })
      s.flash(`uploads start in ${dir}`)
    }),
  })
  items.push({
    id: 'startup:copy-cli',
    category: 'startup',
    label: 'Auto-copy CLI commands',
    kind: 'toggle',
    checked: Boolean(s.settings.copyCli),
    scope: 'saved globally',
    description: 'Automatically copy equivalent qqq CLI commands to the clipboard.',
    activate: () => actions.setCopyCli(!s.settings.copyCli),
  })
  const hasPrefs = (s.version?.features ?? []).includes('preferences')
  items.push({
    id: 'startup:prefs',
    category: 'startup',
    label: 'Server preferences',
    kind: 'action',
    command: 'prefs',
    scope: 'on server',
    disabled: hasPrefs ? undefined : 'the server has no preferences',
    description: 'View and edit server-side application preferences.',
    activate: () => actions.prefs(),
  })

  return items
}

/** Filters settings across all 5 categories by label, value, description, command, or category title; label matches rank first. */
export function filterSettingsItems(items: SettingItem[], query: string): SettingItem[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return items
  const catNames = new Map(SETTINGS_CATEGORIES.map((c) => [c.id, `${c.label} ${c.short}`.toLowerCase()]))
  const labelHits: SettingItem[] = []
  const otherHits: SettingItem[] = []
  for (const it of items) {
    if (it.label.toLowerCase().includes(needle)) labelHits.push(it)
    else if (`${it.value ?? ''} ${it.description} ${it.command ?? ''} ${catNames.get(it.category) ?? ''}`.toLowerCase().includes(needle)) otherHits.push(it)
  }
  return [...labelHits, ...otherHits]
}

function hint(tokens: KeyToken[], width: number): string {
  return fitKeyLine(tokens, width, 1)[0] ?? ''
}

function categoryMeta(id: SettingsCategoryId): SettingsCategory {
  return SETTINGS_CATEGORIES.find((c) => c.id === id) ?? SETTINGS_CATEGORIES[0]!
}

/** Dedicated split-pane Settings dialog. */
export class SettingsOverlay implements Overlay {
  readonly id = overlayId('settings')
  readonly closesOnNavigate = true
  readonly filter = new LineEditor('')
  focus: 'rail' | 'list' | 'search'
  categoryIndex: number
  listIndex = 0
  private scroll = 0
  private lastWide = true

  constructor(private store: AppStore, private actions: SettingsActions, initialCategory?: SettingsCategoryId) {
    const startId = initialCategory ?? resolveSettingsCategory(store.lastSettingsCategory) ?? 'appearance'
    const idx = SETTINGS_CATEGORIES.findIndex((c) => c.id === startId)
    this.categoryIndex = idx >= 0 ? idx : 0
    store.lastSettingsCategory = SETTINGS_CATEGORIES[this.categoryIndex]!.id
    // Explicit `:settings <category>` lands straight on that category's settings; normal open starts on the rail.
    this.focus = initialCategory ? 'list' : 'rail'
  }

  get category(): SettingsCategory {
    return SETTINGS_CATEGORIES[this.categoryIndex] ?? SETTINGS_CATEGORIES[0]!
  }

  get searching(): boolean {
    return this.filter.value.trim().length > 0
  }

  allItems(): SettingItem[] {
    return buildSettingsItems(this.store, this.actions, () => this.store.closeOverlay(this))
  }

  visibleItems(): SettingItem[] {
    const all = this.allItems()
    if (this.searching) return filterSettingsItems(all, this.filter.value)
    return all.filter((it) => it.category === this.category.id)
  }

  selectedItem(): SettingItem | undefined {
    const list = this.visibleItems()
    if (!list.length) return undefined
    const i = Math.max(0, Math.min(this.listIndex, list.length - 1))
    return list[i]
  }

  selectCategory(index: number, focusList = false): void {
    const clamped = Math.max(0, Math.min(SETTINGS_CATEGORIES.length - 1, index))
    this.categoryIndex = clamped
    this.store.lastSettingsCategory = SETTINGS_CATEGORIES[clamped]!.id
    this.listIndex = 0
    this.scroll = 0
    if (this.searching) this.filter.set('')
    if (focusList) this.focus = 'list'
  }

  private activateSelected(): void {
    const item = this.selectedItem()
    if (!item) return
    if (item.disabled) return this.store.flash(`${item.label}: ${item.disabled}`)
    item.activate()
  }

  onKey(key: Key): void {
    const list = this.visibleItems()
    const maxList = Math.max(0, list.length - 1)
    const maxCat = SETTINGS_CATEGORIES.length - 1

    if (key.name === 'escape') {
      if (this.searching || this.focus === 'search') {
        this.filter.set('')
        this.listIndex = 0
        this.scroll = 0
        this.focus = this.lastWide ? 'rail' : 'list'
        return
      }
      return this.store.closeOverlay(this)
    }

    if (key.name === 'f9') return this.store.closeOverlay(this)

    // Search bar focus
    if (this.focus === 'search') {
      if (key.name === 'down') {
        if (list.length) this.listIndex = Math.min(maxList, this.listIndex + 1)
        return
      }
      if (key.name === 'up') {
        if (list.length) this.listIndex = Math.max(0, this.listIndex - 1)
        return
      }
      if (key.name === 'tab') {
        this.focus = key.shift && this.lastWide ? 'rail' : 'list'
        return
      }
      if (key.name === 'return') {
        if (list.length) this.activateSelected()
        return
      }
      if (this.filter.handle(key)) {
        this.listIndex = 0
        this.scroll = 0
      }
      return
    }

    const ch = charOf(key)
    // `/` focuses search from either pane
    if (ch === '/') {
      this.focus = 'search'
      return
    }
    // `1`–`5` jumps directly to a category from either pane
    if (ch && ch >= '1' && ch <= String(SETTINGS_CATEGORIES.length)) {
      this.selectCategory(Number(ch) - 1, !this.lastWide || this.focus === 'list')
      return
    }

    // Left category rail (wide) or top category bar (narrow)
    if (this.focus === 'rail') {
      if (key.name === 'up' || (!this.lastWide && key.name === 'left')) {
        this.selectCategory(this.categoryIndex > 0 ? this.categoryIndex - 1 : maxCat)
        return
      }
      if (key.name === 'down') {
        if (!this.lastWide) {
          this.focus = 'list'
          return
        }
        this.selectCategory(this.categoryIndex < maxCat ? this.categoryIndex + 1 : 0)
        return
      }
      if (!this.lastWide && key.name === 'right') {
        this.selectCategory(this.categoryIndex < maxCat ? this.categoryIndex + 1 : 0)
        return
      }
      if (key.name === 'home') return this.selectCategory(0)
      if (key.name === 'end') return this.selectCategory(maxCat)
      if (key.name === 'right' || key.name === 'return' || key.name === 'tab') {
        this.focus = 'list'
        this.listIndex = Math.min(this.listIndex, maxList)
        return
      }
      return
    }

    // Right settings list
    if (key.name === 'up') {
      if (!this.lastWide && this.listIndex === 0 && !this.searching) {
        this.focus = 'rail'
        return
      }
      this.listIndex = Math.max(0, this.listIndex - 1)
      return
    }
    if (key.name === 'down') {
      this.listIndex = Math.min(maxList, this.listIndex + 1)
      return
    }
    if (key.name === 'pageup') {
      this.listIndex = Math.max(0, this.listIndex - 6)
      return
    }
    if (key.name === 'pagedown') {
      this.listIndex = Math.min(maxList, this.listIndex + 6)
      return
    }
    if (key.name === 'home') {
      this.listIndex = 0
      return
    }
    if (key.name === 'end') {
      this.listIndex = maxList
      return
    }
    if (key.name === 'left' || (key.name === 'tab' && key.shift)) {
      if (this.searching) {
        this.focus = 'search'
        return
      }
      if (!this.lastWide && key.name === 'left') {
        this.selectCategory(this.categoryIndex > 0 ? this.categoryIndex - 1 : maxCat, true)
        return
      }
      this.focus = 'rail'
      return
    }
    if (!this.lastWide && key.name === 'right' && !this.searching) {
      this.selectCategory(this.categoryIndex < maxCat ? this.categoryIndex + 1 : 0, true)
      return
    }
    if (key.name === 'tab') {
      this.focus = this.searching ? 'search' : 'rail'
      return
    }
    if (key.name === 'return' || key.name === 'space') {
      this.activateSelected()
    }
  }

  paste(text: string): void {
    this.focus = 'search'
    this.filter.insert(text.replace(/[\r\n]+/g, ' '))
    this.listIndex = 0
    this.scroll = 0
  }

  private scrollList(delta: number): void {
    const list = this.visibleItems()
    if (!list.length) return
    if (this.focus === 'rail') this.focus = 'list'
    this.listIndex = Math.max(0, Math.min(list.length - 1, this.listIndex + delta))
  }

  render(sw: number, sh: number) {
    const t = theme()
    const g = glyphs()
    const ascii = g.pointer === '>'
    const width = Math.max(20, Math.min(sw - 2, 102))
    const height = Math.max(12, Math.min(sh - 2, 28))
    const inner = width - 2
    const innerH = height - 2
    const wide = sw >= SETTINGS_WIDE_MIN && inner >= 84
    this.lastWide = wide

    const all = this.allItems()
    const list = this.searching ? filterSettingsItems(all, this.filter.value) : all.filter((it) => it.category === this.category.id)
    if (this.listIndex >= list.length) this.listIndex = Math.max(0, list.length - 1)
    const selected = list[this.listIndex]

    const searchPlaceholder = '/ search all settings (name, value, or :command)'
    const searchRow = (
      <Zone onClick={() => { this.focus = 'search' }}>
        <box flexShrink={0} height={1} paddingLeft={1}>
          {this.focus === 'search' || this.searching ? (
            <EditorLine editor={this.filter} width={inner - 2} placeholder={searchPlaceholder} />
          ) : (
            <text flexShrink={0} wrapMode="none" fg={t.dim} bg={t.inputBg}>{pad(` ${searchPlaceholder}`, inner - 2)}</text>
          )}
        </box>
      </Zone>
    )

    const rule = (w: number, key: string) => <Line key={key} text={g.rule.repeat(w)} width={w} fg={t.border} />

    const detailLines = (w: number): React.ReactNode[] => {
      if (!selected) {
        return [
          <Line key="d1" text={this.searching ? ' No matching settings.' : ''} width={w} fg={t.dim} />,
          <Line key="d2" text={this.searching ? ' Press Esc to clear search.' : ''} width={w} fg={t.dim} />,
        ]
      }
      const descText = selected.disabled ? ` ${selected.disabled} — ${selected.description}` : ` ${selected.description}`
      const cmdPart = selected.command ? `:${selected.command}` : ''
      const scopePart = selected.scope ?? ''
      const actionHint = selected.disabled
        ? ''
        : selected.kind === 'toggle'
          ? 'Space/Enter toggles'
          : selected.kind === 'cycle'
            ? 'Space/Enter cycles'
            : 'Enter opens'
      const metaParts = [cmdPart, scopePart, actionHint].filter(Boolean)
      const metaLine = ` ${metaParts.join('  ·  ')}`
      return [
        <Line key="d1" text={trunc(descText, w)} width={w} fg={selected.disabled ? t.warn : t.fg} />,
        <Line key="d2" text={trunc(metaLine, w)} width={w} fg={t.dim} />,
      ]
    }

    const drawSettingRow = (item: SettingItem, idx: number, rowW: number) => {
      const isSel = idx === this.listIndex && (this.focus === 'list' || this.focus === 'search' || !wide)
      const isGhost = idx === this.listIndex && this.focus === 'rail' && wide
      const bg = isSel ? t.selBg : isGhost ? t.selInactiveBg : undefined
      const ptr = ` ${isSel ? g.pointer : ' '} `
      const ind = formatIndicator(item, ascii)
      const rightText = ` ${ind.text} `
      const catBadge = this.searching ? `  [${categoryMeta(item.category).short}]` : ''
      const leftRoom = Math.max(4, rowW - ptr.length - rightText.length)
      const labelShown = trunc(item.label, leftRoom)
      const badgeRoom = Math.max(0, leftRoom - labelShown.length)
      const badgeShown = badgeRoom > 0 ? trunc(catBadge, badgeRoom) : ''
      const fill = ' '.repeat(Math.max(0, leftRoom - labelShown.length - badgeShown.length))

      const labelFg = isSel ? t.selFg : item.disabled ? t.dim : t.fg
      const badgeFg = isSel ? t.selFg : t.dim
      const indFg = isSel ? t.selFg : ind.tone === 'ok' ? t.ok : ind.tone === 'dim' ? t.dim : ind.tone === 'acc' ? t.acc : t.acc2

      return (
        <Zone key={item.id} {...pickRow(() => { this.focus = 'list'; this.listIndex = idx }, () => { this.focus = 'list'; this.listIndex = idx; this.activateSelected() })}>
          <box flexShrink={0} height={1}>
            <text flexShrink={0} wrapMode="none">
              <span fg={labelFg} bg={bg}>{ptr + labelShown}</span>
              {badgeShown ? <span fg={badgeFg} bg={bg}>{badgeShown}</span> : null}
              <span fg={labelFg} bg={bg}>{fill}</span>
              <span fg={indFg} bg={bg}>{ind.tone === 'ok' || ind.tone === 'acc2' ? <strong>{rightText}</strong> : rightText}</span>
            </text>
          </box>
        </Zone>
      )
    }

    const footerTokens: KeyToken[] = this.focus === 'search'
      ? [{ text: `${list.length} ${list.length === 1 ? 'match' : 'matches'}` }, { text: '↑↓ select' }, { text: 'Enter runs' }, { text: 'Tab list', drop: 2 }, { text: 'Esc clears' }]
      : this.focus === 'rail'
        ? [{ text: wide ? '↑↓ category' : '←→ category' }, { text: wide ? '→ Enter settings' : '↓ Enter settings' }, { text: '1-5 jump', drop: 2 }, { text: '/ search', drop: 1 }, { text: 'Esc closes' }]
        : [{ text: '↑↓ move', drop: 2 }, { text: 'Space/Enter change' }, { text: wide ? '← categories' : '1-5 categories', drop: 1 }, { text: '/ search', drop: 2 }, { text: this.searching ? 'Esc clears' : 'Esc closes' }]

    if (!wide) {
      // Narrow layout (< 88 cols, including 80×24): compact top category tabs + full-width settings list
      const listH = Math.max(3, innerH - 8)
      if (this.listIndex < this.scroll) this.scroll = this.listIndex
      if (this.listIndex >= this.scroll + listH) this.scroll = this.listIndex - listH + 1
      this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, list.length - listH)))
      const shown = list.slice(this.scroll, this.scroll + listH)
      const listRows = shown.map((it, k) => drawSettingRow(it, this.scroll + k, inner))
      while (listRows.length < listH) listRows.push(<Line key={`pad${listRows.length}`} text="" width={inner} />)

      const tabBar = (
        <box flexShrink={0} height={1} flexDirection="row">
          {SETTINGS_CATEGORIES.map((cat, i) => {
            const active = !this.searching && i === this.categoryIndex
            const bg = active ? (this.focus === 'rail' ? t.selBg : t.selInactiveBg) : undefined
            const fg = active ? (this.focus === 'rail' ? t.selFg : t.acc) : t.dim
            const text = ` ${cat.num} ${cat.short} `
            return (
              <Zone key={cat.id} onClick={() => this.selectCategory(i, true)}>
                <text flexShrink={0} wrapMode="none" fg={fg} bg={bg}>{active ? <strong>{text}</strong> : text}</text>
              </Zone>
            )
          })}
          {this.searching ? <text flexShrink={0} wrapMode="none" fg={t.acc}>{` (${list.length})`}</text> : null}
        </box>
      )

      return (
        <Frame title="Settings" width={width} height={height} screenWidth={sw} screenHeight={sh} top={1}>
          {searchRow}
          {rule(inner, 'r1')}
          {tabBar}
          {rule(inner, 'r2')}
          <Zone onWheel={(e) => { if (e.direction === 'up' || e.direction === 'down') { this.scrollList(e.direction === 'up' ? -e.lines : e.lines); return true } return false }}>
            <box flexDirection="column" height={listH}>{listRows}</box>
          </Zone>
          {rule(inner, 'r3')}
          {detailLines(inner)}
          <Line text={` ${hint(footerTokens, inner - 2)}`} width={inner} fg={t.dim} />
        </Frame>
      )
    }

    // Wide layout (≥ 88 cols): left category rail + vertical divider + right settings pane
    const railW = Math.min(32, Math.max(26, Math.floor(inner * 0.32)))
    const rightW = Math.max(20, inner - railW - 1)
    const bodyH = Math.max(6, innerH - 4)
    const listH = Math.max(3, bodyH - 4)

    if (this.listIndex < this.scroll) this.scroll = this.listIndex
    if (this.listIndex >= this.scroll + listH) this.scroll = this.listIndex - listH + 1
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, list.length - listH)))
    const shown = list.slice(this.scroll, this.scroll + listH)
    const rightListRows = shown.map((it, k) => drawSettingRow(it, this.scroll + k, rightW))
    while (rightListRows.length < listH) rightListRows.push(<Line key={`rpad${rightListRows.length}`} text="" width={rightW} />)

    const counts = new Map<SettingsCategoryId, number>()
    for (const it of all) counts.set(it.category, (counts.get(it.category) ?? 0) + 1)

    const railRows: React.ReactNode[] = [
      <Line key="rh" text=" Categories" width={railW} fg={this.focus === 'rail' ? t.acc : t.dim} bold={this.focus === 'rail'} />,
      ...SETTINGS_CATEGORIES.map((cat, i) => {
        const active = !this.searching && i === this.categoryIndex
        const railFocused = this.focus === 'rail'
        const bg = active ? (railFocused ? t.selBg : t.selInactiveBg) : undefined
        const fg = active ? (railFocused ? t.selFg : t.fg) : t.fg
        const dimFg = active && railFocused ? t.selFg : t.dim
        const ptr = active ? (railFocused ? g.pointer : g.closed) : ' '
        const count = padLeft(String(counts.get(cat.id) ?? 0), 2)
        const nameW = railW - 9
        const prefix = ` ${ptr} ${cat.num} `
        const label = pad(trunc(cat.label, nameW), nameW)
        return (
          <Zone key={cat.id} onClick={() => this.selectCategory(i, false)} onDouble={() => this.selectCategory(i, true)}>
            <box flexShrink={0} height={1}>
              <text flexShrink={0} wrapMode="none">
                <span fg={active && !railFocused ? t.acc : fg} bg={bg}>{prefix}</span>
                <span fg={fg} bg={bg}>{active ? <strong>{label}</strong> : label}</span>
                <span fg={dimFg} bg={bg}>{` ${count} `}</span>
              </text>
            </box>
          </Zone>
        )
      }),
    ]
    if (this.searching) {
      railRows.push(<Line key="rs0" text="" width={railW} />)
      railRows.push(<Line key="rs1" text={` Search: ${list.length} ${list.length === 1 ? 'match' : 'matches'}`} width={railW} fg={t.acc} />)
    }
    while (railRows.length < bodyH) railRows.push(<Line key={`lpad${railRows.length}`} text="" width={railW} />)

    const scrollMark = list.length > listH ? ` ${this.scroll > 0 ? g.up : ' '}${this.scroll + listH < list.length ? g.down : ' '}` : ''
    const rightTitle = this.searching ? ` Search results (${list.length})` : ` ${this.category.label}`
    const rightHeaderText = pad(trunc(rightTitle, rightW - scrollMark.length), rightW - scrollMark.length) + scrollMark

    const dividerRows = Array.from({ length: bodyH }, (_, i) => (
      <Line key={`div${i}`} text={g.sep} width={1} fg={t.border} />
    ))

    return (
      <Frame title="Settings" width={width} height={height} screenWidth={sw} screenHeight={sh} top={1}>
        {searchRow}
        {rule(inner, 'r1')}
        <box flexShrink={0} flexDirection="row" height={bodyH}>
          <box flexDirection="column" width={railW} height={bodyH}>{railRows}</box>
          <box flexDirection="column" width={1} height={bodyH}>{dividerRows}</box>
          <Zone onWheel={(e) => { if (e.direction === 'up' || e.direction === 'down') { this.scrollList(e.direction === 'up' ? -e.lines : e.lines); return true } return false }}>
            <box flexDirection="column" width={rightW} height={bodyH}>
              <Line text={rightHeaderText} width={rightW} fg={this.focus === 'list' || this.focus === 'search' ? t.acc : t.dim} bold={this.focus === 'list'} />
              <box flexDirection="column" height={listH}>{rightListRows}</box>
              {rule(rightW, 'rd')}
              {detailLines(rightW)}
            </box>
          </Zone>
        </box>
        {rule(inner, 'r2')}
        <Line text={` ${hint(footerTokens, inner - 2)}`} width={inner} fg={t.dim} />
      </Frame>
    )
  }
}
