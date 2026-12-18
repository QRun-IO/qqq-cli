/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The assistant extension (qbit-assistant, `/qqq/v1/assistant`) for both heads: feature probe
 * (`GET /config`), conversations (list, open, create, update/writeMode/rename/pin/archive/read,
 * delete), streamed turns with idle-timeout recovery and `/turns/{id}/events?after={seq}` resume,
 * server-side turn cancel, active turn discovery, pending write actions (get, confirm, reject),
 * message feedback, file attachment uploads, and data-access explanations.
 *
 * A question is sent the way the Next UI's panel sends it: `POST /conversations` with the page
 * context, then `POST /conversations/{id}/turns` with `{ text, pageContext, concurrency }`. The
 * context is a hint the server never trusts: `{ route, tableName, recordId?, filter?, selectedIds?,
 * attachments? }` where route is the web UI path (`/app/{table}` or `/app/{table}/{id}`).
 *
 * The stream's events are folded into an {@link AssistantAnswer}: text, notices, numbers, links,
 * tool steps, structured renders (`pending_action`, `records`, `record`, `count`, `history`,
 * `widget`), presentations (`metrics`, `table`, `chart`, `filterLinks`, `recordLinks`, `actions`),
 * and navigation events. Links are app paths (`/app/...`); {@link parseAppHref} turns one into the
 * table, record id and filter a client opens.
 */

import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import { buildUrl, type CallInput, type CallResult } from '../api/call.js'
import { operation } from '../api/operations.js'
import type { ExtensionRegistry } from './registry.js'

export const ASSISTANT = 'assistant'

type Json = Record<string, unknown>

/** How the module reaches the server: the kernel's callOperation, plus a fetch for the event stream. */
export interface AssistantTransport {
  call(id: string, input: CallInput): Promise<CallResult>
  /** An authenticated fetch (the stream is read as it arrives, not through callOperation). */
  fetch: typeof fetch
  /** The server origin. */
  baseUrl: string
}

/** A file attached in the assistant panel (already uploaded via `POST /uploads`). */
export interface AssistantAttachment {
  uploadRef: string
  fileName?: string
  /** Display-only; omitted when sent in a turn's `pageContext`. */
  sizeBytes?: number
  /** Display-only; omitted when sent in a turn's `pageContext`. */
  contentType?: string
}

/** The server response from `POST /qqq/v1/uploads`. */
export interface AssistantUploadRef {
  ref: string
  fileName: string
  sizeBytes: number
  contentType: string
  expiresAt?: string
}

/** How the panel offers attaching files. */
export interface AssistantAttachmentPolicy {
  enabled: boolean
  /** True when the server reads attachments broadly (`features.attachments`); false for bulk-load CSV/Excel fallback. */
  reads: boolean
  title: string
  maxBytes?: number
  types?: string[]
}

/** Most files attached to one conversation at a time. */
export const MAX_ASSISTANT_ATTACHMENTS = 5

/** The page a question is asked from (sent as a hint). */
export interface AssistantPageContext {
  route?: string
  tableName?: string
  recordId?: string | number
  /** A QQueryFilter as JSON. */
  filter?: Json
  selectedIds?: Array<string | number>
  attachments?: AssistantAttachment[]
}

/** Server feature flags announced on `GET /assistant/config`. */
export interface AssistantConfigFeatures {
  writes?: boolean
  pendingActions?: boolean
  writeMode?: boolean
  autoConfirm?: boolean
  attachments?: boolean
}

/** User preferences announced on `GET /assistant/config`. */
export interface AssistantConfigPreferences {
  defaultWriteMode?: boolean
  autoConfirmLowRisk?: boolean
}

/** What `GET /config` says, plus whether the extension is installed at all. */
export interface AssistantConfigView {
  installed: boolean
  enabled: boolean
  /** DISABLED, NOT_CONFIGURED, NO_PERMISSION or KILL_SWITCH. */
  reason?: string
  /** The server's sentence about the reason (assistant 1.7.0+), else the client's. */
  message?: string
  model?: string
  shortcut?: string
  displayName?: string
  greeting?: string
  starterPrompts: string[]
  limits?: Json
  features?: AssistantConfigFeatures
  preferences?: AssistantConfigPreferences
  conversationsTable?: string
  /** The body as received. */
  raw?: Json
}

/** Lifecycle of a conversation. */
export type AssistantConversationStatus = 'ACTIVE' | 'ARCHIVED'

/** One conversation (own conversations only). */
export interface AssistantConversation {
  id: number
  title: string | null
  status: AssistantConversationStatus
  pinned: boolean
  lastMessageAt: string | null
  unreadCount: number
  running?: boolean
  createDate: string
  writeMode?: boolean
}

/** Body of `PATCH /assistant/conversations/{id}`. */
export interface AssistantConversationUpdate {
  title?: string
  pinned?: boolean
  status?: AssistantConversationStatus
  writeMode?: boolean
  read?: boolean
}

/** How sending during an answer affects existing turns. */
export type AssistantConcurrency = 'supersede' | 'concurrent'

/** The server's current stage of an answer. */
export type AssistantPhase = 'thinking' | 'tool' | 'writing'

/** A running turn discovered via `GET /assistant/turns/active`. */
export interface ActiveAssistantTurn {
  turnId: number
  conversationId: number
  assistantMessageId: number
  userMessageId: number
  status: 'RUNNING' | 'CANCELLING'
  phase: AssistantPhase
  startedAt: string
  heartbeatAt: string
  elapsedMs: number
  live: boolean
  concurrencyMode: AssistantConcurrency
}

/** Feedback payload for `POST /assistant/messages/{id}/feedback`. */
export interface AssistantFeedback {
  rating: 1 | -1
  reason?: string
  comment?: string
}

/** A destination the answer refers to: a record, or a table (optionally filtered). */
export interface AssistantLink {
  label: string
  href: string
  kind: 'record' | 'table' | 'page'
  tableName?: string
  recordId?: string
}

/** A number in the answer: a record count or a presentation metric. */
export interface AssistantNumber {
  label: string
  value: string
  href?: string
}

/** One tool the assistant used. */
export interface AssistantToolUse {
  toolCallId?: string
  name: string
  summary: string
  outcome?: string
}

/** One record of a set pending action acts on. */
export interface AssistantPendingActionRecord {
  id: string | number
  label: string
  href?: string
}

/** One field change proposed in a pending action. */
export interface AssistantPendingActionChange {
  field: string
  label: string
  value: string | null
}

/** A write the assistant proposed; nothing changes until the user confirms it. */
export interface AssistantPendingActionRender {
  type: 'pending_action'
  actionId: number
  toolName: 'create_record' | 'update_record' | 'delete_record' | string
  actionKind?: string
  processName?: string
  processLabel?: string
  tableName: string
  tableLabel: string
  recordId?: string | null
  summary: string
  changes: AssistantPendingActionChange[]
  href?: string
  recordCount?: number
  records?: AssistantPendingActionRecord[]
}

/** A pending action's live state on the server. */
export type AssistantPendingActionStatus = 'PREPARING' | 'PENDING' | 'RUNNING' | 'EXECUTED' | 'FAILED' | 'REJECTED' | 'EXPIRED'

export interface AssistantPendingAction {
  id: number
  /** Returned by the individual action endpoint for a currently authorized review. */
  changes?: AssistantPendingActionChange[]
  status: AssistantPendingActionStatus
  toolName: string
  tableName: string
  recordId?: string | null
  summary: string
  httpStatus?: number | null
  resultSummary?: string | null
  expiresAt?: string | null
  outcome?: string
  message?: string
  href?: string
  recordCount?: number | null
  records?: AssistantPendingActionRecord[] | null
}

/** Rows of a query, rendered as an inline table. */
export interface AssistantRecordsRender {
  type: 'records'
  tableName: string
  tableLabel: string
  columns: Array<{ name: string; label: string }>
  rows: Array<{ id: string | number; href: string; values: Record<string, string | null> }>
  totalCount?: number
  truncated: boolean
  openHref: string
}

/** One record's fields. */
export interface AssistantRecordRender {
  type: 'record'
  tableName: string
  tableLabel: string
  id: string | number
  href: string
  fields: Array<{ name: string; label: string; value: string | null }>
}

/** A record count. */
export interface AssistantCountRender {
  type: 'count'
  tableName: string
  tableLabel: string
  count: number
  openHref: string
}

/** One audit entry of a record's history. */
export interface AssistantHistoryEntry {
  timestamp: string
  user: string
  message: string
  details: Array<{ field: string; oldValue: string | null; newValue: string | null; truncated: boolean }>
}

/** A record's change history. */
export interface AssistantHistoryRender {
  type: 'history'
  tableName: string
  recordId: string | number
  entries: AssistantHistoryEntry[]
}

/** A widget payload rendered by the assistant. */
export interface AssistantWidgetRender {
  type: 'widget'
  widgetName: string
  label: string
  widgetType: string
  data: Json
}

/** Structured tool-result render payload. */
export type AssistantRender =
  | AssistantRecordsRender
  | AssistantRecordRender
  | AssistantCountRender
  | AssistantHistoryRender
  | AssistantWidgetRender
  | AssistantPendingActionRender

/** A presentation table block. */
export interface AssistantPresentationTable {
  kind: 'table'
  title?: string
  columns: Array<{ key: string; label: string; align?: 'left' | 'center' | 'right' }>
  rows: Array<{
    cells: Record<string, string | number | boolean | null>
    display?: Record<string, string>
    href?: string
  }>
}

/** A presentation chart block. */
export interface AssistantPresentationChart {
  kind: 'chart'
  chartType: 'bar' | 'pie' | 'line' | string
  title?: string
  points: Array<{ label: string; value: number; display?: string; href?: string }>
}

/** Either sends a follow-up prompt or opens an app href. */
export type AssistantPresentationAction =
  | { label: string; prompt: string; href?: never }
  | { label: string; href: string; prompt?: never }

export type AssistantPresentationBlock =
  | { kind: 'metrics'; items: Array<{ label: string; value: string | number; display?: string; href?: string }> }
  | AssistantPresentationTable
  | AssistantPresentationChart
  | { kind: 'filterLinks'; items: Array<{ label: string; tableName: string; href: string }> }
  | { kind: 'recordLinks'; items: Array<{ label: string; tableName: string; recordId: string | number; href: string }> }
  | { kind: 'actions'; items: AssistantPresentationAction[] }

/** Structured presentation payload from `present_results`. */
export interface AssistantPresentationPart {
  type: 'presentation'
  summary: string
  markdown: string
  blocks: AssistantPresentationBlock[]
}

/** One persisted message from `GET /assistant/conversations/{id}`. */
export interface AssistantStoredMessage {
  id: number
  role: 'USER' | 'ASSISTANT' | 'SYSTEM_NOTICE'
  status: 'STREAMING' | 'COMPLETE' | 'CANCELLED' | 'ERROR'
  turnId: number | null
  createDate: string
  parts: Json[]
}

/** `GET /assistant/conversations/{id}`. */
export interface AssistantConversationDetail {
  conversation: AssistantConversation
  messages: AssistantStoredMessage[]
}

/** One operation verdict from `GET /assistant/access`. */
export interface AssistantAccessOperation {
  tool: string
  operation: string
  allowed: boolean
  reason: string
}

/** One table entry from `GET /assistant/access`. */
export interface AssistantAccessTable {
  table: string
  label: string
  dataAccess: string
  dataAccessSource: string
  ui: { visible: boolean; read: boolean; insert: boolean; edit: boolean; delete: boolean }
  operations: AssistantAccessOperation[]
}

/** `GET /assistant/access`. */
export interface AssistantAccessReport {
  tables: AssistantAccessTable[]
}

/** A finished (or running / stopped) answer. */
export interface AssistantAnswer {
  conversationId: number
  turnId?: number
  messageId?: number
  text: string
  status: 'COMPLETE' | 'CANCELLED' | 'ERROR' | 'RUNNING'
  error?: { code: string; message: string }
  notices: Array<{ level: string; text: string }>
  numbers: AssistantNumber[]
  links: AssistantLink[]
  tools: AssistantToolUse[]
  usage?: { inputTokens?: number; outputTokens?: number; costMicros?: number }
  /** Milliseconds from sending to the end of the stream. */
  elapsedMs?: number
  /** Current server phase while running (`thinking`, `tool`, `writing`). */
  phase?: AssistantPhase
  /** Label for the active phase or tool. */
  phaseLabel?: string
  /** Last SSE sequence number applied (for deduplication and resume). */
  lastSeq?: number
  /** Proposed writes waiting for user confirmation. */
  pendingActions?: AssistantPendingActionRender[]
  /** Structured tool-result renders (`records`, `record`, `history`, `widget`, `count`, `pending_action`). */
  renders?: AssistantRender[]
  /** Structured `presentation` parts (`present_results`). */
  presentations?: AssistantPresentationPart[]
  /** Follow-up prompt actions offered by a `presentation` part. */
  promptActions?: Array<{ label: string; prompt: string }>
  /** App routes emitted by `ui.navigate`. */
  navigations?: string[]
}

/** One parsed stream event (the JSON data, with its type). */
export interface AssistantEvent extends Json {
  type: string
  seq?: number
}

/** Client-side wording for each reason, used when the server sends no message (before 1.7.0). */
export const ASSISTANT_REASON_TEXT: Record<string, string> = {
  DISABLED: 'The assistant is turned off for this application.',
  NOT_CONFIGURED: 'No model provider is configured on this server (an administrator adds one on Assistant > Providers).',
  NO_PERMISSION: 'You do not have access to the assistant.',
  KILL_SWITCH: 'The assistant has been turned off by an administrator.',
}

/** The most links and numbers an answer keeps (a records render can list many rows). */
const MAX_LINKS = 40

/** Default idle timeout before reconnecting a silent stream (three missed 15 s pings). */
export const ASSISTANT_STREAM_IDLE_TIMEOUT_MS = 45_000

/**
 * Splits a server-sent event stream into events. Feed it text as it arrives; it returns the events
 * completed by that text. Comments and pings are dropped; a frame's `event:` name is the type when
 * its JSON has none, and a numeric `id:` becomes `seq` when the JSON has none.
 */
export class SseParser {
  private buffer = ''
  private pendingCr = false

  push(text: string): AssistantEvent[] {
    let chunk = text
    if (this.pendingCr) {
      this.pendingCr = false
      if (chunk.startsWith('\n')) chunk = chunk.slice(1)
    }
    if (chunk.endsWith('\r')) {
      this.pendingCr = true
      chunk = chunk.slice(0, -1) + '\n'
    }
    this.buffer += chunk.replace(/\r\n?/g, '\n')
    const events: AssistantEvent[] = []
    let end: number
    while ((end = this.buffer.indexOf('\n\n')) >= 0) {
      const frame = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 2)
      const event = parseFrame(frame)
      if (event) events.push(event)
    }
    return events
  }

  /** The last frame when the stream ended without a blank line. */
  flush(): AssistantEvent[] {
    this.pendingCr = false
    const rest = this.buffer
    this.buffer = ''
    const event = rest.trim() ? parseFrame(rest) : undefined
    return event ? [event] : []
  }
}

function parseFrame(frame: string): AssistantEvent | undefined {
  let name: string | undefined
  let id: string | undefined
  const data: string[] = []
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') name = value
    else if (field === 'id') id = value
    else if (field === 'data') data.push(value)
  }
  if (!data.length) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(data.join('\n'))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const body = parsed as Json
  const type = typeof body.type === 'string' ? body.type : name
  if (!type || type === 'ping') return undefined
  const seq = typeof body.seq === 'number' ? body.seq : id !== undefined && /^\d+$/.test(id) ? Number(id) : undefined
  return { ...body, type, ...(seq !== undefined ? { seq } : {}) }
}

/** A new, empty answer for a conversation. */
export function emptyAnswer(conversationId: number): AssistantAnswer {
  return { conversationId, text: '', status: 'RUNNING', notices: [], numbers: [], links: [], tools: [] }
}

// A tool can separate two model replies in one message. Keep this transient
// state off the public answer, and leave consecutive text fragments untouched.
const afterTool = new WeakSet<AssistantAnswer>()

function appendAnswerText(answer: AssistantAnswer, text: unknown): void {
  if (typeof text !== 'string' || !text) return
  if (afterTool.delete(answer) && answer.text && !/\s$/.test(answer.text) && !/^\s/.test(text)) {
    answer.text += '\n\n'
  }
  answer.text += text
}

/** Folds one stream event into the answer (returns the same object, changed). */
export function applyAssistantEvent(answer: AssistantAnswer, event: AssistantEvent): AssistantAnswer {
  if (typeof event.seq === 'number' && event.seq > 0) {
    if (answer.lastSeq !== undefined && event.seq <= answer.lastSeq) return answer
    answer.lastSeq = event.seq
  }
  switch (event.type) {
    case 'message.start':
      if (typeof event.turnId === 'number') answer.turnId = event.turnId
      if (typeof event.messageId === 'number') answer.messageId = event.messageId
      if (typeof event.conversationId === 'number') answer.conversationId = event.conversationId
      answer.phase = 'thinking'
      break
    case 'turn.phase': {
      const phase = event.phase === 'thinking' || event.phase === 'tool' || event.phase === 'writing' ? event.phase : undefined
      if (phase) answer.phase = phase
      const label = typeof event.label === 'string' && event.label ? event.label : typeof event.toolName === 'string' && event.toolName ? event.toolName : undefined
      answer.phaseLabel = label
      break
    }
    case 'text.delta':
      answer.phase = 'writing'
      appendAnswerText(answer, event.text)
      break
    case 'tool.start': {
      afterTool.add(answer)
      const name = String(event.name ?? '')
      const summary = String(event.summary ?? '')
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
      answer.phase = 'tool'
      answer.phaseLabel = summary || name || undefined
      answer.tools.push({ ...(toolCallId ? { toolCallId } : {}), name, summary })
      break
    }
    case 'tool.result': {
      afterTool.add(answer)
      const name = String(event.name ?? '')
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
      const open = [...answer.tools].reverse().find((t) => (toolCallId ? t.toolCallId === toolCallId : t.name === name) && t.outcome === undefined)
      if (open) {
        open.outcome = String(event.outcome ?? '')
        if (typeof event.summary === 'string' && event.summary) open.summary = event.summary
      } else {
        answer.tools.push({ ...(toolCallId ? { toolCallId } : {}), name, summary: String(event.summary ?? ''), outcome: String(event.outcome ?? '') })
      }
      for (const ref of asList(event.recordRefs)) addRecordRef(answer, ref)
      if (event.render && typeof event.render === 'object') addRender(answer, event.render as Json)
      break
    }
    case 'presentation':
      addPresentation(answer, (event.part ?? {}) as Json)
      break
    case 'ui.navigate':
      if (typeof event.href === 'string' && event.href) {
        ;(answer.navigations ??= []).push(event.href)
        addLink(answer, { label: event.href, href: event.href })
      }
      break
    case 'notice':
      answer.notices.push({ level: String(event.level ?? 'info'), text: String(event.text ?? '') })
      break
    case 'usage':
      answer.usage = { inputTokens: num(event.inputTokens), outputTokens: num(event.outputTokens), costMicros: num(event.costMicros) }
      break
    case 'message.end':
      answer.status = event.status === 'CANCELLED' || event.status === 'ERROR' ? event.status : 'COMPLETE'
      break
    case 'error':
      answer.status = 'ERROR'
      answer.error = { code: String(event.code ?? 'INTERNAL'), message: String(event.message ?? 'The assistant could not answer.') }
      break
    default:
      break
  }
  return answer
}

/**
 * Reconstructs an {@link AssistantAnswer} from a persisted server message (`GET /conversations/{id}`).
 * Handles every part type (`text`, `tool` with `render`, `record_refs`, `navigate`, `notice`, `presentation`).
 */
export function answerFromMessage(conversationId: number, message: AssistantStoredMessage): AssistantAnswer {
  const answer = emptyAnswer(conversationId)
  answer.messageId = message.id
  if (typeof message.turnId === 'number') answer.turnId = message.turnId
  answer.status = message.status === 'STREAMING' ? 'RUNNING' : message.status
  for (const part of message.parts) {
    if (!part || typeof part !== 'object') continue
    switch (part.type) {
      case 'text':
        appendAnswerText(answer, part.text)
        break
      case 'tool': {
        afterTool.add(answer)
        const toolCallId = typeof part.toolCallId === 'string' ? part.toolCallId : undefined
        const outcome = typeof part.outcome === 'string' ? part.outcome : undefined
        answer.tools.push({
          ...(toolCallId ? { toolCallId } : {}),
          name: String(part.name ?? ''),
          summary: String(part.summary ?? ''),
          ...(outcome ? { outcome } : {}),
        })
        if (part.render && typeof part.render === 'object') addRender(answer, part.render as Json)
        break
      }
      case 'record_refs':
        for (const ref of asList(part.refs)) addRecordRef(answer, ref)
        break
      case 'navigate':
        if (typeof part.href === 'string' && part.href) {
          ;(answer.navigations ??= []).push(part.href)
          addLink(answer, { label: part.href, href: part.href })
        }
        break
      case 'notice':
        answer.notices.push({ level: String(part.level ?? 'info'), text: String(part.text ?? '') })
        break
      case 'presentation':
        addPresentation(answer, part)
        break
      default:
        break
    }
  }
  return answer
}

function asList(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter((v): v is Json => Boolean(v) && typeof v === 'object') : []
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function str(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function nullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return str(value)
}

function addRecordRef(answer: AssistantAnswer, ref: Json): void {
  if (typeof ref.href !== 'string') return
  const label = String(ref.label ?? ref.id ?? ref.href)
  addLink(answer, { label: ref.tableLabel ? `${label} (${String(ref.tableLabel)})` : label, href: ref.href })
}

function actionChanges(raw: unknown): AssistantPendingActionChange[] {
  return asList(raw).map((c) => ({
    field: str(c.field),
    label: str(c.label) || str(c.field),
    value: nullableStr(c.value),
  }))
}

function parsePendingActionRender(render: Json): AssistantPendingActionRender | undefined {
  const actionId = num(render.actionId)
  if (actionId === undefined) return undefined
  const toolName = str(render.toolName) || 'update_record'
  const actionKind = str(render.actionKind) || (toolName.startsWith('studio_') ? toolName : undefined)
  const changes = actionKind === 'studio_script' || actionKind === 'studio_create_records' ? [] : actionChanges(render.changes)
  const records: AssistantPendingActionRecord[] = asList(render.records).map((r) => ({
    id: typeof r.id === 'number' || typeof r.id === 'string' ? r.id : '',
    label: str(r.label) || str(r.id),
    ...(typeof r.href === 'string' && r.href ? { href: r.href } : {}),
  }))
  const recordCount = num(render.recordCount)
  return {
    type: 'pending_action',
    actionId,
    toolName,
    ...(actionKind ? { actionKind } : {}),
    ...(typeof render.processName === 'string' && render.processName ? { processName: render.processName } : {}),
    ...(typeof render.processLabel === 'string' && render.processLabel ? { processLabel: render.processLabel } : {}),
    tableName: str(render.tableName),
    tableLabel: str(render.tableLabel) || str(render.tableName),
    ...(render.recordId !== undefined ? { recordId: nullableStr(render.recordId) } : {}),
    summary: str(render.summary),
    changes,
    ...(typeof render.href === 'string' && render.href ? { href: render.href } : {}),
    ...(recordCount !== undefined ? { recordCount } : {}),
    ...(records.length ? { records } : {}),
  }
}

function addRender(answer: AssistantAnswer, render: Json): void {
  const tableLabel = String(render.tableLabel ?? render.tableName ?? '')
  if (render.type === 'pending_action') {
    const parsed = parsePendingActionRender(render)
    if (!parsed) return
    const list = (answer.pendingActions ??= [])
    if (!list.some((p) => p.actionId === parsed.actionId)) list.push(parsed)
    ;(answer.renders ??= []).push(parsed)
    return
  }
  if (render.type === 'count' && typeof render.count === 'number') {
    const href = typeof render.openHref === 'string' ? render.openHref : undefined
    addNumber(answer, { label: tableLabel, value: String(render.count), href })
    if (href) addLink(answer, { label: `${tableLabel} (${render.count})`, href })
    ;(answer.renders ??= []).push({
      type: 'count',
      tableName: str(render.tableName),
      tableLabel,
      count: render.count,
      openHref: href ?? '',
    })
  } else if (render.type === 'records') {
    const columns = asList(render.columns).map((c) => ({ name: str(c.name), label: str(c.label) || str(c.name) }))
    const rows = asList(render.rows).map((row) => {
      const rawValues = (row.values && typeof row.values === 'object' ? row.values : {}) as Json
      const values: Record<string, string | null> = {}
      for (const [k, v] of Object.entries(rawValues)) values[k] = nullableStr(v)
      return {
        id: typeof row.id === 'number' || typeof row.id === 'string' ? row.id : '',
        href: typeof row.href === 'string' ? row.href : '',
        values,
      }
    })
    for (const row of rows) {
      if (!row.href) continue
      const first = Object.values(row.values).find((v) => typeof v === 'string' && v)
      addLink(answer, { label: `${String(first ?? row.id)} (${tableLabel})`, href: row.href })
    }
    const openHref = typeof render.openHref === 'string' ? render.openHref : ''
    if (openHref) addLink(answer, { label: `${tableLabel}${typeof render.totalCount === 'number' ? ` (${render.totalCount})` : ''}`, href: openHref })
    ;(answer.renders ??= []).push({
      type: 'records',
      tableName: str(render.tableName),
      tableLabel,
      columns,
      rows,
      ...(typeof render.totalCount === 'number' ? { totalCount: render.totalCount } : {}),
      truncated: Boolean(render.truncated),
      openHref,
    })
  } else if (render.type === 'record') {
    const href = typeof render.href === 'string' ? render.href : ''
    if (href) addLink(answer, { label: `${tableLabel} #${String(render.id ?? '')}`, href })
    const fields = asList(render.fields).map((f) => ({
      name: str(f.name),
      label: str(f.label) || str(f.name),
      value: nullableStr(f.value),
    }))
    ;(answer.renders ??= []).push({
      type: 'record',
      tableName: str(render.tableName),
      tableLabel,
      id: typeof render.id === 'number' || typeof render.id === 'string' ? render.id : '',
      href,
      fields,
    })
  } else if (render.type === 'history') {
    const entries: AssistantHistoryEntry[] = asList(render.entries).map((e) => ({
      timestamp: str(e.timestamp),
      user: str(e.user),
      message: str(e.message),
      details: asList(e.details).map((d) => ({
        field: str(d.field),
        oldValue: nullableStr(d.oldValue),
        newValue: nullableStr(d.newValue),
        truncated: Boolean(d.truncated),
      })),
    }))
    ;(answer.renders ??= []).push({
      type: 'history',
      tableName: str(render.tableName),
      recordId: typeof render.recordId === 'number' || typeof render.recordId === 'string' ? render.recordId : '',
      entries,
    })
  } else if (render.type === 'widget') {
    ;(answer.renders ??= []).push({
      type: 'widget',
      widgetName: str(render.widgetName),
      label: str(render.label) || str(render.widgetName),
      widgetType: str(render.widgetType),
      data: (render.data && typeof render.data === 'object' && !Array.isArray(render.data) ? render.data : {}) as Json,
    })
  }
}

function addPresentation(answer: AssistantAnswer, part: Json): void {
  const summary = typeof part.summary === 'string' ? part.summary : ''
  const markdown = typeof part.markdown === 'string' ? part.markdown : ''
  if (!answer.text.trim()) answer.text = markdown || summary
  const parsedBlocks: AssistantPresentationBlock[] = []
  for (const block of asList(part.blocks)) {
    const items = asList(block.items)
    if (block.kind === 'metrics') {
      const parsedItems: Array<{ label: string; value: string | number; display?: string; href?: string }> = []
      for (const item of items) {
        const value = String(item.display ?? item.value ?? '')
        const href = typeof item.href === 'string' ? item.href : undefined
        addNumber(answer, { label: String(item.label ?? ''), value, href })
        if (href) addLink(answer, { label: `${String(item.label ?? '')} (${value})`, href })
        parsedItems.push({
          label: str(item.label),
          value: typeof item.value === 'number' ? item.value : str(item.value),
          ...(typeof item.display === 'string' ? { display: item.display } : {}),
          ...(href ? { href } : {}),
        })
      }
      if (parsedItems.length) parsedBlocks.push({ kind: 'metrics', items: parsedItems })
    } else if (block.kind === 'recordLinks') {
      const parsedItems = items.map((item) => {
        const href = typeof item.href === 'string' ? item.href : ''
        if (href) addLink(answer, { label: String(item.label ?? href), href })
        return {
          label: str(item.label) || href,
          tableName: str(item.tableName),
          recordId: typeof item.recordId === 'number' || typeof item.recordId === 'string' ? item.recordId : '',
          href,
        }
      }).filter((x) => x.href)
      if (parsedItems.length) parsedBlocks.push({ kind: 'recordLinks', items: parsedItems })
    } else if (block.kind === 'filterLinks') {
      const parsedItems = items.map((item) => {
        const href = typeof item.href === 'string' ? item.href : ''
        if (href) addLink(answer, { label: String(item.label ?? href), href })
        return { label: str(item.label) || href, tableName: str(item.tableName), href }
      }).filter((x) => x.href)
      if (parsedItems.length) parsedBlocks.push({ kind: 'filterLinks', items: parsedItems })
    } else if (block.kind === 'table') {
      const columns: AssistantPresentationTable['columns'] = asList(block.columns).map((c) => {
        const align: 'left' | 'center' | 'right' | undefined = c.align === 'left' || c.align === 'center' || c.align === 'right' ? c.align : undefined
        return { key: str(c.key), label: str(c.label) || str(c.key), ...(align ? { align } : {}) }
      })
      const rows = asList(block.rows).map((row) => {
        const rawCells = (row.cells && typeof row.cells === 'object' ? row.cells : {}) as Json
        const cells: Record<string, string | number | boolean | null> = {}
        for (const [k, v] of Object.entries(rawCells)) {
          cells[k] = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : null
        }
        const rawDisplay = row.display && typeof row.display === 'object' ? row.display as Json : undefined
        const display = rawDisplay ? Object.fromEntries(Object.entries(rawDisplay).map(([k, v]) => [k, str(v)])) : undefined
        const href = typeof row.href === 'string' ? row.href : undefined
        if (href) {
          const preview = (display ?? cells) as Json
          addLink(answer, { label: Object.values(preview).filter((v) => v !== null && v !== '').slice(0, 2).join(' · ') || href, href })
        }
        return { cells, ...(display ? { display } : {}), ...(href ? { href } : {}) }
      })
      if (columns.length) {
        parsedBlocks.push({
          kind: 'table',
          ...(typeof block.title === 'string' && block.title ? { title: block.title } : {}),
          columns,
          rows,
        })
      }
    } else if (block.kind === 'chart') {
      const points = asList(block.points).map((point) => {
        const href = typeof point.href === 'string' ? point.href : undefined
        if (href) addLink(answer, { label: `${String(point.label ?? '')}: ${String(point.display ?? point.value ?? '')}`, href })
        return {
          label: str(point.label),
          value: num(point.value) ?? 0,
          ...(typeof point.display === 'string' ? { display: point.display } : {}),
          ...(href ? { href } : {}),
        }
      })
      if (points.length) {
        parsedBlocks.push({
          kind: 'chart',
          chartType: str(block.chartType) || 'bar',
          ...(typeof block.title === 'string' && block.title ? { title: block.title } : {}),
          points,
        })
      }
    } else if (block.kind === 'actions') {
      const parsedActions: AssistantPresentationAction[] = []
      for (const item of items) {
        const label = str(item.label)
        if (typeof item.prompt === 'string' && item.prompt) {
          const entry = { label: label || item.prompt, prompt: item.prompt }
          parsedActions.push(entry)
          const prompts = (answer.promptActions ??= [])
          if (!prompts.some((p) => p.prompt === entry.prompt)) prompts.push(entry)
        } else if (typeof item.href === 'string' && item.href) {
          parsedActions.push({ label: label || item.href, href: item.href })
          addLink(answer, { label: label || item.href, href: item.href })
        }
      }
      if (parsedActions.length) parsedBlocks.push({ kind: 'actions', items: parsedActions })
    }
  }
  if (parsedBlocks.length || summary || markdown) {
    ;(answer.presentations ??= []).push({ type: 'presentation', summary, markdown, blocks: parsedBlocks })
  }
}

function addNumber(answer: AssistantAnswer, value: AssistantNumber): void {
  if (answer.numbers.length >= MAX_LINKS) return
  if (answer.numbers.some((n) => n.label === value.label && n.value === value.value)) return
  answer.numbers.push(value)
}

function addLink(answer: AssistantAnswer, link: { label: string; href: string }): void {
  if (answer.links.length >= MAX_LINKS || answer.links.some((l) => l.href === link.href)) return
  const target = parseAppHref(link.href)
  answer.links.push({
    label: link.label,
    href: link.href,
    kind: target?.recordId !== undefined ? 'record' : target?.tableName ? 'table' : 'page',
    ...(target?.tableName ? { tableName: target.tableName } : {}),
    ...(target?.recordId !== undefined ? { recordId: target.recordId } : {}),
  })
}

/** Where an app path points: `/app/{table}`, `/app/{table}/{id}`, `/app/{table}?filter=...` (also with app segments before the table when `tables` is given). */
export interface AppHrefTarget {
  tableName?: string
  recordId?: string
  /** The `filter` query parameter, parsed (a QQueryFilter). */
  filter?: Json
  path: string
}

/**
 * Parses an app path the server built. Without `tables`, the first segment after `/app` is the
 * table; with them, the first segment that names a table is (app paths may nest apps first).
 */
export function parseAppHref(href: string, tables?: Set<string>): AppHrefTarget | undefined {
  let url: URL
  try {
    url = new URL(href, 'http://app.invalid')
  } catch {
    return undefined
  }
  const segments = url.pathname.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s) } catch { return s }
  })
  if (segments[0] !== 'app') return undefined
  const rest = segments.slice(1)
  const index = tables ? rest.findIndex((s) => tables.has(s)) : (rest.length ? 0 : -1)
  const target: AppHrefTarget = { path: url.pathname }
  if (index >= 0) {
    target.tableName = rest[index]
    const next = rest[index + 1]
    if (next !== undefined && !['create', 'dev', 'key', 'savedView'].includes(next)) target.recordId = next
  }
  const filter = url.searchParams.get('filter')
  if (filter) {
    try {
      // JSON, or the base64 (UTF-8) JSON the server's links carry, as the web UI reads them
      const trimmed = filter.trim()
      const text = trimmed.startsWith('{') ? trimmed : new TextDecoder().decode(Uint8Array.from(atob(trimmed), (c) => c.charCodeAt(0)))
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) target.filter = parsed as Json
    } catch {
      // an unreadable filter opens the table unfiltered
    }
  }
  return target
}

/** The page context for a table, a record, a filtered/selected grid, or attachments (route as the web UI would have it). */
export function assistantContextFor(where: {
  tableName?: string
  recordId?: string | number
  filter?: Json
  selectedIds?: Array<string | number>
  attachments?: AssistantAttachment[]
}): AssistantPageContext | undefined {
  const cleanAttachments = where.attachments?.length
    ? where.attachments.map((a) => ({ uploadRef: a.uploadRef, ...(a.fileName ? { fileName: a.fileName } : {}) }))
    : undefined
  if (!where.tableName) {
    return cleanAttachments ? { attachments: cleanAttachments } : undefined
  }
  const table = encodeURIComponent(where.tableName)
  if (where.recordId !== undefined && where.recordId !== '') {
    return {
      route: `/app/${table}/${encodeURIComponent(String(where.recordId))}`,
      tableName: where.tableName,
      recordId: where.recordId,
      ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
    }
  }
  const context: AssistantPageContext = { route: `/app/${table}`, tableName: where.tableName }
  const criteria = where.filter?.criteria
  const subFilters = where.filter?.subFilters
  if ((Array.isArray(criteria) && criteria.length) || (Array.isArray(subFilters) && subFilters.length)) {
    context.filter = { criteria: criteria ?? [], ...(subFilters ? { subFilters } : {}), booleanOperator: where.filter?.booleanOperator ?? 'AND' }
  }
  if (where.selectedIds?.length) context.selectedIds = [...where.selectedIds]
  if (cleanAttachments) context.attachments = cleanAttachments
  return context
}

/** Derives the attachment policy from `GET /assistant/config`, falling back to bulk-load CSV/Excel when available. */
export function assistantAttachmentPolicy(config: AssistantConfigView | undefined, bulkLoadAvailable = false): AssistantAttachmentPolicy {
  if (config?.features?.attachments === true) {
    const limits = (config.limits ?? {}) as Json
    const maxBytes = num(limits.maxAttachmentBytes)
    const types = Array.isArray(limits.attachmentTypes) ? limits.attachmentTypes.filter((x): x is string => typeof x === 'string') : undefined
    return {
      enabled: true,
      reads: true,
      title: 'Attach a file',
      ...(maxBytes ? { maxBytes } : {}),
      ...(types?.length ? { types } : {}),
    }
  }
  return { enabled: bulkLoadAvailable, reads: false, title: 'Attach a CSV or Excel file for a bulk load' }
}

/** Formats a byte count (`512 KB`, `2.5 MB`). */
export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Checks a file before uploading it as an assistant attachment. */
export function checkAssistantAttachment(file: { name: string; size: number }, policy: AssistantAttachmentPolicy, attached: number): string | null {
  if (attached >= MAX_ASSISTANT_ATTACHMENTS) return `You can attach up to ${MAX_ASSISTANT_ATTACHMENTS} files. Remove one to attach another.`
  if (file.size === 0) return `${file.name} is empty.`
  if (policy.maxBytes && file.size > policy.maxBytes) {
    return `${file.name} is ${formatAttachmentBytes(file.size)}. The assistant reads files up to ${formatAttachmentBytes(policy.maxBytes)}.`
  }
  return null
}

/** One line for a config: `enabled, model claude-…` or `off (NOT_CONFIGURED): …`. */
export function describeAssistantConfig(view: AssistantConfigView): string {
  if (!view.installed) return 'not installed on this server'
  if (view.enabled) return `enabled, model ${view.model ?? '?'}`
  return `off (${view.reason ?? 'unknown'})${view.message ? `: ${view.message}` : ''}`
}

/** Thrown by {@link Assistant.ask} when the server says the assistant is unavailable. */
export class AssistantUnavailableError extends UiApiError {
  constructor(readonly reason: string, message: string) {
    super(reason === 'NO_PERMISSION' ? 403 : 503, { code: reason, message, error: message })
  }
}

/** Thrown when a silent connection exceeds the idle timeout (triggers resume). */
class AssistantStreamIdleError extends Error {
  constructor() {
    super('The assistant connection went quiet.')
    this.name = 'AssistantStreamIdleError'
  }
}

export interface AskOptions {
  /** Continue a conversation instead of starting one. */
  conversationId?: number
  context?: AssistantPageContext
  /** Replace an earlier running turn or let both run (`supersede` default). */
  concurrency?: AssistantConcurrency
  /** Called for each event as it arrives (text deltas while the model writes). */
  onEvent?: (event: AssistantEvent, answer: AssistantAnswer) => void
  signal?: AbortSignal
  /** Conversation title (default: the question, shortened by the server). */
  title?: string
  /** Resume a dropped stream through `/turns/{id}/events?after={seq}` (default true). */
  resume?: boolean
  /** Idle timeout per stream chunk in ms (default 45 s). */
  idleTimeoutMs?: number
  /** Total recovery budget across resumed attempts in ms (default 6 min). */
  resumeBudgetMs?: number
  /** Base exponential backoff delay before resuming in ms (default 1000 ms). */
  resumeDelayMs?: number
}

export interface ResumeTurnOptions {
  onEvent?: (event: AssistantEvent, answer: AssistantAnswer) => void
  signal?: AbortSignal
  idleTimeoutMs?: number
  resumeBudgetMs?: number
  resumeDelayMs?: number
  /** Existing answer object to fold into (optional; a fresh one is created if omitted). */
  answer?: AssistantAnswer
}

function normalizeConversation(raw: unknown): AssistantConversation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const c = raw as Json
  const id = num(c.id)
  if (id === undefined) return undefined
  const unread = num(c.unreadCount)
  return {
    id,
    title: typeof c.title === 'string' ? c.title : null,
    status: c.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
    pinned: Boolean(c.pinned),
    lastMessageAt: typeof c.lastMessageAt === 'string' ? c.lastMessageAt : null,
    unreadCount: unread !== undefined && unread >= 0 ? unread : 0,
    ...(typeof c.running === 'boolean' ? { running: c.running } : {}),
    createDate: str(c.createDate),
    ...(typeof c.writeMode === 'boolean' ? { writeMode: c.writeMode } : {}),
  }
}

function normalizeStoredMessage(raw: unknown): AssistantStoredMessage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const m = raw as Json
  const id = num(m.id)
  if (id === undefined) return undefined
  const role = m.role === 'USER' || m.role === 'SYSTEM_NOTICE' ? m.role : 'ASSISTANT'
  const status = m.status === 'STREAMING' || m.status === 'CANCELLED' || m.status === 'ERROR' ? m.status : 'COMPLETE'
  return {
    id,
    role,
    status,
    turnId: num(m.turnId) ?? null,
    createDate: str(m.createDate),
    parts: asList(m.parts),
  }
}

function normalizePendingAction(raw: unknown): AssistantPendingAction {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Json
  const status: AssistantPendingActionStatus = a.status === 'PREPARING' || a.status === 'RUNNING' || a.status === 'EXECUTED' || a.status === 'FAILED' || a.status === 'REJECTED' || a.status === 'EXPIRED'
    ? a.status : 'PENDING'
  const records = Array.isArray(a.records)
    ? asList(a.records).map((r) => ({
      id: typeof r.id === 'number' || typeof r.id === 'string' ? r.id : '',
      label: str(r.label) || str(r.id),
      ...(typeof r.href === 'string' && r.href ? { href: r.href } : {}),
    }))
    : undefined
  return {
    id: num(a.id) ?? 0,
    status,
    toolName: str(a.toolName),
    tableName: str(a.tableName),
    ...(a.recordId !== undefined ? { recordId: nullableStr(a.recordId) } : {}),
    summary: str(a.summary),
    ...(a.status === 'PENDING' && Array.isArray(a.changes) ? { changes: actionChanges(a.changes) } : {}),
    ...(a.httpStatus !== undefined ? { httpStatus: num(a.httpStatus) ?? null } : {}),
    ...(a.resultSummary !== undefined ? { resultSummary: nullableStr(a.resultSummary) } : {}),
    ...(a.expiresAt !== undefined ? { expiresAt: nullableStr(a.expiresAt) } : {}),
    ...(typeof a.outcome === 'string' ? { outcome: a.outcome } : {}),
    ...(typeof a.message === 'string' ? { message: a.message } : {}),
    ...(typeof a.href === 'string' && a.href ? { href: a.href } : {}),
    ...(a.recordCount !== undefined ? { recordCount: num(a.recordCount) ?? null } : {}),
    ...(records ? { records } : {}),
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
  track: (timer: ReturnType<typeof setTimeout>) => void,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void reader.cancel().catch(() => undefined)
      reject(new AssistantStreamIdleError())
    }, idleMs)
    track(timer)
    reader.read().then((result) => {
      clearTimeout(timer)
      resolve(result)
    }, (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

async function parseErrorResponse(response: Response): Promise<UiApiError> {
  const text = await response.text()
  let body: unknown = text
  try { body = text ? JSON.parse(text) : {} } catch { /* keep text */ }
  return new UiApiError(response.status, body, response.headers.get('X-QQQ-Trace-Id'))
}

/** The assistant module for one server. */
export class Assistant {
  constructor(private readonly registry: ExtensionRegistry, private readonly transport: AssistantTransport) {}

  /** Whether the server has the extension. */
  get installed(): boolean {
    return this.registry.has(ASSISTANT)
  }

  /** The feature probe; `installed: false` (no request) without the extension. */
  async config(): Promise<AssistantConfigView> {
    if (!this.installed) return { installed: false, enabled: false, starterPrompts: [] }
    const data = ((await this.transport.call('getAssistantConfig', {})).data ?? {}) as Json
    const profile = (data.profile ?? {}) as Json
    const reason = typeof data.reason === 'string' ? data.reason : undefined
    const enabled = data.enabled === true
    const rawFeatures = data.features && typeof data.features === 'object' && !Array.isArray(data.features) ? data.features as Json : undefined
    const features: AssistantConfigFeatures | undefined = rawFeatures
      ? {
        ...(typeof rawFeatures.writes === 'boolean' ? { writes: rawFeatures.writes } : {}),
        ...(typeof rawFeatures.pendingActions === 'boolean' ? { pendingActions: rawFeatures.pendingActions } : {}),
        ...(typeof rawFeatures.writeMode === 'boolean' ? { writeMode: rawFeatures.writeMode } : {}),
        ...(typeof rawFeatures.autoConfirm === 'boolean' ? { autoConfirm: rawFeatures.autoConfirm } : {}),
        ...(typeof rawFeatures.attachments === 'boolean' ? { attachments: rawFeatures.attachments } : {}),
      }
      : undefined
    const rawPrefs = data.preferences && typeof data.preferences === 'object' && !Array.isArray(data.preferences) ? data.preferences as Json : undefined
    const preferences: AssistantConfigPreferences | undefined = rawPrefs
      ? {
        ...(typeof rawPrefs.defaultWriteMode === 'boolean' ? { defaultWriteMode: rawPrefs.defaultWriteMode } : {}),
        ...(typeof rawPrefs.autoConfirmLowRisk === 'boolean' ? { autoConfirmLowRisk: rawPrefs.autoConfirmLowRisk } : {}),
      }
      : undefined
    return {
      installed: true,
      enabled,
      ...(reason ? { reason } : {}),
      ...(!enabled ? { message: typeof data.message === 'string' && data.message ? data.message : ASSISTANT_REASON_TEXT[reason ?? ''] } : {}),
      ...(typeof data.model === 'string' ? { model: data.model } : {}),
      ...(typeof data.shortcut === 'string' ? { shortcut: data.shortcut } : {}),
      ...(typeof profile.displayName === 'string' ? { displayName: profile.displayName } : {}),
      ...(typeof profile.greeting === 'string' ? { greeting: profile.greeting } : {}),
      starterPrompts: Array.isArray(profile.starterPrompts) ? profile.starterPrompts.filter((p): p is string => typeof p === 'string') : [],
      ...(data.limits && typeof data.limits === 'object' ? { limits: data.limits as Json } : {}),
      ...(features && Object.keys(features).length ? { features } : {}),
      ...(preferences && Object.keys(preferences).length ? { preferences } : {}),
      ...(typeof data.conversationsTable === 'string' && data.conversationsTable ? { conversationsTable: data.conversationsTable } : {}),
      raw: data,
    }
  }

  /** Lists the user's own conversations (`ACTIVE` or `ARCHIVED`). */
  async listConversations(status?: AssistantConversationStatus): Promise<AssistantConversation[]> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('getAssistantConversations', { query: status ? { status } : undefined })).data
    const rawList = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray((data as Json).conversations) ? (data as Json).conversations as unknown[] : [])
    return rawList.map(normalizeConversation).filter((c): c is AssistantConversation => Boolean(c))
  }

  /** Loads one conversation and its messages, oldest first. */
  async getConversation(id: number, page: { before?: number; limit?: number } = {}): Promise<AssistantConversationDetail> {
    this.registry.require(ASSISTANT)
    const query: Record<string, string | undefined> = {}
    if (page.before !== undefined) query.before = String(page.before)
    if (page.limit !== undefined) query.limit = String(page.limit)
    const data = ((await this.transport.call('getAssistantConversationsById', { path: { id: String(id) }, query })).data ?? {}) as Json
    const conversation = normalizeConversation(data.conversation) ?? {
      id, title: null, status: 'ACTIVE', pinned: false, lastMessageAt: null, unreadCount: 0, createDate: '',
    }
    const messages = Array.isArray(data.messages) ? data.messages.map(normalizeStoredMessage).filter((m): m is AssistantStoredMessage => Boolean(m)) : []
    return { conversation, messages }
  }

  /** Starts a new conversation. */
  async createConversation(body: { title?: string; context?: AssistantPageContext } = {}): Promise<AssistantConversation> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('postAssistantConversations', {
      json: { ...(body.title ? { title: body.title } : {}), ...(body.context ? { context: body.context } : {}) },
    })).data
    const conversation = normalizeConversation(data)
    if (!conversation) throw new Error('The server did not return a conversation id.')
    return conversation
  }

  /** Updates a conversation: rename, pin, archive, toggle writeMode, or mark read. */
  async updateConversation(id: number, update: AssistantConversationUpdate): Promise<AssistantConversation> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('patchAssistantConversationsById', { path: { id: String(id) }, json: update })).data
    return normalizeConversation(data) ?? {
      id,
      title: update.title ?? null,
      status: update.status ?? 'ACTIVE',
      pinned: Boolean(update.pinned),
      lastMessageAt: null,
      unreadCount: update.read ? 0 : 0,
      createDate: '',
      ...(update.writeMode !== undefined ? { writeMode: update.writeMode } : {}),
    }
  }

  /** Deletes a conversation permanently. */
  async deleteConversation(id: number): Promise<void> {
    this.registry.require(ASSISTANT)
    await this.transport.call('deleteAssistantConversationsById', { path: { id: String(id) } })
  }

  /** Loads a pending write action and its current state. */
  async getAction(actionId: number): Promise<AssistantPendingAction> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('getAssistantActionsById', { path: { id: String(actionId) } })).data
    return normalizePendingAction(data)
  }

  /** Confirms a pending write action (runs through the UI API with the user's session). */
  async confirmAction(actionId: number): Promise<AssistantPendingAction> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('postAssistantActionsByIdConfirm', { path: { id: String(actionId) } })).data
    return normalizePendingAction(data)
  }

  /** Cancels a pending write action; nothing changes. */
  async rejectAction(actionId: number): Promise<AssistantPendingAction> {
    this.registry.require(ASSISTANT)
    const data = (await this.transport.call('postAssistantActionsByIdReject', { path: { id: String(actionId) } })).data
    return normalizePendingAction(data)
  }

  /** Asks the server to stop a running turn; 409 (already finished) returns `{ status: 'FINISHED' }`. */
  async cancelTurn(turnId: number): Promise<{ status: string }> {
    this.registry.require(ASSISTANT)
    try {
      const data = ((await this.transport.call('postAssistantTurnsByTurnIdCancel', { path: { turnId: String(turnId) } })).data ?? {}) as Json
      return { status: typeof data.status === 'string' ? data.status : 'CANCELLING' }
    } catch (error) {
      if (error instanceof UiApiError && error.status === 409) return { status: 'FINISHED' }
      throw error
    }
  }

  /** Discovers active turns for the user; 404 on older servers returns `[]`. */
  async listActiveTurns(): Promise<ActiveAssistantTurn[]> {
    this.registry.require(ASSISTANT)
    try {
      const data = ((await this.transport.call('getAssistantTurnsActive', {})).data ?? {}) as Json
      return asList(data.turns).map((t): ActiveAssistantTurn => ({
        turnId: num(t.turnId) ?? 0,
        conversationId: num(t.conversationId) ?? 0,
        assistantMessageId: num(t.assistantMessageId) ?? 0,
        userMessageId: num(t.userMessageId) ?? 0,
        status: t.status === 'CANCELLING' ? 'CANCELLING' : 'RUNNING',
        phase: t.phase === 'tool' || t.phase === 'writing' ? t.phase : 'thinking',
        startedAt: str(t.startedAt),
        heartbeatAt: str(t.heartbeatAt),
        elapsedMs: num(t.elapsedMs) ?? 0,
        live: Boolean(t.live),
        concurrencyMode: t.concurrencyMode === 'concurrent' ? 'concurrent' : 'supersede',
      })).filter((t) => t.turnId > 0)
    } catch (error) {
      if (error instanceof UiApiError && error.status === 404) return []
      throw error
    }
  }

  /** Records thumbs up (1) or down (-1) feedback on an assistant message. */
  async sendFeedback(messageId: number, feedback: AssistantFeedback): Promise<void> {
    this.registry.require(ASSISTANT)
    await this.transport.call('postAssistantMessagesByIdFeedback', { path: { id: String(messageId) }, json: feedback })
  }

  /** Explains which UI API operations the assistant can call for this user, and why. */
  async explainAccess(options: { table?: string; prompt?: string; turnId?: number } = {}): Promise<AssistantAccessReport> {
    this.registry.require(ASSISTANT)
    const query: Record<string, string | undefined> = {}
    if (options.table) query.table = options.table
    if (options.prompt) query.prompt = options.prompt
    if (options.turnId !== undefined) query.turnId = String(options.turnId)
    const data = ((await this.transport.call('getAssistantAccess', { query })).data ?? {}) as Json
    const tables: AssistantAccessTable[] = asList(data.tables).map((t) => {
      const ui = (t.ui && typeof t.ui === 'object' ? t.ui : {}) as Json
      return {
        table: str(t.table),
        label: str(t.label) || str(t.table),
        dataAccess: str(t.dataAccess),
        dataAccessSource: str(t.dataAccessSource),
        ui: {
          visible: Boolean(ui.visible),
          read: Boolean(ui.read),
          insert: Boolean(ui.insert),
          edit: Boolean(ui.edit),
          delete: Boolean(ui.delete),
        },
        operations: asList(t.operations).map((op) => ({
          tool: str(op.tool),
          operation: str(op.operation),
          allowed: Boolean(op.allowed),
          reason: str(op.reason),
        })),
      }
    })
    return { tables }
  }

  /** Uploads a local file through `POST /qqq/v1/uploads` and returns its user-bound upload ref. */
  async uploadAttachment(file: { name: string; bytes: Uint8Array; contentType?: string }): Promise<AssistantUploadRef> {
    this.registry.require(ASSISTANT)
    const contentType = file.contentType || 'application/octet-stream'
    const bytes = new Uint8Array(file.bytes.byteLength)
    bytes.set(file.bytes)
    const blob = new File([bytes], file.name, { type: contentType })
    const data = ((await this.transport.call('upload', { form: { file: blob } })).data ?? {}) as Json
    if (typeof data.ref !== 'string' || !data.ref) throw new Error('The upload did not return a reference.')
    return {
      ref: data.ref,
      fileName: typeof data.fileName === 'string' ? data.fileName : file.name,
      sizeBytes: num(data.sizeBytes) ?? file.bytes.byteLength,
      contentType: typeof data.contentType === 'string' ? data.contentType : contentType,
      ...(typeof data.expiresAt === 'string' ? { expiresAt: data.expiresAt } : {}),
    }
  }

  /**
   * Reads a single SSE response body into `answer`, enforcing the idle timeout when `idleMs > 0`.
   * Returns true if a terminal `message.end` event was received.
   */
  private async readSseResponse(
    response: Response,
    answer: AssistantAnswer,
    options: { onEvent?: (event: AssistantEvent, answer: AssistantAnswer) => void; signal?: AbortSignal; idleTimeoutMs?: number },
  ): Promise<boolean> {
    let sawEnd = false
    const parser = new SseParser()
    const deliver = (events: AssistantEvent[]) => {
      for (const event of events) {
        const prevSeq = answer.lastSeq
        applyAssistantEvent(answer, event)
        if (typeof event.seq === 'number' && event.seq > 0 && prevSeq !== undefined && event.seq <= prevSeq) continue
        if (event.type === 'message.end') sawEnd = true
        options.onEvent?.(event, answer)
      }
    }
    if (response.body) {
      const reader = response.body.getReader()
      const abort = () => { void reader.cancel().catch(() => undefined) }
      options.signal?.addEventListener('abort', abort, { once: true })
      if (options.signal?.aborted) abort()
      const decoder = new TextDecoder()
      const idleMs = options.idleTimeoutMs ?? ASSISTANT_STREAM_IDLE_TIMEOUT_MS
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      try {
        for (;;) {
          const { done, value } = idleMs > 0
            ? await readWithIdleTimeout(reader, idleMs, (timer) => { idleTimer = timer })
            : await reader.read()
          if (done) break
          deliver(parser.push(decoder.decode(value, { stream: true })))
          if (sawEnd) break
        }
      } finally {
        clearTimeout(idleTimer)
        options.signal?.removeEventListener('abort', abort)
        reader.releaseLock()
      }
      if (!sawEnd) deliver(parser.push(decoder.decode()))
    } else {
      deliver(parser.push(await response.text()))
    }
    if (!sawEnd) deliver(parser.flush())
    return sawEnd
  }

  /**
   * Resumes a turn via `GET /assistant/turns/{turnId}/events?after={seq}` until `message.end`,
   * local abort, terminal 4xx, or recovery budget exhaustion.
   */
  private async finishWithResume(
    answer: AssistantAnswer,
    options: { onEvent?: (event: AssistantEvent, answer: AssistantAnswer) => void; signal?: AbortSignal; idleTimeoutMs?: number; resumeBudgetMs?: number; resumeDelayMs?: number },
    immediate = false,
  ): Promise<boolean> {
    if (answer.turnId === undefined) return false
    const op = operation('getAssistantTurnsByTurnIdEvents')
    if (!op) return false
    const controller = new AbortController()
    const abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) controller.abort()
    const timer = setTimeout(abort, options.resumeBudgetMs ?? 6 * 60_000)
    const baseDelay = options.resumeDelayMs ?? 1000
    let attempts = 0
    let first = immediate
    try {
      while (!controller.signal.aborted) {
        if (!first) await waitMs(Math.min(baseDelay * 2 ** Math.min(attempts, 10), 5000), controller.signal)
        first = false
        const before = answer.lastSeq ?? 0
        try {
          const url = buildUrl(this.transport.baseUrl, op, { path: { turnId: String(answer.turnId) }, query: { after: String(before) } })
          const response = await this.transport.fetch(url, {
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          })
          if (!response.ok) {
            const err = await parseErrorResponse(response)
            if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return false
            throw err
          }
          const sawEnd = await this.readSseResponse(response, answer, {
            onEvent: options.onEvent,
            signal: controller.signal,
            idleTimeoutMs: options.idleTimeoutMs,
          })
          if (sawEnd) return true
        } catch (error) {
          if (controller.signal.aborted) throw error
          if (error instanceof UiApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return false
        }
        attempts = (answer.lastSeq ?? 0) > before ? 0 : attempts + 1
      }
      return false
    } catch (error) {
      if (isAbortError(error, options.signal)) return false
      if (controller.signal.aborted) return false
      throw error
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      controller.abort()
    }
  }

  /**
   * Reattaches to an already-running (or finished) turn and streams events after `after` (0 for all).
   */
  async resumeTurn(turnId: number, conversationId: number, after = 0, options: ResumeTurnOptions = {}): Promise<AssistantAnswer> {
    this.registry.require(ASSISTANT)
    const started = Date.now()
    const answer = options.answer ?? emptyAnswer(conversationId)
    answer.turnId = turnId
    if (after > 0) answer.lastSeq = after
    await this.finishWithResume(answer, options, true)
    if (answer.status === 'RUNNING') answer.status = options.signal?.aborted ? 'CANCELLED' : 'COMPLETE'
    answer.elapsedMs = Date.now() - started
    return answer
  }

  /**
   * Asks a question and reads the streamed answer to its end. Throws ExtensionNotInstalledError
   * without the extension, and {@link AssistantUnavailableError} when it is off for this user.
   */
  async ask(question: string, options: AskOptions = {}): Promise<AssistantAnswer> {
    this.registry.require(ASSISTANT)
    const started = Date.now()
    let conversationId = options.conversationId
    if (conversationId === undefined) {
      const view = await this.config()
      if (!view.enabled) throw new AssistantUnavailableError(view.reason ?? 'DISABLED', view.message ?? ASSISTANT_REASON_TEXT.DISABLED)
      const created = ((await this.transport.call('postAssistantConversations', { json: { ...(options.title ? { title: options.title } : {}), ...(options.context ? { context: options.context } : {}) } })).data ?? {}) as Json
      if (typeof created.id !== 'number') throw new Error('The server did not return a conversation id.')
      conversationId = created.id
    }
    const answer = emptyAnswer(conversationId)
    const op = operation('postAssistantConversationsByIdTurns')
    if (!op) throw new Error('This client has no assistant turn operation.')
    const url = buildUrl(this.transport.baseUrl, op, { path: { id: String(conversationId) } })
    const body = JSON.stringify({
      text: question,
      ...(options.context ? { pageContext: options.context } : {}),
      concurrency: options.concurrency ?? 'supersede',
    })
    let response: Response
    for (let retry = 0; ; retry++) {
      response = await this.transport.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body,
        signal: options.signal,
      })
      if (response.ok) break
      const err = await parseErrorResponse(response)
      if (err.status === 503 && err.code === 'SHUTTING_DOWN' && retry < 3) {
        await waitMs((retry + 1) * 1000, options.signal)
        continue
      }
      throw err
    }
    let sawEnd = false
    let dropped = false
    try {
      sawEnd = await this.readSseResponse(response, answer, {
        onEvent: options.onEvent,
        signal: options.signal,
        idleTimeoutMs: options.idleTimeoutMs,
      })
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        answer.status = 'CANCELLED'
        answer.elapsedMs = Date.now() - started
        return answer
      }
      if (options.resume === false || answer.turnId === undefined) throw error
      dropped = true
    }
    if (!sawEnd && (dropped || answer.status === 'RUNNING') && options.resume !== false && answer.turnId !== undefined && !options.signal?.aborted) {
      await this.finishWithResume(answer, options, false)
    }
    if (answer.status === 'RUNNING') answer.status = options.signal?.aborted ? 'CANCELLED' : 'COMPLETE'
    answer.elapsedMs = Date.now() - started
    return answer
  }
}
