/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The TUI's view of one server, entirely through the kernel: every call is a UI API operation by
 * id (callOperation), metadata comes through the kernel's on-disk cache, and authentication is the
 * kernel's login fetch. Tests construct it with a fake fetch.
 */

import { retryingFetch, type RetryInfo, type RetryOptions } from './retry'
import { callOperation, getMetaData, getTableMetaData, invalidateMetaData, terminalMetaDataScope, type CallInput, type CallResult, type MetaDataDocument, type ProcessMeta, type QueryFilter, type QueryRecord } from '@qrun-io/qqq-core'

export const TUI_VERSION = '0.1.0-dev'
export const TUI_CHANNEL = `tui/qqq ${TUI_VERSION}`

export type Json = Record<string, unknown>

export interface FieldMetaData {
  name: string
  label: string
  type: string
  isRequired?: boolean
  isEditable?: boolean | null
  isHidden?: boolean
  isHeavy?: boolean
  possibleValueSourceName?: string | null
  adornments?: Array<{ type: string; values?: Json }> | null
  helpContents?: Array<{ contentAsText?: string; content?: string; roles?: string[] | null }> | null
  [key: string]: unknown
}

export interface SectionMetaData {
  name: string
  label: string
  tier?: string
  fieldNames?: string[]
  hidden?: boolean
  widgetName?: string
  [key: string]: unknown
}

export interface Association {
  name: string
  associatedTableName: string
  join?: { name?: string; type?: string; leftTable?: string; rightTable?: string; joinOns?: Array<{ leftField: string; rightField: string }> }
  label?: string
}

export interface TableMetaData {
  name: string
  label: string
  primaryKeyField: string
  fields: Record<string, FieldMetaData>
  sections?: SectionMetaData[]
  associations?: Association[] | null
  capabilities?: string[]
  insertPermission?: boolean
  editPermission?: boolean
  deletePermission?: boolean
  helpContents?: Array<{ contentAsText?: string }> | null
  [key: string]: unknown
}

export type AppSectionRole = 'PRIMARY' | 'HISTORY' | 'SETTINGS' | 'GROUP'

export interface AppSectionMetaData {
  name?: string
  label?: string
  role?: AppSectionRole | string
  collapsedByDefault?: boolean
  tables?: string[]
  processes?: string[]
  reports?: string[]
  apps?: string[]
}

export interface AppTreeNode {
  type: string
  name: string
  label: string
  navLabel?: string
  keywords?: string[]
  children?: AppTreeNode[]
  sectionRole?: AppSectionRole
  collapsedByDefault?: boolean
}

export interface VersionInfo {
  apiVersion: string
  features?: string[]
  extensions?: Array<{ name: string; version: string; pathPrefix?: string; description?: string }>
}

export class TuiClient {
  readonly server: string
  /** The fetch every request goes through: idempotent reads are retried on connection trouble (retry.ts). */
  readonly fetch: typeof fetch
  /** The fetch as given, without retries. */
  private readonly baseFetch: typeof fetch
  private readonly retryOptions: RetryOptions | false
  /** Told before each retry of a read (the store shows it on the status line). */
  onRetry?: (info: RetryInfo) => void
  private readonly useCache: boolean
  // Signal-bound screens share the parent's cache and invalidation boundary.
  private cache = { scope: '', generation: 0, tables: new Map<string, TableMetaData>(), processes: new Map<string, ProcessMeta>() }
  metaDataFetchedAt?: number

  constructor(options: { server: string; fetch: typeof fetch; profile?: string; useCache?: boolean; retry?: RetryOptions | false }) {
    this.server = options.server
    this.cache.scope = terminalMetaDataScope(options.profile ?? 'default')
    this.baseFetch = options.fetch
    this.retryOptions = options.retry ?? {}
    const retry = this.retryOptions
    this.fetch = retry === false ? options.fetch : retryingFetch(options.fetch, () => ({ ...retry, onRetry: (info) => (retry.onRetry ?? this.onRetry)?.(info) }))
    this.useCache = options.useCache ?? true
  }

  /** Told after each record update or delete this client sends (the store uses it to tell its own change events from others'). */
  onWrite?: (table: string, primaryKey: unknown) => void

  call(id: string, input: CallInput = {}): Promise<CallResult> {
    const result = callOperation(this.server, id, input, this.fetch)
    if ((id === 'updateRecord' || id === 'deleteRecord') && input.path?.tableName !== undefined) {
      const path = input.path as Record<string, unknown>
      return result.then((r) => { this.onWrite?.(String(path.tableName), path.primaryKey); return r })
    }
    return result
  }

  async data<T = Json>(id: string, input: CallInput = {}): Promise<T> {
    return (await this.call(id, input)).data as T
  }

  version(): Promise<VersionInfo> {
    return this.data<VersionInfo>('getVersion')
  }

  private cacheOptions(refresh: boolean) {
    const generation = this.cache.generation
    return { scope: this.cache.scope, refresh, current: () => generation === this.cache.generation }
  }

  async metaData(refresh = false): Promise<MetaDataDocument> {
    const options = this.cacheOptions(refresh)
    const doc = this.useCache ? await getMetaData(this.server, this.fetch, options) : await this.data<MetaDataDocument>('getMetaData')
    if (options.current()) this.metaDataFetchedAt = Date.now()
    return doc
  }

  async tableMeta(table: string, refresh = false): Promise<TableMetaData> {
    if (!refresh && this.cache.tables.has(table)) return this.cache.tables.get(table)!
    const options = this.cacheOptions(refresh)
    const meta = this.useCache ? await getTableMetaData<TableMetaData>(this.server, table, this.fetch, options) : await this.data<TableMetaData>('getTableMetaData', { path: { tableName: table } })
    if (options.current()) this.cache.tables.set(table, meta)
    return meta
  }

  async processMeta(name: string): Promise<ProcessMeta> {
    if (this.cache.processes.has(name)) return this.cache.processes.get(name)!
    const { current } = this.cacheOptions(false)
    const meta = await this.data<ProcessMeta>('getProcessMetaData', { path: { processName: name } })
    if (current()) this.cache.processes.set(name, meta)
    return meta
  }

  /** A client whose requests stop when the signal aborts (a screen that was left). */
  withSignal(signal: AbortSignal): TuiClient {
    // built on the fetch as given, so retries are not stacked; a cancelled screen stops retrying
    const base = this.baseFetch
    const child = new TuiClient({ server: this.server, fetch: ((input: RequestInfo | URL, init?: RequestInit) => base(input, { ...init, signal })) as typeof fetch, useCache: this.useCache, retry: this.retryOptions === false ? false : { ...this.retryOptions, signal } })
    child.cache = this.cache
    child.onRetry = (info) => this.onRetry?.(info)
    return child
  }

  clearCaches(): void {
    this.cache.generation++
    this.cache.tables.clear()
    this.cache.processes.clear()
  }

  /** Invalidate both layers before the next forced metadata read. */
  invalidateMetadata(): boolean {
    this.clearCaches()
    return !this.useCache || invalidateMetaData(this.server)
  }

  async query(table: string, filter: QueryFilter): Promise<QueryRecord[]> {
    return ((await this.data<{ records?: QueryRecord[] }>('queryTable', { path: { tableName: table }, json: { filter } })).records ?? [])
  }

  async count(table: string, filter: QueryFilter): Promise<number> {
    return Number((await this.data<{ count?: number }>('countTable', { path: { tableName: table }, json: { filter } })).count ?? 0)
  }

  async record(table: string, primaryKey: unknown, associations = false, tableVariant?: string): Promise<QueryRecord & { associatedRecords?: Record<string, QueryRecord[]> }> {
    const query: Record<string, string> = {}
    if (associations) query.includeAssociations = 'true'
    if (tableVariant) query.tableVariant = tableVariant
    const data = await this.data<Json>('getRecord', { path: { tableName: table, primaryKey: String(primaryKey) }, query: Object.keys(query).length ? query : undefined })
    return (data.record ?? data) as QueryRecord
  }

  async insert(table: string, values: Json): Promise<QueryRecord> {
    const data = await this.data<Json>('insertRecord', { path: { tableName: table }, json: values })
    return (data.record ?? data) as QueryRecord
  }

  async update(table: string, primaryKey: unknown, values: Json): Promise<QueryRecord> {
    const data = await this.data<Json>('updateRecord', { path: { tableName: table, primaryKey: String(primaryKey) }, json: values })
    return (data.record ?? data) as QueryRecord
  }

  async remove(table: string, primaryKey: unknown): Promise<void> {
    await this.call('deleteRecord', { path: { tableName: table, primaryKey: String(primaryKey) } })
  }

  async export(table: string, format: string, filter: QueryFilter, fieldNames?: string[]): Promise<{ bytes: Uint8Array; contentType: string }> {
    const result = await this.call('exportTable', { path: { tableName: table }, json: { format, filter, fieldNames } })
    const bytes = result.bytes ?? new TextEncoder().encode(typeof result.data === 'string' ? result.data : JSON.stringify(result.data))
    return { bytes, contentType: result.contentType }
  }

  widget(name: string, input: Json = {}): Promise<Json> {
    return this.data<Json>('getWidgetData', { path: { widgetName: name }, json: input })
  }

  async ping(): Promise<number> {
    const t = performance.now()
    await this.call('getVersion')
    return performance.now() - t
  }
}
