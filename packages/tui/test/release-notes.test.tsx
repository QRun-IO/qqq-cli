/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { CLI_VERSION, bundledReleaseNotes, type UpdateStatus } from '@qrun-io/qqq-cli/program'
import { boot, parseArgs } from '../src/boot'
import { Commands } from '../src/commands'
import { ReleaseNotesScreen, buildReleaseLines, filterReleaseEntries, inlineMarkdownSegments } from '../src/screens/release-notes'
import { splashLayout, splashText } from '../src/screens/splash'
import { runUpdateCheck, setUpdateCheckSetting } from '../src/updates'

let tempDir: string
let prevCfg: string | undefined
let prevCache: string | undefined
let prevState: string | undefined

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'qqq-tui-relnotes-'))
  prevCfg = process.env.QQQ_CONFIG_DIR
  prevCache = process.env.QQQ_CACHE_DIR
  prevState = process.env.QQQ_STATE_DIR
  process.env.QQQ_CONFIG_DIR = join(tempDir, 'config')
  process.env.QQQ_CACHE_DIR = join(tempDir, 'cache')
  process.env.QQQ_STATE_DIR = join(tempDir, 'state')
})

afterAll(() => {
  if (prevCfg === undefined) delete process.env.QQQ_CONFIG_DIR; else process.env.QQQ_CONFIG_DIR = prevCfg
  if (prevCache === undefined) delete process.env.QQQ_CACHE_DIR; else process.env.QQQ_CACHE_DIR = prevCache
  if (prevState === undefined) delete process.env.QQQ_STATE_DIR; else process.env.QQQ_STATE_DIR = prevState
  rmSync(tempDir, { recursive: true, force: true })
})

function makeStore() {
  return boot({
    args: parseArgs(['--no-splash']),
    quit: () => undefined,
    timers: false,
    session: false,
    splash: false,
  })
}

const sampleUpdate: UpdateStatus = {
  current: CLI_VERSION,
  latest: '9.9.0',
  updateAvailable: true,
  publishedAt: '2026-12-09T00:00:00Z',
  releaseUrl: 'https://git.kof22.com/QRun-IO/qqq-cli/releases/tag/v9.9.0',
  releaseNotes: '### Added\n\n- **Update checker:** shows when a newer release is out.\n',
  upgradeCommand: 'scoop update; scoop update qqq',
  installMethod: 'scoop',
  checkedAt: '2026-12-09T00:00:00Z',
  fromCache: false,
}

test('inlineMarkdownSegments extracts bold runs cleanly', () => {
  const segs = inlineMarkdownSegments('Hello **bold text** and more')
  expect(segs).toEqual([
    { text: 'Hello ', tone: 'fg' },
    { text: 'bold text', tone: 'fg', bold: true },
    { text: ' and more', tone: 'fg' },
  ])
})

test('buildReleaseLines renders bundled versions, badges, anchors and remote updates', () => {
  const bundled = bundledReleaseNotes()
  const { lines, anchors } = buildReleaseLines(
    [{ version: '9.9.0', date: '2026-12-09', summary: '', sections: [{ heading: 'Added', items: ['**Shiny:** new thing'] }], remote: true, url: sampleUpdate.releaseUrl }, ...bundled],
    100,
    { currentVersion: CLI_VERSION, update: sampleUpdate },
  )
  expect(anchors[0]!.version).toBe('9.9.0')
  expect(anchors[0]!.remote).toBe(true)
  expect(anchors.some((a) => a.version === CLI_VERSION)).toBe(true)
  expect(lines[anchors[0]!.line]!.text).toContain('[update available]')
  expect(lines.some((l) => l.text.includes('Upgrade: scoop update; scoop update qqq'))).toBe(true)
  const installed = anchors.find((a) => a.version === CLI_VERSION)!
  expect(lines[installed.line]!.text).toContain('[installed]')
})

test('filterReleaseEntries narrows releases to matching versions and bullets', () => {
  const bundled = bundledReleaseNotes()
  const filtered = filterReleaseEntries(bundled, 'keypad')
  expect(filtered.length).toBeGreaterThan(0)
  expect(filtered.some((e) => e.version === '1.1.2')).toBe(true)
  expect(filterReleaseEntries(bundled, 'zzzz-no-such-feature-zzzz')).toEqual([])
})

test('ReleaseNotesScreen scrolls, jumps between versions, filters and copies upgrade command', () => {
  const store = makeStore()
  store.updateStatus = sampleUpdate
  const copied: string[] = []
  store.copyText = (text) => { copied.push(text); return 'test' }
  const screen = new ReleaseNotesScreen(store)
  store.push(screen)

  // initial top is 0 (the remote update)
  expect(screen.top).toBe(0)
  // ] jumps to the next version anchor
  screen.onKey({ name: ']', sequence: ']' })
  expect(screen.top).toBeGreaterThan(0)
  const secondTop = screen.top
  // [ jumps back to 0
  screen.onKey({ name: '[', sequence: '[' })
  expect(screen.top).toBe(0)
  // n jumps forward too
  screen.onKey({ name: 'n', sequence: 'n' })
  expect(screen.top).toBe(secondTop)
  // c copies the upgrade command
  screen.onKey({ name: 'c', sequence: 'c' })
  expect(copied).toEqual(['scoop update; scoop update qqq'])
  // v opens the version picker overlay
  screen.onKey({ name: 'v', sequence: 'v' })
  expect(store.overlays.length).toBeGreaterThan(0)
  store.closeOverlay()
  // filter + Esc clears filter instead of popping screen
  screen.filter = '1.1.2'
  screen.onKey({ name: 'escape', sequence: '\x1b' })
  expect(screen.filter).toBe('')
  expect(store.screen).toBe(screen)
})

test('commands :whatsnew, :changelog <ver>, :updates on|off and F9 Help/Settings entries work', async () => {
  const store = makeStore()
  store.updateStatus = sampleUpdate
  const entries = (store.commands() as Commands).entries('')
  const helpWhatsNew = entries.find((e) => e.id === 'help:whatsnew')
  const helpUpdate = entries.find((e) => e.id === 'help:update')
  const settingsUpdates = entries.find((e) => e.id === 'settings:updates')
  expect(helpWhatsNew?.detail).toContain('9.9.0')
  expect(helpUpdate?.detail).toContain('9.9.0 available')
  expect(settingsUpdates?.label).toContain('Check for updates on start:')

  await store.commands().run('whatsnew')
  expect(store.screen?.kind).toBe('release-notes')

  setUpdateCheckSetting(store, false)
  expect(store.settings.updateCheck).toBe(false)
  await store.commands().run('updates on')
  expect(store.settings.updateCheck).toBe(true)
})

test('runUpdateCheck updates store.updateStatus from a mock release feed', async () => {
  const store = makeStore()
  const fakeFetch = (async () => new Response(JSON.stringify({
    tag_name: 'v9.8.0',
    published_at: '2026-12-09T00:00:00Z',
    html_url: 'https://git.kof22.com/QRun-IO/qqq-cli/releases/tag/v9.8.0',
    body: '### Added\n\n- Mock release.\n',
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

  const status = await runUpdateCheck(store, {
    force: true,
    announce: true,
    fetch: fakeFetch,
    urls: ['https://mock.test/latest'],
    cacheDir: join(tempDir, 'check-cache'),
  })
  expect(status?.updateAvailable).toBe(true)
  expect(store.updateStatus?.latest).toBe('9.8.0')
  expect(store.flashText?.text).toContain('9.8.0')
})

test('splash layout shows updateLine only when provided', () => {
  const plain = splashText(splashLayout(100, 36, {
    ascii: false,
    pose: { blink: false, wag: false },
    status: { text: 'ready', tone: 'status' },
    extra: [],
    keys: '',
    anchor: 'center',
  }))
  expect(plain).not.toContain('Update available')

  const withUpdate = splashText(splashLayout(100, 36, {
    ascii: false,
    pose: { blink: false, wag: false },
    status: { text: 'ready', tone: 'status' },
    extra: [],
    keys: '',
    updateLine: 'Update available: qqq 9.9.0 (scoop update; scoop update qqq)',
    anchor: 'center',
  }))
  expect(withUpdate).toContain('Update available: qqq 9.9.0')
})
