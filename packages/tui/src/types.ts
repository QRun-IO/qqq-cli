/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { ReactNode } from 'react'
import type { Key } from './keys'
import type { LoadProgress } from './loading'

/** A function-key label for the bar: a string, or null when the key does nothing here (the label is hidden). */
export type FKeyLabels = Partial<Record<number, string | null>>

/** One entry of the F9 command center (and of the palette): runnable, searchable, with its shortcut. */
export interface MenuEntry {
  /** Stable identity (the cursor comes back to it after a sub-dialog); defaults to section and label. */
  id?: string
  section: 'Context' | 'Go to' | 'Work' | 'Connection' | 'Settings' | 'Help'
  label: string
  /** Shortcut shown beside the entry. */
  key?: string
  /** The `:` command that does the same, when there is one. */
  command?: string
  /** Shown but not runnable, with the reason (parked, not installed). */
  disabled?: string
  /** Extra text (a count, a state). */
  detail?: string
  /**
   * A group inside the section (F9 level 2 shows a group of more than 5 entries as its first 5 and
   * "more…"); without it Recent, Apps and Favorites entries of Go to are grouped by their label.
   */
  group?: string
  run?: () => void
}

/**
 * What a screen needs to be opened again in a later session (session.ts): enough to rebuild it
 * through the navigation helpers, never its state. Screens that cannot be rebuilt return nothing.
 */
export type RestoreTarget =
  | { kind: 'home' }
  | { kind: 'app'; name: string }
  | { kind: 'table'; table: string; filter?: unknown; sort?: { field: string; asc: boolean } }
  | { kind: 'record'; table: string; pk: string; label?: string }

/**
 * A screen on the navigation stack. The object is the route entry: its state (cursor, page,
 * filter, selection, scroll) lives here, not in React component state, so going back finds it
 * exactly as it was. Views read from it; key handlers mutate it and ask the store to repaint.
 */
export interface Screen {
  readonly kind: string
  /** Identity for the error boundary (a new identity resets a failed view). */
  readonly id: string
  title(): string
  onKey(key: Key): boolean
  render(width: number, height: number, focused: boolean): ReactNode
  /** Function-key labels that differ from the defaults (null hides a key that does nothing here). */
  fkeys?(): FKeyLabels
  /** Entries for the Context section of the menu. */
  menu?(): MenuEntry[]
  /** Unsaved changes (forms): leaving or quitting asks first. */
  dirty?(): boolean
  /** Work in progress (a running process): quitting warns. */
  busy?(): boolean
  /** The progress of the screen's current load (its parts: record, child lists, widgets…), shown per Settings > Loading progress. */
  loadProgress?(): LoadProgress | undefined
  /** Called when this screen is on top again after a screen above it closed. */
  resume?(): void
  refresh?(): void
  dispose?(): void
  /** While true, printable keys belong to the screen (a text field has focus): single-key shortcuts are off. */
  capturesText?(): boolean
  /** The presence scope of the screen (`table:person`, `record:person:3`), for the collaboration slot. */
  presenceScope?(): string | undefined
  /** How to open this screen again at the next start (session restore); undefined: skipped. */
  restoreTarget?(): RestoreTarget | undefined
  /** The CLI command that shows the same thing, for copying. */
  cliEquivalent?(): string | undefined
  /** The view-settings dialog for this screen, when it has one. */
  viewSettings?(): Overlay | undefined
  /**
   * Keys this screen takes before the global ones (F2 on the SQL Runner, F2 on a form's date field for
   * its calendar instead of the palette). A claimed key the screen's onKey does not use falls through.
   */
  claimsKey?(key: Key): boolean
  /** Keys of this screen for the help overlay, listed before the global ones. */
  helpKeys?(): Array<[string, string]>
  /** The help topic: table, process or app name, for F1. */
  helpTopic?(): { kind: 'table' | 'process' | 'app'; name: string } | undefined
}

/** A modal overlay: takes every key while it is on top. */
export interface Overlay {
  readonly id: string
  onKey(key: Key): void
  render(width: number, height: number): ReactNode
}
