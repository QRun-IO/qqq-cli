/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * User key bindings: `keys.json` in the config directory maps a key chord to either another key
 * (a remap: the key acts exactly as that key) or a `:command` line. Example:
 *
 *   { "ctrl+e": ":export", "f11": "f12", "alt+n": "f7", "ctrl+shift+s": ":save" }
 *
 * A chord is modifiers (`ctrl`, `alt`, `shift`) and a key name joined with `+`, in any case. Key names
 * are the ones the Key type carries: `f1`..`f12`, `return`, `escape`, `tab`, `space`, `backspace`,
 * `delete`, `insert`, `home`, `end`, `pageup`, `pagedown`, `up`, `down`, `left`, `right`, or one
 * character (`a`, `5`, `/`). Aliases: enter, esc, pgup, pgdn, del, ins, option and meta (alt).
 *
 * Plain printable keys (no Ctrl or Alt) cannot be bound at all: typing must never be hijacked. A
 * command binding is also skipped while a dialog is open or a text field has the focus, so Ctrl+E can
 * still mean "edit in $EDITOR" inside a form; a remap applies everywhere. A remap is followed once
 * (`f11 -> f12` and `f12 -> f11` swap, they do not loop).
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDir, writeFileAtomic } from '@qrun-io/qqq-core'
import type { Key } from '../keys'
import type { AppStore } from '../store'
import { errorText } from '../util/text'

export const KEYS_FILE = 'keys.json'

/** What a binding does: act as another key, or run a `:` command line. */
export type UserAction = { kind: 'key'; to: string; key: Key } | { kind: 'command'; line: string }

export interface UserBinding {
  /** The canonical chord (`ctrl+shift+s`): what the lookup uses and the dialogs show. */
  chord: string
  /** The chord as written in the file. */
  written: string
  action: UserAction
}

export interface UserKeys {
  path: string
  bindings: UserBinding[]
  /** The bindings by canonical chord (keyId of the key pressed). */
  lookup: Map<string, UserBinding>
  /** One line per entry that was skipped, with the reason (shown once, `:keys` lists them). */
  ignored: string[]
  /** The file was there. */
  exists: boolean
}

const ALIASES: Record<string, string> = { enter: 'return', esc: 'escape', pgup: 'pageup', pgdn: 'pagedown', del: 'delete', ins: 'insert', bs: 'backspace', spacebar: 'space' }
const MODIFIERS: Record<string, 'ctrl' | 'alt' | 'shift'> = { ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', meta: 'alt', shift: 'shift' }
const NAMED = new Set(['return', 'escape', 'tab', 'space', 'backspace', 'delete', 'insert', 'home', 'end', 'pageup', 'pagedown', 'up', 'down', 'left', 'right', ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`)])
/** The sequence a synthetic key carries, so a key that types (or edits) behaves as the real one. */
const SEQUENCE: Record<string, string> = { return: '\r', tab: '\t', space: ' ', escape: '\x1b', backspace: '\x7f' }

interface Chord {
  ctrl: boolean
  alt: boolean
  shift: boolean
  name: string
}

/** Parses a chord; a string is the reason it is not one. */
export function parseChord(text: string): Chord | string {
  const raw = text.trim().toLowerCase()
  if (!raw) return 'empty key'
  // "ctrl++" names the plus key
  const plus = raw.endsWith('+') && raw.length > 1
  const parts = (plus ? raw.slice(0, -1) : raw).split('+').map((p) => p.trim())
  let name = plus ? '+' : parts.pop() ?? ''
  if (plus && parts[parts.length - 1] === '') parts.pop()
  const chord: Chord = { ctrl: false, alt: false, shift: false, name }
  for (const p of parts) {
    const m = MODIFIERS[p]
    if (!m) return `unknown modifier "${p}" (ctrl, alt, shift)`
    chord[m] = true
  }
  name = ALIASES[name] ?? name
  if (!NAMED.has(name) && !(name.length === 1 && name > ' ' && name !== '\x7f')) return `unknown key "${name}"`
  chord.name = name
  // a printable key without Ctrl or Alt types text, Shift or not: never bindable
  if (!chord.ctrl && !chord.alt && (name.length === 1 || name === 'space')) return `"${chord.shift ? 'shift+' : ''}${name}" types text; add ctrl or alt`
  return chord
}

/** The canonical id of a chord: modifiers in the order ctrl, alt, shift, then the key. */
export function chordId(c: Chord): string {
  return [c.ctrl ? 'ctrl' : '', c.alt ? 'alt' : '', c.shift ? 'shift' : '', c.name].filter(Boolean).join('+')
}

/** The id of a key as the store dispatches it (after the Shift bank: `shift+f5` is one name); undefined for a key with no name. */
export function keyId(key: Key): string | undefined {
  if (!key.name) return undefined
  if (/^shift\+f\d{1,2}$/.test(key.name)) return key.name
  return chordId({ ctrl: Boolean(key.ctrl), alt: Boolean(key.meta), shift: Boolean(key.shift), name: ALIASES[key.name.toLowerCase()] ?? key.name.toLowerCase() })
}

/** The key a remap acts as: what the store would have received had that key been pressed. */
export function chordKey(c: Chord): Key {
  if (c.shift && !c.ctrl && !c.alt && /^f\d+$/.test(c.name)) return { name: `shift+${c.name}`, sequence: '', shift: true }
  const typed = c.name.length === 1 && !c.ctrl && !c.alt
  return {
    name: c.name,
    sequence: typed ? c.name : SEQUENCE[c.name] ?? '',
    ...(c.ctrl ? { ctrl: true } : {}),
    ...(c.alt ? { meta: true } : {}),
    ...(c.shift ? { shift: true } : {}),
  }
}

/** Parses the file's JSON into bindings; every problem is a line in `ignored`. */
export function parseUserKeys(json: unknown, path = KEYS_FILE): UserKeys {
  const out: UserKeys = { path, bindings: [], lookup: new Map(), ignored: [], exists: true }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    out.ignored.push(`the file must hold one JSON object, like { "ctrl+e": ":export", "f11": "f12" }`)
    return out
  }
  const add = (b: UserBinding) => {
    out.bindings.push(b)
    out.lookup.set(b.chord, b)
  }
  const seen = new Set<string>()
  for (const [written, value] of Object.entries(json as Record<string, unknown>)) {
    const bad = (why: string) => out.ignored.push(`"${written}": ${why}`)
    const chord = parseChord(written)
    if (typeof chord === 'string') {
      bad(chord)
      continue
    }
    const id = chordId(chord)
    if (seen.has(id)) {
      bad(`${id} is bound twice`)
      continue
    }
    if (typeof value !== 'string' || !value.trim()) {
      bad('the value must be a key (f12) or a :command line (":export")')
      continue
    }
    const target = value.trim()
    if (target.startsWith(':')) {
      if (!target.slice(1).trim()) {
        bad('empty command')
        continue
      }
      seen.add(id)
      add({ chord: id, written, action: { kind: 'command', line: target } })
      continue
    }
    const to = parseChord(target)
    if (typeof to === 'string') {
      bad(`${JSON.stringify(target)}: ${to}`)
      continue
    }
    seen.add(id)
    add({ chord: id, written, action: { kind: 'key', to: chordId(to), key: chordKey(to) } })
  }
  return out
}

export function userKeysPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), KEYS_FILE)
}

/** Reads keys.json; a missing file is no bindings, a broken one is reported (never thrown). */
export function loadUserKeys(env: NodeJS.ProcessEnv = process.env): UserKeys {
  const path = userKeysPath(env)
  if (!existsSync(path)) return { path, bindings: [], lookup: new Map(), ignored: [], exists: false }
  try {
    const text = readFileSync(path, 'utf8').replace(/^﻿/, '')
    return parseUserKeys(text.trim() ? JSON.parse(text) : {}, path)
  } catch (e) {
    return { path, bindings: [], lookup: new Map(), ignored: [`not valid JSON (${e instanceof Error ? e.message : String(e)})`], exists: true }
  }
}

/** Creates keys.json as `{}` when it is not there (JSON has no comments: the syntax is in the `:keys` dialog). */
export function ensureUserKeysFile(env: NodeJS.ProcessEnv = process.env): string {
  const path = userKeysPath(env)
  if (!existsSync(path)) writeFileAtomic(path, '{}\n')
  return path
}

/** The one line shown when entries were skipped (once, after sign-in and after a reload). */
export function ignoredNote(uk: UserKeys): string | undefined {
  if (!uk.ignored.length) return undefined
  const n = uk.ignored.length
  return `keys.json: ${n} ${n === 1 ? 'entry' : 'entries'} ignored: ${uk.ignored.slice(0, 3).join('; ')}${n > 3 ? `; and ${n - 3} more (:keys lists them)` : ''}`
}

export const SYNTAX_HELP = [
  'Syntax (keys.json is one JSON object, key chord: key or :command):',
  '  { "ctrl+e": ":export", "f11": "f12", "alt+n": "f7" }',
  'Chord: ctrl+ alt+ shift+ then f1..f12, return, escape, tab, space, backspace,',
  'delete, insert, home, end, pageup, pagedown, up, down, left, right, or one character.',
  'A key value acts exactly as that key (everywhere); a :command runs when no dialog is open',
  'and no text field has the focus. Plain letters cannot be bound (typing stays typing).',
].join('\n')

/** The text of the `:keys` dialog. */
export function describeUserKeys(uk: UserKeys): string {
  const lines = [`${uk.path}${uk.exists ? '' : ' (not there yet: :keys edit creates it)'}`, '']
  if (!uk.bindings.length) lines.push('No bindings.')
  for (const b of uk.bindings) lines.push(`  ${b.chord} -> ${b.action.kind === 'key' ? b.action.to : b.action.line}`)
  if (uk.ignored.length) lines.push('', `Ignored (${uk.ignored.length}):`, ...uk.ignored.map((i) => `  ${i}`))
  lines.push('', SYNTAX_HELP, '', ':keys reload re-reads the file · :keys edit opens it in $EDITOR')
  return lines.join('\n')
}

/** The rows of the help overlay's own section. */
export function userKeyHelp(uk: UserKeys): Array<[string, string]> {
  return uk.bindings.map((b): [string, string] => [b.chord, b.action.kind === 'key' ? `acts as ${b.action.to}` : b.action.line])
}

/**
 * `:keys` shows the bindings and the file in a dialog; `:keys reload` reads the file again;
 * `:keys edit` opens it in $EDITOR (created as `{}` when missing) and reloads what was saved.
 */
export async function keysCommand(store: AppStore, args: string[], fail: (text: string) => void): Promise<void> {
  const sub = args[0]
  if (!sub) return store.message(describeUserKeys(store.userKeys), 'info', 'Key bindings')
  if (sub === 'reload') {
    const uk = store.reloadUserKeys()
    const note = ignoredNote(uk)
    return note ? store.flash(note, 'error') : store.flash(`keys.json: ${uk.bindings.length} ${uk.bindings.length === 1 ? 'binding' : 'bindings'} loaded`)
  }
  if (sub === 'edit') {
    try {
      const path = ensureUserKeysFile()
      const edited = await store.editExternal(readFileSync(path, 'utf8'))
      writeFileAtomic(path, edited)
    } catch (e) {
      return fail(errorText(e))
    }
    const uk = store.reloadUserKeys()
    const note = ignoredNote(uk)
    return note ? store.flash(note, 'error') : store.message(describeUserKeys(uk), 'info', 'Key bindings')
  }
  fail('keys | keys reload | keys edit')
}
