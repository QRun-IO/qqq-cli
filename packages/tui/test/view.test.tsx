/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { viewerPorts, type ViewerPorts } from '../src/viewer/ports'
import { openWithDefaultApp } from '../src/viewer/view-file'
import { writeImageSetting } from '../src/viewer/settings'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
const real: ViewerPorts = { ...viewerPorts }
let screens: string[] = []
let launched: Array<{ command: string; args: string[]; windowsFile?: string }> = []
let tempRoot = ''

beforeAll(() => isolate())
beforeEach(() => {
  screens = []
  launched = []
  tempRoot = mkdtempSync(join(tmpdir(), 'qqq-view-test-'))
  Object.assign(viewerPorts, {
    env: () => ({}),
    platform: () => 'win32' as const,
    tempRoot: () => tempRoot,
    terminalSize: () => ({ cols: 80, rows: 24 }),
    fullScreen: async (content: string, after: string) => { screens.push(content, after) },
    launch: async (command: string, args: string[], windowsFile?: string) => { launched.push({ command, args, windowsFile }); return { ok: true } },
  })
})
afterEach(() => {
  Object.assign(viewerPorts, real)
  writeImageSetting('auto')
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
  rmSync(tempRoot, { recursive: true, force: true })
})

/** Opens a doc record and views its Content field through the record's actions list. */
async function viewDoc(id: number): Promise<void> {
  await command(h!, `table get doc ${id}`)
  await waitFor(h!, (f) => f.includes('Content') && f.includes('file, '))
  await press(h!, () => h!.setup.mockInput.pressKey('a'))
  await press(h!, () => h!.setup.mockInput.typeText('view content'))
  await press(h!, () => h!.setup.mockInput.pressEnter())
}

test('a BLOB field offers View (o, V, F9 Context) next to Save, and a JSON value opens the pretty viewer', async () => {
  h = await startTui(120, 34)
  await command(h, 'table get doc 6')
  await waitFor(h, (f) => f.includes('file, '))
  // the hint line names the key once the cursor is on the file
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  expect(h.frame()).toContain('o views the file')
  const entries = h.store.screen!.menu!().map((e) => e.label)
  expect(entries).toContain('View Content')
  expect(entries).toContain('Save Content')
  await press(h, () => h!.setup.mockInput.pressKey('o'))
  const frame = await waitFor(h, (f) => f.includes('"nested": {'))
  expect(frame).toContain('"name": "bolt"')
  expect(frame).toContain('Enter or Esc closes')
  expect(h.store.screen!.kind).toBe('viewer')
  await press(h, () => h!.setup.mockInput.pressEscape())
  await waitFor(h, (f) => f.includes('Content') && !f.includes('"nested"'))
})

test('V on a file row views it (on other rows it still shows the whole value)', async () => {
  h = await startTui(120, 34)
  await command(h, 'table get doc 6')
  await waitFor(h, (f) => f.includes('file, '))
  await press(h, () => h!.setup.mockInput.pressKey('V'))
  await waitFor(h, (f) => f.includes('move to a field first') || f.includes('Whole') || f.includes('Id'))
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressKey('V'))
  await waitFor(h, (f) => f.includes('"nested": {'))
})

test('a FILE_DOWNLOAD field downloads the file and shows a CSV as columns', async () => {
  h = await startTui(120, 34)
  await command(h, 'table get scanfile 1')
  await waitFor(h, (f) => f.includes('report.csv'))
  expect(h.store.screen!.menu!().map((e) => e.label)).toContain('View Scan')
  await press(h, () => h!.setup.mockInput.pressArrow('down'))
  await press(h, () => h!.setup.mockInput.pressKey('o'))
  const frame = await waitFor(h, (f) => f.includes('bolt'))
  expect(frame).toMatch(/name\s+qty/)
  expect(frame).toMatch(/nut\s+10/)
  expect(frame).toContain('─')
})

test('viewing the same filename twice keeps both private copies intact', async () => {
  const first = await openWithDefaultApp({ name: 'report.pdf', bytes: Uint8Array.of(1) })
  const second = await openWithDefaultApp({ name: 'report.pdf', bytes: Uint8Array.of(2) })
  expect(first.path).not.toBe(second.path)
  expect([...readFileSync(first.path)]).toEqual([1])
  expect([...readFileSync(second.path)]).toEqual([2])
})

test('a PDF goes to the default app through a sanitized temp file', async () => {
  h = await startTui(120, 34)
  await viewDoc(8)
  await waitFor(h, (f) => f.includes('opened doc-8-content'))
  expect(launched).toHaveLength(1)
  const { args, windowsFile } = launched[0]!
  const file = windowsFile!
  expect(args.join(' ')).not.toContain(file)
  expect(args.at(-1)).toContain('-LiteralPath $env:QQQ_VIEW_FILE')
  expect(file.startsWith(join(tempRoot, 'qqq-view'))).toBe(true)
  expect(file).toMatch(/doc-8-content_[\d_-]+$/)
  expect(existsSync(file)).toBe(true)
  expect(readFileSync(file, 'latin1')).toStartWith('%PDF-1.4')
  expect(screens).toEqual([])
})

test('an image in a terminal that draws images is shown full screen (kitty graphics for PNG), then the UI returns', async () => {
  viewerPorts.env = () => ({ TERM_PROGRAM: 'WezTerm' })
  h = await startTui(120, 34)
  await viewDoc(7)
  await waitFor(h, () => screens.length === 2)
  expect(screens[0]).toStartWith('\x1b[?25l\x1b[2J\x1b[H\x1b_Ga=T,f=100,q=2,C=1,c=')
  expect(screens[0]).toContain('doc-7-content_')
  expect(screens[0]).toContain('any key returns')
  expect(screens[1]).toContain('\x1b_Ga=d')
  expect(launched).toEqual([])
})

test('an image in a terminal without graphics goes to the default app, and Image display off does the same', async () => {
  viewerPorts.env = () => ({ WT_SESSION: 'x' })
  h = await startTui(120, 34)
  await viewDoc(7)
  await waitFor(h, (f) => f.includes('opened doc-7-content'))
  expect(screens).toEqual([])
  expect(launched).toHaveLength(1)
  expect(launched[0]!.windowsFile).toContain('qqq-view')
  expect(h.frame()).toContain('Sixel')

  launched = []
  viewerPorts.env = () => ({ TERM: 'xterm-kitty' })
  await command(h, 'images off')
  await waitFor(h, (f) => f.includes('Image display off (saved)'))
  await viewDoc(7)
  await waitFor(h, () => launched.length === 1)
  expect(screens).toEqual([])
})

test('Image display is a setting: :images with no argument tells what auto finds, a bad value is refused', async () => {
  viewerPorts.env = () => ({ TERM: 'xterm-kitty' })
  h = await startTui(120, 34)
  await command(h, 'images')
  await waitFor(h, (f) => f.includes('Image display: auto: kitty graphics'))
  await command(h, 'images sixel')
  await waitFor(h, (f) => f.includes('images auto|kitty|iterm|off'))
})

test('no opener available: the message says where the file was saved', async () => {
  viewerPorts.launch = async () => ({ ok: false, error: 'spawn xdg-open ENOENT' })
  h = await startTui(120, 34)
  await viewDoc(8)
  await waitFor(h, (f) => f.includes('it was saved to'))
  expect(h.frame()).toContain('qqq-view')
})
