/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The one save path for changing an existing record: the edit form, the grid's inline editor and
 * undo all save through `guardedSave`. Another person (or a process) may have changed the record
 * between the moment it was loaded and the save, and a blind PATCH would silently keep the last
 * writer's version of whatever the two changed. So just before saving, the record is read again and
 * every field of it is compared with the values the person started from; when something changed
 * underneath, a dialog lists what and lets the person write theirs anyway, reload, or go back.
 *
 * Every successful save also pushes an entry onto the store's undo stack (the last 20 changes of
 * this session): the fields with the values before and after. Undo is a save of the before values
 * through the same path, whose conflict check compares against the after values, so a field that
 * someone changed again since is asked about rather than overwritten.
 */

import type { FieldValues, QueryRecord } from '@qrun-io/qqq-core'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import type { TableMetaData } from './client'
import { changeEvent, history } from './history/record'
import { ConflictOverlay } from './overlays/conflict'
import { ChoiceOverlay } from './overlays/basic'
import type { AppStore } from './store'
import { errorText } from './util/text'

/** How many changes the undo stack keeps. */
export const UNDO_LIMIT = 20

/** A value as text for comparing: null, undefined and '' are the same (no value); objects as JSON. */
export function valueText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** Whether two values are the same for the conflict check (compared as text, empty values equal). */
export function sameValue(a: unknown, b: unknown): boolean {
  return valueText(a) === valueText(b)
}

/** The fields of `start` whose value on the server is different now (fields `start` has no value for are not compared). */
export function serverChanges(start: FieldValues, current: FieldValues): string[] {
  return Object.keys(start).filter((name) => start[name] !== undefined && !sameValue(start[name], current[name]))
}

/** A field that changed on the server since the person started. */
export interface Conflict {
  field: string
  label: string
  /** The value the person started from, as shown. */
  start: string
  /** The value on the server now, as shown. */
  server: string
  /** The person changed this field too: what they would write (as shown). */
  mine?: string
}

export interface ConflictInput {
  start: FieldValues
  current: FieldValues
  /** What the person is saving. */
  changes: FieldValues
  labels?: Record<string, string>
  startDisplay?: Record<string, unknown>
  currentDisplay?: Record<string, unknown>
  changesDisplay?: Record<string, unknown>
}

function shown(values: FieldValues, display: Record<string, unknown> | undefined, name: string): string {
  const d = display?.[name]
  const text = d !== undefined && d !== null && d !== '' ? String(d) : valueText(values[name])
  return text === '' ? '(empty)' : text
}

/** The fields that changed on the server, with the start and server values, and the person's own value where they changed it too. */
export function findConflicts(input: ConflictInput): Conflict[] {
  return serverChanges(input.start, input.current).map((field) => ({
    field,
    label: input.labels?.[field] ?? field,
    start: shown(input.start, input.startDisplay, field),
    server: shown(input.current, input.currentDisplay, field),
    ...(field in input.changes ? { mine: shown(input.changes, input.changesDisplay, field) } : {}),
  }))
}

/** One line per conflict, as the dialog shows it. */
export function conflictLines(conflicts: Conflict[]): string[] {
  return conflicts.map((c) => `${c.mine !== undefined ? '* ' : '  '}${c.label}: ${c.start} -> ${c.server}${c.mine !== undefined ? `   (you changed it to ${c.mine})` : ''}`)
}

/** What a change did to one field. */
export interface UndoChange {
  field: string
  label: string
  /** The values on the wire (null for none). */
  before: unknown
  after: unknown
  /** As shown (display values of possible-value fields). */
  beforeText: string
  afterText: string
}

export interface UndoEntry {
  id: number
  /** The server the change was made on (an entry of another server is not offered). */
  server: string
  table: string
  tableLabel: string
  primaryKey: string
  recordLabel: string
  changes: UndoChange[]
  at: number
}

export type GuardOutcome =
  | { status: 'saved'; record: QueryRecord }
  | { status: 'reload'; record: QueryRecord }
  | { status: 'cancelled' }
  | { status: 'gone' }

export interface GuardedSave {
  table: string
  primaryKey: string
  /** The values the person started from: the record as loaded (undo: only the fields it writes, with the values they have). */
  start: FieldValues
  startDisplay?: Record<string, unknown>
  /** The changed fields and their new values, as sent (DATE_TIME as UTC instants). */
  changes: FieldValues
  changesDisplay?: Record<string, unknown>
  tableVariant?: string
  /** The save itself, when it is not a plain JSON update (a form with files sends multipart). */
  write?: (values: FieldValues) => Promise<QueryRecord>
  /** Set by undo: the entry being undone, taken off the stack once its undo is saved. */
  undoing?: number
}

let nextEntry = 0

/** The stack for the connected server, newest first. */
export function undoEntries(store: AppStore): UndoEntry[] {
  const server = store.client?.server
  return store.undoStack.filter((e) => e.server === server)
}

function labelsOf(meta: TableMetaData | undefined): Record<string, string> {
  return Object.fromEntries(Object.values(meta?.fields ?? {}).map((f) => [f.name, f.label]))
}

function remember(store: AppStore, req: GuardedSave, meta: TableMetaData | undefined, saved: QueryRecord, label: string | undefined): void {
  const labels = labelsOf(meta)
  const changes: UndoChange[] = Object.keys(req.changes).map((field) => {
    const after = saved.values?.[field] !== undefined ? saved.values[field] : req.changes[field]
    const before = req.start[field] === undefined ? null : req.start[field]
    return {
      field, label: labels[field] ?? field, before, after,
      beforeText: shown({ [field]: before }, req.startDisplay, field),
      afterText: shown({ [field]: after }, { [field]: saved.displayValues?.[field] ?? req.changesDisplay?.[field] }, field),
    }
  })
  const entry: UndoEntry = { id: ++nextEntry, server: store.client!.server, table: req.table, tableLabel: meta?.label ?? req.table, primaryKey: req.primaryKey, recordLabel: saved.recordLabel ?? label ?? `${meta?.label ?? req.table} ${req.primaryKey}`, changes, at: Date.now() }
  store.undoStack.push(entry)
  if (store.undoStack.length > UNDO_LIMIT) store.undoStack.splice(0, store.undoStack.length - UNDO_LIMIT)
}

/**
 * Saves changes to a record after checking that nobody changed it since the person started: reads
 * it again, compares every field with the starting values, and asks when something differs. A
 * server refusal of the save itself is thrown for the caller to show; the dialog's answers come
 * back as the outcome.
 */
export async function guardedSave(store: AppStore, req: GuardedSave): Promise<GuardOutcome> {
  const client = store.client!
  const meta = await client.tableMeta(req.table).catch(() => undefined)
  let current: QueryRecord
  try {
    current = await client.record(req.table, req.primaryKey, false, req.tableVariant)
  } catch (e) {
    if (e instanceof UiApiError && e.status === 404) {
      store.message(`${meta?.label ?? req.table} ${req.primaryKey} no longer exists: it was deleted since you opened it. Nothing was saved.`, 'error', 'Record deleted')
      return { status: 'gone' }
    }
    throw e
  }
  const conflicts = findConflicts({ start: req.start, current: (current.values ?? {}) as FieldValues, changes: req.changes, labels: labelsOf(meta), startDisplay: req.startDisplay, currentDisplay: current.displayValues as Record<string, unknown> | undefined, changesDisplay: req.changesDisplay })
  if (conflicts.length) {
    const choice = await new Promise<'mine' | 'reload' | 'cancel'>((resolve) => {
      store.open(new ConflictOverlay(store, `${meta?.label ?? req.table} ${req.primaryKey}${current.recordLabel ? ` "${current.recordLabel}"` : ''}`, conflictLines(conflicts), resolve))
    })
    if (choice === 'cancel') return { status: 'cancelled' }
    if (choice === 'reload') return { status: 'reload', record: current }
  }
  const saved = req.write ? await req.write(req.changes) : await client.update(req.table, req.primaryKey, req.changes)
  history.record(store, changeEvent(store, 'Edited', req.table, req.primaryKey, Object.keys(req.changes)))
  remember(store, req, meta, saved, current.recordLabel)
  if (req.undoing !== undefined) store.undoStack = store.undoStack.filter((e) => e.id !== req.undoing)
  return { status: 'saved', record: saved }
}

/** The status line text after an undo: `undid Status on SO-1001 (was Draft, now Open)`. */
export function undoneText(entry: UndoEntry): string {
  const fields = entry.changes.map((c) => c.label).join(', ')
  const detail = entry.changes.length === 1 ? `was ${entry.changes[0]!.afterText}, now ${entry.changes[0]!.beforeText}` : entry.changes.map((c) => `${c.label} was ${c.afterText}, now ${c.beforeText}`).join('; ')
  return `undid ${fields} on ${entry.recordLabel} (${detail})`
}

/** One line for the undo list. */
export function undoLabel(entry: UndoEntry): string {
  return `${entry.changes.map((c) => c.label).join(', ')} on ${entry.recordLabel}`
}

/**
 * Undoes one change: saves the before values back through the guarded path, which compares the
 * record with the after values this change wrote. Then the open grid or record reloads.
 */
export function undoEntry(store: AppStore, entry: UndoEntry): void {
  if (!store.client) return
  const start: FieldValues = Object.fromEntries(entry.changes.map((c) => [c.field, c.after]))
  const changes: FieldValues = Object.fromEntries(entry.changes.map((c) => [c.field, c.before]))
  const startDisplay = Object.fromEntries(entry.changes.map((c) => [c.field, c.afterText]))
  const changesDisplay = Object.fromEntries(entry.changes.map((c) => [c.field, c.beforeText]))
  store.run(guardedSave(store, { table: entry.table, primaryKey: entry.primaryKey, start, startDisplay, changes, changesDisplay, undoing: entry.id }), (outcome) => {
    if (outcome.status === 'saved') store.flash(undoneText(entry))
    else if (outcome.status === 'reload') store.flash('reloaded: nothing was undone')
    if (outcome.status === 'saved' || outcome.status === 'reload' || outcome.status === 'gone') refreshOpen(store)
  })
}

/** Reloads what is open on top: the grid or the record. */
export function refreshOpen(store: AppStore): void {
  const screen = store.screen
  if (screen && (screen.kind === 'table' || screen.kind === 'record')) screen.refresh?.()
}

/** Ctrl+Z and `:undo`: undoes the most recent change of this session. */
export function undoLast(store: AppStore): void {
  const entry = undoEntries(store).at(-1)
  if (!entry) return store.flash('nothing to undo: no change was saved in this session')
  undoEntry(store, entry)
}

/** `:undo list` and the F9 Work entry: the stack, newest first, to pick one to undo. */
export function undoList(store: AppStore): void {
  const entries = undoEntries(store).slice().reverse()
  if (!entries.length) return store.flash('nothing to undo: no change was saved in this session')
  store.open(new ChoiceOverlay<UndoEntry>(store, 'Undo history', entries.map((e) => ({
    label: undoLabel(e),
    value: e,
    detail: `${e.changes.map((c) => `${c.afterText} -> ${c.beforeText}`).join('; ')} · ${new Date(e.at).toLocaleTimeString('en-GB')}`,
  })), (entry) => undoEntry(store, entry), 'Enter undoes that change (the stack keeps the last 20)'))
}

/** The message for a save the server refused (field errors joined), for the status line. */
export function saveErrorText(error: unknown): string {
  if (error instanceof UiApiError && error.fieldErrors.length) return error.fieldErrors.map((f) => f.message).join('; ')
  return errorText(error)
}
