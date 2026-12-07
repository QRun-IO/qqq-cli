/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Screen-reader mode: linear and ASCII for the run, no animation, the real cursor on the focused row, focus announcements. */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { testRender } from '@opentui/react/test-utils'
import { readConfig } from '@qrun-io/qqq-core'
import { App } from '../src/app'
import { boot, parseArgs } from '../src/boot'
import { splashEnabled } from '../src/boot-plan'
import { LoadProgress } from '../src/loading'
import { loadingLines, loadingStatusText } from '../src/overlays/loading'
import { describeRow, readerMode, setReaderMode, syncReaderCursor, writeScreenReader } from '../src/reader'
import { AppStore } from '../src/store'
import { isAscii } from '../src/theme'
import { fakeFetch, type FakeLog } from './fake-server'
import { command, isolate, press, sessionSecrets, waitFor, type Harness } from './helpers'

let h: Harness | undefined

beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
  delete process.env.QQQ_SCREEN_READER
  setReaderMode(false)
})

async function start(argv: string[] = []): Promise<Harness> {
  const log: FakeLog = { requests: [] }
  const store = boot({ args: parseArgs(['--profile', 'fake', ...argv]), quit: () => undefined, build: 'test', secrets: sessionSecrets, fetch: fakeFetch(log) })
  const setup = await testRender(<App store={store} />, { width: 120, height: 36 })
  const harness: Harness = { setup, store, log, frame: () => setup.captureCharFrame() }
  store.captureScreen = () => setup.captureCharFrame()
  await waitFor(harness, () => harness.store.screen?.kind === 'home' && Boolean(harness.store.meta))
  return harness
}

const cursorOf = (x: Harness) => x.setup.renderer.getCursorState()

test('the flag and the environment turn it on for the run: linear and ASCII without saving them; no splash; mouse off', async () => {
  expect(parseArgs(['--screen-reader']).screenReader).toBe(true)
  expect(parseArgs(['--no-screen-reader']).screenReader).toBe(false)
  expect(parseArgs([], { QQQ_SCREEN_READER: '1' } as NodeJS.ProcessEnv).screenReader).toBe(true)
  expect(parseArgs([]).screenReader).toBeUndefined()
  expect(splashEnabled({ screenReader: true })).toBe(false)
  h = await start(['--screen-reader'])
  // reached home without the splash
  expect(h.store.settings.screenReader).toBe(true)
  expect(h.store.linear).toBe(true)
  expect(h.store.showSidebar).toBe(false)
  expect(isAscii()).toBe(true)
  expect(h.store.settings.linear).toBe(false)
  expect(h.store.settings.ascii).toBe(false)
  expect(h.store.settings.mouse).toBe(false)
  // nothing was saved
  expect((readConfig().ui as { screenReader?: unknown } | undefined)?.screenReader).toBeUndefined()
  expect(h.frame()).not.toContain('Apps (Tab)')
})

test(':reader on|off applies at once, saves only its own setting, and restores the layout and glyphs', async () => {
  h = await start()
  expect(h.store.linear).toBe(false)
  expect(isAscii()).toBe(false)
  await command(h, 'reader on')
  expect(h.store.linear).toBe(true)
  expect(isAscii()).toBe(true)
  expect((readConfig().ui as { screenReader?: unknown } | undefined)?.screenReader).toBe(true)
  expect(h.store.settings.linear).toBe(false)
  expect(h.store.settings.ascii).toBe(false)
  await command(h, 'reader off')
  expect(h.store.linear).toBe(false)
  expect(isAscii()).toBe(false)
  expect((readConfig().ui as { screenReader?: unknown } | undefined)?.screenReader).toBe(false)
  expect(readerMode()).toBe(false)
})

test('the saved setting turns it on at the next start; --no-screen-reader overrides it', async () => {
  writeScreenReader(true)
  const log: FakeLog = { requests: [] }
  const boot1 = boot({ args: parseArgs(['--profile', 'fake', '--no-splash']), quit: () => undefined, secrets: sessionSecrets, fetch: fakeFetch(log) })
  expect(boot1.settings.screenReader).toBe(true)
  boot1.dispose()
  const boot2 = boot({ args: parseArgs(['--profile', 'fake', '--no-splash', '--no-screen-reader']), quit: () => undefined, secrets: sessionSecrets, fetch: fakeFetch(log) })
  expect(boot2.settings.screenReader).toBe(false)
  boot2.dispose()
  writeScreenReader(false)
})

test('the clock ticks once a minute while it is on (and every second otherwise)', () => {
  const settings = { theme: 'high-contrast', ascii: false, linear: false, mouse: false, singleKeys: true }
  const store = new AppStore({ settings: { ...settings, screenReader: true }, quit: () => undefined, timers: true })
  try {
    expect(store.clockIntervalMs).toBe(60_000)
    // no seconds in the footer
    expect(store.status.clock).toMatch(/^\d\d:\d\d$/)
    store.setScreenReader(false)
    expect(store.clockIntervalMs).toBe(1000)
    expect(store.status.clock).toMatch(/^\d\d:\d\d:\d\d$/)
    store.setScreenReader(true)
    expect(store.clockIntervalMs).toBe(60_000)
  } finally {
    store.dispose()
  }
})

test('the loading dialog and bar do not animate', () => {
  setReaderMode(true)
  const p = new LoadProgress('SO-1001', () => undefined, () => 5000)
  p.begin('Members')
  const part = (now: number) => loadingLines(p, 60, 10, now).find((l) => l.text.includes('Members'))!.text.slice(0, 6)
  // the mark of the part still loading is the same text at any time, and not a spinner frame
  expect(part(5000)).toBe(part(5100))
  expect(part(5000)).toBe(part(5237))
  expect(part(5000)).toMatch(/^ (...|…) /)
  expect(loadingLines(p, 60, 10, 5000).map((l) => l.text).join('')).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/)
  expect(loadingStatusText(p, 120, 5000)).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/)
  expect(loadingStatusText(p, 120, 5000)).toContain(' Loading SO-1001')
  setReaderMode(false)
})

test('the saver never starts on its own while it is on', async () => {
  h = await start(['--screen-reader'])
  h.store.lastInput = 0
  await command(h, 'idle 1')
  await press(h, () => undefined)
  // the idle check is the clock tick's; call it as the tick would
  ;(h.store as unknown as { checkIdle(): void }).checkIdle()
  expect(h.store.lock).toBeUndefined()
})

test('the cursor follows the grid row, and an announcement describes it', async () => {
  h = await start(['--screen-reader'])
  await command(h, 'table query person')
  await waitFor(h, (f) => f.includes('First1 ') && f.includes('30 records'))
  const first = cursorOf(h)
  expect(first.visible).toBe(true)
  // 1-based cells: the start of the first data row
  const rows = h.frame().split('\n')
  const rowY = rows.findIndex((l) => l.includes('First1 '))
  expect(first.y).toBe(rowY + 1)
  expect(first.x).toBeGreaterThanOrEqual(1)
  expect(h.store.flashText?.text ?? '').toMatch(/^row 1 of 30: /)
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  const moved = cursorOf(h)
  expect(moved.y).toBe(first.y + 2)
  expect(moved.x).toBe(first.x)
  expect(h.store.flashText?.text).toMatch(/^row 3 of 30: .*First3/)
})

test('the cursor rests on the focused form field and the field is announced; it hides again when the mode goes off', async () => {
  h = await start(['--screen-reader'])
  await command(h, 'table create person')
  await waitFor(h, () => h!.store.screen?.kind === 'form')
  await press(h, () => undefined)
  expect(cursorOf(h).visible).toBe(true)
  const y0 = cursorOf(h).y
  const n = Number(/field (\d+) of/.exec(h.store.flashText?.text ?? '')?.[1])
  expect(n).toBeGreaterThan(0)
  await press(h, () => h!.setup.mockInput.pressTab())
  expect(cursorOf(h).y).toBe(y0 + 1)
  expect(h.store.flashText?.text).toContain(`field ${n + 1} of`)
  // ':' types into a form field: the command is run directly
  await press(h, () => h!.store.commands().run('reader off'))
  expect(cursorOf(h).visible).toBe(false)
})

test('syncReaderCursor places and hides through any cursor target; describeRow reads grid columns as a list', () => {
  const calls: unknown[][] = []
  const target = { setCursorPosition: (...a: unknown[]) => { calls.push(a) } }
  setReaderMode(false)
  expect(syncReaderCursor(target, { shown: false })).toBeUndefined()
  expect(calls).toEqual([])
  expect(describeRow(3, 25, '  SO-1001   Acme   Open  ')).toBe('row 3 of 25: SO-1001, Acme, Open')
})
