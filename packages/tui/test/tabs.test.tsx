/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '@qrun-io/qqq-core'
import { testRender } from '@opentui/react/test-utils'
import { App } from '../src/app'
import { boot, parseArgs } from '../src/boot'
import { layoutStrip, newTab, tabAt } from '../src/tabs'
import { readRestoreSetting, readSession, writeRestoreSetting } from '../src/session'
import type { Key } from '../src/keys'
import { fakeFetch, type FakeLog } from './fake-server'
import { command, isolate, press, sessionSecrets, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined

beforeAll(() => isolate())
// each test starts without a saved session, and with the restore off unless it turns it on
beforeEach(() => {
  for (const f of existsSync(stateDir()) ? readdirSync(stateDir()) : []) if (f.startsWith('session-')) rmSync(join(stateDir(), f))
  writeRestoreSetting(false)
})
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

const tabLine = (frame: string) => frame.split('\n').find((l) => /\b1 \S/.test(l) && l.includes('│')) ?? ''
const press1 = (key: Key) => press(h!, () => h!.store.handleKey(key))
const ctrl = (name: string): Key => ({ name, sequence: '', ctrl: true })
const alt = (name: string): Key => ({ name, sequence: '', meta: true })

test('the strip layout shrinks labels to fit, keeps tab numbers and maps clicks to tabs', () => {
  const wide = layoutStrip(['Home', 'SO-1001', 'Person'], 80)
  expect(wide.text.trim()).toBe('1 Home │ 2 SO-1001 │ 3 Person')
  expect(tabAt(wide, wide.spans[1]!.from)).toBe(1)
  expect(tabAt(wide, wide.spans[2]!.to - 1)).toBe(2)
  expect(tabAt(wide, 0)).toBeUndefined()
  const narrow = layoutStrip(['A very long record label', 'Another very long label', 'Third long label here'], 40)
  expect(narrow.text.length).toBeLessThanOrEqual(40)
  expect(narrow.text).toContain('3 ')
})

test('Ctrl+T opens a tab on Home, the strip shows only with two or more, each tab keeps its own stack', async () => {
  h = await startTui()
  expect(h.store.tabs.length).toBe(1)
  expect(h.frame()).not.toContain('1 Home')
  await command(h, 'table query person')
  await waitFor(h, (f) => f.includes('30 records'))
  const grid = h.store.screen
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press1(ctrl('t'))
  await waitFor(h, (f) => tabLine(f).includes('1 Person') && tabLine(f).includes('2 Home'))
  expect(h.store.tabs.length).toBe(2)
  expect(h.store.activeTab).toBe(1)
  expect(h.store.screen?.kind).toBe('home')
  // the second tab goes on: a record
  await command(h, 'record person 3')
  await waitFor(h, (f) => tabLine(f).includes('2 First3'))
  expect(h.store.routes.map((r) => r.kind)).toEqual(['home', 'record'])
  // back to the first tab: its grid is the one we left, cursor and all
  await press1(ctrl('pageup'))
  expect(h.store.activeTab).toBe(0)
  expect(h.store.screen).toBe(grid)
  expect(h.store.routes.length).toBe(2)
  // Alt+Right and Alt+Left switch as well, and :tab N jumps
  await press1(alt('right'))
  expect(h.store.activeTab).toBe(1)
  await press1(alt('left'))
  expect(h.store.activeTab).toBe(0)
  await command(h, 'tab 2')
  expect(h.store.activeTab).toBe(1)
  // Esc in tab 2 goes back within tab 2 only
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(h.store.screen?.kind).toBe('home')
  expect(h.store.tabs[0]!.routes.length).toBe(2)
  // Ctrl+W closes the tab in front; the last tab stays
  await press1(ctrl('w'))
  expect(h.store.tabs.length).toBe(1)
  expect(h.store.screen).toBe(grid)
  expect(h.frame()).not.toContain('1 Person │')
  await press1(ctrl('w'))
  expect(h.store.tabs.length).toBe(1)
  expect(h.store.flashText?.text).toContain('only tab')
})

test('Alt+digit still means an F-key (the fallback for terminals that take F-keys), not a tab', async () => {
  h = await startTui()
  await press1(ctrl('t'))
  await press(h, () => h!.store.handleKey({ name: '1', sequence: '\x1b1', meta: true }))
  expect(h.store.activeTab).toBe(1)
  await waitFor(h, (f) => f.includes('Keyboard') || f.includes('keys') || h!.store.overlays.length > 0)
})

test(':tab new, list and close, at most nine tabs', async () => {
  h = await startTui()
  for (let i = 0; i < 8; i++) await command(h, 'tab new')
  expect(h.store.tabs.length).toBe(9)
  await command(h, 'tab new')
  expect(h.store.tabs.length).toBe(9)
  expect(h.store.flashText?.text).toContain('at most 9')
  await command(h, 'tab list')
  await waitFor(h, (f) => f.includes('Tabs') && f.includes('> 9 Home'))
  await press(h, () => h!.setup.mockInput.pressEscape())
  await command(h, 'tab close 9')
  expect(h.store.tabs.length).toBe(8)
  expect(h.store.activeTab).toBe(7)
})

test('o opens the record under the cursor in a new tab on Home, and from a record the child row (or the record)', async () => {
  h = await startTui()
  await command(h, 'table query person')
  await waitFor(h, (f) => f.includes('30 records'))
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressKey('O'))
  await waitFor(h, (f) => tabLine(f).includes('2 First2'))
  expect(h.store.activeTab).toBe(1)
  expect(h.store.routes.map((r) => r.kind)).toEqual(['home', 'record'])
  // 'O' on the record view with the cursor on no child row: this record, in another tab
  await press(h, () => h!.setup.mockInput.pressKey('O'))
  expect(h.store.tabs.length).toBe(3)
  // the F9 menu offers the same
  const entries = (h.store.commandsImpl!(h.store) as unknown as { entries(t: string): Array<{ label: string }> }).entries('')
  expect(entries.some((e) => e.label.includes('in a new tab'))).toBe(true)
  // a table that cannot open leaves no empty tab behind
  const before = h.store.tabs.length
  const { openInNewTab } = await import('../src/tabs')
  const { openTable } = await import('../src/nav')
  openInNewTab(h.store, () => openTable(h!.store, 'nope'))
  expect(h.store.tabs.length).toBe(before)
})

test('quitting asks once when a form in a background tab has unsaved changes; closing that tab asks too', async () => {
  h = await startTui()
  await command(h, 'table update person 3')
  await waitFor(h, (f) => f.includes('Edit Person'))
  await press(h, () => h!.setup.mockInput.typeText('zz'))
  expect(h.store.screen?.dirty?.()).toBe(true)
  newTab(h.store) // Ctrl+T would be a text field's key here
  expect(h.store.screen?.kind).toBe('home')
  expect(tabLine(await press(h, () => undefined))).toContain('*')
  h.store.requestQuit()
  await press(h, () => h!.setup.mockInput.pressEnter()) // Quit
  await waitFor(h, (f) => f.includes('unsaved changes') && f.includes('Quit anyway'))
  await press(h, () => h!.setup.mockInput.pressEscape())
  // closing the dirty tab asks
  await press1(alt('left'))
  // Ctrl+W in a text field deletes a word (the field wins); the F9 entry and :tab close ask for the tab
  const entries = (h.store.commandsImpl!(h.store) as unknown as { entries(t: string): Array<{ label: string; run?: () => void }> }).entries('')
  entries.find((e) => e.label === 'Close this tab')!.run!()
  await waitFor(h, (f) => f.includes('Close the tab anyway'))
  expect(h.store.tabs.length).toBe(2)
})

// ---- the session ----

function sessionFiles(): string[] {
  const dir = stateDir()
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('session-')) : []
}

/** Starts a run without waiting for Home (a restore moves on from it); `extra` are CLI arguments. */
async function start(extra: string[] = [], ready: (store: Harness['store']) => boolean = (s) => s.screen?.kind === 'home'): Promise<Harness> {
  const log: FakeLog = { requests: [] }
  const store = boot({ args: parseArgs(['--profile', 'fake', ...extra]), quit: () => undefined, build: 'test', secrets: sessionSecrets, fetch: fakeFetch(log), session: true })
  const setup = await testRender(<App store={store} />, { width: 120, height: 36 })
  const harness: Harness = { setup, store, log, frame: () => setup.captureCharFrame() }
  store.captureScreen = () => setup.captureCharFrame()
  h = harness
  await waitFor(harness, () => Boolean(store.client) && ready(store))
  return harness
}

function end(): void {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
}

/** A grid tab and a record tab, then quit (which saves the session). */
async function twoTabsAndQuit(): Promise<void> {
  h = await start()
  await command(h, 'table query person')
  await waitFor(h, (f) => f.includes('30 records'))
  await press1(ctrl('t'))
  await command(h, 'record person 3')
  await waitFor(h, (f) => tabLine(f).includes('2 First3'))
  h.store.quit()
  end()
}

test('quit with a grid tab and a record tab: the next start brings both back, the record on top', async () => {
  writeRestoreSetting(true)
  await twoTabsAndQuit()
  expect(sessionFiles()).toEqual(['session-fake.json'])
  const saved = readSession('fake')!
  expect(saved.tabs.map((t) => t.stack.map((x) => x.kind))).toEqual([['home', 'table'], ['home', 'record']])
  expect(saved.active).toBe(1)
  h = await start([], (s) => s.tabs.length === 2 && s.routes.length === 2)
  await waitFor(h, (f) => tabLine(f).includes('1 Person') && tabLine(f).includes('2 First3'))
  expect(h.store.activeTab).toBe(1)
  expect(h.store.routes.map((r) => r.kind)).toEqual(['home', 'record'])
  // the other tab is built when it is first shown, with its grid on top of Home
  expect(h.store.tabs[0]!.pending).toBeDefined()
  await press1(ctrl('pageup'))
  await waitFor(h, (f) => f.includes('30 records'))
  expect(h.store.tabs[0]!.pending).toBeUndefined()
  expect(h.store.routes.map((r) => r.kind)).toEqual(['home', 'table'])
  // going back from the grid lands on Home
  await press(h, () => h!.setup.mockInput.pressEscape())
  expect(h.store.screen?.kind).toBe('home')
})

test('a grid comes back with its filter and sort', async () => {
  writeRestoreSetting(true)
  h = await start()
  await command(h, 'table query person -w "firstName STARTS_WITH First1" -o lastName')
  await waitFor(h, (f) => f.includes('First1'))
  const target = h.store.screen!.restoreTarget!()
  expect(target).toMatchObject({ kind: 'table', table: 'person', sort: { field: 'lastName', asc: true } })
  expect((target as { filter?: unknown }).filter).toBeDefined()
  h.store.quit()
  end()
  h = await start([], (s) => s.screen?.kind === 'table')
  expect(h.store.screen!.restoreTarget!()).toEqual(target)
})

test('--fresh and the setting skip the restore', async () => {
  writeRestoreSetting(true)
  await twoTabsAndQuit()
  // --fresh: one run on Home alone
  await start(['--fresh'])
  await press(h!, () => undefined, 300)
  expect(h!.store.tabs.length).toBe(1)
  expect(h!.store.routes.map((r) => r.kind)).toEqual(['home'])
  end()
  // the setting off
  writeRestoreSetting(false)
  await start()
  await press(h!, () => undefined, 300)
  expect(h!.store.tabs.length).toBe(1)
  end()
  // --fresh did not delete the session: the next normal start brings it back
  writeRestoreSetting(true)
  await start([], (s) => s.tabs.length === 2)
})

test('a record that no longer exists is dropped with one message; the rest of the stack opens', async () => {
  writeRestoreSetting(true)
  await twoTabsAndQuit()
  const file = join(stateDir(), 'session-fake.json')
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { tabs: Array<{ stack: unknown[] }> }
  saved.tabs[1]!.stack[1] = { kind: 'record', table: 'person', pk: '9999', label: 'Gone Person' }
  writeFileSync(file, JSON.stringify(saved))
  await start([], (s) => s.tabs.length === 2 && Boolean(s.flashText))
  expect(h!.store.flashText!.text).toStartWith('could not reopen: Gone Person')
  expect(h!.store.routes.map((r) => r.kind)).toEqual(['home'])
})

test('a direct screen argument skips the restore', async () => {
  writeRestoreSetting(true)
  await twoTabsAndQuit()
  await start(['table', 'get', 'person', '5'], (s) => s.screen?.kind === 'record')
  await press(h!, () => undefined, 300)
  expect(h!.store.tabs.length).toBe(1)
  expect(h!.store.routes.map((r) => r.kind)).toEqual(['home', 'record'])
})

test(':restore off|on saves the setting and the menu shows it', async () => {
  writeRestoreSetting(true)
  h = await start()
  await command(h, 'restore off')
  expect(readRestoreSetting()).toBe(false)
  await command(h, 'restore on')
  expect(readRestoreSetting()).toBe(true)
  const entries = (h.store.commandsImpl!(h.store) as unknown as { entries(t: string): Array<{ label: string }> }).entries('')
  expect(entries.some((e) => e.label.startsWith('Reopen last session on start: on'))).toBe(true)
})
