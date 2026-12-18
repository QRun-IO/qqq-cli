/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Editable process row builders. Each cell is a regular form field, scoped to its own row. */
import { getDependencies, isMissingValue, type FieldMeta, type FieldValues } from '../forms/fields.js'
import { FormInputError, type FormSession } from '../forms/form-session.js'
import { dateTimesToUtc } from '../forms/datetime.js'
import type { ScreenBlock } from './screen.js'

const object = (value: unknown): value is FieldValues => !!value && typeof value === 'object' && !Array.isArray(value)
const rowKey = '_qRowIndex'

export function rowBuilderConfig(widgets: unknown, name: string) {
  const widget = object(widgets) && Object.hasOwn(widgets, name) ? widgets[name] : undefined
  if (!object(widget) || widget.type !== 'rowBuilder' || !object(widget.defaultValues)) return
  const config = widget.defaultValues
  if (String(config.isEditable) !== 'true' || String(config.useModalEditor) === 'true' || String(config.isForRecordViewAndEditScreen) === 'true') return
  if (widget.hasPermission === false) throw new FormInputError('No access to the row builder.')
  const columns = config.frontendFields ?? config.fields
  const fields = Array.isArray(columns) ? columns.filter((f): f is FieldMeta =>
    object(f) && typeof f.name === 'string' && !!f.name && !f.isHidden && typeof f.type === 'string') : []
  const keys = new Set(fields.map(f => f.name))
  const output = config.outputFieldName ?? 'records'
  if (typeof output !== 'string' || !output || output in Object.prototype || !fields.length || keys.size !== fields.length ||
      fields.some(f => f.name === rowKey || f.name in Object.prototype || f.type === 'BLOB' || f.type === 'PASSWORD' || f.isSensitive === true || f.adornments?.some(a => a.type === 'FILE_UPLOAD'))) {
    throw new FormInputError('This row builder has missing, duplicate or unsupported fields.')
  }
  return { name, label: String(widget.label || name), output, fields }
}

type Config = NonNullable<ReturnType<typeof rowBuilderConfig>>
type Row = { id: number; names: string[] }

export class ProcessRows {
  readonly rows: Row[] = []
  private next = 0
  private readonly initial: FieldValues[]
  private readonly defaults: FieldValues
  private readonly fieldsByKey: Map<string, number>

  constructor(readonly config: Config, data: unknown) {
    if (!object(data) || data.hasPermission === false || data.records != null && !Array.isArray(data.records)) {
      throw new FormInputError('Cannot load ' + config.label)
    }
    this.initial = (data.records ?? []).map((record: unknown) => {
      if (!object(record) || record.values != null && !object(record.values)) throw new FormInputError('Invalid row in ' + config.label)
      return record.values ?? {}
    })
    this.fieldsByKey = new Map(config.fields.map((f, i) => [f.name, i]))
    this.defaults = object(data.defaultValuesForNewRecords) ? data.defaultValuesForNewRecords : {}
  }

  /** Install the server's original records, or resolve the values supplied by the caller. */
  async attach(session: FormSession, input?: unknown): Promise<void> {
    if (this.config.output in session.fields) throw new FormInputError('Duplicate output ' + this.config.output)
    if (input === undefined) {
      this.initial.forEach((values, index) => this.add(session, values, values[rowKey] ?? index))
      return
    }
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { throw new FormInputError(this.config.output + ' requires a JSON array of rows.') }
    }
    if (!Array.isArray(input)) throw new FormInputError(this.config.output + ' requires an array of rows.')
    for (const [position, values] of input.entries()) {
      if (!object(values) || Object.keys(values).some(key => key !== rowKey && !this.config.fields.some(f => f.name === key && f.isEditable !== false))) {
        throw new FormInputError('Invalid fields in ' + this.config.label + ' row ' + (position + 1))
      }
      const row = this.add(session, this.defaults, values[rowKey] ?? position)
      for (const name of session.promptOrder(row.names)) {
        const field = this.config.fields[row.names.indexOf(name)]!
        if (!Object.hasOwn(values, field.name)) continue
        const value = values[field.name]
        if (value != null && typeof value === 'object') throw new FormInputError(field.label + ' requires one value.')
        await session.set(name, session.hasChoices(name) && value != null ? String(value) : value)
      }
    }
  }

  add(session: FormSession, values = this.defaults, id: unknown = this.next): Row {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || this.rows.some(r => r.id === id)) {
      throw new FormInputError('Invalid or repeated row number in ' + this.config.label)
    }
    this.next = Math.max(this.next, id + 1)
    const { fields, name: widget } = this.config
    const names = fields.map((_, i) => '__row_' + widget + '_' + id + '_' + i)
    const key = (name: string) => names[this.fieldsByKey.get(name) ?? -1] ?? name
    for (const [i, f] of fields.entries()) {
      const name = names[i]!
      if (name in session.fields || name in session.values) throw new FormInputError('Duplicate field in ' + this.config.label)
      const dependencies = new Map(getDependencies(f).map(d => [d, key(d)]))
      session.fields[name] = { ...f, name, label: (this.rows.length + 1) + ' · ' + f.label, possibleValueSourceDependsOn: [...dependencies.values()] }
      session.order.push(name)
      if (f.possibleValueSourceName) session.widgetChoices.set(name, { source: f.possibleValueSourceName, dependencies })
      const value = Object.hasOwn(values, f.name) ? values[f.name] : f.defaultValue ?? null
      session.values[name] = f.type === 'BOOLEAN' && (value === 'true' || value === 'false') ? value === 'true' : value
      session.widgetCells.add(name)
    }
    const row = { id, names }
    this.rows.push(row)
    return row
  }

  remove(session: FormSession, row: Row): void {
    const index = this.rows.indexOf(row)
    if (index < 0) return
    this.rows.splice(index, 1)
    session.order = session.order.filter(name => !row.names.includes(name))
    for (const name of row.names) {
      delete session.fields[name]
      delete session.values[name]
      delete session.displayValues[name]
      delete session.errors[name]
      session.widgetChoices.delete(name)
      session.widgetCells.delete(name)
    }
    this.rows.forEach((r, n) => r.names.forEach((name, i) => {
      session.fields[name]!.label = (n + 1) + ' · ' + this.config.fields[i]!.label
    }))
  }

  /** Only the serialized output goes on the wire. Preserve row IDs across removals. */
  write(session: FormSession, out: FieldValues): void {
    const records = this.rows.map(row => {
      const values = Object.fromEntries(row.names.map((name, i) => {
        const f = this.config.fields[i]!
        const raw = session.values[name]
        const value = isMissingValue(raw) ? null : f.type === 'BOOLEAN' ? /^(true|yes|1)$/i.test(String(raw)) : raw
        return [f.name, value]
      }))
      return { ...dateTimesToUtc(this.config.fields, values), [rowKey]: row.id }
    })
    for (const row of this.rows) for (const name of row.names) delete out[name]
    out[this.config.output] = JSON.stringify(records)
  }
}

export function processRows(screen: ScreenBlock[]): ProcessRows[] {
  const editors = screen.flatMap(block => block.kind === 'widget' && block.editor ? [block.editor] : [])
  if (new Set(editors.map(e => e.config.output)).size !== editors.length) throw new FormInputError('Duplicate row builder output.')
  return editors
}
