/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { exportFileName, FormSession, notEditableMessage, dynamicFormFields, dynamicFormMissing, dynamicFormSubmission, dynamicFormValues, type DynamicFormPayload, ResultCursor, associationGroups, childFilter, childWidgetColumns, exposedJoins, formatSize, helpEntryText, selectHelpContent, planJoins, readViewSettings, withJoinFields, readChildRows, relatedRecordTarget, saveDownload, widgetAssociation, valueText, widgetToBlocks, writeViewSettings, type AssociationGroup, type FieldMeta, type TagEntry, type QueryRecord, type RenderBlock, type TableMetaLike, type WidgetMetaLike } from '@qrun-io/qqq-core'
import { openShareDialog, shareState } from '../overlays/share'
import { FieldsFormScreen } from './fields-form'
import { WidgetView } from '../widget-view'
import { LoadProgress } from '../loading'
import { readerMode } from '../reader'
import { saveFile } from '../overlays/files-helpers'
import { actionsOverlay } from '../overlays/actions'
import { TagOverlay, collaborationOf } from '../overlays/tags'
import { RecordCollaboration, uploadBlocked, viewingText, type CollabSummary } from '../collab'
import { CollabScreen, sharePreview, toggleFollow, uploadAttachment, type CollabView } from './collab'
import { presenceSource, timesText } from '../presence'
import { canPrintTable, printScreen } from '../printing'
import { AuditScreen } from './audits'
import { DeveloperScreen } from './developer'
import type { FieldMetaData, SectionMetaData, TableMetaData } from '../client'
import type { Key } from '../keys'
import { charOf } from '../keys'
import { openForm, openProcess, openRecord, permits } from '../nav'
import { ChoiceOverlay } from '../overlays/basic'
import { RecordViewSettingsOverlay } from '../overlays/record-view-settings'
import type { AppStore } from '../store'
import { glyphs, theme } from '../theme'
import type { FKeyLabels, MenuEntry, Overlay, RestoreTarget, Screen } from '../types'
import { openInNewTab } from '../tabs'
import { cell, errorText, fieldCell, hintLine, pad, trunc, type KeyToken } from '../util/text'
import { blockLines, prefixLine } from '../widgets'
import { followLine } from '../links'
import { ListModel, Panel, type Row } from './list'
import { childBox, childColumnWidth, clampOffset, padRows, planRecordLayout, type LayoutItem } from './record-layout'
import { PANEL_WIDTH, fitStrip, panelRows, panelShown, segmentAt, stripSegments, type CollabState, type PlacedSegment } from './record-collab'
import { Zone } from '../mouse/zone'
import { guardSize, viewFile } from '../viewer/view-file'
import { defaultColumns } from './table'
import { changeEvent, history } from '../history/record'
import { aboutRecord, liveTiming, recordChannel, type LiveData } from '../live'

type FullRecord = QueryRecord & { associatedRecords?: Record<string, QueryRecord[]> }

interface ChildRecordListPayload {
  type?: string
  childTableMetaData?: TableMetaData
  queryOutput?: { records?: QueryRecord[]; totalCount?: number | null }
  totalRows?: number
  canAddChildRecord?: boolean
  disableRowClick?: boolean
  omitFieldNames?: string[] | string | null
  onlyIncludeFieldNames?: string[] | string | null
  /** The web's "view all" route; its `filter` parameter selects every child of this record. */
  viewAllLink?: string | null
  /** Values a new child of this record starts with (the link to the parent). */
  defaultValuesForNewChildRecords?: Record<string, unknown> | null
}

type ChildFilter = { criteria: Array<{ fieldName: string; operator: string; values: unknown[] }>; booleanOperator: 'AND' | 'OR'; orderBys?: Array<{ fieldName: string; isAscending: boolean }>; subFilters?: unknown[] }

/** The query filter in a childRecordList's `viewAllLink` (`.../table?filter={json}`), without its page limit; undefined when there is none. */
export function viewAllFilter(link: string | null | undefined): ChildFilter | undefined {
  if (!link) return undefined
  const q = link.indexOf('?')
  if (q < 0) return undefined
  try {
    const raw = new URLSearchParams(link.slice(q + 1)).get('filter')
    if (!raw) return undefined
    const f = JSON.parse(raw) as Partial<ChildFilter>
    if (!Array.isArray(f.criteria)) return undefined
    return { criteria: f.criteria, booleanOperator: f.booleanOperator === 'OR' ? 'OR' : 'AND', ...(Array.isArray(f.orderBys) && f.orderBys.length ? { orderBys: f.orderBys } : {}), ...(Array.isArray(f.subFilters) && f.subFilters.length ? { subFilters: f.subFilters } : {}) }
  } catch {
    return undefined
  }
}

/** The record a field links to (LINK adornment, or a possible-value source that is a table), through the kernel. */
export function linkTarget(store: AppStore, field: FieldMetaData, record?: QueryRecord): string | undefined {
  const tables = Object.keys(store.meta?.tables ?? {})
  if (record) return relatedRecordTarget(field as FieldMeta, record as never, tables)?.tableName
  const pvs = field.possibleValueSourceName
  return pvs && tables.includes(pvs) ? pvs : undefined
}

/** A BLOB value stored in the record itself (base64), not behind a FILE_DOWNLOAD route. */
export function isBlob(record: QueryRecord | undefined, f: FieldMetaData): boolean {
  const raw = record?.values?.[f.name]
  return f.type === 'BLOB' && typeof raw === 'string' && raw !== '' && !f.adornments?.some((a) => a.type === 'FILE_DOWNLOAD')
}

export function blobText(record: QueryRecord, field: string): string {
  const raw = record.values?.[field]
  if (typeof raw !== 'string' || !raw) return ''
  return `file, ${formatSize(Math.floor((raw.length * 3) / 4) - (raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0))}`
}

/** Saves a BLOB value (base64 in the record) through the save dialog. */
export function saveBlob(store: AppStore, record: QueryRecord, table: string, pk: string, f: FieldMetaData): void {
  const bytes = new Uint8Array(Buffer.from(String(record.values?.[f.name] ?? ''), 'base64'))
  saveFile(store, `Save ${f.label}`, exportFileName(`${table}-${pk}-${f.name}`, ''), (path) => {
    const out = saveDownload(path, bytes, { explicit: true })
    store.message(`Saved ${out} (${bytes.length} bytes).`)
  })
}

/** Views a BLOB value stored in the record: images are drawn, text is shown, the rest opens in the default app. */
export function viewBlob(store: AppStore, record: QueryRecord, table: string, pk: string, f: FieldMetaData): void {
  const raw = String(record.values?.[f.name] ?? '')
  guardSize(store, f.label, Math.floor((raw.length * 3) / 4), () => {
    const bytes = new Uint8Array(Buffer.from(raw, 'base64'))
    void viewFile(store, { name: exportFileName(`${table}-${pk}-${f.name}`, ''), bytes, save: () => saveBlob(store, record, table, pk, f) }).catch((e) => store.error(e))
  })
}

/** A CHIP value's color: the adornment's color for the value mapped onto the theme (success, warning, error, info), else the accent. */
export function chipColor(f: FieldMetaData, rec: QueryRecord): string {
  const t = theme()
  const values = (f.adornments?.find((a) => a.type === 'CHIP')?.values ?? {}) as Record<string, unknown>
  const raw = String(rec.values?.[f.name] ?? '')
  const color = String(values[`color.${raw}`] ?? values.color ?? '').toLowerCase()
  if (/success|green/.test(color)) return t.ok
  if (/warn|yellow|orange/.test(color)) return t.warn
  if (/error|red|danger/.test(color)) return t.err
  return t.acc2
}

/** Sections in tier order (T1, then T2, then T3, then the rest), hidden ones left out. */
export function orderedSections(meta: TableMetaData) {
  const rank = (tier?: string) => (tier === 'T1' ? 0 : tier === 'T2' ? 1 : tier === 'T3' ? 2 : 3)
  const sections = [...(meta.sections ?? [])].filter((s) => !s.hidden).sort((a, b) => rank(a.tier) - rank(b.tier))
  // a table without sections shows all its (visible) fields in one
  if (!(meta.sections ?? []).length) return [{ name: '_all', label: meta.label, tier: 'T1', fieldNames: Object.keys(meta.fields).filter((n) => !meta.fields[n]!.isHidden) }] as typeof sections
  return sections
}

/**
 * A record: sections by tier, child lists from associations, widget sections. Opened from a grid it
 * shares the grid's ResultCursor, so PgDn/PgUp step through the same result and the grid lands on
 * the last record viewed when the person goes back.
 */
export class RecordScreen implements Screen {
  readonly kind = 'record'
  readonly id: string
  meta?: TableMetaData
  record?: FullRecord
  /** The fields drawn on each field row (by row key), for V (whole value). */
  private rowFields = new Map<string, string[]>()
  error?: string
  childMeta = new Map<string, TableMetaData>()
  widgets = new Map<string, RenderBlock[] | { error: string }>()
  readonly list = new ListModel()
  width = 100
  private generation = 0

  constructor(private store: AppStore, readonly tableName: string, public primaryKey: string | undefined, readonly cursor?: ResultCursor, private label?: string, readonly tableVariant?: string) {
    this.id = `record:${tableName}:${Date.now()}`
    this.load()
  }

  title(): string {
    return String(this.record?.recordLabel ?? this.label ?? this.primaryKey ?? '')
  }

  presenceScope(): string {
    return `record:${this.tableName}:${this.primaryKey}`
  }

  restoreTarget(): RestoreTarget | undefined {
    if (this.primaryKey === undefined || this.primaryKey === '') return undefined
    return { kind: 'record', table: this.tableName, pk: String(this.primaryKey), ...(this.label ? { label: this.label } : {}) }
  }

  helpTopic() {
    return { kind: 'table' as const, name: this.tableName }
  }

  cliEquivalent(): string {
    return `table get ${this.tableName} ${this.primaryKey}`
  }

  /** The current load's parts (Settings > Loading progress shows them while the record loads). */
  progress?: LoadProgress

  loadProgress(): LoadProgress | undefined {
    return this.progress
  }

  /** A line above the record (live updates): someone changed it, or deleted it. */
  liveNotice?: { text: string; reloaded?: boolean }
  /** Someone else deleted this record: editing is off. */
  deletedElsewhere = false
  private liveOff?: () => void
  private liveChannel?: string
  private liveTimer?: ReturnType<typeof setTimeout>
  private lastLiveReload = 0

  /** Follows this record's channel (the key changes when PgDn steps to the next record). */
  private watchLive(): void {
    const channel = this.primaryKey === undefined || this.primaryKey === '' ? undefined : recordChannel(this.tableName, this.primaryKey)
    if (channel === this.liveChannel) return
    this.liveOff?.()
    this.liveOff = undefined
    this.liveChannel = channel
    this.liveNotice = undefined
    this.deletedElsewhere = false
    if (channel) this.liveOff = this.store.live?.listen([channel], (event, data) => this.onLive(event, data))
  }

  /**
   * A realtime event. Someone else's change shows `Changed by <who> just now` and reloads when
   * nothing is in the way (this is the top screen, no dialog open); this client's own saves reload
   * silently. A delete turns editing off.
   */
  onLive(event: string, data: LiveData): void {
    const pk = this.primaryKey
    if (pk === undefined) return
    const canReload = this.store.screen === this && !this.store.overlays.length && !this.store.lock
    if (event === 'resync') {
      if (canReload) this.reloadLive()
      return
    }
    if (!aboutRecord(data, this.tableName, pk)) return
    if (event === 'record.deleted') {
      this.deletedElsewhere = true
      this.liveNotice = { text: 'Deleted by someone else' }
      this.build()
      this.store.bump()
    } else if (event === 'record.changed') {
      if (this.store.wroteRecently(this.tableName, pk)) return
      if (!this.store.isSelf(data.changedBy)) this.liveNotice = { text: `Changed by ${data.changedBy || 'someone'} just now`, reloaded: canReload }
      if (canReload) this.reloadLive()
      this.store.bump()
    }
  }

  /** Reloads after a change elsewhere, at most once per `liveTiming.gap`. */
  private reloadLive(): void {
    if (this.liveTimer) return
    const wait = Math.max(0, this.lastLiveReload + liveTiming.gap - Date.now())
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined
      // under another screen now: resume() reloads when this one is on top again
      if (this.store.screen !== this) return
      this.lastLiveReload = Date.now()
      this.widgets.clear()
      this.load()
    }, wait)
    ;(this.liveTimer as { unref?: () => void }).unref?.()
  }

  load(): void {
    const client = this.store.client!
    this.watchLive()
    const gen = ++this.generation
    this.progress?.cancel()
    const progress = new LoadProgress(this.label ?? this.primaryKey ?? this.tableName, () => { if (this.progress === progress) this.store.bump() }, Date.now, { tick: this.store.liveTimers && !readerMode() ? 100 : undefined })
    this.progress = progress
    const work = async () => {
      if (!this.meta) this.meta = await progress.track('Table definition', client.tableMeta(this.tableName))
      if (this.cursor && this.primaryKey === undefined) this.primaryKey = String(this.cursor.keyOf(await progress.track('Position in the list', this.cursor.current())) ?? '')
      if (this.primaryKey === undefined || this.primaryKey === '') throw new Error('no record')
      const lists = this.meta.associations?.length ?? 0
      const record = await progress.track(lists ? `Record and its child records (${lists} list${lists === 1 ? '' : 's'})` : 'Record', client.record(this.tableName, this.primaryKey, lists > 0, this.tableVariant))
      progress.title = String(record.recordLabel ?? progress.title)
      await this.loadJoinedFields(record, progress)
      // child tables three levels down (pets, then each pet's notes), for nested child lists; each level's definitions load together
      let level: TableMetaData[] = [this.meta]
      for (let depth = 0; depth < 3 && level.length; depth++) {
        const wanted = new Map<string, string>()
        for (const m of level) for (const a of m.associations ?? []) if (!this.childMeta.has(a.associatedTableName)) wanted.set(a.associatedTableName, a.label ?? a.associatedTableName)
        const loaded = await Promise.all([...wanted].map(([name, label]) => progress.track(`Child table definition: ${label}`, client.tableMeta(name)).then((cm) => [name, cm] as const)))
        for (const [name, cm] of loaded) this.childMeta.set(name, cm)
        level = loaded.map(([, cm]) => cm)
      }
      return record
    }
    work().then((record) => {
      if (gen !== this.generation) return
      this.watchLive()
      this.record = record
      this.error = undefined
      this.label = record.recordLabel
      this.store.remember({ kind: 'record', table: this.tableName, key: this.primaryKey, label: record.recordLabel ?? String(this.primaryKey) })
      this.loadWidgets(progress)
      this.loadTags(progress)
      this.loadCollab(progress)
      progress.close()
      this.build()
      this.store.bump()
    }).catch((e) => {
      if (gen !== this.generation) return
      progress.close()
      this.error = errorText(e)
      this.build()
      this.store.bump()
    })
  }

  /** Metadata with exposed-join fields under qualified names (sections may list `joinTable.field`). */
  fullMeta?: TableMetaData

  /** Section fields from readable exposed joins: read through a query with those joins for this record. */
  async loadJoinedFields(record: QueryRecord, progress?: LoadProgress): Promise<void> {
    const meta = this.meta!
    const qualified = [...new Set((meta.sections ?? []).flatMap((x) => x.fieldNames ?? []).filter((n) => n.includes('.') && !meta.fields[n]))]
    const joins = exposedJoins(meta as never, this.store.meta?.tables as never)
    const full = withJoinFields(meta as never, joins) as unknown as TableMetaData
    for (const j of joins) for (const [n, f] of Object.entries(j.tableMeta.fields as Record<string, FieldMetaData>)) if (full.fields[`${j.table}.${n}`]) full.fields[`${j.table}.${n}`]!.label = `${j.label}: ${f.label}`
    this.fullMeta = full
    const wanted = qualified.filter((n) => full.fields[n])
    if (!wanted.length) return
    const plan = planJoins(joins, { columns: wanted })
    const filter = { criteria: [{ fieldName: meta.primaryKeyField, operator: 'EQUALS', values: [String(this.primaryKey)] }], booleanOperator: 'AND', limit: 1 }
    const query = this.store.client!.data<{ records?: QueryRecord[] }>('queryTable', { path: { tableName: this.tableName }, query: this.tableVariant ? { tableVariant: this.tableVariant } : undefined, json: { filter, joins: plan.joins } })
    const rows = ((await (progress ? progress.track('Joined fields', query) : query)).records ?? [])
    const row = rows[0]
    if (!row) return
    for (const n of wanted) {
      record.values[n] = row.values?.[n]
      if (row.displayValues?.[n] !== undefined) (record.displayValues ??= {})[n] = row.displayValues[n]!
    }
  }

  /** Section widgets' raw payloads (a dynamicForm is edited from its payload). */
  widgetPayloads = new Map<string, unknown>()

  /** The record field a dynamicForm widget saves into that is not editable (the form is then not offered for editing), or undefined. */
  dynamicFormLocked(payload: DynamicFormPayload): FieldMetaData | undefined {
    return Object.keys(dynamicFormSubmission(payload, {})).map((n) => this.meta?.fields?.[n]).find((f) => f && f.isEditable === false)
  }

  /** Edits a dynamicForm widget's fields: required checked, saved in the record field it names (JSON) or as record fields. */
  editDynamicForm(widgetName: string): void {
    const payload = this.widgetPayloads.get(widgetName) as DynamicFormPayload | undefined
    if (!payload) return
    const locked = this.dynamicFormLocked(payload)
    if (locked) return this.store.flash(notEditableMessage(locked), 'error')
    const fields = dynamicFormFields(payload)
    if (!fields.length) return this.store.flash(payload.noFieldsMessage ?? 'this form has no fields', 'error')
    const c = this.store.client!
    const session = new FormSession({ baseUrl: c.server, fetch: c.fetch, scope: { table: this.tableName }, fields, initialValues: dynamicFormValues(payload, (this.record?.values ?? {}) as Record<string, unknown>) })
    const label = (this.meta?.sections ?? []).find((x) => x.widgetName === widgetName)?.label ?? widgetName
    this.store.push(new FieldsFormScreen(this.store, `${label}: ${this.title()}`, session, async (values) => {
      const body = dynamicFormSubmission(payload, values)
      await c.update(this.tableName, this.primaryKey!, body)
      this.refresh()
      return `saved ${label} in ${Object.keys(body).join(', ')}`
    }, (values) => dynamicFormMissing(payload, values)))
  }

  /** Section widgets with their controls (dropdowns, export, setup editors), by widget name. */
  widgetViews = new Map<string, WidgetView>()

  loadWidgets(progress?: LoadProgress): void {
    const pk = this.primaryKey
    for (const s of this.meta?.sections ?? []) {
      if (!s.widgetName) continue
      // a widget section that lists an association is drawn from the record's associated records
      if (widgetAssociation((this.store.meta?.widgets as Record<string, never> | undefined)?.[s.widgetName], this.meta as never)) continue
      const name = s.widgetName
      const rec = this.record
      const view = new WidgetView(this.store, name, {
        params: { id: String(pk ?? '') },
        record: { tableName: this.tableName, primaryKey: String(pk ?? ''), values: rec?.values as Record<string, unknown> | undefined, displayValues: rec?.displayValues as Record<string, unknown> | undefined, fields: Object.fromEntries(Object.entries(this.meta?.fields ?? {}).map(([k, f]) => [k, { label: f.label }])), editable: permits(this.meta as never, 'edit'), refresh: () => this.refresh() },
        onChange: () => {
          if (this.primaryKey !== pk || this.widgetViews.get(name) !== view) return
          if (view.data) this.widgetPayloads.set(name, view.data)
          this.widgets.set(name, view.error ? { error: view.error } : view.blocks ?? [])
          this.build()
          this.store.bump()
        },
      })
      this.widgetViews.set(name, view)
      const end = progress?.begin(s.label ?? name)
      view.load().then(() => end?.(view.error), (e: unknown) => end?.(e ?? 'failed'))
    }
  }

  /** Steps through the result the record came from. */
  step(direction: 1 | -1): void {
    const c = this.cursor
    if (!c) return this.store.flash('this record was not opened from a list; there is nothing to step through')
    this.store.run((direction === 1 ? c.next() : c.previous()).then((rec) => {
      if (!rec) return this.store.flash(direction === 1 ? 'last record of the result' : 'first record of the result')
      this.primaryKey = String(c.keyOf(rec))
      this.label = rec.recordLabel
      this.record = undefined
      this.list.cursor = 0
      this.list.top = 0
      this.childOffsets.clear()
      this.tags = undefined
      this.collabSummary = undefined
      this.widgets.clear()
      this.load()
    }))
  }

  resume(): void {
    this.load()
  }

  refresh(): void {
    if (!this.deletedElsewhere) this.liveNotice = undefined
    this.widgets.clear()
    this.load()
  }

  view() {
    return readViewSettings(`record:${this.tableName}`)
  }

  /** Whether the collaboration panel is drawn beside the record at the current width. */
  hasPanel(width = this.width): boolean {
    return panelShown(this.view().collabPanel, this.store.width, width, this.store.extensions.has('collaboration'))
  }

  /** Cells the record's rows have (the panel takes its share on wide terminals). */
  listWidth(width = this.width): number {
    return width - 2 - (this.hasPanel(width) ? PANEL_WIDTH : 0)
  }

  /** What the strip and the panel show: tags, the summary, and everyone on the record now. */
  collabState(): CollabState {
    return { tags: this.tags, summary: this.collabSummary, everyone: presenceSource().get(this.presenceScope()).everyone }
  }

  /** A collaboration key (t C P K T W), from the keyboard or a click on the strip or the panel. */
  collabKey(key: string): boolean {
    switch (key) {
      case 't': if (collaborationOf(this.store)) { this.openTags(); return true } return false
      case 'C': if (this.collab()) { this.openCollab('comments'); return true } return false
      case 'P': if (this.collab()) { this.openCollab('attachments'); return true } return false
      case 'T': if (this.collab()) { this.openCollab('timeline'); return true } return false
      case 'K': if (this.collab()) { this.openCollab('tasks'); return true } return false
      case 'W': if (this.collab()) { this.toggleFollow(); return true } return false
      case 'collab': if (this.collab()) { this.collabMenu(); return true } return false
      case 'viewing': if (this.collab()) { this.showViewers(); return true } return false
      default: return false
    }
  }

  /** Who else is on the record, in a dialog. */
  showViewers(): void {
    const viewers = this.viewers()
    const self = presenceSource().get(this.presenceScope()).everyone?.find((p) => p.self)
    const yours = self?.connections && self.connections > 1 ? `\n\nYou have it open in ${self.connections} terminals.` : ''
    this.store.message((viewers.length ? `Also viewing ${this.title()}:\n${viewers.join('\n')}` : `No one else is viewing ${this.title()}.`) + yours, 'info', 'Presence')
  }

  build(): void {
    const t = theme()
    const rows: Row[] = []
    const meta = this.meta
    const rec = this.record
    if (this.error && !rec) {
      rows.push({ text: this.error, fg: t.err })
      this.list.setRows(rows)
      return
    }
    if (!meta || !rec) {
      rows.push({ text: 'loading…', fg: t.dim })
      this.list.setRows(rows)
      return
    }
    const inner = this.listWidth()
    const view = this.view()
    const labelWidth = view.labelWidth ?? this.autoLabelWidth()
    rows.push({ text: `${rec.recordLabel ?? this.primaryKey}${this.cursor ? `   (${this.cursor.describe()})` : ''}`, fg: t.fg, bold: true })
    // collaboration (tags, comments, who is here) lives in the strip above the key line and the side panel, not here
    const tables: Record<string, TableMetaLike | undefined> = Object.fromEntries([...this.childMeta].map(([k, v]) => [k, v as unknown as TableMetaLike]))
    this.groups = associationGroups(rec as never, meta as unknown as TableMetaLike, tables, { widgets: this.store.meta?.widgets as never, maxDepth: 3 })
    for (const item of planRecordLayout(orderedSections(meta), meta, this.groups, this.store.meta?.widgets as never, this.childMeta)) {
      if (item.kind === 'children') rows.push(...this.childRows(item, inner))
      else if (item.kind === 'widget') rows.push(...this.widgetRows(item.section, inner))
      else rows.push(...this.fieldRows(item.section, rec, labelWidth, inner))
    }
    // the first section starts right under the title (its separating blank line is for the sections after it)
    if (rows[1]?.text === '' && !rows[1].action) rows.splice(1, 1)
    this.list.setRows(rows)
    // back from a child record: land on the child that was viewed last (it may have stepped)
    if (this.openedChild) {
      const key = `${this.openedChild.keyPrefix}:${this.openedChild.cursor.index}`
      const at = rows.findIndex((r) => r.key === key)
      if (at >= 0) this.list.cursor = at
    }
  }

  /** The child list and cursor of the child record opened last. */
  openedChild?: { keyPrefix: string; okey: string; cursor: ResultCursor }

  groups: AssociationGroup[] = []
  /** First record shown by each scrolled child list (by group title); reset when stepping records. */
  childOffsets = new Map<string, number>()
  /** Tallest a widget section has been on this screen: it keeps that height while stepping records. */
  widgetHeights = new Map<string, number>()
  revealed = new Set<string>()

  /** Data rows of each child list: this table's view setting, else the profile's, else 5. */
  childRowCount(): number {
    const n = Number(this.view().childRows)
    return Number.isInteger(n) && n >= 1 && n <= 50 ? n : readChildRows(this.store.status.profile || undefined)
  }

  private offsetKey(group: AssociationGroup): string {
    return `${group.association.name}|${group.title}`
  }

  /** A section of fields. Column positions come from the field metadata, so they are the same for every record. */
  fieldRows(s: SectionMetaData, rec: FullRecord, labelWidth: number, inner: number): Row[] {
    const t = theme()
    const g = glyphs()
    const meta = this.meta!
    const view = this.view()
    const rows: Row[] = []
    const fields = (s.fieldNames ?? []).map((n) => meta.fields[n] ?? this.fullMeta?.fields[n]).filter((f): f is FieldMetaData => Boolean(f) && !f!.isHidden)
    if (!fields.length) return rows
    rows.push({ text: '' })
    rows.push({ text: `${s.label}${s.tier ? ` (${s.tier})` : ''} ${g.rule.repeat(Math.max(0, Math.min(60, inner - s.label.length - 8)))}`, fg: t.acc, bold: true })
    // section help for the view screen (helpContents by role)
    const sectionHelp = helpEntryText(selectHelpContent((s as { helpContents?: unknown }).helpContents))
    if (sectionHelp) rows.push({ text: `  ${trunc(sectionHelp, inner - 4)}`, fg: t.dim })
    const tableNames = Object.keys(this.store.meta?.tables ?? {})
    const valueOf = (f: FieldMetaData) => f.type === 'BLOB' && !f.adornments?.some((a) => a.type === 'FILE_DOWNLOAD') ? blobText(rec, f.name) : valueText(f as FieldMeta, rec as never, { reveal: this.revealed.has(f.name), tableNames, tableName: this.tableName, primaryKey: this.primaryKey, widgets: this.store.meta?.widgets as never }).text
    // the value column is as wide as the field types need (metadata), never the values of this record
    const typeWidth = (f: FieldMetaData) => (f.type === 'DATE_TIME' ? 30 : f.type === 'DATE' ? 10 : f.type === 'TIME' ? 8 : f.type === 'BOOLEAN' ? 5 : ['INTEGER', 'LONG', 'DECIMAL'].includes(f.type) && !f.possibleValueSourceName ? 14 : Math.min(40, Number((f as { maxLength?: number }).maxLength ?? 24)))
    const longest = Math.max(12, ...fields.map((f) => typeWidth(f) + (linkTarget(this.store, f) ? 2 : 0)))
    const colWidth = Math.min(60, labelWidth + 2 + longest)
    const two = (view.recordColumns ?? (inner >= 2 * colWidth + 6 ? 2 : 1)) === 2 && inner >= 2 * Math.min(colWidth, 30) + 6
    const fieldText = (f: FieldMetaData) => {
      const v = valueText(f as FieldMeta, rec as never, { tableNames, widgets: this.store.meta?.widgets as never })
      const link = v.link ? ` ${g.link}` : v.file || isBlob(rec, f) ? ' [file: Enter saves]' : v.masked ? ' [Enter reveals]' : ''
      return `${pad(f.label, labelWidth)}  ${trunc(valueOf(f) + link, (two ? colWidth : Math.min(inner - 4, 100)) - labelWidth - 2)}`
    }
    // WIDGET-adorned fields (by metadata, so the same for every record): the value drawn as blocks under its label
    const widgetFields = fields.filter((f) => f.adornments?.some((a) => a.type === 'WIDGET'))
    for (const f of widgetFields) {
      rows.push({ text: `  ${f.label}`, fg: t.fg, bold: true })
      const wv = rec.values?.[f.name]
      if (wv === null || wv === undefined || wv === '') rows.push({ text: '    (none)', fg: t.dim })
      // a WIDGET-adorned field whose value is plain text (not a widget payload) shows the text
      else if (typeof wv !== 'object') rows.push({ text: `    ${String(wv)}` })
      else rows.push(...blockLines(widgetToBlocks(wv), inner - 6).map((l) => ({ ...prefixLine(l, '    '), ...(l.href || l.trusted ? { action: () => followLine(this.store, l) } : {}) })))
    }
    const plainFields = fields.filter((f) => !widgetFields.includes(f))
    for (let i = 0; i < plainFields.length; i += two ? 2 : 1) {
      const pair = two ? plainFields.slice(i, i + 2) : [plainFields[i]!]
      const links = pair.filter((f) => { const v = valueText(f as FieldMeta, rec as never, { tableNames }); return Boolean(v.link || v.file || v.masked || isBlob(rec, f)) })
      const text = '  ' + (two ? pad(fieldText(pair[0]!), colWidth) + '    ' + (pair[1] ? fieldText(pair[1]) : '') : fieldText(pair[0]!))
      const chip = pair.some((f) => valueText(f as FieldMeta, rec as never, {}).adornment === 'CHIP' && cell(rec, f.name))
      this.rowFields.set(`f:${pair[0]!.name}`, pair.map((f) => f.name))
      rows.push({ text, key: `f:${pair[0]!.name}`, action: () => this.follow(links), ...(chip ? { fg: chipColor(pair.find((f) => valueText(f as FieldMeta, rec as never, {}).adornment === 'CHIP')!, rec) } : {}) })
    }
    return rows
  }

  /** Whether a widget section is a childRecordList (by widget metadata or loaded payload). */
  private isChildListWidget(wname: string): boolean {
    const payload = this.widgetPayloads.get(wname) as { type?: string } | undefined
    const metaType = (this.store.meta?.widgets as Record<string, { type?: string }> | undefined)?.[wname]?.type
    return (payload?.type ?? metaType) === 'childRecordList'
  }

  /** Loaded data of a childRecordList widget section, or undefined until ready. */
  private childWidgetData(wname: string): { payload: ChildRecordListPayload; child: TableMetaData; records: QueryRecord[]; label: string } | undefined {
    const payload = this.widgetPayloads.get(wname) as ChildRecordListPayload | undefined
    const child = payload?.childTableMetaData
    if (!payload || !child?.name || !child.fields) return undefined
    const records = (payload.queryOutput?.records ?? []) as QueryRecord[]
    const label = (this.meta?.sections ?? []).find((x) => x.widgetName === wname)?.label ?? child.label ?? wname
    return { payload, child, records, label }
  }

  /** Fields on a child table that point back at this parent table (used to hide redundant parent columns and prefill F7). */
  private parentLinkFields(child: TableMetaData): string[] {
    return Object.values(child.fields ?? {})
      .filter((f) => f.possibleValueSourceName === this.tableName || f.adornments?.some((a) => a.type === 'LINK' && (a.values as Record<string, unknown> | undefined)?.toRecordFromTable === this.tableName))
      .map((f) => f.name)
  }

  /** A widget section. It keeps the tallest height it has had here, so stepping records (and loading) does not shrink it. */
  widgetRows(s: SectionMetaData, inner: number): Row[] {
    const t = theme()
    const g = glyphs()
    const meta = this.meta!
    const wname = s.widgetName!
    if (this.isChildListWidget(wname)) return this.childWidgetRows(s, inner)
    const rows: Row[] = [{ text: '' }]
    rows.push({ text: `${s.label} ${g.rule.repeat(Math.max(0, Math.min(60, inner - s.label.length - 2)))}`, fg: t.acc, bold: true, key: `w:${wname}`, action: () => this.widgetViews.get(wname)?.actionsMenu() })
    const w = this.widgets.get(wname)
    if (!w) rows.push({ text: '  loading…', fg: t.dim })
    else if ('error' in w) rows.push({ text: `  ${w.error}`, fg: t.err })
    else rows.push(...blockLines(w.filter((b) => b.kind !== 'heading'), inner - 2).map((l, k) => ({ ...prefixLine(l, '  '), ...(l.href || l.trusted ? { key: `wl:${s.name}:${k}`, action: () => followLine(this.store, l) } : {}) })))
    const payload = this.widgetPayloads.get(wname) as { type?: string } | undefined
    if (payload && (payload.type ?? (this.store.meta?.widgets as Record<string, { type?: string }> | undefined)?.[wname]?.type) === 'dynamicForm' && permits(meta as never, 'edit') && !this.dynamicFormLocked(payload as DynamicFormPayload)) {
      rows.push({ text: `  ${g.pointer} Edit these fields`, fg: t.acc, key: `dyn:${wname}`, action: () => this.editDynamicForm(wname) })
    }
    const height = Math.max(rows.length, this.widgetHeights.get(wname) ?? 0)
    if (w) this.widgetHeights.set(wname, height)
    return padRows(rows, height)
  }

  /** A childRecordList widget not backed by table.associations: fixed-height scrollable box with Enter to open. */
  childWidgetRows(s: SectionMetaData, inner: number): Row[] {
    const t = theme()
    const g = glyphs()
    const wname = s.widgetName!
    const rows = this.childRowCount()
    const w = this.widgets.get(wname)
    const keyPrefix = `wc:${wname}`
    const okey = `w:${wname}`
    const onHeading = () => this.viewAllWidgetChildren(wname)
    if (!w) {
      return childBox({ heading: s.label, inner, rows, offset: 0, columns: [], cells: [], unavailable: 'loading…', key: () => keyPrefix, onHeading, rule: g.rule, colors: { heading: t.acc, dim: t.dim } })
    }
    if ('error' in w) {
      return childBox({ heading: s.label, inner, rows, offset: 0, columns: [], cells: [], unavailable: w.error, key: () => keyPrefix, onHeading, rule: g.rule, colors: { heading: t.acc, dim: t.dim } })
    }
    const data = this.childWidgetData(wname)
    if (!data) {
      return childBox({ heading: s.label, inner, rows, offset: 0, columns: [], cells: [], unavailable: 'no metadata', key: () => keyPrefix, onHeading, rule: g.rule, colors: { heading: t.acc, dim: t.dim } })
    }
    const { payload, child, records } = data
    let offset = this.childOffsets.get(okey) ?? 0
    if (this.openedChild?.keyPrefix === keyPrefix) {
      const at = this.openedChild.cursor.index
      if (at < offset) offset = at
      else if (at >= offset + rows) offset = at - rows + 1
    }
    offset = clampOffset(offset, records.length, rows)
    this.childOffsets.set(okey, offset)
    const widgetMeta = (this.store.meta?.widgets as Record<string, WidgetMetaLike> | undefined)?.[wname]
    const onlyRaw = payload.onlyIncludeFieldNames ?? widgetMeta?.defaultValues?.onlyIncludeFieldNames
    const hasOnly = Array.isArray(onlyRaw) ? onlyRaw.length > 0 : typeof onlyRaw === 'string' && onlyRaw.trim().length > 0
    const mergedWidget: WidgetMetaLike = {
      ...widgetMeta,
      defaultValues: {
        ...(widgetMeta?.defaultValues ?? {}),
        ...(payload.omitFieldNames !== undefined && payload.omitFieldNames !== null ? { omitFieldNames: payload.omitFieldNames } : {}),
        ...(payload.onlyIncludeFieldNames !== undefined && payload.onlyIncludeFieldNames !== null ? { onlyIncludeFieldNames: payload.onlyIncludeFieldNames } : {}),
      },
    }
    const bindingFields = hasOnly ? [] : this.parentLinkFields(child)
    const computed = childWidgetColumns(child as unknown as TableMetaLike, { widget: mergedWidget, bindingFields })
    const names = (computed.length ? computed : Object.keys(child.fields).filter((n) => !child.fields[n]!.isHidden && !child.fields[n]!.isHeavy)).filter((n) => child.fields[n])
    const canAdd = this.newWidgetChildRefusal(wname) === undefined
    return childBox({
      heading: s.label,
      inner,
      rows,
      offset,
      columns: names.map((n) => ({ label: child.fields[n]!.label, width: childColumnWidth(child.fields[n]!) })),
      cells: records.map((r) => names.map((n) => fieldCell(r, child.fields[n]!))),
      total: typeof payload.totalRows === 'number' ? payload.totalRows : undefined,
      emptyText: canAdd ? '(none) · F7 adds one' : '(none)',
      key: (index) => (index === undefined ? keyPrefix : `${keyPrefix}:${index}`),
      onHeading,
      onOpen: (index) => this.openWidgetChild(wname, index),
      rule: g.rule,
      colors: { heading: t.acc, dim: t.dim },
    })
  }

  /** A child list: a box of fixed height (childRowCount data rows), padded when short, scrolled when long. */
  childRows(item: Extract<LayoutItem, { kind: 'children' }>, inner: number): Row[] {
    const t = theme()
    const g = glyphs()
    const { group, gi } = item
    const child = this.childMeta.get(group.table)
    const records = group.records as QueryRecord[]
    const rows = this.childRowCount()
    let offset = this.childOffsets.get(this.offsetKey(group)) ?? 0
    // back from a child record: scroll the list to the child viewed last
    if (this.openedChild?.keyPrefix === `c:${gi}`) {
      const at = this.openedChild.cursor.index
      if (at < offset) offset = at
      else if (at >= offset + rows) offset = at - rows + 1
    }
    offset = clampOffset(offset, records.length, rows)
    this.childOffsets.set(this.offsetKey(group), offset)
    const names = child ? item.columns.filter((n) => child.fields[n]) : []
    return childBox({
      heading: item.label,
      indent: '  '.repeat(Math.max(0, group.depth - 1)),
      inner,
      rows,
      offset,
      columns: names.map((n) => ({ label: child!.fields[n]!.label, width: childColumnWidth(child!.fields[n]!) })),
      cells: child ? records.map((r) => names.map((n) => fieldCell(r, child.fields[n]!))) : [],
      unavailable: group.unavailable ?? (child ? undefined : 'no metadata'),
      key: (index) => (index === undefined ? `c:${gi}` : `c:${gi}:${index}`),
      onHeading: () => this.viewAllChildren(group),
      onOpen: (index) => this.openChild(group, index),
      rule: g.rule,
      colors: { heading: t.acc, dim: t.dim },
    })
  }

  /** The child list the cursor is on (association or childRecordList widget), with the record index under the cursor. */
  focusedList(): { keyPrefix: string; okey: string; label: string; count: number; index?: number } | undefined {
    const key = this.list.current?.key ?? ''
    const cm = /^c:(\d+)(?::(\d+))?$/.exec(key)
    if (cm) {
      const gi = Number(cm[1])
      const group = this.groups[gi]
      return group ? { keyPrefix: `c:${gi}`, okey: this.offsetKey(group), label: group.label, count: group.records.length, ...(cm[2] !== undefined ? { index: Number(cm[2]) } : {}) } : undefined
    }
    const wm = /^wc:([^:]+)(?::(\d+))?$/.exec(key)
    if (wm) {
      const wname = wm[1]!
      const data = this.childWidgetData(wname)
      return data ? { keyPrefix: `wc:${wname}`, okey: `w:${wname}`, label: data.label, count: data.records.length, ...(wm[2] !== undefined ? { index: Number(wm[2]) } : {}) } : undefined
    }
    return undefined
  }

  /**
   * Keys of a focused child list that has more rows than its box: PgDn/PgUp scroll it a box at a
   * time; Down/Up (j/k) scroll it a row at its edges. ] and [ still step records.
   */
  scrollList(key: Key): boolean {
    const focus = this.focusedList()
    if (!focus) return false
    const count = focus.count
    const rows = this.childRowCount()
    if (count <= rows) return false
    const okey = focus.okey
    const offset = this.childOffsets.get(okey) ?? 0
    const ch = charOf(key)
    const single = this.store.singleKeys
    let next = offset
    let index = focus.index
    if (key.name === 'pagedown' || key.name === 'pageup') {
      next = clampOffset(offset + (key.name === 'pagedown' ? rows : -rows), count, rows)
      if (next === offset) {
        this.store.flash(key.name === 'pagedown' ? `last rows of ${focus.label} (] steps to the next record)` : `first rows of ${focus.label} ([ steps to the previous record)`)
        return true
      }
      if (index !== undefined) index = Math.min(count - 1, Math.max(0, index + next - offset))
    } else if ((key.name === 'down' || (single && ch === 'j')) && index !== undefined && index === offset + rows - 1 && index < count - 1) {
      next = offset + 1
      index++
    } else if ((key.name === 'up' || (single && ch === 'k')) && index !== undefined && index === offset && offset > 0) {
      next = offset - 1
      index--
    } else if (single && (ch === 'j' || ch === 'k')) {
      return this.list.onKey({ name: ch === 'j' ? 'down' : 'up', sequence: '' })
    } else return false
    this.childOffsets.set(okey, next)
    this.build()
    const at = this.list.rows.findIndex((r) => r.key === (index === undefined ? focus.keyPrefix : `${focus.keyPrefix}:${index}`))
    if (at >= 0) this.list.cursor = at
    return true
  }

  /** The filter selecting this record's children of a group (kernel childFilter). */
  childFilterOf(group: AssociationGroup) {
    const child = this.childMeta.get(group.table)
    if (!child) return { criteria: [], booleanOperator: 'AND' as const }
    const parentMeta = group.parentTable === this.tableName ? this.meta : this.childMeta.get(group.parentTable)
    const f = childFilter(group.association, parentMeta as unknown as TableMetaLike, group.parent as never, child as unknown as TableMetaLike)
    return { criteria: f.criteria, booleanOperator: f.booleanOperator, ...(f.subFilters ? { subFilters: f.subFilters } : {}) }
  }

  /** The child record under the cursor in a child list (association or widget): its table, key and label. */
  childUnderCursor(): { table: string; pk: string; label?: string } | undefined {
    const focus = this.focusedList()
    if (focus?.index === undefined) return undefined
    const c = /^c:(\d+)/.exec(focus.keyPrefix)
    if (c) {
      const group = this.groups[Number(c[1])]
      const child = group && this.childMeta.get(group.table)
      const rec = group?.records[focus.index] as QueryRecord | undefined
      const pk = child && rec?.values?.[child.primaryKeyField]
      return group && pk !== undefined && pk !== null && pk !== '' ? { table: group.table, pk: String(pk), label: rec?.recordLabel } : undefined
    }
    const w = /^wc:([^:]+)/.exec(focus.keyPrefix)
    const data = w ? this.childWidgetData(w[1]!) : undefined
    const rec = data?.records[focus.index]
    const pk = data && rec?.values?.[data.child.primaryKeyField || 'id']
    return data && pk !== undefined && pk !== null && pk !== '' ? { table: data.child.name, pk: String(pk), label: rec?.recordLabel } : undefined
  }

  /** Opens the child row under the cursor in a new tab; with the cursor elsewhere, this record itself. */
  openInNewTab(): void {
    const child = this.childUnderCursor()
    const target = child ?? (this.primaryKey !== undefined ? { table: this.tableName, pk: String(this.primaryKey), label: this.label } : undefined)
    if (!target) return this.store.flash('no record to open')
    openInNewTab(this.store, () => openRecord(this.store, target.table, target.pk, { label: target.label, ...(!child && this.tableVariant ? { tableVariant: this.tableVariant } : {}) }))
  }

  /** Opens a child record with a cursor over its siblings, so PgDn steps through them. */
  openChild(group: AssociationGroup, index: number): void {
    const child = this.childMeta.get(group.table)
    if (!child) return
    const records = group.records as QueryRecord[]
    const cursor = new ResultCursor({ baseUrl: this.store.client!.server, fetch: this.store.client!.fetch, table: group.table, filter: this.childFilterOf(group), pageSize: 50, primaryKeyField: child.primaryKeyField, index })
    cursor.seed(0, records.slice(0, 50), records.length)
    const gi = this.groups.indexOf(group)
    this.openedChild = { keyPrefix: `c:${gi}`, okey: this.offsetKey(group), cursor }
    openRecord(this.store, group.table, String(records[index]?.values?.[child.primaryKeyField] ?? ''), { cursor, label: records[index]?.recordLabel })
  }

  /** Opens a record from a childRecordList widget section, with a cursor over its loaded siblings. */
  openWidgetChild(wname: string, index: number): void {
    const data = this.childWidgetData(wname)
    if (!data) return
    const { payload, child, records } = data
    if (payload.disableRowClick === true) return this.store.flash('row opening is disabled for this list')
    const rec = records[index]
    const pkField = child.primaryKeyField || 'id'
    const pk = rec?.values?.[pkField]
    if (pk === undefined || pk === null || pk === '') return this.store.flash('this row has no record key')
    // with the list's filter the cursor steps through every child on the server, not only the rows the widget loaded
    const filter = this.widgetChildFilter(wname)
    const total = filter && typeof payload.totalRows === 'number' && payload.totalRows > records.length ? payload.totalRows : records.length
    const cursor = new ResultCursor({ baseUrl: this.store.client!.server, fetch: this.store.client!.fetch, table: child.name, filter: (filter ?? { criteria: [], booleanOperator: 'AND' }) as never, pageSize: Math.max(50, records.length), primaryKeyField: pkField, index })
    cursor.seed(0, records, total)
    this.openedChild = { keyPrefix: `wc:${wname}`, okey: `w:${wname}`, cursor }
    openRecord(this.store, child.name, String(pk), { cursor, label: rec.recordLabel })
  }

  /** Why a child cannot be added to a childRecordList widget section, or undefined. */
  newWidgetChildRefusal(wname: string): string | undefined {
    const data = this.childWidgetData(wname)
    if (!data) return 'child list not loaded'
    const widgetMeta = (this.store.meta?.widgets as Record<string, WidgetMetaLike> | undefined)?.[wname]
    const canAdd = data.payload.canAddChildRecord ?? Boolean(widgetMeta?.defaultValues?.canAddChildRecord)
    if (!canAdd) return `adding ${data.label} is not enabled here`
    if (!permits((this.store.meta?.tables?.[data.child.name] ?? data.child) as never, 'insert')) return `you may not create records in ${data.child.label ?? data.label}`
    return undefined
  }

  newWidgetChild(wname: string): void {
    const refusal = this.newWidgetChildRefusal(wname)
    if (refusal) return this.store.flash(refusal, 'error')
    const data = this.childWidgetData(wname)!
    // the server's values for a new child (the link to this record), else the one field that links back here
    const defaults = data.payload.defaultValuesForNewChildRecords
    const parentVal = this.record?.values?.[this.meta?.primaryKeyField ?? 'id'] ?? this.primaryKey
    const links = this.parentLinkFields(data.child)
    const initial = defaults && Object.keys(defaults).length ? defaults : links.length === 1 && parentVal !== undefined ? { [links[0]!]: parentVal } : undefined
    openForm(this.store, data.child.name, { mode: 'create', ...(initial ? { initial: initial as never } : {}) })
  }

  /** The filter selecting every child of this record in a childRecordList widget: the server's view-all filter, else its new-child values, else the one link field. */
  widgetChildFilter(wname: string): ChildFilter | undefined {
    const data = this.childWidgetData(wname)
    if (!data) return undefined
    const fromLink = viewAllFilter(data.payload.viewAllLink)
    if (fromLink) return fromLink
    const defaults = data.payload.defaultValuesForNewChildRecords
    if (defaults && Object.keys(defaults).length) return { criteria: Object.entries(defaults).map(([fieldName, v]) => ({ fieldName, operator: 'EQUALS', values: [v] })), booleanOperator: 'AND' }
    const links = this.parentLinkFields(data.child)
    const parentVal = this.record?.values?.[this.meta?.primaryKeyField ?? 'id'] ?? this.primaryKey
    if (links.length === 1 && parentVal !== undefined) return { criteria: [{ fieldName: links[0]!, operator: 'EQUALS', values: [parentVal] }], booleanOperator: 'AND' }
    return undefined
  }

  /** All of this record's children of a childRecordList widget in a grid (paging, sort, F6 filter, export); `openFilter` opens the filter dialog too. */
  viewAllWidgetChildren(wname: string, openFilter = false): void {
    const data = this.childWidgetData(wname)
    if (!data) return this.store.flash('the list is still loading')
    const filter = this.widgetChildFilter(wname)
    if (!filter) return this.store.flash(`the server does not say how ${data.label} link to this record`, 'error')
    void import('../nav').then((n) => n.openTable(this.store, data.child.name, filter as never, { openFilter }))
  }

  /** All of this record's children of an association in a grid; `openFilter` opens the filter dialog too. */
  viewAllChildren(group: AssociationGroup, openFilter = false): void {
    void import('../nav').then((n) => n.openTable(this.store, group.table, this.childFilterOf(group), { openFilter }))
  }

  /** The child list under the cursor in a grid of all its records (Enter on its title; F6 with the filter dialog); false when the cursor is on no child list. */
  viewAllFocused(openFilter: boolean): boolean {
    const assoc = this.currentAssociation()
    if (assoc) {
      this.viewAllChildren(assoc, openFilter)
      return true
    }
    const w = this.currentWidgetChild()
    if (w) {
      this.viewAllWidgetChildren(w, openFilter)
      return true
    }
    return false
  }

  /**
   * Why a child cannot be added from this record, or undefined: its table takes no new records from
   * this user. A link to the parent that is not editable does not stand in the way: the parent's key
   * is a value of the NEW record, which the server takes (it refuses a change of it afterwards).
   */
  newChildRefusal(group: AssociationGroup): string | undefined {
    const child = this.childMeta.get(group.table)
    if (!permits((child ?? this.store.meta?.tables?.[group.table]) as never, 'insert')) return `you may not create records in ${child?.label ?? group.label}`
    return undefined
  }

  newChild(group: AssociationGroup): void {
    const refusal = this.newChildRefusal(group)
    if (refusal) return this.store.flash(refusal, 'error')
    const values = Object.fromEntries((group.association.join?.joinOns ?? []).map((j) => [j.rightField, (group.parent as QueryRecord).values?.[j.leftField]]))
    openForm(this.store, group.table, { mode: 'create', initial: values })
  }

  /** Saves a FILE_DOWNLOAD field to a file (kernel fileDownload, safe names, no overwrite unless named). */
  download(f: FieldMetaData): void {
    const v = valueText(f as FieldMeta, this.record as never, {})
    const file = v.file
    if (!file) return
    if (!file.route) return this.store.message(`This file is outside the server: ${file.url ?? ''}`, 'info', 'Download')
    const route = file.route
    saveFile(this.store, `Save ${file.fileName}`, file.fileName, (out) => {
      this.store.run(this.store.client!.call('downloadRecordFieldFile', { path: { tableName: route.tableName, primaryKey: route.primaryKey, fieldName: route.fieldName, filename: route.filename } }), (r) => {
        const bytes = r.bytes ?? new TextEncoder().encode(typeof r.data === 'string' ? r.data : JSON.stringify(r.data))
        const saved = saveDownload(out, bytes, { explicit: true })
        this.store.message(`Saved ${saved} (${bytes.length} bytes).`)
      })
    })
  }

  /** The fields on the row under the cursor that hold a file (a BLOB in the record, or a FILE_DOWNLOAD). */
  fileFields(): FieldMetaData[] {
    const rec = this.record
    const names = this.rowFields.get(this.list.current?.key ?? '') ?? []
    return names.map((n) => this.meta?.fields[n] ?? this.fullMeta?.fields[n]).filter((f): f is FieldMetaData => Boolean(f && rec && (isBlob(rec, f) || valueText(f as FieldMeta, rec as never, {}).file)))
  }

  /** Views a file field: a stored BLOB at once, a FILE_DOWNLOAD after downloading it (no save dialog; the only copy kept is the temp one a default app needs). */
  viewField(f: FieldMetaData): void {
    if (!this.record) return
    if (isBlob(this.record, f)) return viewBlob(this.store, this.record, this.tableName, String(this.primaryKey), f)
    const file = valueText(f as FieldMeta, this.record as never, {}).file
    if (!file) return this.store.flash(`${f.label} holds no file to view`)
    if (!file.route) return this.store.message(`This file is outside the server: ${file.url ?? ''}`, 'info', 'View')
    const route = file.route
    this.store.run(this.store.client!.call('downloadRecordFieldFile', { path: { tableName: route.tableName, primaryKey: route.primaryKey, fieldName: route.fieldName, filename: route.filename } }), (r) => {
      const bytes = r.bytes ?? new TextEncoder().encode(typeof r.data === 'string' ? r.data : JSON.stringify(r.data))
      void viewFile(this.store, { name: file.fileName, bytes, contentType: r.contentType, save: () => this.download(f) }).catch((e) => this.store.error(e))
    })
  }

  /** `o` and `V` on a file row: view it (a choice when the row has several files). False when the row holds none. */
  viewRowFile(): boolean {
    const files = this.fileFields()
    if (!files.length) return false
    if (files.length === 1) this.viewField(files[0]!)
    else this.store.open(new ChoiceOverlay(this.store, 'View which file?', files.map((f) => ({ label: f.label, value: f, detail: cell(this.record, f.name) })), (f) => this.viewField(f)))
    return true
  }

  follow(fields: FieldMetaData[]): void {
    const go = (f: FieldMetaData) => {
      if (isBlob(this.record, f)) return saveBlob(this.store, this.record!, this.tableName, String(this.primaryKey), f)
      const v = valueText(f as FieldMeta, this.record as never, { tableNames: Object.keys(this.store.meta?.tables ?? {}) })
      if (v.file) return this.download(f)
      if (v.masked) {
        this.revealed.add(f.name)
        return this.build()
      }
      if (v.link && 'tableName' in v.link) return openRecord(this.store, v.link.tableName, v.link.primaryKey)
      if (v.link && 'url' in v.link) return this.store.message(v.link.url, 'info', 'Link (open it in a browser)')
    }
    if (!fields.length) return this.store.flash('no link on this line (links are marked ' + glyphs().link + ')')
    if (fields.length === 1) return go(fields[0]!)
    this.store.open(new ChoiceOverlay(this.store, 'Follow which link?', fields.map((f) => ({ label: f.label, value: f, detail: cell(this.record, f.name) })), go))
  }

  currentAssociation(): AssociationGroup | undefined {
    const key = this.list.current?.key ?? ''
    if (!key.startsWith('c:')) return undefined
    return this.groups[Number(key.split(':')[1])]
  }

  currentWidgetChild(): string | undefined {
    const m = /^wc:([^:]+)(?::\d+)?$/.exec(this.list.current?.key ?? '')
    return m ? m[1] : undefined
  }

  deleteRecord(): void {
    if (this.deletedElsewhere) return this.store.flash('this record was already deleted')
    if (!permits(this.meta as never, 'delete')) return this.store.flash('you may not delete records of this table', 'error')
    this.store.confirm(`Delete ${this.meta?.label ?? this.tableName} ${this.primaryKey}${this.record?.recordLabel ? ` "${this.record.recordLabel}"` : ''}?`, () => {
      this.store.run(this.store.client!.remove(this.tableName, this.primaryKey), () => {
        history.record(this.store, changeEvent(this.store, 'Deleted', this.tableName, String(this.primaryKey)))
        this.store.flash(`deleted ${this.meta?.label ?? this.tableName} ${this.primaryKey}`)
        const c = this.cursor
        if (!c) return this.store.back()
        c.removed(c.index)
        if (c.total === 0) return this.store.back()
        this.primaryKey = undefined
        this.record = undefined
        this.load()
      })
    })
  }

  /** The record's tags (collaboration extension), shown under the header. */
  tags?: TagEntry[]

  loadTags(progress?: LoadProgress): void {
    const collab = collaborationOf(this.store)
    const pk = this.primaryKey
    if (!collab || pk === undefined) return
    const tags = collab.recordTags(this.tableName, pk)
    ;(progress ? progress.track('Tags', tags) : tags).then((t) => {
      if (this.primaryKey !== pk) return
      this.tags = t
      this.build()
      this.store.bump()
    }).catch(() => undefined)
  }

  openTags(): void {
    const collab = collaborationOf(this.store)
    if (!collab) return this.store.flash(this.store.extensions.missing('collaboration'), 'error')
    if (this.primaryKey === undefined) return
    const tableName = this.tableName
    const primaryKey = this.primaryKey
    this.store.client!.call('getRecordFeatures', { path: { tableName, primaryKey: String(primaryKey) } }).then((result) => {
      if (this.tableName !== tableName || this.primaryKey !== primaryKey) return
      const features = result.data as { features?: string[]; capabilities?: Record<string, boolean> }
      if (!features?.features?.includes('TAGS')) return this.store.flash('Tags are not enabled for this table.', 'error')
      if (features.capabilities?.tag !== true) return this.store.flash('Your role cannot tag this record.', 'error')
      this.store.open(new TagOverlay(this.store, collab, tableName, primaryKey, (t) => { this.tags = t; this.build() }))
    }).catch((error) => this.store.flash(errorText(error), 'error'))
  }

  /** Counts, follow state and the panel details of the strip and the panel (collaboration extension). */
  collabSummary?: CollabSummary
  private presenceOff?: () => void

  /** The record's collaboration client (undefined without the extension or a key). */
  collab(): RecordCollaboration | undefined {
    const client = this.store.client
    if (!client || !this.store.extensions.has('collaboration') || this.primaryKey === undefined) return undefined
    return new RecordCollaboration(this.store.extensions.registry, client, this.tableName, this.primaryKey)
  }

  loadCollab(progress?: LoadProgress): void {
    const c = this.collab()
    if (!c) return
    // who else is viewing comes from the presence source; the line redraws when it changes
    this.presenceOff ??= presenceSource().subscribe(() => { this.build(); this.store.bump() })
    const pk = this.primaryKey
    const summary = c.summary()
    ;(progress ? progress.track('Comments, files, tasks and followers', summary) : summary).then((sum) => {
      if (pk !== this.primaryKey) return
      this.collabSummary = sum
      this.build()
      this.store.bump()
    }).catch(() => undefined)
  }

  dispose(): void {
    this.progress?.cancel()
    this.presenceOff?.()
    this.presenceOff = undefined
    this.liveOff?.()
    this.liveOff = undefined
    this.liveChannel = undefined
    if (this.liveTimer) clearTimeout(this.liveTimer)
    this.liveTimer = undefined
  }

  /** The names of the others viewing this record (presence; this client is not counted). */
  viewers(): string[] {
    return presenceSource().get(this.presenceScope()).people.map((p) => `${p.name}${timesText(p)}`)
  }

  /** Opens comments, attachments, the timeline or tasks. */
  openCollab(view: CollabView): void {
    const c = this.collab()
    if (!c) return this.store.flash(this.store.extensions.missing('collaboration'), 'error')
    this.store.push(new CollabScreen(this.store, c, view, this.title(), () => this.loadCollab()))
  }

  toggleFollow(): void {
    const c = this.collab()
    if (!c) return this.store.flash(this.store.extensions.missing('collaboration'), 'error')
    toggleFollow(this.store, c, Boolean(this.collabSummary?.following), (following) => {
      this.collabSummary = { ...this.collabSummary, following }
      this.build()
    })
  }

  /** The collaboration entries (the record's actions, F9 and `a`); one disabled entry without the extension. */
  collabEntries(): MenuEntry[] {
    const c = this.collab()
    if (!this.store.extensions.has('collaboration')) return [{ section: 'Context', label: 'Collaboration', disabled: 'needs the collaboration extension' }]
    if (!c) return []
    const sum = this.collabSummary
    return [
      { section: 'Context', label: `Comments${sum?.comments !== undefined ? ` (${sum.comments})` : ''}…`, key: 'C', run: () => this.openCollab('comments') },
      { section: 'Context', label: 'Add a comment…', run: () => { this.openCollab('comments'); (this.store.screen as CollabScreen | undefined)?.add?.() } },
      { section: 'Context', label: sum?.following ? 'Stop following this record' : 'Follow this record', key: 'W', detail: sum?.following ? 'following' : 'notifies you of changes and comments', run: () => this.toggleFollow() },
      { section: 'Context', label: `Attachments${sum?.attachments !== undefined ? ` (${sum.attachments})` : ''}…`, key: 'P', run: () => this.openCollab('attachments') },
      { section: 'Context', label: 'Upload an attachment…', disabled: uploadBlocked(this.store.client!.server, this.store.extensions.all().map((e) => e.name)), run: () => uploadAttachment(this.store, c, () => { this.store.flash('uploaded'); this.loadCollab() }) },
      { section: 'Context', label: 'Timeline…', key: 'T', detail: 'changes, comments and activity', run: () => this.openCollab('timeline') },
      { section: 'Context', label: `Tasks${sum?.tasks !== undefined ? ` (${sum.tasks} open)` : ''}…`, key: 'K', run: () => this.openCollab('tasks') },
      { section: 'Context', label: 'Share preview: who could read it…', detail: 'pick people, see who can read, then send', run: () => sharePreview(this.store, c, this.title()) },
      { section: 'Context', label: viewingText(presenceSource().get(this.presenceScope()).everyone), run: () => this.showViewers() },
    ]
  }

  /** The collaboration entries in a list (a click on the panel's heading). */
  collabMenu(): void {
    const entries = this.collabEntries().filter((e) => e.run)
    this.store.open(new ChoiceOverlay<MenuEntry>(this.store, `Collaboration · ${this.title()}`, entries.map((e) => ({ label: e.label, value: e, detail: e.key ?? e.detail })), (e) => e.run?.()))
  }

  openAudits(): void {
    if (this.primaryKey !== undefined) this.store.push(new AuditScreen(this.store, this.tableName, this.primaryKey, this.record?.recordLabel))
  }

  openDeveloper(): void {
    if (this.primaryKey !== undefined) this.store.push(new DeveloperScreen(this.store, this.tableName, this.primaryKey))
  }

  recordProcesses() {
    // the qbit's Print process is offered as Print… (printer picker, job tracking) instead
    return Object.values(this.store.meta?.processes ?? {}).filter((p) => p.tableName === this.tableName && !/bulkInsert|bulkEditWithFile|bulkLoad/i.test(p.name) && !(p.name.startsWith('printingPrintRecords_') && canPrintTable(this.store, this.tableName)))
  }

  fkeys(): FKeyLabels {
    const assoc = this.currentAssociation()
    const widgetChild = !assoc ? this.currentWidgetChild() : undefined
    const f7 = assoc
      ? (this.newChildRefusal(assoc) ? null : 'NewChild')
      : widgetChild
        ? (this.newWidgetChildRefusal(widgetChild) ? null : 'NewChild')
        : (!permits(this.meta as never, 'insert') ? null : 'New')
    return { 3: null, 4: !permits(this.meta as never, 'edit') || this.deletedElsewhere ? null : 'Edit', 6: assoc || widgetChild ? 'Filter' : null, 7: f7, 8: !permits(this.meta as never, 'delete') ? null : 'Delete' }
  }

  onKey(key: Key): boolean {
    const ch = charOf(key)
    if (this.scrollList(key)) return true
    if (key.name === 'pagedown' || ch === ']' || (key.ctrl && key.name === 'n')) {
      if (this.cursor) this.step(1)
      else this.list.onKey({ name: 'pagedown', sequence: '' })
      return true
    }
    if (key.name === 'pageup' || ch === '[') {
      if (this.cursor) this.step(-1)
      else this.list.onKey({ name: 'pageup', sequence: '' })
      return true
    }
    switch (key.name) {
      case 'f4': if (this.deletedElsewhere) this.store.flash('this record was deleted: it cannot be edited', 'error')
        else if (this.primaryKey !== undefined) openForm(this.store, this.tableName, { mode: 'edit', primaryKey: this.primaryKey, tableVariant: this.tableVariant }); return true
      case 'f7': {
        const a = this.currentAssociation()
        const w = !a ? this.currentWidgetChild() : undefined
        if (a) this.newChild(a)
        else if (w) this.newWidgetChild(w)
        else openForm(this.store, this.tableName, { mode: 'create' })
        return true
      }
      case 'f6':
        if (!this.viewAllFocused(true)) this.store.flash('F6 filters a child list: move the cursor onto one first')
        return true
      case 'f8': this.deleteRecord(); return true
      default: break
    }
    if (this.list.onKey(key)) return true
    if (!this.store.singleKeys) return false
    switch (ch) {
      case 'e': return this.onKey({ name: 'f4', sequence: '' })
      case 'c': if (this.primaryKey !== undefined) openForm(this.store, this.tableName, { mode: 'copy', primaryKey: this.primaryKey, tableVariant: this.tableVariant }); return true
      case 'd': this.deleteRecord(); return true
      case 'n': openForm(this.store, this.tableName, { mode: 'create' }); return true
      case 'r': this.refresh(); return true
      case 'l': this.list.current?.action?.(); return true
      case 'O': this.openInNewTab(); return true
      case 'A': this.openAudits(); return true
      case 't': case 'C': case 'P': case 'T': case 'K': case 'W': return this.collabKey(ch)
      case 'D': this.openDeveloper(); return true
      case 'V': if (!this.viewRowFile()) this.showValue(); return true
      case 'o': if (!this.viewRowFile()) this.store.flash('o views a file: move to a file field first'); return true
      case 'Z': {
        const entry = this.shareEntry()[0]
        if (!entry) return false
        if (entry.disabled) this.store.flash(entry.disabled, 'error')
        else entry.run?.()
        return true
      }
      case 'a': actionsOverlay(this.store, this); return true
      case 'p': printScreen(this.store); return true
      default: return false
    }
  }

  /** Share (shareable tables): only the owner may share; others see why. */
  shareEntry(): MenuEntry[] {
    const state = shareState(this.store, this.meta as never, this.record as never)
    if (!state.offered) return []
    return [{ section: 'Context', label: 'Share with users and groups', key: 'Z', command: 'share', disabled: state.disabled, run: () => openShareDialog(this.store, this.meta as never, this.primaryKey!, this.title()) }]
  }

  menu(): MenuEntry[] {
    const out: MenuEntry[] = [
      { section: 'Context', label: 'Edit this record', key: 'F4 e', disabled: permits(this.meta as never, 'edit') ? undefined : 'you may not edit records of this table', run: () => this.onKey({ name: 'f4', sequence: '' }) },
      { section: 'Context', label: 'Copy into a new record', key: 'c', disabled: permits(this.meta as never, 'insert') ? undefined : 'copying needs permission to create records', run: () => openForm(this.store, this.tableName, { mode: 'copy', primaryKey: this.primaryKey }) },
      { section: 'Context', label: 'Delete this record', key: 'F8 d', disabled: permits(this.meta as never, 'delete') ? undefined : 'you may not delete records of this table', run: () => this.deleteRecord() },
      { section: 'Context', label: `New ${this.meta?.label ?? this.tableName}`, key: 'F7 n', run: () => openForm(this.store, this.tableName, { mode: 'create' }) },
      { section: 'Context', label: 'Next record', key: 'PgDn ] Ctrl+N', disabled: this.cursor ? undefined : 'not opened from a list', run: () => this.step(1) },
      { section: 'Context', label: 'Previous record', key: 'PgUp [', disabled: this.cursor ? undefined : 'not opened from a list', run: () => this.step(-1) },
      { section: 'Context', label: this.childUnderCursor() ? 'Open the child row under the cursor in a new tab' : 'Open this record in a new tab', key: 'O', run: () => this.openInNewTab() },
      { section: 'Context', label: 'Refresh', key: 'F5 r', run: () => this.refresh() },
      ...this.shareEntry(),
      { section: 'Context', label: `View settings (columns, label width, child list rows${this.store.extensions.has('collaboration') ? ', collaboration panel' : ''})`, key: 'v', run: () => { const o = this.viewSettings(); if (o) this.store.open(o) } },
      { section: 'Context', label: 'Copy as a CLI command', detail: `qqq ${this.cliEquivalent()}`, run: () => this.store.showCli(`qqq ${this.cliEquivalent()}`) },
    ]
    for (const group of this.groups) {
      const child = this.childMeta.get(group.table)
      for (const r of (group.records as QueryRecord[]).slice(0, 30)) {
        for (const f of Object.values(child?.fields ?? {})) {
          const v = valueText(f as FieldMeta, r as never, {})
          if (isBlob(r, f)) {
            const childPk = String(r.values?.[child!.primaryKeyField] ?? '')
            out.push({ section: 'Context', label: `View ${f.label} of ${group.label} ${r.recordLabel ?? ''}`.trim(), run: () => viewBlob(this.store, r, group.table, childPk, f) })
            out.push({ section: 'Context', label: `Save ${f.label} of ${group.label} ${r.recordLabel ?? ''}`.trim(), run: () => saveBlob(this.store, r, group.table, childPk, f) })
          } else if (v.file?.route) {
            const route = v.file.route
            const fileName = v.file.fileName
            out.push({ section: 'Context', label: `View ${f.label} of ${group.label} ${r.recordLabel ?? ''}`.trim(), detail: fileName, run: () => this.store.run(this.store.client!.call('downloadRecordFieldFile', { path: route }), (res) => { const b = res.bytes ?? new TextEncoder().encode(String(res.data ?? '')); void viewFile(this.store, { name: fileName, bytes: b, contentType: res.contentType }).catch((e) => this.store.error(e)) }) })
            out.push({ section: 'Context', label: `Save ${f.label} of ${group.label} ${r.recordLabel ?? ''}`.trim(), detail: v.file.fileName, run: () => saveFile(this.store, `Save ${v.file!.fileName}`, v.file!.fileName, (p) => this.store.run(this.store.client!.call('downloadRecordFieldFile', { path: route }), (res) => { const b = res.bytes ?? new TextEncoder().encode(String(res.data ?? '')); this.store.message(`Saved ${saveDownload(p, b, { explicit: true })} (${b.length} bytes).`) })) })
          }
        }
      }
      out.push({ section: 'Context', label: `New ${group.label} for this record`, key: 'F7', disabled: this.newChildRefusal(group), run: () => this.newChild(group) })
      out.push({ section: 'Context', label: `List all ${group.label} of this record`, detail: 'Enter on the title; F6 filters', run: () => this.viewAllChildren(group) })
    }
    // childRecordList widgets the table does not expose as associations
    for (const s of this.meta?.sections ?? []) {
      const w = s.widgetName
      if (!w || !this.isChildListWidget(w) || !this.childWidgetData(w)) continue
      out.push({ section: 'Context', label: `New ${s.label} for this record`, key: 'F7', disabled: this.newWidgetChildRefusal(w), run: () => this.newWidgetChild(w) })
      out.push({ section: 'Context', label: `List all ${s.label} of this record`, detail: 'Enter on the title; F6 filters', run: () => this.viewAllWidgetChildren(w) })
      out.push({ section: 'Context', label: `${s.label}: widget actions (reload, export)`, run: () => this.widgetViews.get(w)?.actionsMenu() })
    }
    const tableNames = Object.keys(this.store.meta?.tables ?? {})
    for (const f of Object.values(this.meta?.fields ?? {})) {
      if (!this.record) break
      const v = valueText(f as FieldMeta, this.record as never, { tableNames })
      if (v.link) out.push({ section: 'Context', label: `Follow ${f.label}`, detail: cell(this.record, f.name), run: () => this.follow([f]) })
      if (v.file) {
        out.push({ section: 'Context', label: `View ${f.label}`, key: 'o', detail: v.file.fileName, run: () => this.viewField(f) })
        out.push({ section: 'Context', label: `Download ${f.label}`, detail: v.file.fileName, run: () => this.download(f) })
      } else if (isBlob(this.record, f)) {
        out.push({ section: 'Context', label: `View ${f.label}`, key: 'o', detail: blobText(this.record, f.name), run: () => this.viewField(f) })
        out.push({ section: 'Context', label: `Save ${f.label}`, detail: blobText(this.record, f.name), run: () => saveBlob(this.store, this.record!, this.tableName, String(this.primaryKey), f) })
      }
      if (v.masked) out.push({ section: 'Context', label: `Reveal ${f.label}`, run: () => this.follow([f]) })
    }
    for (const p of this.recordProcesses()) out.push({ section: 'Context', label: `Run ${p.label} on this record`, run: () => openProcess(this.store, p.name, { recordIds: [String(this.primaryKey)] }) })
    out.push({ section: 'Context', label: this.store.extensions.has('printing') ? 'Print… (a record sheet)' : 'Print… (saves the screen as a file: no printing on this server)', key: 'p Ctrl+P', command: 'print', run: () => printScreen(this.store) })
    if (this.store.extensions.has('collaboration')) out.push({ section: 'Context', label: 'Tags…', key: 't', command: 'tags', detail: this.tags?.map((x) => x.label).join(', '), run: () => this.openTags() })
    out.push(...this.collabEntries())
    out.push({ section: 'Context', label: 'Whole value of the field under the cursor', key: 'V', run: () => this.showValue() })
    out.push({ section: 'Context', label: 'Audit history', key: 'A', command: 'audits', run: () => this.openAudits() })
    out.push({ section: 'Context', label: 'Developer: security, events, scripts, JSON, metadata, audits, APIs', key: 'D', command: 'dev', run: () => this.openDeveloper() })
    return out
  }

  /** The label width when none is saved: the longest label of the shown fields, 8 to 28 cells. */
  autoLabelWidth(): number {
    const meta = this.meta
    if (!meta) return 20
    return Math.min(28, Math.max(8, ...Object.values({ ...meta.fields, ...Object.fromEntries((meta.sections ?? []).flatMap((x) => x.fieldNames ?? []).filter((n) => this.fullMeta?.fields[n]).map((n) => [n, this.fullMeta!.fields[n]!])) }).map((f) => f.label.length + 1)))
  }

  viewSettings(): Overlay | undefined {
    return new RecordViewSettingsOverlay(this.store, this.meta?.label ?? this.tableName, `record:${this.tableName}`, this.autoLabelWidth(), readChildRows(this.store.status.profile || undefined), this.store.extensions.has('collaboration'), () => this.build())
  }

  /** The whole value of the field(s) on the row under the cursor, wrapped in a dialog (field rows cut values with …). */
  showValue(): void {
    const names = this.rowFields.get(this.list.current?.key ?? '')
    const rec = this.record
    const fields = (names ?? []).map((n) => this.meta?.fields[n] ?? this.fullMeta?.fields[n]).filter((f): f is FieldMetaData => Boolean(f))
    if (!rec || !fields.length) return this.store.flash('V shows the whole value of a field row: move to a field first')
    const text = (f: FieldMetaData) => fieldCell(rec, f) || '(empty)'
    if (fields.length === 1) return this.store.message(text(fields[0]!), 'info', fields[0]!.label)
    this.store.message(fields.map((f) => `${f.label}: ${text(f)}`).join('\n\n'), 'info', fields.map((f) => f.label).join(' · '))
  }

  render(width: number, height: number, focused: boolean) {
    if (width !== this.width) {
      this.width = width
      this.build()
    }
    const t = theme()
    // dropped whole from the highest `drop` when the width is short (A and D first), never cut mid-key
    const hint: KeyToken[] = [
      ...(this.cursor ? [{ text: this.cursor.describe(), drop: 2 }, { text: 'PgDn/PgUp next/previous', drop: 1 }] : []),
      { text: 'a actions', drop: 1 }, { text: this.fileFields().length ? 'o views the file' : 'V whole value', drop: 2 }, { text: 'A audits', drop: 3 }, { text: 'D developer', drop: 3 },
      { text: `Enter follows ${glyphs().link} or opens a child`, drop: 2 }, { text: 'Esc back' },
    ]
    const collab = this.store.extensions.has('collaboration')
    const side = this.hasPanel(width)
    const listWidth = this.listWidth(width)
    const notice = this.liveNotice
    const listHeight = Math.max(1, height - 3 - (collab ? 1 : 0) - (notice ? 1 : 0))
    const state = collab ? this.collabState() : undefined
    const others = state?.everyone?.some((p) => !p.self) ?? false
    const strip = state ? fitStrip(stripSegments(state, side), width - 2) : []
    const tone = { head: t.acc, fg: t.fg, dim: t.dim, accent: t.warn }
    const panel = side && state ? panelRows(state, PANEL_WIDTH - 1, listHeight) : []
    return (
      <Panel title={`${this.meta?.label ?? this.tableName} › ${this.title()}`} width={width} height={height} focused={focused}>
        {notice ? <text flexShrink={0} wrapMode="none" fg={t.warn}>{pad(` ${notice.text}${this.deletedElsewhere ? '' : notice.reloaded ? ' · reloaded' : ' · R reloads'}`, width - 2)}</text> : null}
        {side && state ? (
          <box flexDirection="row" height={listHeight} flexShrink={0}>
            <box flexDirection="column" width={listWidth} flexShrink={0}>{this.list.view(listWidth, listHeight, focused)}</box>
            <box flexDirection="column" width={PANEL_WIDTH} flexShrink={0}>
              {Array.from({ length: listHeight }, (_, i) => {
                const row = panel[i]
                const line = <text key={i} flexShrink={0} wrapMode="none"><span fg={t.border}>{glyphs().border?.vertical ?? '│'}</span><span fg={row ? tone[row.tone] : t.fg}>{row?.tone === 'head' ? <strong>{row.text}</strong> : row?.text ?? pad('', PANEL_WIDTH - 1)}</span></text>
                return row?.key ? <Zone key={i} onClick={() => { this.collabKey(row.key!) }}>{line}</Zone> : line
              })}
            </box>
          </box>
        ) : this.list.view(listWidth, listHeight, focused)}
        {state ? this.stripView(strip, width - 2, others) : null}
        <text flexShrink={0} wrapMode="none" fg={t.dim}>{hintLine(hint, width - 2)}</text>
      </Panel>
    )
  }

  /** The collaboration strip: dim, counts and names in normal weight, an accent when others are here; each segment is a click zone. */
  stripView(placed: PlacedSegment[], width: number, others: boolean) {
    const t = theme()
    const base = others ? t.acc2 : t.dim
    const spans = placed.flatMap((seg, i) => [
      ...(i ? [<span key={`s${i}`} fg={t.dim}>{' · '}</span>] : []),
      ...seg.parts.map((p, k) => <span key={`${i}:${k}`} fg={p.em ? (others && seg.key === 'viewing' ? t.warn : t.fg) : base}>{p.text}</span>),
    ])
    const used = placed.length ? placed[placed.length - 1]!.x + placed[placed.length - 1]!.width : 1
    return (
      <Zone onClick={(e) => { const seg = segmentAt(placed, e.x); if (seg) this.collabKey(seg.key) }}>
        <text flexShrink={0} wrapMode="none"><span>{' '}</span>{spans}<span>{' '.repeat(Math.max(0, width - used))}</span></text>
      </Zone>
    )
  }
}
