/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { beforeAll, expect, test } from 'bun:test'
import { readConfig } from '@qrun-io/qqq-core'
import type { TableMetaData } from '../src/client'
import { DEFAULT_LOAD_SETTINGS, LoadProgress, applyLoadingArgs, loadDisplay, parseLoadSettings, parseSlowMs, progressBar, readLoadSettings, writeLoadSettings } from '../src/loading'
import { loadingLines, loadingStatusText, visibleParts } from '../src/overlays/loading'
import { RecordScreen } from '../src/screens/record'
import type { Screen } from '../src/types'
import { command, isolate, press, startTui, waitFor } from './helpers'

beforeAll(() => isolate())

/** A clock the test moves by hand. */
function clock(start = 1000) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

test('settings: defaults, odd values, thresholds in ms or s, and the QQQ_UI_LOADING override', () => {
  expect(parseLoadSettings(undefined)).toEqual(DEFAULT_LOAD_SETTINGS)
  expect(DEFAULT_LOAD_SETTINGS).toEqual({ mode: 'modal', onlyWhenSlow: true, slowMs: 750 })
  expect(parseLoadSettings({ mode: 'bar', onlyWhenSlow: false, slowMs: 2000 })).toEqual({ mode: 'bar', onlyWhenSlow: false, slowMs: 2000 })
  expect(parseLoadSettings({ mode: 'popup', onlyWhenSlow: 'yes', slowMs: -4 })).toEqual(DEFAULT_LOAD_SETTINGS)
  expect(parseSlowMs('750')).toBe(750)
  expect(parseSlowMs('750ms')).toBe(750)
  expect(parseSlowMs('1.5s')).toBe(1500)
  expect(parseSlowMs('soon')).toBeUndefined()
  expect(parseSlowMs(10 * 60_000)).toBe(60_000)
  expect(applyLoadingArgs(DEFAULT_LOAD_SETTINGS, ['bar'])).toEqual({ ...DEFAULT_LOAD_SETTINGS, mode: 'bar' })
  expect(applyLoadingArgs(DEFAULT_LOAD_SETTINGS, ['dialog', 'always'])).toEqual({ mode: 'modal', onlyWhenSlow: false, slowMs: 750 })
  expect(applyLoadingArgs({ ...DEFAULT_LOAD_SETTINGS, onlyWhenSlow: false }, ['slow', '2s'])).toEqual({ mode: 'modal', onlyWhenSlow: true, slowMs: 2000 })
  expect(applyLoadingArgs(DEFAULT_LOAD_SETTINGS, ['1200'])).toEqual({ ...DEFAULT_LOAD_SETTINGS, slowMs: 1200 })
  expect(typeof applyLoadingArgs(DEFAULT_LOAD_SETTINGS, ['sideways'])).toBe('string')
  // saved in config's ui section; the environment overrides it for one run
  writeLoadSettings({ mode: 'bar', onlyWhenSlow: true, slowMs: 400 })
  expect((readConfig().ui as { loading?: unknown }).loading).toEqual({ mode: 'bar', onlyWhenSlow: true, slowMs: 400 })
  expect(readLoadSettings({ ...process.env, QQQ_UI_LOADING: '' })).toEqual({ mode: 'bar', onlyWhenSlow: true, slowMs: 400 })
  expect(readLoadSettings({ ...process.env, QQQ_UI_LOADING: 'dialog always' })).toEqual({ mode: 'modal', onlyWhenSlow: false, slowMs: 400 })
  expect(readLoadSettings(process.env).mode).toBe('off')
})

test('a load: parts settle, it finishes only once closed and settled, failures keep their reason', async () => {
  const c = clock()
  const changes: number[] = []
  const p = new LoadProgress('SO-1001', () => changes.push(1), c.now)
  const endA = p.begin('Record')
  let resolveB!: (v: string) => void
  const b = p.track('Members', new Promise<string>((r) => { resolveB = r }))
  const failed = p.track('Tags', Promise.reject(new Error('403 forbidden'))).catch(() => undefined)
  c.advance(120)
  endA()
  await failed
  expect(p.counts()).toEqual({ done: 1, failed: 1, loading: 1, total: 3 })
  expect(p.parts[0]!.ms).toBe(120)
  expect(p.parts[2]!.error).toBe('403 forbidden')
  expect(p.finished).toBe(false)
  resolveB('ok')
  expect(await b).toBe('ok')
  // every part settled, but the screen has not said it started them all
  expect(p.finished).toBe(false)
  p.close()
  expect(p.finished).toBe(true)
  expect(changes.length).toBe(3)
  // a second settle of the same part changes nothing
  endA(new Error('late'))
  expect(p.parts[0]!.state).toBe('done')
})

test('display: off, not yet slow, slow, always, Esc on the dialog falls back to the bar, finished hides it', () => {
  const c = clock()
  const p = new LoadProgress('x', () => undefined, c.now)
  p.begin('Record')
  const slow = { mode: 'modal' as const, onlyWhenSlow: true, slowMs: 750 }
  expect(loadDisplay(p, slow, c.now())).toBeUndefined()
  expect(loadDisplay(p, { ...slow, onlyWhenSlow: false }, c.now())).toBe('modal')
  c.advance(749)
  expect(loadDisplay(p, slow, c.now())).toBeUndefined()
  c.advance(1)
  expect(loadDisplay(p, slow, c.now())).toBe('modal')
  expect(loadDisplay(p, { ...slow, mode: 'bar' }, c.now())).toBe('bar')
  expect(loadDisplay(p, { ...slow, mode: 'off' }, c.now())).toBeUndefined()
  p.dismissed = true
  expect(loadDisplay(p, slow, c.now())).toBe('bar')
  p.cancel()
  expect(loadDisplay(p, slow, c.now())).toBeUndefined()
  expect(loadDisplay(undefined, slow, c.now())).toBeUndefined()
})

test('the dialog lists each part with its time; when they do not fit, the ones still loading stay', () => {
  const c = clock()
  const p = new LoadProgress('Galaxy Houses', () => undefined, c.now)
  const ends = ['Table definition', 'Record', 'Projects', 'Members', 'Invitations', 'Tags'].map((l) => p.begin(l))
  c.advance(40)
  ends[0]!()
  ends[1]!()
  ends[5]!(new Error('nope'))
  c.advance(1160)
  const lines = loadingLines(p, 60, 10, c.now()).map((l) => l.text)
  expect(lines[0]).toContain('3 of 6 · 1.2 s')
  expect(lines.find((l) => l.includes('Table definition'))).toContain('40 ms')
  expect(lines.find((l) => l.includes('Members'))).toContain('1.2 s')
  expect(lines.find((l) => l.includes('Tags'))).toContain('failed: nope')
  expect(lines.at(-1)).toContain('Esc hides this')
  expect(lines.every((l) => l.length <= 60)).toBe(true)
  const few = visibleParts(p.parts, 4)
  expect(few.shown.map((x) => x.label)).toEqual(['Projects', 'Members', 'Invitations'])
  expect(few.hidden).toBe(3)
  expect(progressBar(3, 6, 10)).toBe('█████░░░░░')
  expect(progressBar(1, 4, 8, true)).toBe('##......')
  const status = loadingStatusText(p, 140, c.now())
  expect(status).toContain('Loading Galaxy Houses')
  expect(status).toContain('3 of 6 (1 failed)')
  expect(status).toContain('waiting for Projects, Members, Invitations')
  expect(status.length).toBe(140)
})

// the record screen: each request is a part, widget sections by their section label
const f = (name: string, label: string, type = 'STRING') => ({ name, label, type }) as never
const project: TableMetaData = {
  name: 'project', label: 'Project', primaryKeyField: 'id',
  fields: { id: f('id', 'Id', 'INTEGER'), name: f('name', 'Name') },
  sections: [
    { name: 'identity', label: 'Identity', tier: 'T1', fieldNames: ['id', 'name'] },
    { name: 'items', label: 'Project Items', tier: 'T2', widgetName: 'projectItems' },
    { name: 'rooms', label: 'Room Versions', tier: 'T2', widgetName: 'roomVersions' },
  ],
} as never

test('a record load names its parts: definition, record, each widget section; it finishes when the last widget arrives', async () => {
  const pending = new Map<string, (v: unknown) => void>()
  const store = {
    client: {
      tableMeta: async () => project,
      record: async () => ({ values: { id: 3, name: 'New Room Layout' }, recordLabel: 'New Room Layout' }),
      widget: (name: string) => new Promise((resolve) => pending.set(name, resolve)),
      server: 'http://fake.test', fetch,
    },
    meta: { tables: { project: { name: 'project', label: 'Project' } }, widgets: { projectItems: { name: 'projectItems', type: 'html', label: 'Project Items' }, roomVersions: { name: 'roomVersions', type: 'html', label: 'Room Versions' } } },
    extensions: { has: () => false, registry: undefined, all: () => [] },
    width: 120, status: { profile: '' }, singleKeys: true, liveTimers: false,
    remember: () => undefined, bump: () => undefined, flash: () => undefined, run: (p: Promise<unknown>) => p,
  }
  const screen = new RecordScreen(store as never, 'project', '3')
  for (let i = 0; i < 100 && pending.size < 2; i++) await new Promise((r) => setTimeout(r, 5))
  const p = screen.loadProgress()!
  expect(p.title).toBe('New Room Layout')
  expect(p.parts.map((x) => `${x.label}:${x.state}`)).toEqual(['Table definition:done', 'Record:done', 'Project Items:loading', 'Room Versions:loading'])
  expect(p.finished).toBe(false)
  pending.get('projectItems')!({ type: 'html', content: '<p>items</p>' })
  await new Promise((r) => setTimeout(r, 10))
  expect(p.finished).toBe(false)
  pending.get('roomVersions')!({ type: 'html', content: '<p>rooms</p>' })
  for (let i = 0; i < 50 && !p.finished; i++) await new Promise((r) => setTimeout(r, 5))
  expect(p.finished).toBe(true)
  // stepping or refreshing starts a new load; the old one shows nothing more
  screen.load()
  expect(screen.loadProgress()).not.toBe(p)
  expect(p.finished).toBe(true)
})

/** A screen whose load the test drives. */
function loadingScreen(progress: LoadProgress, keys: string[]): Screen {
  return {
    kind: 'test-loading', id: 'test-loading', title: () => 'Loading test',
    onKey: (k) => { if (k.name !== 'down') return false; keys.push(k.name); return true },
    render: () => <text>{'the page under the dialog'}</text>,
    loadProgress: () => progress,
  }
}

test('in the app: the dialog sits over the screen and takes keys, Esc moves it to the status line, done clears it', async () => {
  const h = await startTui(120, 36)
  h.store.settings.loading = { mode: 'modal', onlyWhenSlow: false, slowMs: 750 }
  const keys: string[] = []
  const progress = new LoadProgress('Galaxy Houses’s Workshop', () => h.store.bump())
  const endRecord = progress.begin('Record')
  const endMembers = progress.begin('Members')
  progress.close()
  h.store.push(loadingScreen(progress, keys))
  endRecord()
  let frame = await waitFor(h, (fr) => fr.includes('Loading Galaxy Houses'))
  expect(frame).toContain('1 of 2')
  expect(frame).toContain('Members')
  expect(frame).toContain('Esc hides this')
  // modal: the screen does not get keys while it is up
  await press(h, () => h.setup.mockInput.pressArrow('down'))
  expect(keys).toEqual([])
  frame = await press(h, () => h.setup.mockInput.pressEscape())
  expect(frame).not.toContain('Esc hides this')
  expect(frame).toContain('waiting for Members')
  await press(h, () => h.setup.mockInput.pressArrow('down'))
  expect(keys).toEqual(['down'])
  endMembers()
  frame = await press(h, () => undefined)
  expect(frame).not.toContain('Loading Galaxy Houses')
  // the bar setting goes straight to the status line
  await command(h, 'loading bar')
  expect(h.store.settings.loading).toEqual({ mode: 'bar', onlyWhenSlow: false, slowMs: 750 })
  const next = new LoadProgress('Second', () => h.store.bump())
  next.begin('Record')
  h.store.push(loadingScreen(next, keys))
  // a message on the status line comes first; the bar is there once it is gone
  h.store.flashText = undefined
  frame = await press(h, () => undefined)
  expect(frame).toContain('Loading Second')
  expect(frame).not.toContain('Esc hides this')
  await command(h, 'loading off')
  frame = await press(h, () => undefined)
  expect(frame).not.toContain('Loading Second')
  await command(h, 'loading dialog slow 1.5s')
  expect(h.store.settings.loading).toEqual({ mode: 'modal', onlyWhenSlow: true, slowMs: 1500 })
  expect((readConfig().ui as { loading?: unknown }).loading).toEqual({ mode: 'modal', onlyWhenSlow: true, slowMs: 1500 })
  h.setup.renderer.destroy()
})
