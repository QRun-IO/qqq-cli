/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { FormSession, dateTimesToUtc, defaultTimeZone, isInstant, isMissingValue, notEditableMessage, utcToLocalInput, variantParam, type FieldMeta, type FieldValues, type QueryRecord } from '@qrun-io/qqq-core'
import type { FieldMetaData, TableMetaData } from '../client'
import { dateProblem } from '../controls/date-editor'
import { guardedSave, saveErrorText } from '../edit-guard'
import type { Key } from '../keys'
import { permits } from '../nav'
import { EditorLine } from '../overlays/basic'
import { PickerOverlay } from '../overlays/picker'
import type { AppStore } from '../store'
import { glyphs, theme } from '../theme'
import { pad, trunc } from '../util/text'
import { FormEditor, isFileField } from './form'
import type { TableScreen } from './table'

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/**
 * Why a grid cell cannot be edited in place, or undefined when it can: the table's edit permission,
 * a column from a joined table, the primary key, a field the server sets (not editable), a file.
 */
export function cellRefusal(meta: TableMetaData | undefined, field: FieldMetaData | undefined): string | undefined {
  if (!meta || !field) return 'no column under the cursor'
  if (!permits(meta as never, 'edit')) return 'you may not edit records of this table'
  if (!meta.fields[field.name] || field.name.includes('.')) return `${field.label} comes from a joined table: edit it on that table's own record`
  if (field.name === meta.primaryKeyField) return `${field.label} is the primary key: it cannot be edited`
  if (field.isEditable === false) return notEditableMessage(field)
  if (isFileField(field as FieldMeta)) return `${field.label} holds a file: change it on the form (F4)`
  return undefined
}

/** Where editing goes after a save: stay on the cell (Enter), or on to the next cell right or left (Tab), or the row above or below. */
export type EditThen = 'stay' | 'right' | 'left' | 'up' | 'down'

/**
 * One cell of the grid being edited in place. It is the form's machinery for one field of the row
 * (a FormSession over the row, a FormEditor for the field's editor: text, number and date editors,
 * the boolean toggle, the possible-value picker, validation), drawn in the cell. Saving goes through
 * the shared conflict-checked save (edit-guard.ts); a refusal by the server keeps the editor open.
 */
export class CellEdit {
  readonly session: FormSession
  readonly fe: FormEditor
  readonly column: string
  /** The row as it was when editing started: the conflict check's starting values. */
  private readonly start: FieldValues
  private readonly startDisplay: Record<string, unknown>
  error?: string
  saving = false

  constructor(private store: AppStore, private grid: TableScreen, readonly rowKey: string, record: QueryRecord, readonly field: FieldMetaData) {
    const meta = grid.meta!
    const client = store.client!
    this.column = field.name
    this.start = { ...record.values }
    this.startDisplay = { ...(record.displayValues ?? {}) }
    const initial: FieldValues = { ...record.values }
    // DATE_TIME values are edited in the local zone and sent back as UTC, as the form does
    for (const f of Object.values(meta.fields)) if (f.type === 'DATE_TIME' && isInstant(initial[f.name])) initial[f.name] = utcToLocalInput(String(initial[f.name]), defaultTimeZone())
    this.session = new FormSession({ baseUrl: client.server, fetch: client.fetch, scope: { table: grid.tableName }, fields: Object.values(meta.fields) as FieldMeta[], initialValues: initial, tableMeta: meta as never, exclude: [], creating: false })
    for (const [k, v] of Object.entries(record.displayValues ?? {})) if (this.session.hasChoices(k) && !isMissingValue(initial[k])) this.session.displayValues[k] = String(v)
    this.fe = new FormEditor(store, this.session, this.session.order.filter((n) => !this.session.fields[n]?.isHidden))
    this.fe.index = Math.max(0, this.fe.names.indexOf(this.column))
  }

  private get choices(): boolean {
    return this.session.hasChoices(this.column)
  }

  /** Starts: a possible-value field opens its picker at once. */
  begin(): void {
    if (this.choices) this.openPicker()
  }

  claimsKey(key: Key): boolean {
    return this.fe.claimsKey(key)
  }

  paste(text: string): void {
    this.fe.paste(text)
  }

  /** The fields that now differ from the row. */
  private changed(): string[] {
    return this.fe.inputs.filter((n) => textOf(this.session.values[n]) !== textOf(this.fe.initial[n]))
  }

  private openPicker(initial = ''): void {
    const name = this.column
    if (this.session.state(name).disabledBecause) return this.store.flash(`${this.field.label}: ${this.session.state(name).disabledBecause}`, 'error')
    this.store.open(new PickerOverlay(this.store, this.session, name, (option) => {
      this.store.run(this.session.set(name, option === null ? null : String(option.id)).then((r) => {
        if (option) this.session.displayValues[name] = option.label
        for (const n of r.cleared) this.fe.editors.get(n)?.set('')
        delete this.session.errors[name]
      }), () => void this.save('stay'))
    }, initial))
  }

  /** Keys while editing; every key belongs to the editor. */
  onKey(key: Key): boolean {
    if (this.saving) return true
    switch (key.name) {
      case 'escape': this.grid.edit = undefined; return true
      case 'return':
        if (this.choices && !this.changed().length) this.openPicker()
        else void this.save('stay')
        return true
      case 'tab': void this.save(key.shift ? 'left' : 'right'); return true
      case 'up': void this.save('up'); return true
      case 'down': void this.save('down'); return true
      case 'pageup': case 'pagedown': return true
      default: break
    }
    this.error = undefined
    this.fe.onKey(key)
    return true
  }

  private fail(message: string): void {
    this.error = message
    this.store.flash(message, 'error')
    this.store.bump()
  }

  /** Saves what changed in the row (nothing changed: no request), then goes on as asked. */
  async save(then: EditThen): Promise<void> {
    if (this.saving) return
    const name = this.column
    const problem = dateProblem(this.fe.editors.get(name))
    if (problem) return this.fail(problem)
    await this.fe.commit(name)
    const problems = this.session.validate([name])
    if (problems[name]) return this.fail(`${this.field.label}: ${problems[name]}`)
    const changed = this.changed()
    if (!changed.length) return this.next(then)
    this.saving = true
    this.error = undefined
    this.store.bump()
    try {
      const values = dateTimesToUtc(Object.values(this.session.fields), Object.fromEntries(changed.map((n) => [n, this.session.values[n] ?? null])), { originals: this.start })
      const display = Object.fromEntries(changed.filter((n) => this.session.displayValues[n] !== undefined).map((n) => [n, this.session.displayValues[n]!]))
      const outcome = await guardedSave(this.store, { table: this.grid.tableName, primaryKey: this.rowKey, start: this.start, startDisplay: this.startDisplay, changes: values, changesDisplay: display, tableVariant: variantParam(this.grid.variant) })
      if (outcome.status === 'saved') {
        this.grid.applySaved(this.rowKey, outcome.record, values, display)
        this.store.flash(`saved ${this.grid.title()} ${this.rowKey}: ${changed.map((n) => this.session.fields[n]?.label ?? n).join(', ')}`)
        this.saving = false
        this.next(then)
      } else if (outcome.status === 'reload') {
        this.grid.applySaved(this.rowKey, outcome.record, {}, {})
        this.store.flash('reloaded the row from the server: your change was discarded')
        this.grid.edit = undefined
      } else if (outcome.status === 'gone') {
        this.grid.edit = undefined
        this.grid.refresh()
      }
      // cancelled: the editor stays open
    } catch (e) {
      this.fe.absorbServerError(e)
      this.fail(saveErrorText(e))
    } finally {
      this.saving = false
      this.store.bump()
    }
  }

  /** After a save (or when nothing changed): close, or carry on with the next cell. */
  private next(then: EditThen): void {
    const g = this.grid
    g.edit = undefined
    if (then === 'stay') return
    if (then === 'left' || then === 'right') {
      const fields = g.fields()
      const step = then === 'right' ? 1 : -1
      for (let i = g.colCursor + step; i >= 0 && i < fields.length; i += step) {
        if (cellRefusal(g.meta, fields[i]) === undefined) {
          g.colCursor = i
          g.startEdit(true)
          return
        }
      }
      return this.store.flash('no editable cell further ' + then)
    }
    const c = g.cursor
    if (!c) return
    const before = c.index
    g.moveTo(before + (then === 'down' ? 1 : -1))
    if (c.index !== before) g.startEdit(true)
  }

  /** The status text under the grid while editing. */
  statusText(): string {
    if (this.error) return `! ${this.error}`
    const what = this.field.type === 'BOOLEAN' ? 'Space toggles' : this.choices ? 'type or Enter to choose' : this.field.type === 'DATE' || this.field.type === 'DATE_TIME' ? 'F2 calendar' : ''
    return `editing ${this.field.label}${what ? ` (${what})` : ''} · Enter saves · Tab next cell · ↑↓ save and move · Esc cancels${this.saving ? ' · saving…' : ''}`
  }

  /** The cell as drawn while editing: the editor for text, the value for a toggle or a choice. */
  cell(width: number): React.ReactNode {
    const t = theme()
    const g = glyphs()
    const name = this.column
    const ed = this.fe.editors.get(name)
    if (ed && !this.session.state(name).disabledBecause) return <EditorLine editor={ed} width={width} focused />
    const value = this.session.values[name]
    const shown = this.field.type === 'BOOLEAN' ? (value === true ? `${g.check} yes` : value === false ? `${g.uncheck} no` : `${g.uncheck} (not set)`)
      : this.choices ? (isMissingValue(value) ? '(choose…)' : `${this.session.displayValues[name] ?? textOf(value)} ▾`) : textOf(value)
    return <text flexShrink={0} wrapMode="none" fg={t.inputFg} bg={t.inputBg}>{pad(trunc(shown, width), width)}</text>
  }
}
