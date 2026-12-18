/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { pickRow } from '../mouse/keys'
import { Zone } from '../mouse/zone'
import { FormInputError, FormSession, MASK, ResultCursor, copyRecordValues, dateTimesToUtc, formatSize, helpEntryText, selectHelpContent, defaultTimeZone, isInstant, isMissingValue, utcToLocalInput, validateValue, type FieldMeta, type FieldValues } from '@qrun-io/qqq-core'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { openFile } from '../overlays/files-helpers'
import type { TableMetaData } from '../client'
import type { Key } from '../keys'
import { charOf, isPrintable } from '../keys'
import { LineEditor } from '../line-editor'
import { replaceWithRecord } from '../nav'
import { EditorLine } from '../overlays/basic'
import { PickerOverlay } from '../overlays/picker'
import type { AppStore } from '../store'
import { readerMode } from '../reader'
import { glyphs, theme } from '../theme'
import type { FKeyLabels, Screen } from '../types'
import { errorText, pad, trunc, hintLine } from '../util/text'
import { Panel } from './list'
import { committedText, DateEditor, dateProblem, storedTextOf } from '../controls/date-editor'
import { DateFieldLine, dateEditorFor, dateFieldHelp, handleDateFieldKey, opensPicker } from '../controls/date-picker'
import { orderedSections } from './record'
import { changeEvent, history } from '../history/record'
import { guardedSave } from '../edit-guard'
import { aboutRecord, recordChannel, type LiveData } from '../live'

const TEXT_TYPES = new Set(['STRING', 'TEXT', 'HTML', 'PASSWORD', 'INTEGER', 'LONG', 'DECIMAL', 'DATE', 'DATE_TIME', 'TIME', 'BLOB'])

function hintFor(f: FieldMeta): string {
  switch (f.type) {
    case 'DATE': return 'YYYY-MM-DD'
    case 'DATE_TIME': return `YYYY-MM-DD HH:MM (${defaultTimeZone()})`
    case 'TIME': return 'HH:MM'
    case 'INTEGER': case 'LONG': return 'whole number'
    case 'DECIMAL': return 'number'
    case 'BOOLEAN': return 'Space toggles'
    case 'TEXT': case 'HTML': return 'Ctrl+E opens $EDITOR'
    case 'BLOB': return 'file path'
    default: return ''
  }
}

/** A field that takes a file: BLOB, or a FILE_UPLOAD adornment. */
export function isFileField(f: FieldMeta): boolean {
  return f.type === 'BLOB' || Boolean(f.adornments?.some((a) => a.type === 'FILE_UPLOAD'))
}

/** The multipart record body (as the web UI's recordFormData): text values as strings, null as empty, files as parts. */
export function multipartRecord(values: FieldValues, files: Map<string, { name: string; bytes: Uint8Array }>): Record<string, string | Blob> {
  const form: Record<string, string | Blob> = {}
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined || files.has(k)) continue
    form[k] = v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  }
  for (const [k, f] of files) form[k] = new File([f.bytes as BlobPart], f.name)
  return form
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** What a read-only row shows in place of a value it does not have yet (a new record's key, its dates). */
export const SET_BY_SERVER = '(set by the server)'

/**
 * A form over a kernel FormSession: one editor per field type, a possible-value picker that narrows
 * for contingent fields, local validation shown by the field, server fieldErrors mapped back to
 * fields. Keys are read from the object's state (no React closures), so a burst of keys lands in
 * the field that had focus when each key was read. Used by table forms and process steps.
 *
 * A field that is not editable is a row like any other, with its value and no editor: the cursor
 * passes over it, no key changes it, and it is never part of what the form sends. The one exception
 * is the session's (a form that makes a new record): such a field that was given a value, by a
 * preset or as a new child's link to its parent, is an input there and is sent.
 */
/** A primary key the server makes (a number, or not editable): not asked on create; a text key is typed in. */
function generatedKey(f: { type?: string; isEditable?: boolean | null } | undefined): boolean {
  return !f || f.isEditable === false || f.type === 'INTEGER' || f.type === 'LONG'
}

export class FormEditor {
  index = 0
  top = 0
  editors = new Map<string, LineEditor>()
  /** Bulk edit: the fields that will be applied. */
  enabled = new Set<string>()
  formError?: string
  saving = false
  // A picker may need a server lookup after the overlay closes. Apply choices in key order.
  private pickerWrites = Promise.resolve()
  private readonly pickerErrors = new Map<string, string>()
  readonly initial: FieldValues
  /** Files chosen for BLOB and FILE_UPLOAD fields (sent as multipart parts). */
  files = new Map<string, { name: string; bytes: Uint8Array; path: string }>()

  constructor(private store: AppStore, readonly session: FormSession, readonly order: string[], readonly options: { bulkEdit?: boolean; readOnly?: string[]; submitOnEnter?: () => void } = {}) {
    this.initial = { ...session.values }
    this.mountFields(order)
    // the cursor starts on the first field that takes input
    this.index = Math.max(0, this.names.findIndex((n) => !this.isReadOnly(n)))
  }

  private mountFields(order: string[]): void {
    const { session, store } = this
    for (const name of order) {
      const f = session.fields[name]
      if (f && TEXT_TYPES.has(f.type) && !session.hasChoices(name) && !isFileField(f)) this.editors.set(name, dateEditorFor(store, f, session.values[name]) ?? new LineEditor(textOf(session.values[name]), { masked: f.type === 'PASSWORD' }))
    }
  }

  /** Refresh dynamic rows without losing the other editors' text, files or pending choices. */
  async updateRows(change: () => string[] | undefined): Promise<void> {
    if (this.saving) return
    this.saving = true
    try {
      await this.pickerWrites
      await this.commit(this.current)
      const focus = change()
      const names = this.session.promptOrder(this.session.order)
      const removed = this.order.filter(name => !this.session.fields[name])
      for (const name of removed) {
        this.editors.delete(name)
        this.pickerErrors.delete(name)
        this.files.delete(name)
        this.enabled.delete(name)
      }
      this.mountFields(names.filter(name => !this.order.includes(name)))
      this.order.splice(0, this.order.length, ...names)
      const target = focus?.find(n => !this.isReadOnly(n))
      this.index = this.landing(Math.max(0, target ? this.names.indexOf(target) : Math.min(this.index, this.names.length - 1)), 1)
    } finally {
      this.saving = false
      this.store.bump()
    }
  }

  get names(): string[] {
    return this.order.filter((n) => this.session.fields[n] && !this.session.fields[n]!.isHidden)
  }

  get current(): string | undefined {
    return this.names[this.index]
  }

  /** Screen-reader mode: what the status line says when the field changes (`Name (required): Acme, field 2 of 9`). */
  describeFocus(): { id: string; text: string } | undefined {
    const name = this.current
    const f = name ? this.session.fields[name] : undefined
    if (!name || !f) return undefined
    const ed = this.editors.get(name)
    const raw = ed ? ed.value : this.session.displayValues[name] ?? textOf(this.session.values[name])
    const note = [this.isReadOnly(name) ? 'not editable' : f.isRequired || f.validation?.required ? 'required' : '', this.session.errors[name] ? `error: ${this.session.errors[name]}` : ''].filter(Boolean).join(', ')
    return { id: `${name}:${this.index}`, text: `${f.label}${note ? ` (${note})` : ''}: ${f.type === 'PASSWORD' ? 'hidden' : raw || 'empty'}, field ${this.index + 1} of ${this.names.length}` }
  }

  /** A field shown with its value that takes no input and is never sent: not editable, or marked read-only by the owner. */
  isReadOnly(name: string): boolean {
    return Boolean(this.options.readOnly?.includes(name)) || this.session.isReadOnly(name)
  }

  /** The fields whose values the person can change. */
  get inputs(): string[] {
    return this.names.filter((n) => !this.isReadOnly(n))
  }

  /** The files chosen for fields that take input (what a save sends as parts). */
  get sendableFiles(): Map<string, { name: string; bytes: Uint8Array; path: string }> {
    return new Map([...this.files].filter(([n]) => !this.isReadOnly(n)))
  }

  dirty(): boolean {
    return this.sendableFiles.size > 0 || this.inputs.some((n) => textOf(this.valueFor(n)) !== textOf(this.initial[n]))
  }

  /** Chooses a file for a file field through the file navigator. */
  chooseFile(name: string): void {
    const f = this.session.fields[name]!
    openFile(this.store, `File for ${f.label}`, (path) => {
      try {
        const bytes = new Uint8Array(readFileSync(path))
        const fileName = basename(path)
        this.files.set(name, { name: fileName, bytes, path })
        this.session.values[name] = fileName
        delete this.session.errors[name]
        if (this.options.bulkEdit) this.enabled.add(name)
        this.store.bump()
      } catch (e) {
        this.session.errors[name] = errorText(e)
      }
    })
  }

  /** The value a field has now (the editor text for text fields not yet committed). */
  valueFor(name: string): unknown {
    const ed = this.editors.get(name)
    return ed ? storedTextOf(ed) : this.session.values[name]
  }

  /** Writes a text editor's value into the session (behaviors, adjusters, local check). */
  async commit(name: string | undefined): Promise<void> {
    if (!name || this.isReadOnly(name)) return
    const ed = this.editors.get(name)
    if (!ed) return
    const f = this.session.fields[name]!
    // date fields: the typed text read leniently into the canonical value, or the reason it is not one
    const typed = committedText(ed)
    if ('error' in typed) {
      this.session.errors[name] = typed.error
      return
    }
    const text = typed.text
    if (textOf(this.session.values[name]) === text && !(name in this.session.errors)) return
    if (this.session.state(name).disabledBecause) return
    try {
      const result = await this.session.set(name, text === '' ? null : text)
      for (const n of result.cleared) this.editors.get(n)?.set('')
      if (this.options.bulkEdit && text !== textOf(this.initial[name])) this.enabled.add(name)
      const problem = validateValue(f, text)
      if (problem) this.session.errors[name] = `${problem}`
      for (const [n, v] of Object.entries(this.session.values)) {
        const other = this.editors.get(n)
        if (other && n !== name && storedTextOf(other) !== textOf(v)) other.set(textOf(v))
      }
    } catch (e) {
      this.session.errors[name] = e instanceof FormInputError ? e.message.replace(`${f.label}: `, '') : errorText(e)
    }
  }

  move(delta: number): void {
    const from = this.current
    // a date that does not read keeps the focus, with the reason beside it
    const problem = from && !this.isReadOnly(from) ? dateProblem(this.editors.get(from)) : undefined
    if (problem) {
      this.session.errors[from!] = problem
      return
    }
    void this.commit(from).then(() => this.store.bump())
    this.index = this.landing(Math.max(0, Math.min(this.names.length - 1, this.index + delta)), delta < 0 ? -1 : 1)
  }

  /**
   * The row the cursor rests on when it is sent to `target`: that row when it takes input, else the
   * next one that does in the direction of travel, else the nearest one behind it; read-only rows
   * are passed over (they stay on the screen). Without any row that takes input the cursor stays.
   */
  private landing(target: number, direction: 1 | -1): number {
    const names = this.names
    for (let i = target; i >= 0 && i < names.length; i += direction) if (!this.isReadOnly(names[i]!)) return i
    for (let i = target - direction; i >= 0 && i < names.length; i -= direction) if (!this.isReadOnly(names[i]!)) return i
    return this.index
  }

  /** Commits everything and validates; returns the problems (empty when the form can be sent). */
  async check(): Promise<Record<string, string>> {
    await this.pickerWrites
    for (const n of this.names) await this.commit(n)
    const only = this.options.bulkEdit ? [...this.enabled] : undefined
    const problems = this.session.validate(only)
    for (const [name, problem] of this.pickerErrors) {
      if (this.inputs.includes(name) && (!only || only.includes(name))) problems[name] = problem
    }
    return problems
  }

  /**
   * Maps a server refusal onto fields: each message the server gives for a field is put by that
   * field (also a read-only one: the cursor goes there so the row is on the screen), and what the
   * person typed stays as it is.
   */
  absorbServerError(error: unknown): void {
    if (error instanceof UiApiError && error.fieldErrors.length) {
      for (const fe of error.fieldErrors) if (fe.field && this.session.fields[fe.field]) this.session.errors[fe.field] = fe.message
      this.formError = error.message
      const names = this.names
      const input = names.findIndex((n) => this.session.errors[n] && !this.isReadOnly(n))
      const first = input >= 0 ? input : names.findIndex((n) => this.session.errors[n])
      if (first >= 0) this.index = first
    } else {
      this.formError = errorText(error)
    }
  }

  openPicker(name: string, initial = ''): void {
    if (this.session.state(name).disabledBecause) return this.store.flash(`${this.session.fields[name]!.label}: ${this.session.state(name).disabledBecause}`)
    this.store.open(new PickerOverlay(this.store, this.session, name, option =>
      this.setChoice(name, option === null ? null : String(option.id), option?.label), initial))
  }

  private setChoice(name: string, id: string | null, label?: string): void {
    this.pickerWrites = this.pickerWrites.then(async () => {
      try {
        const result = await this.session.set(name, id)
        if (label !== undefined) this.session.displayValues[name] = label
        for (const n of result.cleared) {
          this.editors.get(n)?.set('')
          this.pickerErrors.delete(n)
        }
        this.pickerErrors.delete(name)
        delete this.session.errors[name]
        if (this.options.bulkEdit) this.enabled.add(name)
        if (id !== null && this.current === name) this.index = Math.min(this.names.length - 1, this.index + 1)
      } catch (error) {
        // A failed replacement must never submit an earlier choice (such as Publish).
        const message = errorText(error)
        this.session.errors[name] = message
        this.pickerErrors.set(name, message)
      }
    })
    this.store.run(this.pickerWrites)
  }

  /** Pasted text goes into the text field that has focus. */
  paste(text: string): void {
    const name = this.current
    const ed = name ? this.editors.get(name) : undefined
    if (ed) ed.insert(text)
  }

  /** Handles a key; returns true when the form used it. Ctrl+S and Esc are left to the owner. */
  /** A field adorned with a filterAndColumnsSetup WIDGET: its value is a filter set up in the filter dialog. */
  setupWidgetOf(name: string): string | undefined {
    const f = this.session.fields[name] as { adornments?: Array<{ type?: string; values?: Record<string, unknown> }> } | undefined
    const w = f?.adornments?.find((a) => a.type === 'WIDGET')?.values?.widgetName
    if (typeof w !== 'string') return undefined
    const type = (this.store.meta?.widgets as Record<string, { type?: string }> | undefined)?.[w]?.type
    return type === 'filterAndColumnsSetup' ? w : undefined
  }

  /** Opens the filter dialog for the form's table (its tableName value) and writes the filter JSON into the field. */
  editSetupField(name: string): void {
    const table = String(this.session.values.tableName ?? (this.session.fields[name] as { defaultValue?: unknown }).defaultValue ?? '')
    if (!table) return this.store.flash('choose the table first: the filter is for its fields', 'error')
    let current: unknown
    try {
      current = typeof this.session.values[name] === 'string' && this.session.values[name] ? JSON.parse(String(this.session.values[name])) : this.session.values[name]
    } catch {
      current = undefined
    }
    const filter = (current && typeof current === 'object' ? current : { criteria: [], booleanOperator: 'AND' }) as { criteria: never[]; booleanOperator: 'AND'; orderBys?: Array<{ fieldName: string; isAscending?: boolean }> }
    this.store.run(this.store.client!.tableMeta(table), (meta) => void import('../overlays/filter').then(({ FilterOverlay }) => {
      const ob = filter.orderBys?.[0]
      this.store.open(new FilterOverlay(this.store, meta, filter as never, ob ? { field: ob.fieldName, asc: ob.isAscending !== false } : undefined, (f, sort) => {
        const value = JSON.stringify({ ...f, orderBys: sort ? [{ fieldName: sort.field, isAscending: sort.asc }] : [] })
        this.store.run(this.session.set(name, value), () => this.editors.get(name)?.set(value))
      }))
    }))
  }

  /** Keys the form takes before the global ones: F2 on a date field opens its calendar. */
  claimsKey(key: Key): boolean {
    const name = this.current
    return Boolean(name && opensPicker(key) && this.editors.get(name) instanceof DateEditor && !this.isReadOnly(name) && !this.session.state(name).disabledBecause)
  }

  onKey(key: Key): boolean {
    const name = this.current
    if (!name) return false
    const f = this.session.fields[name]!
    const readOnly = this.isReadOnly(name)
    if (key.name === 'tab') {
      this.move(key.shift ? -1 : 1)
      return true
    }
    switch (key.name) {
      case 'down': this.move(1); return true
      case 'up': this.move(-1); return true
      case 'pagedown': this.move(8); return true
      case 'pageup': this.move(-8); return true
      default: break
    }
    if (key.ctrl && key.name === 't' && this.options.bulkEdit && !readOnly) {
      if (this.enabled.has(name)) this.enabled.delete(name)
      else this.enabled.add(name)
      return true
    }
    if (readOnly) return key.name === 'return' ? (this.move(1), true) : false
    if (key.name === 'return' && this.setupWidgetOf(name)) {
      this.editSetupField(name)
      return true
    }
    if (isFileField(f)) {
      if (key.name === 'return' || key.name === 'space') {
        this.chooseFile(name)
        return true
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        this.files.delete(name)
        this.session.values[name] = null
        return true
      }
      return false
    }
    if (this.session.hasChoices(name)) {
      if (key.name === 'return' || key.name === 'space') {
        this.openPicker(name)
        return true
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        this.setChoice(name, null)
        return true
      }
      if (isPrintable(key)) {
        this.openPicker(name, charOf(key))
        return true
      }
      return false
    }
    if (f.type === 'BOOLEAN') {
      if (key.name === 'space' || key.name === 'return' || /^[yntf01]$/i.test(charOf(key))) {
        const ch = charOf(key).toLowerCase()
        const next = ch === 'y' || ch === 't' || ch === '1' ? true : ch === 'n' || ch === 'f' || ch === '0' ? false : !(this.session.values[name] === true)
        this.store.run(this.session.set(name, next).then(() => { if (this.options.bulkEdit) this.enabled.add(name) }))
        if (key.name === 'return') this.move(1)
        return true
      }
      return false
    }
    const ed = this.editors.get(name)
    if (!ed) return false
    if (key.ctrl && key.name === 'e' && (f.type === 'TEXT' || f.type === 'HTML')) {
      this.store.run(this.store.editExternal(ed.value), (text) => { ed.set(text.replace(/\r?\n$/, '')); void this.commit(name) })
      return true
    }
    if (ed instanceof DateEditor && handleDateFieldKey(this.store, ed, key, f.label, () => { delete this.session.errors[name]; void this.commit(name).then(() => this.store.bump()) })) return true
    if (key.name === 'return') {
      // scanner screens: Enter in an input submits the step (hand-held stations)
      if (this.options.submitOnEnter) {
        void this.commit(name).then(() => this.options.submitOnEnter!())
        return true
      }
      this.move(1)
      return true
    }
    if (ed.handle(key)) {
      delete this.session.errors[name]
      return true
    }
    return false
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    const g = glyphs()
    const names = this.names
    const labelWidth = Math.min(28, Math.max(8, ...names.map((n) => this.session.fields[n]!.label.length + 2)))
    const editorWidth = Math.max(10, Math.min(60, width - labelWidth - 6 - (this.options.bulkEdit ? 4 : 0) - Math.min(36, Math.floor(width / 3))))
    const msgWidth = Math.max(0, width - labelWidth - editorWidth - 6 - (this.options.bulkEdit ? 4 : 0))
    const rows = Math.max(1, height - (this.formError ? 1 : 0))
    if (this.index < this.top) this.top = this.index
    if (this.index >= this.top + rows) this.top = this.index - rows + 1
    // read-only rows before the first input and after the last are passed over by the cursor: they come into view with it
    const inputAt = names.map((n, i) => (this.isReadOnly(n) ? -1 : i)).filter((i) => i >= 0)
    if (inputAt.length && this.index === inputAt[0] && this.index < rows) this.top = 0
    else if (inputAt.length && this.index === inputAt[inputAt.length - 1] && names.length - this.index <= rows) this.top = Math.max(this.top, names.length - rows, 0)
    const lines = names.slice(this.top, this.top + rows).map((name, i) => {
      const f = this.session.fields[name]!
      const idx = this.top + i
      const sel = idx === this.index && focused
      const state = this.session.state(name)
      const error = this.session.errors[name]
      const readOnly = this.isReadOnly(name)
      const required = !readOnly && (f.isRequired || f.validation?.required) ? '*' : ' '
      const disabled = Boolean(state.disabledBecause) || readOnly
      const bulk = this.options.bulkEdit ? (this.enabled.has(name) ? g.check : g.uncheck) + ' ' : ''
      const ed = this.editors.get(name)
      const missing = isMissingValue(this.session.values[name])
      let editor: React.ReactNode
      if (ed instanceof DateEditor && !disabled) editor = <DateFieldLine editor={ed} width={editorWidth} focused={sel} />
      else if (ed && !disabled) editor = <EditorLine editor={ed} width={editorWidth} focused={sel} />
      else {
        let shown: string
        // a read-only field is its value, in the place an input would be; without one yet, that the server sets it
        if (readOnly && missing) shown = SET_BY_SERVER
        // as the record view shows it: a password never, a REVEAL value behind its mask
        else if (readOnly && (f.type === 'PASSWORD' || f.adornments?.some((a) => a.type === 'REVEAL'))) shown = MASK
        else if (isFileField(f)) shown = this.files.get(name) ? `${this.files.get(name)!.name} (${formatSize(this.files.get(name)!.bytes.length)})` : missing ? '(choose a file…)' : readOnly ? '(stored file)' : '(stored file; Enter replaces)'
        else if (f.type === 'BOOLEAN') shown = this.session.values[name] === true ? `${g.check} yes` : this.session.values[name] === false ? `${g.uncheck} no` : `${g.uncheck} (not set)`
        else if (this.session.hasChoices(name)) shown = missing ? (state.disabledBecause ? '' : '(choose…)') : `${this.session.displayValues[name] ?? textOf(this.session.values[name])}`
        else shown = ed ? ed.value : textOf(this.session.values[name])
        const pickGlyph = (this.session.hasChoices(name) || isFileField(f)) && !disabled ? ' ▾' : ''
        editor = <text flexShrink={0} wrapMode="none" fg={disabled ? t.dim : sel ? t.selFg : t.inputFg} bg={disabled ? undefined : sel ? t.selBg : t.inputBg}>{pad(trunc(shown, editorWidth - pickGlyph.length) + pickGlyph, editorWidth)}</text>
      }
      const fieldHelp = idx === this.index ? helpEntryText(selectHelpContent(f.helpContents, ['INSERT_SCREEN', 'EDIT_SCREEN', 'WRITE_SCREENS', 'ALL_SCREENS'])) : ''
      const msg = error ? `! ${error}` : readOnly ? (missing ? '' : 'not editable') : state.disabledBecause ? state.disabledBecause : fieldHelp ? fieldHelp : idx === this.index ? (isFileField(f) ? 'Enter chooses a file · Backspace clears' : this.session.hasChoices(name) ? 'Enter or type to choose · Backspace clears' : ed instanceof DateEditor ? dateFieldHelp(ed) : hintFor(f)) : ''
      return (
        <Zone key={name} cursor={sel && readerMode()} {...pickRow(() => { if (!readOnly && idx !== this.index) this.move(idx - this.index) }, !readOnly && (this.session.hasChoices(name) || isFileField(f) || f.type === 'BOOLEAN') ? () => this.onKey({ name: 'space', sequence: ' ' }) : undefined)}>
        <box flexDirection="row" height={1}>
          <text flexShrink={0} wrapMode="none" fg={sel ? t.acc2 : disabled ? t.dim : t.fg}>{`${sel ? g.pointer : ' '}${bulk}${pad(f.label, labelWidth - 1)}${required} `}</text>
          {editor}
          <text flexShrink={0} wrapMode="none" fg={error ? t.err : t.dim}>{pad(msgWidth > 2 ? ' ' + trunc(msg, msgWidth - 1) : '', msgWidth + 1)}</text>
        </box>
        </Zone>
      )
    })
    return (
      <>
        {lines}
        {Array.from({ length: Math.max(0, rows - lines.length) }, (_, i) => <text flexShrink={0} wrapMode="none" key={`e${i}`}>{pad('', width)}</text>)}
        {this.formError ? <text flexShrink={0} wrapMode="none" fg={t.err}>{pad(` ${this.formError}`, width)}</text> : null}
      </>
    )
  }
}

export interface FormOptions {
  mode: 'create' | 'edit' | 'copy'
  primaryKey?: string
  initial?: FieldValues
  /** The result the record came from (edit from a grid): saving returns there. */
  cursor?: ResultCursor
  /** The grid's table variant: the record is read with it (v1 writes ignore it, server finding #19). */
  tableVariant?: string
}

/** Create, edit or copy a table record. Ctrl+S saves; Esc cancels and asks when there are unsaved changes. */
export class FormScreen implements Screen {
  readonly kind = 'form'
  readonly id: string
  meta?: TableMetaData
  editor?: FormEditor
  error?: string
  originals: FieldValues = {}
  /** The display values the record had when it was loaded (for the conflict check's wording). */
  originalDisplay: Record<string, string> = {}
  /** Live updates: someone else changed or deleted the record being edited. The form is never reloaded under the user. */
  liveNotice?: string
  private liveOff?: () => void

  constructor(private store: AppStore, readonly tableName: string, readonly options: FormOptions) {
    this.id = `form:${tableName}:${options.mode}:${Date.now()}`
    if (options.mode === 'edit' && options.primaryKey !== undefined) {
      const pk = String(options.primaryKey)
      this.liveOff = store.live?.listen([recordChannel(tableName, pk)], (event, data) => this.onLive(event, data, pk))
    }
    store.run(this.init())
  }

  /** Tells that the record changed (the save then checks for a conflict) or was deleted; nothing else moves. */
  onLive(event: string, data: LiveData, pk: string): void {
    if (!aboutRecord(data, this.tableName, pk)) return
    if (event === 'record.deleted') this.liveNotice = 'Deleted by someone else · saving will fail'
    else if (event === 'record.changed' && !this.store.isOwnChange(this.tableName, pk, data.changedBy)) this.liveNotice = `Changed by ${data.changedBy || 'someone'} just now · a conflict check runs when you save`
    else return
    this.store.bump()
  }

  dispose(): void {
    this.liveOff?.()
    this.liveOff = undefined
  }

  async init(): Promise<void> {
    const client = this.store.client!
    try {
      const meta = await client.tableMeta(this.tableName)
      this.meta = meta
      let initial: FieldValues = { ...(this.options.initial ?? {}) }
      const display: Record<string, string> = {}
      if (this.options.mode !== 'create' && this.options.primaryKey !== undefined) {
        const rec = await client.record(this.tableName, this.options.primaryKey, false, this.options.tableVariant)
        initial = this.options.mode === 'copy' ? copyRecordValues(meta, rec) as FieldValues : { ...rec.values }
        Object.assign(display, rec.displayValues ?? {})
      }
      // DATE_TIME values are edited in the local zone and sent back as UTC
      this.originals = { ...initial }
      this.originalDisplay = { ...display }
      for (const f of Object.values(meta.fields)) if (f.type === 'DATE_TIME' && isInstant(initial[f.name])) initial[f.name] = utcToLocalInput(String(initial[f.name]), defaultTimeZone())
      const fields = Object.values(meta.fields) as FieldMeta[]
      const session = new FormSession({ baseUrl: client.server, fetch: client.fetch, scope: { table: this.tableName }, fields, initialValues: initial, tableMeta: meta as never, exclude: this.options.mode === 'edit' || !generatedKey(meta.fields[meta.primaryKeyField]) ? [] : [meta.primaryKeyField], creating: this.options.mode !== 'edit' })
      for (const [k, v] of Object.entries(display)) if (session.hasChoices(k) && !isMissingValue(initial[k])) session.displayValues[k] = v
      // labels for prefilled possible values (create child: the parent's id)
      for (const [k, v] of Object.entries(this.options.initial ?? {})) {
        if (session.hasChoices(k) && !isMissingValue(v) && !session.displayValues[k]) {
          try {
            session.displayValues[k] = (await session.resolveChoice(k, String(v))).label
          } catch {
            // keep the id
          }
        }
      }
      await session.load()
      // every field the table shows, in section order: the ones that are not editable are read-only rows among the inputs
      // (on a new record, one that was given a value, by a preset or as the link to its parent, is an input: the session's rule)
      const shown = new Set(session.order.filter((n) => !session.fields[n]?.isHidden))
      const order: string[] = []
      for (const s of orderedSections(meta)) for (const n of s.fieldNames ?? []) if (shown.has(n) && !order.includes(n)) order.push(n)
      for (const n of session.order) if (shown.has(n) && !order.includes(n)) order.push(n)
      this.editor = new FormEditor(this.store, session, order)
    } catch (e) {
      this.error = errorText(e)
    }
  }

  title(): string {
    const verb = this.options.mode === 'create' ? 'New' : this.options.mode === 'edit' ? 'Edit' : 'Copy'
    return `${verb} ${this.meta?.label ?? this.tableName}${this.options.mode === 'edit' ? ` ${this.options.primaryKey}` : ''}`
  }

  helpTopic() {
    return { kind: 'table' as const, name: this.tableName }
  }

  presenceScope(): string | undefined {
    return this.options.mode === 'edit' ? `record:${this.tableName}:${this.options.primaryKey}` : undefined
  }

  capturesText(): boolean {
    return true
  }

  claimsKey(key: Key): boolean {
    return this.editor?.claimsKey(key) ?? false
  }

  paste(text: string): void {
    this.editor?.paste(text)
  }

  dirty(): boolean {
    return this.editor?.dirty() ?? false
  }

  fkeys(): FKeyLabels {
    return { 3: null, 4: null, 6: null, 7: null, 8: null, 5: null }
  }

  cancel(): void {
    if (this.dirty()) this.store.confirm('Discard your changes?', () => this.store.back())
    else this.store.back()
  }

  save(): void {
    const editor = this.editor
    const meta = this.meta
    if (!editor || !meta || editor.saving) return
    editor.saving = true
    editor.formError = undefined
    const client = this.store.client!
    const work = async () => {
      const problems = await editor.check()
      if (Object.keys(problems).length) {
        editor.formError = `${Object.keys(problems).length} field${Object.keys(problems).length === 1 ? '' : 's'} need attention`
        editor.index = Math.max(0, editor.names.findIndex((n) => problems[n]))
        return
      }
      try {
        // only fields that take input are sent: a read-only row never is, whatever its value became
        const files = editor.sendableFiles
        if (this.options.mode === 'edit') {
          const changed = editor.inputs.filter((n) => files.has(n) || textOf(editor.session.values[n]) !== textOf(editor.initial[n]))
          if (!changed.length) {
            this.store.flash('nothing changed')
            this.store.back()
            return
          }
          const values = dateTimesToUtc(Object.values(editor.session.fields), Object.fromEntries(changed.map((n) => [n, editor.session.values[n] ?? null])), { originals: this.originals })
          // the conflict check re-reads the record just before saving (edit-guard.ts); it also writes the history event and the undo entry
          const outcome = await guardedSave(this.store, {
            table: this.tableName, primaryKey: String(this.options.primaryKey), start: this.originals, startDisplay: this.originalDisplay, changes: values, tableVariant: this.options.tableVariant,
            write: files.size ? async (v) => ((await client.data<Record<string, unknown>>('updateRecord', { path: { tableName: this.tableName, primaryKey: String(this.options.primaryKey) }, form: multipartRecord(v, files) })).record ?? {}) as never : undefined,
          })
          if (outcome.status === 'cancelled') return
          if (outcome.status === 'reload') {
            // the person chose the server's version: the form starts over from it
            this.editor = undefined
            this.store.run(this.init())
            this.store.flash('reloaded the record from the server')
            return
          }
          if (outcome.status === 'gone') return this.store.back()
          this.store.flash(`saved ${meta.label} ${this.options.primaryKey}`)
          this.store.back()
        } else {
          const values = dateTimesToUtc(Object.values(editor.session.fields), editor.session.submission())
          const record = files.size
            ? ((await client.data<Record<string, unknown>>('insertRecord', { path: { tableName: this.tableName }, form: multipartRecord(values, files) })).record ?? {}) as { values?: Record<string, unknown> }
            : await client.insert(this.tableName, values)
          const pk = record.values?.[meta.primaryKeyField]
          history.record(this.store, changeEvent(this.store, 'Created', this.tableName, pk === undefined || pk === null ? undefined : String(pk)))
          this.store.flash(`created ${meta.label} ${String(pk ?? '')}`)
          if (pk === undefined || pk === null || pk === '') this.store.back()
          else replaceWithRecord(this.store, this.tableName, String(pk))
        }
      } catch (e) {
        editor.absorbServerError(e)
      }
    }
    work().catch((e) => editor.absorbServerError(e)).finally(() => {
      editor.saving = false
      this.store.bump()
    })
  }

  onKey(key: Key): boolean {
    if (key.ctrl && key.name === 's') {
      this.save()
      return true
    }
    if (key.name === 'escape') {
      this.cancel()
      return true
    }
    if (key.name === 'f5') return true
    return this.editor?.onKey(key) ?? true
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    const footer = this.editor?.saving ? ' saving…' : ' Ctrl+S save · Esc cancel · Tab ↓ next · ↑ previous · Enter or typing opens a picker · * required'
    return (
      <Panel title={this.title()} width={width} height={height} focused={focused}>
        {this.liveNotice ? <text flexShrink={0} wrapMode="none" fg={t.warn}>{pad(` ${this.liveNotice}`, width - 2)}</text> : null}
        {this.error ? <text flexShrink={0} wrapMode="none" fg={t.err}>{pad(` ${this.error}`, width - 2)}</text> : this.editor ? this.editor.render(width - 2, height - 3 - (this.liveNotice ? 1 : 0), focused) :<text flexShrink={0} wrapMode="none" fg={t.dim}>{pad(' loading…', width - 2)}</text>}
        {this.error || !this.editor ? Array.from({ length: Math.max(0, height - 4) }, (_, i) => <text flexShrink={0} wrapMode="none" key={i}>{''}</text>) : null}
        <text flexShrink={0} wrapMode="none" fg={t.dim}>{hintLine(footer, width - 2)}</text>
      </Panel>
    )
  }
}
