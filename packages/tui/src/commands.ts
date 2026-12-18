/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The command layer: the `:` line (TUI commands, CLI commands that open screens, everything else
 * run in-process through the CLI's runCli), the F9 command center, the palette and the help.
 * Menu entries and `:` commands are the same actions.
 */

import { brand, productName } from './brand'
import { join } from 'node:path'
import { CLI_VERSION, createProgram, runCli, updateCheckEnabled } from '@qrun-io/qqq-cli/program'
import { setMouseSetting } from './mouse/settings'
import { IMAGE_SETTINGS, type ImageSetting } from './viewer/images'
import { describeImages, readImageSetting, setImageSetting } from './viewer/settings'
import { readRestoreSetting, setRestoreSetting } from './session'
import { closeTab, gotoTab, newTab, tabCommand, tabTitle } from './tabs'
import { readSplash, setSplashSetting } from './boot-plan'
import { DEFAULT_LOAD_SETTINGS, LOAD_MODES, applyLoadingArgs, describeLoadMode, describeLoadSettings, formatMs, parseSlowMs, writeLoadSettings, type LoadMode, type LoadSettings } from './loading'
import { THEMES } from './theme'
import { configDir, metaHelp, processHelp, tableHelp, applyLiveFix, checkEnvironment, formatReport, buildFilter, readFilePreferences, startDirForSave, startDirForUpload, writeFilePreferences, hasPin, readConfig, readRecents, removePin, setPin, writeConfig, writeIdleMinutes, writeTheme, readIdleMinutes, type QueryFilter } from '@qrun-io/qqq-core'
import { realtimeEvents } from './saver/model'
import { openApp, openForm, openProcess, openRecord, openTable, permits } from './nav'
import { ChoiceOverlay, PromptOverlay } from './overlays/basic'
import { CommandLineOverlay, HelpOverlay, MenuOverlay, PaletteOverlay } from './overlays/center'
import { helpKeyGroups, type KeyRow } from './help-keys'
import { recordItem, type PaletteItem, type SearchHit } from './palette'
import { SAVER_WORDS, SaverOverlay, saverCommand, saverMenuEntries } from './overlays/saver'
import { chooseFolder } from './overlays/files-helpers'
import { OutputScreen } from './screens/output'
import { ReleaseNotesScreen } from './screens/release-notes'
import { SearchScreen } from './screens/search'
import { openReport } from './screens/report'
import { TableDeveloperScreen } from './screens/developer'
import { actionsOverlay } from './overlays/actions'
import { SignInScreen } from './screens/signin'
import { TUI_CHANNEL } from './client'
import { ServersOverlay } from './overlays/servers'
import { SETTINGS_CATEGORIES, SettingsOverlay, resolveSettingsCategory } from './overlays/settings'
import { datesCommand } from './controls/date-settings'
import type { AppStore, CommandsLike } from './store'
import type { MenuEntry } from './types'
import type { PopupItem } from './overlays/popup'
import { openSqlRunner, sqlCommand, sqlMenuEntries } from './sql/entry'
import { isRunnerWidget } from './sql/apps'
import { errorText, shellSplit } from './util/text'
import { openPrintJobs, printScreen } from './printing'
import { withPrintEntry } from './overlays/actions'
import { openHistory } from './history/screen'
import { DashboardsScreen } from './screens/dashboards'
import { StudioScreen } from './screens/studio'
import { undoEntries, undoLabel, undoLast, undoList } from './edit-guard'
import { searchLines } from './history/reverse-search'
import { changeEvent, commandEvent, history } from './history/record'
import { keysCommand, userKeyHelp } from './keys/user-keys'
import { readerMode, writeScreenReader } from './reader'
import { setLiveSetting } from './live'
import { NOTIFY_MODES, describeNotifyMode, openNotifications, setNotifyMode, type NotifyMode } from './notify'
import { FKEY_BAR_MODES, describeFKeyBar, runShiftKey, setFKeyBar, shiftBankHelp, type FKeyBarMode } from './keys/shift-bank'
import { runUpdateCheck, setUpdateCheckSetting } from './updates'

const NOUNS: Record<string, string[]> = {
  table: ['list', 'describe', 'query', 'count', 'get', 'create', 'update', 'delete', 'export'],
  process: ['list', 'describe', 'run'],
  widget: ['list', 'get'],
  report: ['run'],
  prefs: ['list', 'get', 'set', 'action'],
  job: ['list', 'get', 'cancel', 'retry'],
  config: ['show', 'profile'],
  cache: ['show', 'refresh', 'clear'],
  api: [],
  apps: [], whoami: [], search: [], 'help-search': [],
}

const TUI_COMMANDS = ['quit', 'home', 'reset', 'tags', 'audits', 'dev', 'actions', 'back', 'help', 'menu', 'goto', 'view', 'theme', 'ascii', 'linear', 'mouse', 'splash', 'shortcuts', 'lock', 'saver', 'pin', 'idle', 'refresh', 'filter', 'export', 'jobs', 'printjobs', 'print', 'profile', 'servers', 'server', 'signout', 'connection', 'open', 'record', 'app', 'sql', 'ask', 'dates', 'history', 'fkeys', 'loading', 'images', 'undo', 'keys', 'reader', 'tab', 'restore']

/** One line on each TUI command, for the `:` line's completion popup. */
export const TUI_COMMAND_HELP: Record<string, string> = {
  quit: 'quit, reset or cancel', home: 'reset: the home screen, metadata refreshed', reset: 'the home screen, metadata refreshed', tags: 'tags of this record',
  audits: 'audits of this record', dev: 'developer view (record scripts, table APIs)', actions: 'actions of this screen', back: 'back one screen', help: 'keys and help',
  menu: 'the F9 menu', goto: 'search anything', view: 'view settings of this screen', theme: 'switch the theme', ascii: 'ASCII glyphs on or off', linear: 'linear layout on or off',
  images: 'how images are shown (auto, kitty, iterm, off)', shortcuts: 'single-key shortcuts on or off', lock: 'lock the screen', pin: 'set or remove the lock PIN', idle: 'screen saver after idle minutes', refresh: 'reload this screen',
  filter: 'filter the grid (grammar)', export: 'export the grid or result', jobs: 'your jobs', printjobs: 'print jobs', print: 'print what you see (or :print <printer>)', profile: 'switch profile', servers: 'saved servers (Ctrl+O)',
  history: 'everything you did (CLI and TUI)', server: 'connect to a server URL', signout: 'sign out', connection: 'connection details', open: 'open a table', record: 'open a record by key', app: 'open an app',
  sql: 'SQL Runner (statement to run, open <notebook id>)', ask: 'show or hide the Assistant panel (F12, Ctrl+G); with a question, asks it about this screen', saver: 'the screen saver', doctor: 'check the terminal', views: 'saved views of this table', share: 'share this record', helpkeys: 'help-authoring mode', undo: 'undo your last saved change (:undo list shows the last 20)', fkeys:'F-key bar: one row, two rows (with the Shift bank) or auto', keys: 'your key bindings (keys.json): list, reload, edit', reader: 'screen-reader mode on or off', loading: 'loading progress: dialog, bar or off; always or only when slow (slow 1.5s)',
  tab: 'tabs: new, close, N, next, prev, list (Ctrl+T, Ctrl+W)', restore: 'reopen the last session on start: on or off',
}

TUI_COMMANDS.push('live', 'notify', 'notifications', 'dashboards', 'studio', 'whatsnew', 'changelog', 'releases', 'update', 'updates', 'settings')
Object.assign(TUI_COMMAND_HELP, {
  dashboards: 'My Dashboards, drafts, sharing and publication',
  studio: 'Design apps, inspect relationships and publish a reviewed revision',
  live: 'live updates of open grids and records: on or off',
  notify: 'notifications in the terminal: desktop, bell or off',
  notifications: 'the notification list',
  whatsnew: 'running release notes and what changed in each qqq version',
  changelog: 'running release notes (optional version, e.g. :changelog 1.2.0)',
  releases: 'running release notes for qqq',
  update: 'check whether a newer version of qqq is available',
  updates: 'check for updates, or turn automatic checks on or off (:updates check|on|off)',
  settings: 'open the Settings dialog (optional category: appearance, input, live, saver, files)',
})

/** CLI commands the `:` line does not offer (they make no sense inside the TUI). */
const HIDDEN_CLI = new Set(['__complete', 'ui', 'login', 'logout', 'completion', 'help'])

let cliCommands: Array<{ name: string; detail: string; subs: Array<{ name: string; detail: string }> }> | undefined
/** The CLI's commands and subcommands with their one-line descriptions (read once from the program). */
function cliCommandList(): NonNullable<typeof cliCommands> {
  if (cliCommands) return cliCommands
  const first = (text: string) => text.split('\n')[0]!.replace(/\s+/g, ' ').trim()
  try {
    cliCommands = createProgram().commands.filter((c) => !HIDDEN_CLI.has(c.name())).map((c) => ({ name: c.name(), detail: first(c.description()), subs: c.commands.map((x) => ({ name: x.name(), detail: first(x.description()) })) }))
  } catch {
    cliCommands = Object.entries(NOUNS).map(([name, subs]) => ({ name, detail: '', subs: subs.map((x) => ({ name: x, detail: '' })) }))
  }
  return cliCommands
}

export class Commands implements CommandsLike {
  constructor(private store: AppStore) {}

  // ---- overlays ----

  help(): void {
    const s = this.store
    const screen = s.screen
    const topic = screen?.helpTopic?.()
    const topicHelp: string[] = []
    // keys only: the screen's own key rows and shortcuts from its actions (label and key), never the actions themselves
    const panelKeys = s.focus === 'assistant' && s.assistantOpen && s.assistant ? s.assistant.helpKeys() : []
    const screenKeys: KeyRow[] = [...panelKeys, ...(screen?.helpKeys?.() ?? []), ...(screen?.menu?.() ?? []).filter((e) => e.key && !e.disabled).map((e): KeyRow => [e.key!, e.label.replace(/…$/, '').replace(/\s*\([^)]*\d[^)]*\)$/, '')])]
    const help = new HelpOverlay(s, helpKeyGroups(screen?.kind, s.singleKeys, screenKeys), topicHelp)
    // the Shift bank (Shift+F1…F10) after the screen's help
    help.after = [{ title: 'Shift bank (Shift+F1…F10; the second row of the F-key bar)', keys: shiftBankHelp(s) }]
    if (s.userKeys.bindings.length) help.after.push({ title: 'Your key bindings (keys.json; :keys)', keys: userKeyHelp(s.userKeys) })
    s.open(help)
    // help for this screen: the kernel's help entries for the screen's roles; in help-authoring mode
    // (:helpkeys) every slot shows its key, with or without content, so authors see where help goes
    const authoring = s.helpKeys
    // entry places as people read them: a field's label, a section's label, step · field
    const labels: Record<string, string> = {}
    const shown = (where: string) => {
      const field = /^(?:step (.+?) )?field (.+)$/.exec(where)
      if (field) return `${field[1] ? `${field[1]} · ` : ''}${labels[field[2]!] ?? field[2]}`
      return where.replace(/^(section|step) /, '')
    }
    const push = (list: Array<{ where: string; text: string; title?: string }>, keyOf: (where: string) => string) => {
      for (const e of list) topicHelp.push(`${e.where === 'table' || e.where === 'process' || e.where === 'app' || e.where === 'instance' ? '' : `${shown(e.where)}: `}${e.title ? `${e.title}: ` : ''}${e.text}${authoring ? `  [${keyOf(e.where)}]` : ''}`)
    }
    const slotKeys = (keys: string[], have: Array<{ where: string }>, keyOf: (where: string) => string) => {
      if (!authoring) return
      const covered = new Set(have.map((e) => keyOf(e.where)))
      for (const k of keys) if (!covered.has(k)) topicHelp.push(`(no help yet)  [${k}]`)
    }
    if (topic?.kind === 'table' && s.client) {
      const roles = screen?.kind === 'form' ? ['INSERT_SCREEN', 'EDIT_SCREEN', 'WRITE_SCREENS', 'ALL_SCREENS'] : screen?.kind === 'table' ? ['QUERY_SCREEN', 'READ_SCREENS', 'ALL_SCREENS'] : ['VIEW_SCREEN', 'READ_SCREENS', 'ALL_SCREENS']
      s.client.tableMeta(topic.name).then((m) => {
        const keyOf = (where: string) => where.startsWith('field ') ? `table:${topic.name};field:${where.slice(6)}` : where.startsWith('section ') ? `table:${topic.name};section:${(m.sections ?? []).find((x) => x.label === where.slice(8) || x.name === where.slice(8))?.name ?? where.slice(8)}` : `table:${topic.name}`
        for (const [n, f] of Object.entries(m.fields)) labels[n] = f.label
        const list = tableHelp(m as never, { role: roles })
        push(list, keyOf)
        slotKeys([`table:${topic.name}`, ...(m.sections ?? []).map((x) => `table:${topic.name};section:${x.name}`), ...Object.keys(m.fields).map((f) => `table:${topic.name};field:${f}`)], list, keyOf)
        if (!topicHelp.length) topicHelp.push(`${m.label}: no help content on this server. Fields: ${Object.values(m.fields).map((f) => f.label).join(', ')}.`)
        s.bump()
      }).catch(() => undefined)
    }
    if (topic?.kind === 'process' && s.client) {
      s.client.processMeta(topic.name).then((p) => {
        const steps = (p.frontendSteps ?? []) as Array<{ name: string; label?: string; formFields?: Array<{ name: string }> }>
        const keyOf = (where: string) => {
          const m = /^step (.+?)(?: field (.+))?$/.exec(where)
          if (!m) return `process:${topic.name}`
          const step = steps.find((x) => (x.label ?? x.name) === m[1])
          return m[2] ? `process:${topic.name};field:${m[2]}` : `process:${topic.name};step:${step?.name ?? m[1]}`
        }
        for (const st of steps) for (const f of (st.formFields ?? []) as Array<{ name: string; label?: string }>) labels[f.name] = f.label ?? f.name
        const list = processHelp(p as never)
        push(list, keyOf)
        slotKeys([`process:${topic.name}`, ...steps.map((x) => `process:${topic.name};step:${x.name}`), ...steps.flatMap((x) => (x.formFields ?? []).map((f) => `process:${topic.name};field:${f.name}`))], list, keyOf)
        if (!topicHelp.length) topicHelp.push(`${p.label ?? p.name}: no help content on this server.`)
        s.bump()
      }).catch(() => undefined)
    }
    if (topic?.kind === 'app') {
      const apps = (s.meta?.apps ?? {}) as Record<string, { label?: string; helpContents?: unknown; widgets?: string[] }>
      const widgets = (s.meta?.widgets ?? {}) as Record<string, { label?: string; helpContents?: unknown }>
      const app = apps[topic.name]
      const appList = metaHelp('app', (app ?? {}) as never)
      push(appList, (where) => `app:${topic.name};slot:${/\((.+)\)$/.exec(where)?.[1] ?? 'help'}`)
      for (const w of app?.widgets ?? []) {
        const list = metaHelp(widgets[w]?.label ?? w, (widgets[w] ?? {}) as never)
        push(list.map((e) => ({ ...e, where: e.where })), (where) => `widget:${w};slot:${/\((.+)\)$/.exec(where)?.[1] ?? 'help'}`)
        slotKeys([`widget:${w};slot:help`], list, (where) => `widget:${w};slot:${/\((.+)\)$/.exec(where)?.[1] ?? 'help'}`)
      }
      slotKeys([`app:${topic.name};slot:help`], appList, (where) => `app:${topic.name};slot:${/\((.+)\)$/.exec(where)?.[1] ?? 'help'}`)
    }
    // the instance's help (every screen)
    const instance = metaHelp('instance', ((s.meta as Record<string, unknown> | undefined)?.instance ?? s.meta ?? {}) as never)
    push(instance, (where) => `instanceLevel:true;slot:${/\((.+)\)$/.exec(where)?.[1] ?? 'help'}`)
  }

  /** Opens a metadata object found in the index. */
  openEntry(kind: string, name: string): void {
    const s = this.store
    if (kind === 'table') openTable(s, name)
    else if (kind === 'process') openProcess(s, name)
    else if (kind === 'app') openApp(s, name)
    else if (kind === 'report') openReport(s, name)
    else if (kind === 'widget' && isRunnerWidget(s.meta, name)) openSqlRunner(s)
    else if (kind === 'widget') void this.run(`widget get ${name}`)
  }

  /** The search (`/`): apps, tables, processes, widgets, reports, records (quick search), commands and help, grouped. */
  /** F2: the Search screen (records through quick search); on it, back to its search line. */
  search(initial?: string): void {
    const s = this.store
    if (!s.client) return
    const top = s.screen as { kind?: string; focusLine?: () => void; setText?: (t: string) => void } | undefined
    if (top?.kind === 'search') {
      top.focusLine?.()
      if (initial) top.setText?.(initial)
      return s.bump()
    }
    s.push(new SearchScreen(s, initial ?? ''))
  }

  palette(initial?: string): void {
    const s = this.store
    const meta = s.meta
    const recents: PaletteItem[] = []
    try {
      for (const r of s.client ? readRecents(s.client.server).slice(0, 15) : []) {
        if (r.kind === 'record' && r.table) recents.push({ label: r.label, kind: 'recent', context: meta?.tables?.[r.table]?.label ?? r.table, run: () => openRecord(s, r.table!, r.key) })
        else if (r.kind === 'table' && r.table) recents.push({ label: r.label, kind: 'recent', context: 'table', run: () => openTable(s, r.table!) })
        else if (r.kind === 'process' && r.name) recents.push({ label: r.label, kind: 'recent', context: 'process', run: () => openProcess(s, r.name!) })
      }
    } catch {
      // no recents
    }
    const commands: PaletteItem[] = [
      { label: 'Settings…', kind: 'command', context: ':settings', run: () => this.settings() },
    ]
    for (const e of this.entries('')) if (e.run && !e.disabled && e.section !== 'Context' && e.section !== 'Go to') commands.push({ label: e.label, kind: 'command', context: e.command ? `:${e.command}` : e.section, run: e.run })
    // search ignores case; text starting with = matches exact case
    const searchIndex = (text: string, limit: number) => {
      const exact = text.startsWith('=')
      const term = exact ? text.slice(1) : text
      const r = s.index?.search(term, { limit: exact ? limit * 5 : limit, kinds: ['app', 'table', 'process', 'widget', 'report'] }) ?? { entries: [], total: 0 }
      const entries = exact ? r.entries.filter((e) => term.trim().split(/\s+/).every((w) => e.label.includes(w) || e.name.includes(w))).slice(0, limit) : r.entries
      return { total: exact ? entries.length : r.total, items: entries.map((e) => ({ label: e.label, kind: e.kind, context: e.path.join(' › ') || e.name, run: () => this.openEntry(e.kind, e.name) })) }
    }
    const features = s.version?.features ?? []
    const quick = s.extensions.has('quick-search')
    const searchRecords = quick || features.includes('recordSearch') ? async (text: string) => {
      const term = text.replace(/^=/, '')
      const data = await s.client!.data<{ results?: SearchHit[]; provider?: { status?: string } }>('searchRecords', { json: { searchTerm: term, limitPerTable: 10, ...(text.startsWith('=') ? { caseSensitive: true } : {}) } })
      if (data.provider?.status === 'NONE') return { items: [], none: true }
      return { items: (data.results ?? []).map((hit) => recordItem(hit, (t) => meta?.tables?.[t]?.label, (t, k) => openRecord(s, t, k))) }
    } : undefined
    const searchHelp = features.includes('help') ? async (q: string): Promise<PaletteItem[]> => {
      const data = await s.client!.data<{ results?: Array<{ kind: string; label?: string; name: string; table?: string }> }>('searchHelp', { query: { q, limit: '10' } })
      return (data.results ?? []).map((r) => ({
        label: r.label ?? r.name,
        kind: 'help',
        context: `help · ${r.kind}${r.table ? ` · ${r.table}` : ''}`,
        run: r.kind === 'table' ? () => openTable(s, r.name) : r.table ? () => openTable(s, r.table!) : () => this.help(),
      }))
    } : undefined
    s.open(new PaletteOverlay(s, { recents, commands, searchIndex, searchRecords, searchHelp, quick, summary: s.index?.describe() ?? '', initial }))
  }

  /** The Servers dialog: saved profiles, probed in the background; Enter switches. */
  shiftKey(n: number): void {
    runShiftKey(this.store, n)
  }

  servers(): void {
    const s = this.store
    if (s.overlays.some((o) => o instanceof ServersOverlay)) return
    s.open(new ServersOverlay(s, (row) => this.reconnect({ name: row.name, server: row.server })))
  }

  menu(): void {
    this.store.open(new MenuOverlay(this.store, (text) => this.entries(text), this.store.index?.describe() ?? ''))
  }

  /** Opens the dedicated Settings dialog, optionally jumping straight to a category. */
  settings(category?: string): void {
    const s = this.store
    const resolved = category ? resolveSettingsCategory(category) : undefined
    if (category && !resolved) {
      return s.flash(`unknown settings category "${category}" (${SETTINGS_CATEGORIES.map((c) => c.id).join(', ')})`, 'error')
    }
    const existing = s.overlays.find((o) => o instanceof SettingsOverlay) as SettingsOverlay | undefined
    if (existing) {
      if (resolved) existing.selectCategory(SETTINGS_CATEGORIES.findIndex((c) => c.id === resolved), true)
      s.bump()
      return
    }
    s.open(new SettingsOverlay(s, this, resolved))
  }

  commandLine(initial?: string): void {
    const s = this.store
    const overlay = new CommandLineOverlay(s, s.history, (line, cursor) => this.completeLine(line, cursor), (line) => {
      history.record(s, commandEvent(line))
      void this.run(line)
    }, initial ?? this.lastFailed ?? '')
    overlay.searchLines = () => searchLines(s.target?.name, s.history)
    s.open(overlay)
    this.lastFailed = undefined
  }

  lastFailed?: string

  viewSettings(): void {
    const o = this.store.screen?.viewSettings?.()
    if (o) this.store.open(o)
    else this.store.flash('this screen has no view settings')
  }

  lock(): void {
    this.store.lock = new SaverOverlay(this.store)
    this.store.bump()
  }

  // ---- completion for the : line ----

  /**
   * Completion for the `:` line: on an empty line every command with a one-line description; after a
   * command its subcommands or arguments (tables, processes, apps, widgets, profiles, themes, formats),
   * each with its label. `items` feed the popup, `candidates` are their values.
   */
  completeLine(line: string, cursor: number): { from: number; candidates: string[]; items: PopupItem[] } {
    const before = line.slice(0, cursor)
    const words = shellSplit(before)
    const endsSpace = /\s$/.test(before) || before === ''
    const current = endsSpace ? '' : words.pop() ?? ''
    const from = cursor - current.length
    const pos = words.length
    const meta = this.store.meta
    const pick = (list: PopupItem[]) => {
      const seen = new Set<string>()
      const items = list.filter((i) => i.value.toLowerCase().startsWith(current.toLowerCase()) && !seen.has(i.value) && Boolean(seen.add(i.value))).sort((a, b) => a.value.localeCompare(b.value))
      return { from, candidates: items.map((i) => i.value), items }
    }
    const named = (map: Record<string, { label?: string }> | undefined) => Object.entries(map ?? {}).map(([value, v]) => ({ value, detail: v?.label && v.label !== value ? v.label : undefined }))
    const cli = cliCommandList()
    if (pos === 0) return pick([...TUI_COMMANDS.map((c) => ({ value: c, detail: TUI_COMMAND_HELP[c] ?? 'TUI command' })), ...cli.filter((c) => !TUI_COMMANDS.includes(c.name)).map((c) => ({ value: c.name, detail: c.detail }))])
    const noun = words[0]!
    const tables = () => named(meta?.tables as Record<string, { label?: string }> | undefined)
    if (noun === 'theme' && pos === 1) return pick(Object.values(THEMES).map((t) => ({ value: t.name, detail: t.label })))
    if (noun === 'saver' && pos === 1) return pick(SAVER_WORDS.map((value) => ({ value })))
    if ((noun === 'table' && pos === 2) || (noun === 'open' && pos === 1) || (noun === 'record' && pos === 1) || (noun === 'query' && pos === 1)) return pick(tables())
    if (noun === 'process' && pos === 2) return pick(named(meta?.processes as Record<string, { label?: string }> | undefined))
    if (noun === 'widget' && pos === 2) return pick(named(meta?.widgets as Record<string, { label?: string }> | undefined))
    if (noun === 'report' && pos === 2) return pick(named((meta as { reports?: Record<string, { label?: string }> } | undefined)?.reports))
    if (noun === 'app' && pos === 1) return pick(named(meta?.apps as Record<string, { label?: string }> | undefined))
    if (noun === 'export' && pos === 1) return pick(['csv', 'tsv', 'xlsx', 'json'].map((value) => ({ value })))
    if (noun === 'profile' && pos === 1) return pick(Object.entries(readConfig().profiles).map(([value, p]) => ({ value, detail: p.server })))
    if (noun === 'sql' && pos === 1) return pick([{ value: 'open', detail: 'open a notebook by id' }, { value: 'SELECT', detail: 'run a statement' }])
    if ((noun === 'update' || noun === 'updates') && pos === 1) return pick([{ value: 'check', detail: 'check for newer releases now' }, { value: 'on', detail: 'check automatically on start' }, { value: 'off', detail: 'disable automatic checks' }, { value: 'notes', detail: 'open release notes' }])
    if (noun === 'settings' && pos === 1) return pick(SETTINGS_CATEGORIES.map((c) => ({ value: c.id, detail: c.label })))
    if (noun === 'table' && words[1] === 'query') return pick(['-w', '-g', '--or', '-o', '--limit', '--fields', '--print-filter', '--count'].map((value) => ({ value })))
    const sub = cli.find((c) => c.name === noun)
    if (pos === 1 && sub?.subs.length) return pick(sub.subs.map((x) => ({ value: x.name, detail: x.detail })))
    return { from, candidates: [], items: [] }
  }

  // ---- the : dispatcher ----

  async run(input: string): Promise<void> {
    const s = this.store
    const line = input.trim().replace(/^:/, '').replace(/^qqq\s+/, '')
    const argv = shellSplit(line)
    const [cmd, ...rest] = argv
    if (!cmd) return
    const fail = (text: string) => {
      this.lastFailed = line
      s.flash(text, 'error')
    }
    try {
      switch (cmd) {
        case 'quit': case 'q': case 'exit': return s.requestQuit()
        case 'home': case 'reset': return s.reset()
        case 'back': return s.back()
        case 'help': return this.help()
        case 'menu': return this.menu()
        case 'settings': return this.settings(rest.join(' ') || undefined)
        case 'goto': case 'palette': return this.palette(rest.join(' ') || undefined)
        // :search <text> is the command-line form of the search (records through quick search, and everything else)
        // :search <text> is the command-line form of Search (F2: records through quick search); :find <text> the / search
        case 'search':
          if (!rest.some((a) => a.startsWith('-'))) return this.search(rest.join(' '))
          break
        case 'find':
          if (rest.length && !rest.some((a) => a.startsWith('-'))) return this.palette(rest.join(' '))
          break
        case 'view': return this.viewSettings()
        case 'lock': return this.lock()
        case 'saver': return saverCommand(s, rest, fail)
        case 'refresh': return s.screen?.refresh?.()
        case 'theme': {
          const name = rest[0]
          if (!name || !THEMES[name]) return fail(`themes: ${Object.keys(THEMES).join(', ')}`)
          s.setTheme(name)
          writeTheme(name)
          return s.flash(`theme ${name} (saved)`)
        }
        case 'ascii': s.setAscii(rest[0] !== 'off'); return s.flash(`ASCII glyphs ${s.settings.ascii ? 'on' : 'off'}`)
        case 'dates': try { return s.flash(datesCommand(s, rest)) } catch (e) { return fail(errorText(e)) }
        case 'linear': s.settings.linear = rest[0] !== 'off'; s.bump(); return s.flash(`linear layout ${s.settings.linear ? 'on' : 'off'}`)
        case 'shortcuts': return this.setShortcuts(rest[0] !== 'off')
        case 'mouse': return setMouseSetting(s, rest[0] === undefined ? !s.settings.mouse : rest[0] !== 'off')
        case 'images': return setImageSetting(s, rest[0], fail)
        case 'live': {
          if (rest[0] !== undefined && rest[0] !== 'on' && rest[0] !== 'off') return fail('live on|off')
          return setLiveSetting(s, rest[0] === undefined ? !s.settings.liveUpdates : rest[0] === 'on')
        }
        case 'notify': {
          const mode = rest[0] as NotifyMode | undefined
          if (!mode) return s.flash(`notifications: ${s.settings.notifications} · :notify desktop|bell|off`)
          if (!NOTIFY_MODES.includes(mode)) return fail('notify desktop|bell|off')
          return setNotifyMode(s, mode)
        }
        case 'notifications': return openNotifications(s)
        case 'tab': case 'tabs': return tabCommand(s, rest, fail)
        case 'restore': return setRestoreSetting(s, rest[0] === undefined ? !readRestoreSetting() : rest[0] !== 'off')
        case 'splash': return setSplashSetting(s, rest[0] === undefined ? !readSplash() : rest[0] !== 'off')
        case 'idle': {
          const m = Number(rest[0])
          if (!Number.isFinite(m)) return fail('idle <minutes>: 0 turns the screen saver timeout off')
          writeIdleMinutes(m)
          return s.flash(m ? `screen saver after ${m} idle minutes` : 'idle screen saver off')
        }
        case 'pin': return rest[0] === 'remove' ? this.removePin() : this.setPin()
        case 'filter': {
          const screen = s.screen as { kind?: string; setFilter?: (f: QueryFilter) => void; filterDialog?: () => void; meta?: { fields: Record<string, unknown> } } | undefined
          if (screen?.kind !== 'table') return fail(':filter works on a table grid')
          if (!rest.length) return screen.filterDialog?.()
          if (rest[0] === 'clear') return screen.setFilter?.({ criteria: [], booleanOperator: 'AND' })
          return screen.setFilter?.(buildFilter({ group: [rest.join(' ')], knownFields: Object.keys(screen.meta?.fields ?? {}) }))
        }
        case 'export': {
          const screen = s.screen as { kind?: string; exportAs?: (f: string) => void } | undefined
          if (screen?.kind !== 'table') return fail(':export works on a table grid')
          return screen.exportAs?.(rest[0] ?? 'csv')
        }
        case 'jobs': return this.jobs()
        case 'printjobs': return openPrintJobs(s)
        case 'print': {
          // `:print` and `:print <printer>` print what you see; `:print person 1 2`, `:print job list`
          // and the other CLI forms run the CLI command as before
          const cliForm = rest[0] !== undefined && (rest[0] === 'job' || rest[0] === 'record' || rest[0] === 'list' || rest[0] === 'text' || (Boolean(s.meta?.tables?.[rest[0]]) && rest.length > 1))
          if (!cliForm) return printScreen(s, rest.length ? rest.join(' ') : undefined)
          break
        }
        case 'audits': case 'audit': {
          const screen = s.screen as { kind?: string; openAudits?: () => void; tableName?: string } | undefined
          if (screen?.kind === 'record') return screen.openAudits?.()
          if (screen?.kind === 'table' && screen.tableName) return fail(`audits are per record: open a ${s.meta?.tables?.[screen.tableName]?.label ?? screen.tableName} record and press A (or :audits there)`)
          return fail(':audits works on a record (or :audit list <table> <key>)')
        }
        case 'dev': case 'developer': {
          const screen = s.screen as { kind?: string; openDeveloper?: () => void; tableName?: string } | undefined
          if (screen?.kind === 'record') return screen.openDeveloper?.()
          if (screen?.kind === 'table' && screen.tableName) return s.push(new TableDeveloperScreen(s, screen.tableName))
          return fail(':dev works on a record (scripts, panels) or a table (APIs)')
        }
        case 'tags': {
          if (!s.extensions.has('collaboration')) return fail(s.extensions.missing('collaboration'))
          const screen = s.screen as { kind?: string; openTags?: () => void } | undefined
          if (screen?.kind === 'record') return screen.openTags?.()
          return fail(':tags works on a record (qqq collab tags list <table> shows a vocabulary)')
        }
        case 'helpkeys': {
          s.helpKeys = !s.helpKeys
          return s.flash(`help-authoring mode ${s.helpKeys ? 'on: F1 shows every help slot\'s key' : 'off'}`)
        }
        case 'views': {
          const screen = s.screen as { kind?: string; savedViews?: () => void } | undefined
          if (screen?.kind === 'table') return screen.savedViews?.()
          return fail(':views works on a table grid')
        }
        case 'share': {
          const screen = s.screen as { kind?: string; shareEntry?: () => MenuEntry[] } | undefined
          const entry = screen?.kind === 'record' ? screen.shareEntry?.()[0] : undefined
          if (!entry) return fail(':share works on a record of a shareable table (saved reports, saved views)')
          if (entry.disabled) return fail(entry.disabled)
          return entry.run?.()
        }
        case 'actions': {
          if (s.screen) return actionsOverlay(s, s.screen)
          return
        }
        case 'undo': return rest[0] === 'list' ? undoList(s) : rest.length ? fail('undo | undo list') : undoLast(s)
        case 'doctor': case 'check': return this.doctor()
        case 'dashboards':
          if (!s.extensions.has('dashboards')) return fail(s.extensions.missing('dashboards'))
          return s.push(new DashboardsScreen(s))
        case 'studio':
          if (!s.extensions.has('studio')) return fail(s.extensions.missing('studio'))
          return s.push(new StudioScreen(s))
        case 'whatsnew': case 'changelog': case 'releases':
          return this.releaseNotes(rest[0])
        case 'update': case 'updates': {
          const arg = rest[0]?.toLowerCase()
          if (arg === 'on' || arg === 'off') return setUpdateCheckSetting(s, arg === 'on')
          if (arg === 'notes' || arg === '--notes') {
            this.releaseNotes()
            void runUpdateCheck(s, { force: true, announce: true })
            return
          }
          if (arg && arg !== 'check') return fail('updates [check|on|off|notes]')
          s.flash('checking for updates…')
          void runUpdateCheck(s, { force: true, announce: true })
          return
        }
        case 'profile': return rest[0] ? this.switchProfile(rest[0]) : this.chooseProfile()
        case 'servers': return this.servers()
        case 'keys': return keysCommand(s, rest, fail)
        case 'reader': return this.setReader(rest[0] === undefined ? !readerMode() : rest[0] !== 'off')
        case 'fkeys': {
          const mode = rest[0] as FKeyBarMode | undefined
          if (!mode) return s.flash(`F-key bar: ${describeFKeyBar(s.settings.fkeyBar ?? 'auto')} · :fkeys one|two|auto`)
          if (!FKEY_BAR_MODES.includes(mode)) return fail('fkeys one|two|auto')
          return setFKeyBar(s, mode)
        }
        case 'loading': {
          if (!rest.length) return s.flash(`loading progress: ${describeLoadSettings(s.settings.loading ?? DEFAULT_LOAD_SETTINGS)} · :loading dialog|bar|off, always|slow [ms]`)
          const next = applyLoadingArgs(s.settings.loading ?? DEFAULT_LOAD_SETTINGS, rest)
          if (typeof next === 'string') return fail(next)
          return this.setLoading(next)
        }
        case 'server': return rest[0] ? this.switchServer(rest[0]) : fail('server <url>')
        case 'signout': return this.signOut()
        case 'connection': return this.connection()
        case 'history': if (!rest.length) return openHistory(s)
          break
        case 'open': return rest[0] ? openTable(s, rest[0]) : fail('open <table>')
        case 'app': return rest[0] ? openApp(s, rest[0]) : fail('app <name>')
        case 'sql': return sqlCommand(s, line.replace(/^sql\b/, ''))
        case 'ask': {
          const question = line.replace(/^ask\b/, '').trim()
          return question ? s.openAssistant(question) : s.toggleAssistant()
        }
        case 'report':
          if (rest[0] === 'run' && rest[1] && !rest.includes('--format') && !rest.includes('--out')) return openReport(s, rest[1])
          break
        case 'record': return rest[0] && rest[1] ? openRecord(s, rest[0], rest[1]) : fail('record <table> <primaryKey>')
        case 'table':
          if (this.tableCommand(rest)) return
          break
        case 'process':
          if (rest[0] === 'run' && rest[1] && !rest.includes('--help')) {
            const opts = parseOptions(rest.slice(2))
            const values = Object.fromEntries((opts.v ?? []).map((p) => [p.split('=')[0]!, p.slice(p.indexOf('=') + 1)]))
            return openProcess(s, rest[1], { recordIds: opts.r?.[0]?.split(',').map((x) => x.trim()), values })
          }
          break
        case 'login': case 'logout': case 'ui':
          return fail(`${cmd} is not available inside the TUI; use the menu (Connection) instead`)
        default:
          break
      }
      await this.runCli(line, argv)
    } catch (e) {
      fail(errorText(e))
    }
  }

  /** `table query/get/create/update/delete` open screens; returns false for the rest (run by the CLI). */
  tableCommand(rest: string[]): boolean {
    const s = this.store
    const [verb, table, ...args] = rest
    if (!verb || !table || args.includes('--help') || args.includes('-h')) return false
    const opts = parseOptions(args)
    switch (verb) {
      case 'query': {
        if (opts['print-filter'] || opts.count || opts.output || opts.O || opts.json) return false
        const fields = Object.keys((s.meta?.tables?.[table] ? {} : {}))
        void fields
        const filter = buildFilter({ where: opts.w ?? opts.where, group: opts.g ?? opts.group, or: Boolean(opts.or), order: opts.o ?? opts.order })
        openTable(s, table, filter)
        return true
      }
      case 'get':
        if (!args[0]) return false
        openRecord(s, table, args[0])
        return true
      case 'create': {
        const initial = Object.fromEntries((opts.s ?? opts.set ?? []).map((p) => [p.split('=')[0]!, p.slice(p.indexOf('=') + 1)]))
        openForm(s, table, { mode: 'create', initial })
        return true
      }
      case 'update':
        if (!args[0]) return false
        openForm(s, table, { mode: 'edit', primaryKey: args[0] })
        return true
      case 'delete':
        if (!args[0]) return false
        if (!permits(s.meta?.tables?.[table] as never, 'delete')) {
          s.flash('you may not delete records of this table', 'error')
          return true
        }
        s.confirm(`Delete ${s.meta?.tables?.[table]?.label ?? table} ${args[0]}?`, () => s.run(s.client!.remove(table, args[0]), () => { history.record(s, changeEvent(s, 'Deleted', table, args[0])); s.flash(`deleted ${table} ${args[0]}`) }))
        return true
      default:
        return false
    }
  }

  /** Runs a CLI command in-process and shows its output in a pane. */
  async runCli(line: string, argv: string[]): Promise<void> {
    const s = this.store
    const screen = new OutputScreen(s, line)
    s.push(screen)
    const globals = s.target ? ['--profile', s.target.name] : []
    // an extension operation's JSON is drawn as rows and sub-tables (J shows it raw), not dumped on one line
    if (structuredOutput(argv, s.extensions.all().map((e) => e.name))) {
      let out = ''
      const code = await runCli([...globals, '--json', ...argv], { stdout: (t) => { out += t }, stderr: (t) => screen.append(t, true), isTTY: false })
      try {
        if (out.trim()) screen.setStructured(JSON.parse(out), out)
      } catch {
        screen.append(out)
      }
      screen.done(code)
      if (code !== 0) this.lastFailed = line
      return
    }
    const code = await runCli([...globals, ...argv], { stdout: (t) => screen.append(t), stderr: (t) => screen.append(t, true), isTTY: true })
    screen.done(code)
    if (code !== 0) this.lastFailed = line
  }

  /** Settings > Screen reader mode and `:reader on|off`: applies now and saves it for next time. */
  setReader(on: boolean): void {
    const s = this.store
    s.setScreenReader(on)
    try {
      writeScreenReader(on)
    } catch (e) {
      return s.error(e)
    }
    s.flash(on ? 'screen reader mode on (saved): linear layout, ASCII glyphs, no animation, the cursor follows the focused row' : 'screen reader mode off (saved)')
  }

  /** Settings > Loading progress and `:loading`: applies now and saves it for next time. */
  setLoading(next: LoadSettings): void {
    const s = this.store
    s.settings.loading = next
    s.bump()
    try {
      writeLoadSettings(next)
    } catch (e) {
      return s.error(e)
    }
    s.flash(`loading progress: ${describeLoadSettings(next)} (saved)`)
  }

  // ---- settings and connection ----

  setShortcuts(on: boolean): void {
    const s = this.store
    s.settings.singleKeys = on
    s.bump()
    s.flash(`single-key shortcuts ${on ? 'on' : 'off'}`)
    if ((s.version?.features ?? []).includes('preferences')) {
      s.client?.call('updatePreferenceSection', { path: { sectionName: 'keyboard' }, json: { values: { singleKeyShortcuts: on } } }).catch(() => undefined)
    }
  }

  setCopyCli(on: boolean): void {
    const s = this.store
    s.settings.copyCli = on
    const config = readConfig()
    config.ui = { ...config.ui, copyCliCommands: on }
    writeConfig(config)
    s.bump()
    s.flash(`CLI commands ${on ? 'are copied to the clipboard automatically' : 'are not copied automatically'}`)
  }

  setPin(): void {
    const s = this.store
    const ask = () => s.open(new PromptOverlay(s, 'Set a screen-lock PIN', `At least 4 characters. Only a salted hash is kept in ${join(configDir(), 'config.json')}.`, (pin) => {
      s.open(new PromptOverlay(s, 'Repeat the PIN', '', (again) => {
        if (pin !== again) return s.flash('the PINs differ; not set', 'error')
        try {
          setPin(pin)
          s.flash('PIN set; the screen lock asks for it')
        } catch (e) {
          s.flash(errorText(e), 'error')
        }
      }, '', { masked: true }))
    }, '', { masked: true }))
    if (hasPin()) s.confirm('A PIN is set. Replace it?', () => s.open(new PromptOverlay(s, 'Current PIN', '', (cur) => (removePin(cur) ? ask() : s.flash('wrong PIN', 'error')), '', { masked: true })))
    else ask()
  }

  removePin(): void {
    const s = this.store
    if (!hasPin()) return s.flash('no PIN is set')
    s.open(new PromptOverlay(s, 'Remove the PIN: current PIN', '', (cur) => {
      const ok = removePin(cur)
      s.flash(ok ? 'PIN removed' : 'wrong PIN', ok ? 'info' : 'error')
    }, '', { masked: true }))
  }

  jobs(): void {
    const s = this.store
    if (!(s.version?.features ?? []).includes('durableJobs')) return s.message('This server lists no jobs operations (no durableJobs feature).', 'info', 'Jobs')
    s.run(s.client!.data<{ jobs?: Array<{ jobId?: string; id?: string; label?: string; state?: string; processName?: string }> }>('listJobs', { query: { scope: 'mine' } }), (data) => {
      const jobs = data.jobs ?? []
      if (!jobs.length) return s.message('No jobs.', 'info', 'Jobs')
      s.open(new ChoiceOverlay(s, 'Jobs', jobs.map((j) => ({ label: `${j.label ?? j.processName ?? j.jobId ?? j.id}`, value: String(j.jobId ?? j.id), detail: j.state })), (id) => this.run(`job get ${id}`)))
    })
  }

  chooseProfile(): void {
    const s = this.store
    const config = readConfig()
    s.open(new ChoiceOverlay(s, 'Switch profile', Object.entries(config.profiles).map(([n, p]) => ({ label: n, value: n, detail: p.server + (n === s.target?.name ? '  (current)' : '') })), (n) => this.switchProfile(n)))
  }

  switchProfile(name: string): void {
    const s = this.store
    const p = readConfig().profiles[name]
    if (!p) return s.flash(`no profile ${name}`, 'error')
    this.reconnect({ name, server: p.server })
  }

  switchServer(url: string): void {
    try {
      const origin = new URL(url).origin
      const existing = Object.entries(readConfig().profiles).find(([, p]) => p.server === origin)
      this.reconnect({ name: existing?.[0] ?? new URL(origin).host.replace(/[^A-Za-z0-9.-]+/g, '-'), server: origin })
    } catch {
      this.store.flash(`not a URL: ${url}`, 'error')
    }
  }

  reconnect(target: { name: string; server: string }): void {
    const s = this.store
    const deps = s.signInDeps
    if (!deps) return s.flash('cannot switch here', 'error')
    s.dispose()
    realtimeEvents.reset()
    s.client = undefined
    s.meta = undefined
    s.sidebar = undefined
    s.assistant = undefined
    s.assistantOpen = false
    s.overlays = []
    history.record(s, { kind: 'server', summary: `Switched to ${target.name} (${target.server})`, command: `:profile ${target.name}` })
    // the footer names the server being connected to, not the one left
    Object.assign(s.status, { server: target.server, profile: target.name, short: undefined, user: '', userId: undefined, auth: '', apiVersion: '…', pingMs: null, stream: 'off', jobs: 'n/a', lastEvent: 'no events yet' })
    s.clearTabs()
    const screen = new SignInScreen(s, deps, target)
    s.push(screen)
    screen.choose(target)
  }

  signOut(): void {
    const s = this.store
    const deps = s.signInDeps
    const target = s.target
    if (!deps || !target) return
    type Login = Awaited<ReturnType<typeof import('@qrun-io/qqq-core')['readLogin']>>
    const openProviderLogout = async (url: string): Promise<string> => {
      const { redactUrl } = await import('@qrun-io/qqq-ui-api-client')
      if (process.env.QQQ_UI_NO_BROWSER !== '1') {
        const { openInBrowser } = await import('@qrun-io/qqq-cli/browser-login')
        openInBrowser(url)
      }
      // shown redacted: never an id_token_hint or another token in the status line
      return redactUrl(url)
    }
    // local: every store, checked; a failure is shown, never hidden behind "signed out"
    const finish = (remoteNote: string) => {
      void (async () => {
        const { describeLocalFailure, removeStoredLogin } = await import('@qrun-io/qqq-core')
        const { redactedErrorText } = await import('@qrun-io/qqq-ui-api-client')
        let failure: string | undefined
        try {
          const local = await removeStoredLogin(deps.secrets(), target)
          if (local.outcome === 'failed') failure = describeLocalFailure(local)
        } catch (e) {
          failure = redactedErrorText(e)
        }
        const env = process.env.QQQ_TOKEN ? '; QQQ_TOKEN is set and stays active (environment override)' : ''
        const note = failure
          ? `sign-out incomplete: the stored sign-in could not be removed from this device (${failure}); ${remoteNote}${env}`
          : `${remoteNote}${env}`
        history.record(s, { kind: 'auth', summary: failure ? `Sign-out of ${target.server} incomplete: the stored sign-in could not be removed` : `Signed out of ${target.server}` })
        s.dispose()
        realtimeEvents.reset()
        s.client = undefined
        s.meta = undefined
        s.sidebar = undefined
        s.assistant = undefined
        s.assistantOpen = false
        s.overlays = []
        s.clearTabs()
        s.push(new SignInScreen(s, deps, target, note))
        if (failure) s.message(`The stored sign-in for ${target.server} could not be removed and is still on this device:\n${failure}\n\nFix the keyring and sign out again.`, 'error', 'Sign-out incomplete')
      })()
    }
    // remote: exactly the stored server session (its cookie), never QQQ_TOKEN; the answer is validated
    const endServerSession = async (login: Login): Promise<{ ok: boolean; note: string; endSessionUrl?: string }> => {
      if (login?.kind !== 'session') return { ok: true, note: 'signed out' }
      const { endStoredSession } = await import('@qrun-io/qqq-core')
      const result = await endStoredSession(target.server, login, TUI_CHANNEL, deps.fetch)
      if (result.outcome === 'already-expired') return { ok: true, note: 'signed out (server session already expired)' }
      if (result.outcome === 'failed') return { ok: false, note: `signed out locally; warning: server logout failed (${result.error ?? 'unknown error'})` }
      return { ok: true, note: 'signed out', endSessionUrl: result.response?.endSessionUrl }
    }
    const skipProvider = '; the provider session was not ended because the server session could not be ended'
    import('@qrun-io/qqq-core').then(({ readLogin }) => readLogin(deps.secrets(), target)).then((login) => {
      if (login?.kind === 'oauth') {
        type How = 'here' | 'provider'
        s.open(new ChoiceOverlay<How>(s, `Sign out of ${target.server}`, [
          { label: 'Sign out here', value: 'here', detail: 'forget the sign-in' },
          { label: 'Sign out and end the provider session', value: 'provider', detail: 'revoke, end-session in the browser' },
        ], (how) => {
          if (how === 'here') return finish('signed out')
          void (async () => {
            const { revokeToken, endSessionUrl, redactedErrorText } = await import('@qrun-io/qqq-ui-api-client')
            let note = 'signed out'
            try {
              if (login.tokens.refreshToken) await revokeToken(login.config, login.tokens.refreshToken, 'refresh_token', deps.fetch)
            } catch (e) {
              note = `signed out; revoking at the provider failed: ${redactedErrorText(e)}`
            }
            // client_id only: an id_token_hint would put the ID token in the URL, the browser opener and this status line
            const url = await endSessionUrl(login.config, {}, deps.fetch).catch(() => undefined)
            if (url) note += `; ending the provider session in the browser (${await openProviderLogout(url)})`
            else note += '; the provider publishes no end-session address'
            finish(note)
          })()
        }))
        return
      }
      if (login?.kind === 'session' && login.authType === 'OAUTH2') {
        type How = 'here' | 'provider'
        s.open(new ChoiceOverlay<How>(s, `Sign out of ${target.server}`, [
          { label: 'Sign out here', value: 'here', detail: 'end the server session' },
          { label: 'Sign out and end the provider session', value: 'provider', detail: 'end server session + OIDC logout in browser' },
        ], (how) => {
          void (async () => {
            const serverResult = await endServerSession(login)
            if (how === 'here') return finish(serverResult.note)
            if (!serverResult.ok) return finish(serverResult.note + skipProvider)
            let note = serverResult.note
            try {
              let url = serverResult.endSessionUrl
              if (!url) {
                const { endSessionUrl, getAuthenticationMetaData } = await import('@qrun-io/qqq-ui-api-client')
                const meta = await getAuthenticationMetaData(target.server, deps.fetch)
                const values = (meta.values ?? {}) as Record<string, unknown>
                const nativeSession = (values.nativeSessionLogin ?? {}) as Record<string, unknown>
                const issuer = [nativeSession.issuer, values.issuer, values.baseUrl].find((v): v is string => typeof v === 'string' && v.trim().length > 0)
                const clientId = [values.clientId, values.nativeClientId].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? ''
                if (issuer) url = await endSessionUrl({ issuer, clientId, scope: '' }, {}, deps.fetch)
              }
              if (url) note += `; ending the provider session in the browser (${await openProviderLogout(url)})`
              else note += '; the provider publishes no end-session address'
            } catch (e) {
              const { redactedErrorText } = await import('@qrun-io/qqq-ui-api-client')
              note += `; could not open provider logout: ${redactedErrorText(e)}`
            }
            finish(note)
          })()
        }))
        return
      }
      if (login?.kind === 'session' && login.authType === 'AUTH_0') {
        type How = 'here' | 'provider'
        s.open(new ChoiceOverlay<How>(s, `Sign out of ${target.server}`, [
          { label: 'Sign out here', value: 'here', detail: 'end the server session' },
          { label: 'Sign out and end the Auth0 session', value: 'provider', detail: 'v2/logout in the browser' },
        ], (how) => {
          void (async () => {
            const serverResult = await endServerSession(login)
            if (how === 'here') return finish(serverResult.note)
            if (!serverResult.ok) return finish(serverResult.note + skipProvider)
            let note = serverResult.note
            try {
              const [{ getAuthenticationMetaData }, { auth0LogoutUrl, auth0Values }] = await Promise.all([import('@qrun-io/qqq-ui-api-client'), import('./auth0')])
              const url = serverResult.endSessionUrl ?? auth0LogoutUrl(auth0Values((await getAuthenticationMetaData(target.server, deps.fetch)).values as Record<string, unknown> | undefined))
              note += `; ending the Auth0 session in the browser (${await openProviderLogout(url)})`
            } catch (e) {
              const { redactedErrorText } = await import('@qrun-io/qqq-ui-api-client')
              note += `; could not open Auth0 logout: ${redactedErrorText(e)}`
            }
            finish(note)
          })()
        }))
        return
      }
      s.confirm(`Sign out of ${target.server}?`, () => {
        void endServerSession(login).then((res) => finish(res.note))
      })
    }).catch((e) => s.error(e))
  }

  connectionText(): string {
    const s = this.store
    const v = s.version
    const age = s.client?.metaDataFetchedAt ? `${Math.round((Date.now() - s.client.metaDataFetchedAt) / 1000)} s ago` : 'unknown'
    return [
      `server       ${s.status.server}`,
      `profile      ${s.status.profile}`,
      `user         ${s.status.user || '(unknown)'} (${s.status.auth})`,
      `UI API       ${v?.apiVersion ?? '?'}`,
      `features     ${(v?.features ?? []).join(', ')}`,
      `extensions   ${s.extensions.all().map((e) => `${e.name} ${e.version}`).join(', ') || 'none'}`,
      `ping         ${s.status.pingMs === null ? '--' : `${s.status.pingMs.toFixed(0)} ms`}`,
      `stream       ${s.status.stream} · last event: ${s.status.lastEvent}`,
      `metadata     generation ${String(s.meta?.metaDataGeneration ?? '?')} · fetched ${age}`,
      `client       qqq ui ${s.status.build}`,
    ].join('\n')
  }

  connection(): void {
    this.store.message(this.connectionText(), 'info', 'Connection')
  }

  /** Every command-center entry for the current context. */
  entries(filterText = ''): MenuEntry[] {
    const s = this.store
    const meta = s.meta
    const out: MenuEntry[] = withPrintEntry(s, [...(s.screen?.menu?.() ?? [])])
    out.push({ section: 'Context', label: 'Back', key: 'Esc', command: 'back', run: () => s.back() })
    // Go to
    out.push({ section: 'Go to', label: 'Reset: go to the home screen', key: 'F10', command: 'reset', detail: 'refreshes metadata, keeps the session', run: () => s.reset() })
    // places, records and commands are found with / (one home); the menu keeps the way there
    out.push({ section: 'Go to', label: 'Search records (quick search)…', key: 'F2', command: 'search <text>', run: () => this.search() })
    out.push({ section: 'Go to', label: 'Find apps, tables, processes, records, commands…', key: '/', command: 'find <text>', run: () => this.palette() })
    // the apps and recent records as groups of Go to (F9 shows five and more…, which opens the whole list)
    for (const n of ((meta?.appTree ?? []) as Array<{ type: string; name: string; label: string }>).filter((x) => x.type === 'APP')) out.push({ id: `app:${n.name}`, section: 'Go to', group: 'Apps', label: n.label, command: `app ${n.name}`, run: () => openApp(s, n.name) })
    try {
      for (const r of s.client ? readRecents(s.client.server).slice(0, 15) : []) {
        const where = r.table ? meta?.tables?.[r.table]?.label ?? r.table : 'process'
        if (r.kind === 'record' && r.table) out.push({ id: `recent:${r.table}:${r.key}`, section: 'Go to', group: 'Recent', label: `${where} › ${r.label}`, run: () => openRecord(s, r.table!, r.key) })
        else if (r.kind === 'table' && r.table) out.push({ id: `recent:table:${r.table}`, section: 'Go to', group: 'Recent', label: r.label, detail: 'table', run: () => openTable(s, r.table!) })
        else if (r.kind === 'process' && r.name) out.push({ id: `recent:process:${r.name}`, section: 'Go to', group: 'Recent', label: r.label, detail: 'process', run: () => openProcess(s, r.name!) })
      }
    } catch {
      // no recents
    }
    out.push({ section: 'Go to', label: 'Favorites', disabled: s.extensions.has('collaboration') ? 'not yet implemented in qqq ui (use :api)' : 'needs the collaboration extension' })
    // Work
    out.push({ section: 'Work', label: 'Jobs', detail: `active ${s.status.jobs}`, command: 'jobs', disabled: (s.version?.features ?? []).includes('durableJobs') ? undefined : 'n/a: the server lists no jobs', run: () => this.jobs() })
    if (s.extensions.has('dashboards')) out.push({ section: 'Work', label: 'My Dashboards', command: 'dashboards', run: () => s.push(new DashboardsScreen(s)) })
    if (s.extensions.has('studio')) out.push({ section: 'Work', label: 'Studio', command: 'studio', run: () => s.push(new StudioScreen(s)) })
    out.push({ section: 'Work', label: 'Print jobs', detail: s.status.print, command: 'printjobs', disabled: s.extensions.has('printing') ? undefined : 'needs the printing extension', run: () => openPrintJobs(s) })
    out.push({ id: 'work:notifications', section: 'Work', label: 'Notifications', detail: `${s.notifications.unread()} unread`, command: 'notifications', run: () => openNotifications(s) })
    out.push({ section: 'Work', label: 'Alerts (server inbox)', disabled: s.extensions.has('alerts') ? 'not yet implemented in qqq ui (use :api)' : 'needs the alerts extension' })
    out.push({ section: 'Work', label: 'My work', disabled: s.extensions.has('collaboration') ? 'not yet implemented in qqq ui (use :api)' : 'needs the collaboration extension' })
    const lastUndo = undoEntries(s).at(-1)
    out.push({ section: 'Work', label: 'Undo the last change', key: 'Ctrl+Z', command: 'undo', detail: lastUndo ? undoLabel(lastUndo) : undefined, disabled: lastUndo ? undefined : 'nothing saved yet this session', run: () => undoLast(s) })
    out.push({ section: 'Work', label: 'Undo history', command: 'undo list', detail: `${undoEntries(s).length} saved change${undoEntries(s).length === 1 ? '' : 's'}`, disabled: lastUndo ? undefined : 'nothing saved yet this session', run: () => undoList(s) })
    out.push({ id: 'work:newtab', section: 'Work', label: 'New tab', key: 'Ctrl+T', command: 'tab new', detail: `${s.tabs.length} open; Ctrl+PgUp/PgDn or Alt+←/→ switch`, run: () => newTab(s) })
    if (s.tabs.length > 1) {
      out.push({ id: 'work:closetab', section: 'Work', label: 'Close this tab', key: 'Ctrl+W', command: 'tab close', run: () => closeTab(s) })
      s.tabs.forEach((t, i) => { if (i !== s.activeTab) out.push({ id: `work:tab:${i}`, section: 'Work', label: `Go to tab ${i + 1}: ${tabTitle(s, t)}`, command: `tab ${i + 1}`, run: () => gotoTab(s, i + 1) }) })
    }
    out.push({ section: 'Work', label: 'History', command: 'history', detail: 'everything you did, CLI and TUI', run: () => openHistory(s) })
    out.push(...sqlMenuEntries(s))
    out.push({ id: 'work:assistant', section: 'Work', label: 'Assistant', key: 'F12', command: 'ask <question>', detail: 'F12 assistant (Ctrl+G too): ask about your data, with this screen as context', disabled: s.extensions.has('assistant') ? undefined : 'needs the assistant extension (qbit-assistant)', run: () => s.openAssistant() })
    for (const e of s.extensions.all()) out.push({ section: 'Work', label: `Extension: ${e.name} ${e.version}`, detail: e.description, command: `api --list`, run: () => s.message(`${e.name} ${e.version}\n${e.description ?? ''}\nPath: ${e.pathPrefix ?? ''}\nIts panels are not drawn by this TUI yet; its operations are reachable with :api.`, 'info', 'Extension') })
    // Connection
    out.push({ section: 'Connection', label: `Server ${s.status.server}`, detail: `UI API ${s.status.apiVersion}`, command: 'connection', run: () => this.connection() })
    out.push({ section: 'Connection', label: `Profile ${s.status.profile}`, detail: s.status.user, run: () => this.connection() })
    out.push({ section: 'Connection', label: `Stream ${s.status.stream}`, detail: `ping ${s.status.pingMs === null ? '--' : s.status.pingMs.toFixed(0) + ' ms'}`, run: () => this.connection() })
    out.push({ section: 'Connection', label: 'Servers…', key: 'Ctrl+O', command: 'servers', detail: 'saved profiles: switch, add, edit', run: () => this.servers() })
    out.push({ section: 'Connection', label: 'Switch profile…', command: 'profile', run: () => this.chooseProfile() })
    out.push({ section: 'Connection', label: 'Connect to another server…', command: 'server <url>', run: () => s.open(new PromptOverlay(s, 'Connect to a server', 'The server URL.', (u) => this.switchServer(u.trim()), 'http://localhost:8077')) })
    out.push({ section: 'Connection', label: 'Refresh metadata', key: 'Ctrl+R', run: () => s.reloadMetadata() })
    out.push({
      section: 'Connection', label: 'Copy connection details', run: () => {
        const text = this.connectionText()
        const how = s.copyText(text)
        if (how) s.flash(`copied connection details (${how})`)
        else s.message(text, 'info', 'Connection (select the text to copy)')
      },
    })
    out.push({ section: 'Connection', label: 'Sign out', command: 'signout', run: () => this.signOut() })
    // Settings (indexed for F9 global search, Ctrl+K palette, and direct entry; F9 › Settings opens SettingsOverlay)
    out.push({ id: 'settings:theme', section: 'Settings', label: `Theme: ${s.settings.theme}`, command: 'theme <name>', run: () => this.themePicker() })
    out.push({ section: 'Settings', label: 'View settings for this screen', key: 'v', command: 'view', run: () => this.viewSettings() })

    // Appearance
    const fkeyMode = s.settings.fkeyBar ?? 'auto'
    out.push({ id: 'settings:fkeys', section: 'Settings', label: `F-key bar: ${fkeyMode}`, command: 'fkeys one|two|auto', detail: describeFKeyBar(fkeyMode).replace(new RegExp(`^${fkeyMode}\\s*`, 'i'), '').replace(/^\((.+)\)$/, '$1'), run: () => s.open(new ChoiceOverlay<FKeyBarMode>(s, 'F-key bar', FKEY_BAR_MODES.map((m) => ({ label: m, value: m, detail: describeFKeyBar(m) })), (m) => setFKeyBar(s, m), 'Enter chooses')) })
    out.push({ section: 'Settings', label: `Linear layout: ${s.settings.linear ? 'on' : 'off'}`, command: `linear ${s.settings.linear ? 'off' : 'on'}`, detail: 'one region at a time, no sidebar', run: () => { s.settings.linear = !s.settings.linear; s.bump() } })
    out.push({ section: 'Settings', label: `ASCII glyphs: ${s.settings.ascii ? 'on' : 'off'}`, command: `ascii ${s.settings.ascii ? 'off' : 'on'}`, detail: 'plain ASCII borders instead of box drawing', run: () => s.setAscii(!s.settings.ascii) })
    const images = readImageSetting()
    out.push({ id: 'settings:images', section: 'Settings', label: `Image display: ${images}`, command: 'images auto|kitty|iterm|off', detail: describeImages(images).replace(new RegExp(`^${images}:\\s*`, 'i'), ''), run: () => s.open(new ChoiceOverlay<ImageSetting>(s, 'Image display', IMAGE_SETTINGS.map((m) => ({ label: m, value: m, detail: describeImages(m) })), (m) => setImageSetting(s, m), 'Enter chooses')) })

    // Input & navigation
    out.push({ section: 'Settings', label: `Single-key shortcuts: ${s.settings.singleKeys ? 'on' : 'off'}`, command: `shortcuts ${s.settings.singleKeys ? 'off' : 'on'}`, detail: 'e, n, d, v, j/k without modifiers', run: () => this.setShortcuts(!s.settings.singleKeys) })
    out.push({ id: 'settings:mouse', section: 'Settings', label: `Mouse: ${s.settings.mouse ? 'on' : 'off'}`, command: `mouse ${s.settings.mouse ? 'off' : 'on'}`, detail: s.settings.mouse ? 'turn off for plain terminal text selection' : 'turn on for clicks and scroll wheel', run: () => setMouseSetting(s, !s.settings.mouse) })
    out.push({ id: 'settings:keys', section: 'Settings', label: `Key bindings (keys.json): ${s.userKeys.bindings.length}`, command: 'keys', detail: ':keys reload · :keys edit', run: () => void this.run('keys') })
    out.push({ id: 'settings:reader', section: 'Settings', label: `Screen reader mode: ${readerMode() ? 'on' : 'off'}`, command: `reader ${readerMode() ? 'off' : 'on'}`, detail: 'linear layout, ASCII, cursor on focused row', run: () => this.setReader(!readerMode()) })

    // Notifications & live
    out.push({ id: 'settings:live', section: 'Settings', label: `Live updates: ${s.settings.liveUpdates ? 'on' : 'off'}`, command: `live ${s.settings.liveUpdates ? 'off' : 'on'}`, detail: 'open grids and records refresh on remote changes', run: () => setLiveSetting(s, !s.settings.liveUpdates) })
    const notifyMode = s.settings.notifications ?? 'desktop'
    out.push({ id: 'settings:notify', section: 'Settings', label: `Notifications: ${notifyMode}`, command: 'notify desktop|bell|off', detail: describeNotifyMode(notifyMode).replace(/^desktop notification\s*/i, ''), run: () => s.open(new ChoiceOverlay<NotifyMode>(s, 'Notifications', NOTIFY_MODES.map((m) => ({ label: m, value: m, detail: describeNotifyMode(m) })), (m) => setNotifyMode(s, m), 'Enter chooses')) })

    // Loading progress
    const loading = s.settings.loading ?? DEFAULT_LOAD_SETTINGS
    out.push({ id: 'settings:loading', section: 'Settings', label: `Loading progress: ${loading.mode === 'modal' ? 'dialog' : loading.mode}`, command: 'loading dialog|bar|off', detail: describeLoadMode(loading.mode), run: () => s.open(new ChoiceOverlay<LoadMode>(s, 'Loading progress', LOAD_MODES.map((m) => ({ label: m === 'modal' ? 'dialog' : m, value: m, detail: describeLoadMode(m) })), (m) => this.setLoading({ ...loading, mode: m }), 'while a screen loads its parts (a record: its child lists, widgets…)', LOAD_MODES.indexOf(loading.mode))) })
    out.push({ id: 'settings:loading-when', section: 'Settings', label: `Show loading progress: ${loading.onlyWhenSlow ? 'only when slow' : 'always'}`, command: 'loading always|slow', disabled: loading.mode === 'off' ? 'loading progress is off' : undefined, run: () => s.open(new ChoiceOverlay<boolean>(s, 'Show loading progress', [{ label: 'only when a page is slow', value: true, detail: `after ${formatMs(loading.slowMs)}` }, { label: 'always', value: false, detail: 'from the first request' }], (slow) => this.setLoading({ ...loading, onlyWhenSlow: slow }), '', loading.onlyWhenSlow ? 0 : 1)) })
    out.push({ id: 'settings:loading-slow', section: 'Settings', label: `Slow page threshold: over ${formatMs(loading.slowMs)}`, command: 'loading slow <ms>', disabled: loading.mode === 'off' ? 'loading progress is off' : !loading.onlyWhenSlow ? 'showing always' : undefined, run: () => s.open(new PromptOverlay(s, 'A page is slow after', 'milliseconds (750) or seconds (1.5s)', (v) => {
      const ms = parseSlowMs(v)
      if (ms === undefined) return s.flash('a number of milliseconds (750) or seconds (1.5s)', 'error')
      this.setLoading({ ...loading, onlyWhenSlow: true, slowMs: ms })
    }, String(loading.slowMs))) })

    // Startup & updates
    const splash = readSplash()
    out.push({ id: 'settings:splash', section: 'Settings', label: `Splash on start: ${splash ? 'on' : 'off'}`, command: `splash ${splash ? 'off' : 'on'}`, detail: 'Query animation and boot steps', run: () => setSplashSetting(s, !splash) })
    const restore = readRestoreSetting()
    out.push({ id: 'settings:restore', section: 'Settings', label: `Reopen last session on start: ${restore ? 'on' : 'off'}`, command: `restore ${restore ? 'off' : 'on'}`, detail: 'restore tabs and screens (--fresh skips once)', run: () => setRestoreSetting(s, !restore) })
    const updCheck = s.settings.updateCheck ?? updateCheckEnabled()
    out.push({ id: 'settings:updates', section: 'Settings', label: `Check for updates on start: ${updCheck ? 'on' : 'off'}`, command: `updates ${updCheck ? 'off' : 'on'}`, detail: 'checks whether a newer qqq release is available', run: () => setUpdateCheckSetting(s, !updCheck) })

    // Security & screen saver
    out.push({ section: 'Settings', label: 'Lock screen now', command: 'lock', run: () => this.lock() })
    let idle = 0
    try { idle = readIdleMinutes() } catch { idle = 0 }
    out.push({ section: 'Settings', label: `Idle timeout: ${idle ? `${idle} min` : 'off'}`, command: 'idle <minutes>', run: () => s.open(new PromptOverlay(s, 'Screen saver after idle minutes', '0 turns it off.', (v) => void this.run(`idle ${v}`), String(idle))) })
    out.push({ section: 'Settings', label: hasPin() ? 'Change lock PIN' : 'Set lock PIN', command: 'pin', run: () => this.setPin() })
    if (hasPin()) out.push({ section: 'Settings', label: 'Remove lock PIN', command: 'pin remove', run: () => this.removePin() })
    out.push(...saverMenuEntries(s))

    // Files & server
    const fp = readFilePreferences()
    out.push({ section: 'Settings', label: `Download folder: ${fp.downloadDir ?? '~/Downloads'}`, detail: fp.downloadDir ? undefined : 'last used, else ~/Downloads', run: () => chooseFolder(s, 'Default download folder', startDirForSave(fp), (dir) => { writeFilePreferences({ downloadDir: dir }); s.flash(`downloads go to ${dir}`) }) })
    out.push({ section: 'Settings', label: `Download mode: ${fp.downloadMode === 'silent' ? 'silent' : 'ask every time'}`, detail: fp.downloadMode === 'silent' ? 'saves straight to download folder' : 'prompts for path each time', run: () => { writeFilePreferences({ downloadMode: fp.downloadMode === 'silent' ? 'ask' : 'silent' }); s.flash('download mode changed') } })
    out.push({ section: 'Settings', label: `Upload folder: ${fp.uploadDir ?? '(current)'}`, detail: fp.uploadDir ? undefined : 'last used, else working directory', run: () => chooseFolder(s, 'Default upload folder', startDirForUpload(fp), (dir) => { writeFilePreferences({ uploadDir: dir }); s.flash(`uploads start in ${dir}`) }) })
    out.push({ section: 'Settings', label: `Auto-copy CLI commands: ${s.settings.copyCli ? 'on' : 'off'}`, detail: 'copy CLI equivalents to clipboard automatically', run: () => this.setCopyCli(!s.settings.copyCli) })
    out.push({ section: 'Settings', label: 'Server preferences…', disabled: (s.version?.features ?? []).includes('preferences') ? undefined : 'the server has no preferences', run: () => this.prefs() })
    // Help
    out.push({ section: 'Help', label: 'Keyboard reference', key: 'F1 ?', command: 'help', run: () => this.help() })
    const up = s.updateStatus
    out.push({ id: 'help:whatsnew', section: 'Help', label: "Release notes (What's new)", command: 'whatsnew', detail: up?.updateAvailable ? `update ${up.latest} available!` : `qqq ${CLI_VERSION}`, run: () => this.releaseNotes() })
    out.push({
      id: 'help:update',
      section: 'Help',
      label: 'Check for updates',
      command: 'update',
      detail: s.updateChecking ? 'checking…' : up?.updateAvailable ? `${up.latest} available (${up.upgradeCommand})` : up && !up.error ? `up to date (${up.current})` : `installed ${CLI_VERSION}`,
      run: () => { s.flash('checking for updates…'); void runUpdateCheck(s, { force: true, announce: true }) },
    })
    out.push({ section: 'Help', label: 'Check my terminal', command: 'doctor', run: () => this.doctor() })
    out.push({ section: 'Help', label: `Help-authoring mode (show help slot keys)`, detail: this.store.helpKeys ? 'on' : 'off', command: 'helpkeys', run: () => { this.store.helpKeys = !this.store.helpKeys; this.store.flash(`help-authoring mode ${this.store.helpKeys ? 'on' : 'off'}`) } })
    const updateSummary = up?.updateAvailable
      ? `\nUpdate available: ${up.latest} (${up.upgradeCommand})`
      : up && !up.error
        ? `\nUp to date (latest ${up.latest})`
        : ''
    out.push({ section: 'Help', label: 'About', run: () => s.message(`${productName()} ${s.status.build}\nOpenTUI 0.8.1 (React) on Bun ${typeof Bun !== 'undefined' ? Bun.version : '?'}\nUI API ${s.status.apiVersion} at ${s.status.server}${updateSummary}`, 'info', `About ${brand()}`) })
    out.push({ section: 'Help', label: 'Quit', key: 'F10', command: 'quit', run: () => s.requestQuit() })
    return out
  }

  /** Opens the running release notes screen (optionally jumping to a specific version). */
  releaseNotes(version?: string): void {
    const s = this.store
    const top = s.screen
    if (top?.kind === 'release-notes' && !version) return
    s.push(new ReleaseNotesScreen(s, { version }))
  }

  /** The terminal check in a dialog; live tmux fixes asked one by one. */
  doctor(): void {
    const s = this.store
    const report = checkEnvironment({ columns: s.width, rows: s.height })
    s.message(formatReport(report), 'info', 'Terminal check')
    const fixes = report.findings.filter((f) => f.live)
    const next = (i: number) => {
      const f = fixes[i]
      if (!f) return
      s.confirm(`${f.message} Fix for this tmux server now?`, () => { applyLiveFix(f); s.flash('fixed for this tmux server'); next(i + 1) }, () => next(i + 1))
    }
    next(0)
  }

  themePicker(): void {
    const s = this.store
    const names = Object.keys(THEMES)
    s.open(new ChoiceOverlay(s, 'Theme', Object.values(THEMES).map((t) => ({ label: t.label, value: t.name, detail: t.name === s.settings.theme ? 'current' : t.name })), (name) => {
      s.setTheme(name)
      const profile = s.target?.name
      if (!profile) {
        writeTheme(name)
        return s.flash(`theme ${name} (saved)`)
      }
      s.open(new ChoiceOverlay<'all' | 'profile'>(s, `Keep ${name} for`, [
        { label: 'Every profile', value: 'all', detail: 'unless a profile has its own' },
        { label: `This profile only (${profile})`, value: 'profile' },
      ], (where) => {
        writeTheme(name, where === 'profile' ? { profile } : {})
        s.flash(`theme ${name} saved ${where === 'profile' ? `for ${profile}` : 'for every profile'}`)
      }))
    }, 'saved for next time', Math.max(0, names.indexOf(s.settings.theme))))
  }

  prefs(): void {
    const s = this.store
    s.run(s.client!.data<{ sections?: Array<{ name: string; label: string; description?: string }> }>('listPreferenceSections'), (data) => {
      s.open(new ChoiceOverlay(s, 'Preferences', (data.sections ?? []).map((x) => ({ label: x.label, value: x.name, detail: x.description })), (name) => void this.run(`prefs get ${name}`)))
    })
  }
}

/**
 * Whether a `:` command is an extension operation (`alerts get-inbox`, `collab get-records-tasks
 * customer 1`, `api <operationId>`) whose JSON the TUI draws itself; not when an output format,
 * a query or a file is asked for, and not for the first-class commands that print their own tables.
 */
export function structuredOutput(argv: string[], installed: string[]): boolean {
  const [noun, verb] = argv
  if (!noun || !verb || verb.startsWith('-')) return false
  if (argv.some((a) => /^(-O|--output|--json|-Q|--query|-o|--out|--fields|-h|--help|--list|-l)(=|$)/.test(a))) return false
  if (noun === 'api') return true
  const nouns = new Set([...installed, ...installed.map((n) => (n === 'collaboration' ? 'collab' : n))])
  return nouns.has(noun) && /^(get|post|put|patch|delete)-/.test(verb)
}

/** Parses `-w a -w b --or -o x` style options into lists (flags become ['true']). */
export function parseOptions(args: string[]): Record<string, string[] | undefined> {
  const out: Record<string, string[]> = {}
  const flags = new Set(['or', 'print-filter', 'count', 'all', 'json', 'yes', 'y'])
  const takesValue = new Set(['o', 'order', 'l', 'limit', 'skip', 'fields', 'f', 'r', 'records', 'output', 'O'])
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const m = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/.exec(a)
    if (!m) continue
    const name = m[1]!
    if (m[2] !== undefined) (out[name] ??= []).push(m[2])
    else if (takesValue.has(name) && i + 1 < args.length) {
      // -o -id: a sort value may itself start with a dash; repeated values follow while they are not options
      ;(out[name] ??= []).push(args[++i]!)
      while (name.startsWith('o') && i + 1 < args.length && /^-?[A-Za-z_][\w.]*$/.test(args[i + 1]!) && !/^-[a-zA-Z]$/.test(args[i + 1]!) && !/^--/.test(args[i + 1]!)) out[name]!.push(args[++i]!)
    } else if (flags.has(name) || i + 1 >= args.length || /^-/.test(args[i + 1]!)) (out[name] ??= []).push('true')
    else {
      // multi-value options (-w a b) take every following non-option argument
      const values: string[] = []
      while (i + 1 < args.length && !/^-[A-Za-z-]/.test(args[i + 1]!)) values.push(args[++i]!)
      ;(out[name] ??= []).push(...values)
    }
  }
  return out
}

export function installCommands(store: AppStore): void {
  const commands = new Commands(store)
  store.commandsImpl = () => commands
}
