/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** User key bindings (keys.json): parsing, remaps, command bindings and where they do not fire, `:keys`. */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { configDir } from '@qrun-io/qqq-core'
import { chordId, ignoredNote, keyId, parseChord, parseUserKeys, userKeysPath } from '../src/keys/user-keys'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined

beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
  try {
    writeFileSync(userKeysPath(), '{}')
  } catch {
    // no file yet
  }
})

function writeKeys(json: unknown): void {
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(userKeysPath(), typeof json === 'string' ? json : JSON.stringify(json))
}

test('chords: modifiers, aliases and canonical ids; printable keys cannot be bound', () => {
  expect(chordId(parseChord('Ctrl+Shift+S') as never)).toBe('ctrl+shift+s')
  expect(chordId(parseChord('shift+ctrl+s') as never)).toBe('ctrl+shift+s')
  expect(chordId(parseChord('option+n') as never)).toBe('alt+n')
  expect(chordId(parseChord('enter') as never)).toBe('return')
  expect(chordId(parseChord('ctrl++') as never)).toBe('ctrl++')
  expect(chordId(parseChord('PgDn') as never)).toBe('pagedown')
  expect(parseChord('x')).toContain('types text')
  expect(parseChord('shift+x')).toContain('types text')
  expect(parseChord('space')).toContain('types text')
  expect(parseChord('f13')).toContain('unknown key')
  expect(parseChord('hyper+f1')).toContain('unknown modifier')
  expect(keyId({ name: 'e', ctrl: true, sequence: '' })).toBe('ctrl+e')
  expect(keyId({ name: 'n', meta: true, sequence: '' })).toBe('alt+n')
  expect(keyId({ name: 'shift+f5', shift: true, sequence: '' })).toBe('shift+f5')
  expect(keyId({ name: 's', ctrl: true, shift: true, sequence: '' })).toBe('ctrl+shift+s')
})

test('parsing: valid remaps and commands load; invalid entries are skipped and reported once', () => {
  const uk = parseUserKeys({ 'ctrl+e': ':export', f11: 'f12', 'alt+n': 'f7', 'ctrl+shift+s': ':save', x: ':export', 'ctrl+q': 'zz', 'ctrl+w': 3, 'ctrl+y': ':', 'ctrl+E': ':help' })
  expect(uk.bindings.map((b) => [b.chord, b.action.kind])).toEqual([['ctrl+e', 'command'], ['f11', 'key'], ['alt+n', 'key'], ['ctrl+shift+s', 'command']])
  const f11 = uk.lookup.get('f11')!.action
  expect(f11.kind === 'key' && f11.key.name).toBe('f12')
  // x (printable), a bad target, a non-string, an empty command, a duplicate of ctrl+e
  expect(uk.ignored).toHaveLength(5)
  expect(uk.ignored[0]).toContain('"x"')
  expect(uk.ignored.join('\n')).toContain('bound twice')
  expect(ignoredNote(uk)).toStartWith('keys.json: 5 entries ignored: ')
  expect(ignoredNote(parseUserKeys({ f11: 'f12' }))).toBeUndefined()
  expect(parseUserKeys([]).ignored).toHaveLength(1)
})

test('a remap f11 -> f12 acts as F12, also in a dialog', async () => {
  writeKeys({ f11: 'f12', 'alt+m': 'f9', 'alt+q': 'escape' })
  h = await startTui()
  // F12 without the assistant extension says so; F11 does the same now
  await press(h, () => h!.store.handleKey({ name: 'f11', sequence: '' }))
  expect(h.store.flashText?.text).toContain('assistant extension')
  h.store.flashText = undefined
  // alt+m is F9: the menu; inside it, alt+q acts as Esc and closes it (remaps apply in dialogs too)
  await press(h, () => h!.store.handleKey({ name: 'm', meta: true, sequence: '' }))
  expect(h.store.overlays.length).toBe(1)
  await press(h, () => h!.store.handleKey({ name: 'q', meta: true, sequence: '' }))
  expect(h.store.overlays.length).toBe(0)
})

test('a command binding runs the command', async () => {
  writeKeys({ 'ctrl+e': ':theme classic' })
  h = await startTui()
  expect(h.store.settings.theme).not.toBe('classic')
  await press(h, () => h!.store.handleKey({ name: 'e', ctrl: true, sequence: '' }))
  await waitFor(h, () => h!.store.settings.theme === 'classic')
})

test('command bindings do not fire in a dialog or in a text field', async () => {
  writeKeys({ 'ctrl+e': ':theme classic', 'ctrl+t': ':theme classic' })
  h = await startTui()
  // a dialog is open (the F-key menu): the binding does not run
  await press(h, () => h!.store.handleKey({ name: 'f9', sequence: '' }))
  expect(h.store.overlays.length).toBe(1)
  const before = h.store.settings.theme
  await press(h, () => h!.store.handleKey({ name: 'e', ctrl: true, sequence: '' }))
  expect(h.store.settings.theme).toBe(before)
  await press(h, () => h!.store.handleKey({ name: 'escape', sequence: '\x1b' }))
  // a text field has the focus (a form): not either
  await command(h, 'table create person')
  await waitFor(h, () => h!.store.screen?.kind === 'form')
  expect(h.store.screen?.capturesText?.()).toBe(true)
  await press(h, () => h!.store.handleKey({ name: 't', ctrl: true, sequence: '' }))
  expect(h.store.settings.theme).toBe(before)
})

test(':keys lists the bindings and the file; reload picks up a changed file', async () => {
  writeKeys({ 'ctrl+e': ':export', f11: 'f9' })
  h = await startTui(140, 40)
  await command(h, 'keys')
  let frame = await waitFor(h, (f) => f.includes('Key bindings'))
  expect(frame).toContain('ctrl+e')
  expect(frame).toContain(':export')
  expect(frame).toContain('f11 -> f9')
  expect(frame).toContain('keys.json')
  await press(h, () => h!.store.handleKey({ name: 'escape', sequence: '\x1b' }))
  writeKeys({ 'alt+j': ':theme classic', 'ctrl+x': 'bogus' })
  await command(h, 'keys reload')
  // the broken entry is reported with a flash
  expect(h.store.flashText?.text).toContain('1 entry ignored')
  expect(h.store.userKeys.bindings.map((b) => b.chord)).toEqual(['alt+j'])
  await command(h, 'keys')
  frame = await waitFor(h, (f) => f.includes('Key bindings'))
  expect(frame).toContain('alt+j')
  expect(frame).not.toContain('f11 ->')
})

test('the help overlay lists the bindings in their own section; a remapped F-key shows its new label', async () => {
  writeKeys({ 'alt+j': ':theme classic', f3: 'f9' })
  h = await startTui(140, 40)
  const f3 = h.store.fkeys().find((k) => k.n === 3)!
  expect(f3.global).toBe('Menu')
  await press(h, () => h!.store.handleKey({ name: 'f1', sequence: '' }))
  const frame = await waitFor(h, (f) => f.includes('Your key bindings'))
  expect(frame).toContain('alt+j')
})

test(':keys edit opens keys.json in the editor (created as {}) and reloads what was saved', async () => {
  h = await startTui(140, 40)
  let seen: string | undefined
  h.store.editExternal = async (text) => {
    seen = text
    return '{ "alt+k": ":theme classic" }'
  }
  await command(h, 'keys edit')
  await waitFor(h, () => h!.store.userKeys.bindings.length === 1)
  expect(seen?.trim()).toBe('{}')
  expect(readFileSync(userKeysPath(), 'utf8')).toContain('alt+k')
})

test('an unreadable file is reported once after sign-in and binds nothing', async () => {
  writeKeys('{ not json')
  h = await startTui()
  expect(h.store.userKeys.bindings).toEqual([])
  expect(h.store.userKeys.ignored[0]).toContain('not valid JSON')
})
