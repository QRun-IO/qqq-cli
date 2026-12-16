/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { components } from '@qrun-io/qqq-ui-api-client'

export type StudioResponse = components['schemas']['StudioResponseV1']
export type StudioRequest = components['schemas']['StudioRequestV1']
export type StudioDesign = components['schemas']['StudioDefinitionV1']

/** Keep terminal controls out of labels, formulas, and user-provided subjects. */
export function studioText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
}

/** A plain-text ERD with the server's cardinalities and release details, shared by both terminals. */
export function studioLines(result: StudioResponse): string[] {
  const lines: string[] = []
  for (const draft of result.drafts ?? (result.draft ? [result.draft] : [])) {
    const d = draft.definition
    lines.push(d?.name + ' · ' + d?.label + ' · draft ' + draft.revision + (draft.archived ? ' · archived' : ' · live ' + (draft.active || '—')))
  }
  for (const r of result.diagram?.relations ?? []) {
    lines.push((r.host ? 'host ' : '') + r.parent + ' ── ' + r.cardinality + ' ── ' + r.child + '.' + r.field + (r.required ? ' (required)' : ' (optional)'))
  }
  for (const entity of result.diagram?.entities ?? []) lines.push(entity.label + ' (' + entity.name + ')', ...(entity.columns ?? []).map(c => '  ' + c))
  const design = result.draft?.definition ?? result.definition
  if (design?.parent) lines.push('Navigation · ' + design.parent)
  for (const t of design?.tables ?? []) {
    if (!result.diagram) lines.push(t.label + ' (' + t.name + ')')
    for (const field of t.fields ?? []) {
      const attributes = [field.required && 'required', field.search && 'quick search', field.length && 'length ' + field.length,
        field.scope && 'scope ' + field.scope, field.access && 'access ' + field.access, field.reference && 'link ' + field.reference]
      if (!result.diagram || field.search || field.scope || field.access || field.length) {
        lines.push('  ' + [t.name + '.' + field.name, field.label, field.type, ...attributes].filter(Boolean).join(' · '))
      }
    }
    if (t.apiFields?.length) lines.push('Read API · ' + t.name + ' · ' + t.apiFields.join(', '))
    for (const i of t.indexes ?? []) lines.push((i.unique ? 'Unique' : 'Index') + ' · ' + t.name + ' · ' + i.fields?.join(', '))
  }
  for (const p of design?.processes ?? []) {
    lines.push(p.label + ' · ' + p.mode + ' ' + p.table)
    const fields = design?.tables?.find(t => t.name === p.table)?.fields
    const label = (name?: string) => fields?.find(f => f.name === name)?.label || name
    for (const step of p.steps ?? []) {
      if ((step.op === 'ADD' || step.op === 'MULTIPLY') && step.value?.startsWith('@')) {
        const source = label(step.value.slice(1))
        lines.push(step.op === 'ADD'
          ? '  Add column ' + source + ' to ' + label(step.field)
          : '  Multiply ' + label(step.field) + ' by column ' + source)
      } else lines.push('  ' + step.op + ' ' + step.field + ' ' + (step.value ?? ''))
    }
  }
  for (const g of design?.grants ?? []) lines.push(g.kind + ' ' + g.subject + ' · ' + g.target + ' · ' + g.rights?.join(', '))
  if (result.plan) {
    const plan = result.plan
    lines.push((plan.shared ? 'Shared' : 'Private') + ' revision ' + plan.revision, ...plan.changes ?? [])
    for (const issue of plan.blockers ?? []) lines.push('Resolve before publishing · ' + issue)
    if (plan.digest && !plan.blockers?.length) lines.push('Digest ' + plan.digest)
  }
  for (const e of result.history ?? []) lines.push(e.created + ' · ' + e.actor + (e.archived ? ' archived ' : ' published ') + e.revision)
  if (result.release) lines.push(result.release.app + (result.release.archived ? ' archived' : ' published') + ' · revision ' + result.release.revision)
  return lines.map(studioText)
}

type StudioTable = components['schemas']['StudioTableV1']
export type StudioType = NonNullable<components['schemas']['StudioFieldV1']['type']>
export const studioTypes: Record<StudioType, string> = {
  STRING: 'Short text', TEXT: 'Long text', INTEGER: 'Whole number', LONG: 'Large whole number',
  DECIMAL: 'Decimal', BOOLEAN: 'Yes or no', DATE: 'Date', TIME: 'Time', DATE_TIME: 'Date and time',
}
export interface StudioColumn {
  label: string
  type: StudioType
  required?: boolean
  search?: boolean
  index?: 'index' | 'unique'
}
export type StudioEdit =
  | { kind: 'new'; label: string; app: string }
  | { kind: 'column'; design: StudioDesign; target: string }
  | { kind: 'child'; design: StudioDesign; target: string; label: string; action?: string }

function studioKey(label: string, fallback: string, taken: Set<string | undefined>): string {
  const stem = label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 24) || fallback
  let name = stem
  for (let i = 2; taken.has(name); i++) name = stem.slice(0, 24 - String(i).length) + i
  taken.add(name)
  return name
}

/** Construct an additive edit without mutating the fetched revision or changing any of its grants. */
export function studioEdit(edit: StudioEdit, columns: StudioColumn[]): StudioDesign {
  if (!columns.length) throw new Error('Add at least one column.')
  const design: StudioDesign = edit.kind === 'new'
    ? { name: edit.app, label: edit.label.trim(), tables: [], processes: [], grants: [] }
    : edit.design
  const tables = design.tables ?? []
  const processes = design.processes ?? []
  const target = edit.kind === 'new' ? undefined : tables.find(t => t.name === edit.target)
  if (edit.kind !== 'new' && !target?.name) throw new Error('Choose a table key from the current design.')
  const label = edit.kind === 'column' ? target!.label! : edit.label.trim()
  if (!label || (edit.kind !== 'column' && tables.some(t => t.label?.toLowerCase() === label.toLowerCase()))) {
    throw new Error('Choose a new table name.')
  }
  const used = new Set([...tables, ...processes].map(x => x.name))
  const table: StudioTable = edit.kind === 'column' ? { ...target } : { name: studioKey(label, 'records', used), label }
  const fields = [...table.fields ?? []]
  const indexes = [...table.indexes ?? []]
  if (edit.kind === 'child') {
    fields.push({ name: 'parentid', label: target!.label, type: 'INTEGER', reference: 'local:' + target!.name, required: true })
    indexes.push({ fields: ['parentid'], unique: false })
  }
  const names = new Set(['id', 'version', 'created', 'modified', 'owner', 'table', 'class', ...fields.map(f => f.name)])
  const added = columns.map(column => {
    const label = column.label.trim()
    if (!label || fields.some(f => f.label?.toLowerCase() === label.toLowerCase())) throw new Error('Choose a distinct name for each column.')
    const name = studioKey(label, 'column', names)
    fields.push({ name, label, type: column.type, required: !!column.required, search: !!column.search })
    if (column.index) indexes.push({ fields: [name], unique: column.index === 'unique' })
    return name
  })
  const changed = { ...table, fields, indexes }
  const result = { ...design, tables: edit.kind === 'column' ? tables.map(t => t === target ? changed : t) : [...tables, changed] }
  if (edit.kind === 'child' && edit.action?.trim()) {
    const action = edit.action.trim()
    if (processes.some(p => p.label?.toLowerCase() === action.toLowerCase())) throw new Error('Choose a new action name.')
    result.processes = [...processes, {
      name: studioKey(action, 'action', used), label: action, table: table.name, mode: 'INSERT',
      steps: [{ op: 'LINK', field: 'parentid' }, ...added.map(field => ({ op: 'INPUT' as const, field }))],
    }]
  }
  return result
}
