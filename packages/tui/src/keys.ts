/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** The parts of an OpenTUI KeyEvent the TUI reads (tests build these directly). */
export interface Key {
  name: string
  sequence: string
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
}

/** Keypad keys (kitty keyboard protocol names) and the main-keyboard key each stands for. */
const KEYPAD: Record<string, { name: string; text?: string }> = {
  kpenter: { name: 'return', text: '\r' },
  enter: { name: 'return', text: '\r' },
  kpdecimal: { name: '.', text: '.' },
  kpdivide: { name: '/', text: '/' },
  kpmultiply: { name: '*', text: '*' },
  kpminus: { name: '-', text: '-' },
  kpplus: { name: '+', text: '+' },
  kpequal: { name: '=', text: '=' },
  kpseparator: { name: ',', text: ',' },
  kpleft: { name: 'left' },
  kpright: { name: 'right' },
  kpup: { name: 'up' },
  kpdown: { name: 'down' },
  kppageup: { name: 'pageup' },
  kppagedown: { name: 'pagedown' },
  kphome: { name: 'home' },
  kpend: { name: 'end' },
  kpinsert: { name: 'insert' },
  kpdelete: { name: 'delete' },
  ...Object.fromEntries(Array.from({ length: 10 }, (_, d) => [`kp${d}`, { name: String(d), text: String(d) }])),
}

/**
 * The main-keyboard key a keypad key stands for. Terminals speaking the kitty keyboard protocol
 * (Windows Terminal among them) report the keypad as its own keys (`kpenter`, `kp7`, `kpup`…);
 * the TUI treats them as Enter, digits and arrows. Other keys pass through unchanged.
 */
export function normalizeKeypad(key: Key): Key {
  const mapped = KEYPAD[key.name]
  if (!mapped) return key
  const printable = mapped.text !== undefined && mapped.text !== '\r' && !key.ctrl && !key.meta
  return { ...key, name: mapped.name, sequence: mapped.text === '\r' ? (key.meta ? '\x1b\r' : '\r') : printable ? mapped.text! : key.sequence }
}

/** A key that types a character. */
export function isPrintable(key: Key): boolean {
  if (key.ctrl || key.meta) return false
  const s = key.sequence ?? ''
  return s.length >= 1 && !/[\x00-\x1f\x7f]/.test(s) && !s.startsWith('\x1b')
}

/** The character a key types ('' for none). */
export function charOf(key: Key): string {
  return isPrintable(key) ? key.sequence : ''
}

export function isFKey(key: Key, n: number): boolean {
  return key.name === `f${n}`
}
