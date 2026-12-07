/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Reopening the last session: the tabs, each tab's stack as restore targets (what a screen needs to
 * be opened again, never its state) and the tab in front, saved per profile in the state directory
 * (not in config.json: it changes on every navigation). It is written when quitting and, debounced,
 * whenever the set of screens changes, so a crash loses little.
 *
 * Restoring runs after connect, through the navigation helpers (nav.ts), so permissions apply as
 * for a person opening the same screens. Only the tab in front is built at once, with its whole
 * stack (the last STACK_CAP screens, on Home), so Esc goes back through real screens; the other tabs
 * keep their saved stack as `pending` and build it the first time they are shown. A target that no
 * longer opens (record deleted, table gone, no permission) is dropped, and one flash line says so.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readConfig, stateDir, writeConfig } from '@qrun-io/qqq-core'
import type { QueryFilter } from '@qrun-io/qqq-core'
import { openApp, openRecord, openTable } from './nav'
import { HomeScreen } from './screens/home'
import type { AppStore, Tab } from './store'
import type { RestoreTarget } from './types'
import { errorText } from './util/text'

/** How many screens of the tab in front are rebuilt (the rest of a very deep stack is dropped). */
export const STACK_CAP = 6
/** Wait after the last change before the session is written. */
const SAVE_DELAY_MS = 1000

export interface SavedSession {
  version: 1
  /** Index into `tabs` of the tab that was in front. */
  active: number
  tabs: Array<{ stack: RestoreTarget[] }>
}

// ---- the setting ----

/** The Reopen last session setting (`ui.restoreSession`): on unless switched off. */
export function readRestoreSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const v = (readConfig(env).ui as { restoreSession?: unknown } | undefined)?.restoreSession
    return !(v === false || v === 'off')
  } catch {
    return true
  }
}

export function writeRestoreSetting(on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, restoreSession: on } as never
  writeConfig(config, env)
}

/** Settings > Reopen last session and `:restore on|off`. */
export function setRestoreSetting(store: AppStore, on: boolean): void {
  try {
    writeRestoreSetting(on)
  } catch (e) {
    store.error(e)
    return
  }
  store.flash(on ? 'reopen last session: on (saved); --fresh skips it once' : 'reopen last session: off (saved); the next start opens on Home')
}

// ---- the file ----

function profileOf(store: AppStore): string {
  return store.status.profile || store.target?.name || 'default'
}

function fileFor(profile: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), `session-${profile.replace(/[^A-Za-z0-9_-]+/g, '_')}.json`)
}

export function readSession(profile: string, env: NodeJS.ProcessEnv = process.env): SavedSession | undefined {
  try {
    const data = JSON.parse(readFileSync(fileFor(profile, env), 'utf8')) as Partial<SavedSession>
    if (data.version !== 1 || !Array.isArray(data.tabs)) return undefined
    const tabs = data.tabs.filter((t) => Array.isArray(t?.stack) && t.stack.length).map((t) => ({ stack: t.stack.filter((x) => x && typeof x.kind === 'string') }))
    if (!tabs.length) return undefined
    return { version: 1, active: Math.min(Math.max(0, Number(data.active) || 0), tabs.length - 1), tabs }
  } catch {
    return undefined
  }
}

function writeSession(profile: string, session: SavedSession, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const file = fileFor(profile, env)
    mkdirSync(stateDir(env), { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify(session), { mode: 0o600 })
  } catch {
    // a read-only home must not break the client
  }
}

/** The screens of every tab as restore targets; undefined when there is nothing worth saving. */
export function snapshotSession(store: AppStore): SavedSession | undefined {
  const tabs: Array<{ stack: RestoreTarget[]; front: boolean }> = []
  store.tabs.forEach((tab, i) => {
    const stack = tab.pending ?? tab.routes.map((s) => s.restoreTarget?.()).filter((t): t is RestoreTarget => Boolean(t))
    if (stack.length) tabs.push({ stack, front: i === store.activeTab })
  })
  if (!tabs.length) return undefined
  return { version: 1, active: Math.max(0, tabs.findIndex((t) => t.front)), tabs: tabs.map((t) => ({ stack: t.stack })) }
}

// ---- keeping it saved ----

interface State {
  /** True while a restore is building screens: nothing is saved until it is done. */
  restoring: boolean
  last: string
  timer?: ReturnType<typeof setTimeout>
  /** Set by --fresh: this run does not restore (it still saves). */
  fresh: boolean
}

const states = new WeakMap<AppStore, State>()

function stateOf(store: AppStore): State {
  let s = states.get(store)
  if (!s) {
    s = { restoring: false, last: '', fresh: false }
    states.set(store, s)
  }
  return s
}

function save(store: AppStore): void {
  const state = stateOf(store)
  if (state.timer) clearTimeout(state.timer)
  state.timer = undefined
  if (state.restoring || !store.client || !readRestoreSetting()) return
  const snap = snapshotSession(store)
  if (snap) writeSession(profileOf(store), snap)
}

/** Watches the screens (a debounced save on change) and saves on quit. */
export function installSession(store: AppStore): void {
  const state = stateOf(store)
  store.onNavigate = () => {
    if (state.restoring || !store.client || store.lock) return
    const snap = JSON.stringify(snapshotSession(store) ?? null)
    if (snap === state.last) return
    state.last = snap
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => save(store), SAVE_DELAY_MS)
    ;(state.timer as { unref?: () => void }).unref?.()
  }
  store.onQuit = () => save(store)
  store.onDispose = () => {
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
  }
  store.tabEntered = (tab) => void buildPending(store, tab)
}

/** --fresh: the next restore (the first connect) is skipped. */
export function skipRestoreOnce(store: AppStore): void {
  stateOf(store).fresh = true
}

// ---- restoring ----

/** Checks that a target can still be opened; the message says why not. */
async function openable(store: AppStore, target: RestoreTarget): Promise<string | undefined> {
  const meta = store.meta
  if (target.kind === 'app') {
    const app = (meta?.apps as Record<string, { hasPermission?: boolean }> | undefined)?.[target.name]
    return app ? (app.hasPermission === false ? 'no permission' : undefined) : `no app ${target.name}`
  }
  if (target.kind === 'table' || target.kind === 'record') {
    const table = meta?.tables?.[target.table] as { hasPermission?: boolean } | undefined
    if (!table) return `no table ${target.table}`
    if (table.hasPermission === false) return `no permission for ${target.table}`
  }
  if (target.kind === 'record') {
    try {
      await store.client!.record(target.table, target.pk)
    } catch (e) {
      return errorText(e)
    }
  }
  return undefined
}

function nameOf(store: AppStore, target: RestoreTarget): string {
  if (target.kind === 'record') return target.label ?? `${store.meta?.tables?.[target.table]?.label ?? target.table} ${target.pk}`
  if (target.kind === 'table') return store.meta?.tables?.[target.table]?.label ?? target.table
  if (target.kind === 'app') return target.name
  return 'Home'
}

/** Runs `fn` with `tab` as the active one without any of the side effects of switching (the nav helpers push on the active stack). */
function inTab(store: AppStore, tab: Tab, fn: () => void): boolean {
  const at = store.tabs.indexOf(tab)
  if (at < 0) return false
  const keep = store.activeTab
  store.activeTab = at
  try {
    fn()
  } finally {
    store.activeTab = keep
  }
  return true
}

/** Opens one target on top of a tab. */
function open(store: AppStore, tab: Tab, target: RestoreTarget): void {
  inTab(store, tab, () => {
    if (target.kind === 'app') openApp(store, target.name)
    else if (target.kind === 'record') openRecord(store, target.table, target.pk, { label: target.label })
    else if (target.kind === 'table') {
      const filter = target.filter as QueryFilter | undefined
      const withSort = target.sort ? { criteria: [], booleanOperator: 'AND' as const, ...(filter ?? {}), orderBys: [{ fieldName: target.sort.field, isAscending: target.sort.asc }] } : filter
      openTable(store, target.table, withSort)
    }
  })
}

/** Builds a stack on Home, one validated target at a time; returns what could not be reopened. */
async function build(store: AppStore, tab: Tab, stack: RestoreTarget[]): Promise<string[]> {
  const failed: string[] = []
  inTab(store, tab, () => tab.routes.push(new HomeScreen(store)))
  for (const target of stack.filter((t) => t.kind !== 'home').slice(-STACK_CAP)) {
    if (!store.tabs.includes(tab)) return failed
    const why = await openable(store, target)
    if (why) failed.push(`${nameOf(store, target)} (${why})`)
    else open(store, tab, target)
  }
  return failed
}

function report(store: AppStore, failed: string[]): void {
  if (failed.length) store.flash(`could not reopen: ${failed.join('; ')}`, 'error')
}

/** Builds the stack a restored tab kept for later, when it first comes to the front. */
async function buildPending(store: AppStore, tab: Tab): Promise<void> {
  const stack = tab.pending
  if (!stack) return
  tab.pending = undefined
  const state = stateOf(store)
  state.restoring = true
  try {
    report(store, await build(store, tab, stack))
  } finally {
    state.restoring = false
    store.bump()
  }
}

/**
 * After connect (and when no screen was asked for on the command line): the tabs of the last
 * session for this profile. Does nothing without a saved session, with the setting off or --fresh.
 */
export async function restoreSession(store: AppStore): Promise<void> {
  const state = stateOf(store)
  if (state.fresh) {
    state.fresh = false
    return
  }
  if (!readRestoreSetting()) return
  const saved = readSession(profileOf(store))
  if (!saved) return
  state.restoring = true
  try {
    const old = store.tabs
    const tabs: Tab[] = saved.tabs.map((t, i) => (i === saved.active ? { routes: [] } : { routes: [], pending: t.stack }))
    store.tabs = tabs
    store.activeTab = saved.active
    for (const t of old) for (const s of t.routes) s.dispose?.()
    store.bump()
    report(store, await build(store, tabs[saved.active]!, saved.tabs[saved.active]!.stack))
  } finally {
    state.restoring = false
    state.last = JSON.stringify(snapshotSession(store) ?? null)
    store.bump()
  }
}
