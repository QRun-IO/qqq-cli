/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The Assistant panel (qbit-assistant): a chat pane on the right of the screen, or the whole body on
 * terminals narrower than {@link SIDE_MIN_WIDTH}.
 *
 * Supports the full qbit-assistant protocol:
 * - Page context (record, grid filter, selected row IDs) + file attachments (`POST /uploads`)
 * - Read-only / Write mode toggle (`F4`, `PATCH /conversations/{id}`)
 * - Pending write confirmation cards (`pending_action`) with Confirm / Cancel / status refresh
 * - Conversation history & management (`F3`: list Active/Archived, open/resume, rename, pin, archive, delete)
 * - Streaming turns with live phases, stream resume after drop, real server-side cancel (`Ctrl+X`),
 *   active turn reattachment, concurrency modes (`supersede` / `concurrent`), and retry on failure
 * - Structured tool renders (`records`, `record`, `history`, `widget`), presentations (tables, charts,
 *   follow-up prompt chips), expandable tool call steps, auto-navigation (`ui.navigate`), selectable
 *   starter prompts, thumbs up/down feedback, and access explanation (`F8`).
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { basename } from 'node:path'
import {
  Assistant,
  ASSISTANT,
  History,
  answerFromMessage,
  assistantAttachmentPolicy,
  assistantContextFor,
  dashboardProposalChanges,
  studioMetadataChanged,
  checkAssistantAttachment,
  describeAssistantConfig,
  formatAttachmentBytes,
  type AssistantAttachment,
  type AssistantConcurrency,
  type AssistantConfigView,
  type AssistantConversation,
  type AssistantPageContext,
  type AssistantPendingActionRender,
} from '@qrun-io/qqq-core'
import type { Key } from '../keys'
import { LineEditor } from '../line-editor'
import { followLink } from '../links'
import { Zone } from '../mouse/zone'
import { ChoiceOverlay, PromptOverlay, type Choice } from '../overlays/basic'
import { openFile } from '../overlays/files-helpers'
import type { AppStore } from '../store'
import { borderProps, theme } from '../theme'
import type { FKeyLabels } from '../types'
import { cellWidth, errorText, hintLine, pad, trunc } from '../util/text'
import { chatDocument, chatLinks, contextLabel, wrap, type ChatLine, type ChatTarget, type Exchange, type Seg } from './model'
import { AssistantAccessOverlay, AssistantConversationsOverlay } from './overlays'

/** Below this terminal width the panel takes the whole body instead of a right-hand pane. */
export const SIDE_MIN_WIDTH = 110

/** The pane's width beside the screen. */
export function sideWidth(total: number): number {
  return Math.max(40, Math.min(64, Math.floor(total * 0.4)))
}

interface ActiveRun {
  abort: AbortController
  turnId?: number
  cancelling: boolean
  stopTimer?: ReturnType<typeof setTimeout>
}

export class AssistantPanel {
  readonly id = `assistant:${Date.now()}`
  readonly editor = new LineEditor('')
  exchanges: Exchange[] = []
  conversationId?: number
  conversation?: AssistantConversation
  config?: AssistantConfigView
  /** Desired write mode before a conversation has been created (or mirrors `conversation.writeMode`). */
  writeMode = false
  /** How asking while an answer is running behaves (`supersede` replaces; `concurrent` answers both). */
  concurrency: AssistantConcurrency = 'supersede'
  /** Automatically navigate when the assistant emits `ui.navigate`. */
  autoNavigate = true
  /** Files uploaded and attached to the active conversation. */
  attachments: AssistantAttachment[] = []
  /** The interactive target the cursor is on (Tab moves here from the question line), or -1. */
  linkCursor = -1
  /** Lines scrolled up from the bottom (0 follows the newest line). */
  scrollBack = 0
  /** Ctrl+D: send questions without the page context. */
  dropContext = false
  private runs = new Map<Exchange, ActiveRun>()
  private history: History
  private historyIndex = -1
  private lastHeight = 10
  private lastWidth = 56
  private ticker?: ReturnType<typeof setInterval>
  private lastTargets: ChatTarget[] = []
  private actionRefreshSeq = new Map<number, number>()

  constructor(private readonly store: AppStore) {
    this.history = new History(`assistant-${store.target?.name ?? 'default'}`, 500)
  }

  /** Whether the server has the extension at all. */
  get installed(): boolean {
    return this.store.extensions.has(ASSISTANT)
  }

  get streaming(): boolean {
    return this.runs.size > 0
  }

  private assistant(): Assistant {
    const client = this.store.client
    if (!client) throw new Error('not connected')
    return new Assistant(this.store.extensions.registry, { call: (id, input) => client.call(id, input), fetch: client.fetch, baseUrl: client.server })
  }

  private ensureTicker(): void {
    if (this.ticker || !this.runs.size) return
    this.ticker = setInterval(() => this.store.bump(), 1000)
  }

  private releaseTicker(): void {
    if (this.runs.size || !this.ticker) return
    clearInterval(this.ticker)
    this.ticker = undefined
  }

  private configLoad?: Promise<void>

  /** Reads the feature probe (once per panel, again with F5). */
  loadConfig(force = false): Promise<void> {
    if (this.configLoad && !force) return this.configLoad
    this.configLoad = this.assistant().config().then((view) => {
      this.config = view
      if (this.conversationId === undefined && view.preferences?.defaultWriteMode !== undefined) {
        this.writeMode = view.preferences.defaultWriteMode
      }
      this.store.bump()
      if (force) void this.refreshActiveConversation()
    }).catch((e: unknown) => {
      this.configLoad = undefined
      this.store.error(e)
    })
    return this.configLoad
  }

  /** Asks once the feature probe has answered (`:ask <question>` right after opening). */
  askWhenReady(question: string): void {
    void this.loadConfig().then(() => this.ask(question))
  }

  /** The context questions carry: the screen the panel was shown over (kept while hidden). */
  private pinned?: AssistantPageContext

  /**
   * Takes the screen under the panel as the context: when the panel is shown, and while it is shown
   * beside the screen (a link opened from it becomes the context). A screen without one (Home)
   * keeps the context the panel had.
   */
  capturePageContext(): void {
    const context = this.screenContext()
    if (context) this.pinned = context
  }

  /** The context the next question carries (page context omitted after Ctrl+D; attachments still included). */
  pageContext(): AssistantPageContext | undefined {
    const base = this.dropContext ? undefined : this.pinned
    if (!this.attachments.length) return base
    const attachments = this.attachments.map((a) => ({ uploadRef: a.uploadRef, ...(a.fileName ? { fileName: a.fileName } : {}) }))
    return { ...(base ?? {}), attachments }
  }

  /** The screen's context: a record, or a grid with its filter and selected row IDs. */
  screenContext(): AssistantPageContext | undefined {
    const screen = this.store.screen as unknown as {
      kind?: string
      tableName?: string
      primaryKey?: string
      filter?: Record<string, unknown>
      selection?: Set<string>
    } | undefined
    if (screen?.kind === 'record' && screen.tableName && screen.primaryKey !== undefined) {
      return assistantContextFor({ tableName: screen.tableName, recordId: screen.primaryKey })
    }
    if (screen?.kind === 'table' && screen.tableName) {
      const selectedIds = screen.selection?.size ? [...screen.selection] : undefined
      return assistantContextFor({ tableName: screen.tableName, filter: screen.filter, selectedIds })
    }
    return undefined
  }

  private label(context: AssistantPageContext | undefined): string | undefined {
    return contextLabel(context, context?.tableName ? this.store.meta?.tables?.[context.tableName]?.label : undefined)
  }

  private canAttach(): boolean {
    const bulk = Boolean((this.store.meta?.processes as Record<string, unknown> | undefined)?.storeSavedBulkLoadProfile)
    return assistantAttachmentPolicy(this.config, bulk).enabled
  }

  /** Sends the question line (or `text`). */
  ask(text = this.editor.value): void {
    const question = text.trim()
    if (!question) return
    if (this.config && !this.config.enabled) {
      this.store.flash(`assistant ${describeAssistantConfig(this.config)}`, 'error')
      return
    }
    this.history.add(question)
    this.historyIndex = -1
    this.editor.set('')
    this.linkCursor = -1
    this.scrollBack = 0
    const context = this.pageContext()
    const pageOnly = this.dropContext ? undefined : this.pinned
    const exchange: Exchange = {
      question,
      context,
      contextLabel: this.label(pageOnly),
      ...(this.attachments.length ? { attachments: this.attachments.map((a) => a.fileName || a.uploadRef) } : {}),
      startedAt: Date.now(),
    }
    this.exchanges.push(exchange)
    const abort = new AbortController()
    const run: ActiveRun = { abort, cancelling: false }
    this.runs.set(exchange, run)
    this.ensureTicker()

    const finish = () => {
      if (run.stopTimer) clearTimeout(run.stopTimer)
      this.runs.delete(exchange)
      this.releaseTicker()
      this.store.bump()
    }

    const runTurn = async () => {
      const api = this.assistant()
      // If user explicitly toggled writeMode before creating the conversation, create + patch it first
      let convId = this.conversationId
      if (convId === undefined && this.config?.features?.writeMode && this.writeMode !== Boolean(this.config.preferences?.defaultWriteMode)) {
        const created = await api.createConversation({ context })
        convId = created.id
        this.conversationId = convId
        this.conversation = await api.updateConversation(convId, { writeMode: this.writeMode })
      }
      const answer = await api.ask(question, {
        conversationId: convId,
        context,
        concurrency: this.concurrency,
        signal: abort.signal,
        onEvent: (event, partial) => {
          exchange.answer = partial
          if (event.type === 'message.start') {
            this.conversationId = partial.conversationId
            if (typeof partial.turnId === 'number') run.turnId = partial.turnId
          }
          if (event.type === 'tool.start' && typeof event.summary === 'string') exchange.activity = event.summary
          if (event.type === 'turn.phase' && typeof event.label === 'string' && event.label) exchange.activity = event.label
          if (event.type === 'ui.navigate' && typeof event.href === 'string' && this.autoNavigate) {
            this.handleAutoNavigate(event.href)
          }
          this.store.bump()
        },
      })
      exchange.answer = answer
      this.conversationId = answer.conversationId
      for (const pa of answer.pendingActions ?? []) void this.refreshPendingAction(exchange, pa.actionId)
    }

    runTurn().catch((e: unknown) => {
      exchange.error = abort.signal.aborted ? 'stopped' : errorText(e)
    }).finally(finish)
    this.store.bump()
  }

  private handleAutoNavigate(href: string): void {
    const keepFocus = this.store.assistantLayout()?.mode === 'side' && this.store.focus === 'assistant'
    followLink(this.store, href)
    if (keepFocus) {
      queueMicrotask(() => {
        if (this.store.assistantOpen) this.store.focus = 'assistant'
        this.store.bump()
      })
    }
  }

  /** Drop protected details while retaining the conversation and decision status. */
  closeReviews(): void {
    for (const ex of this.exchanges) {
      for (const entry of Object.values(ex.actionStates ?? {})) {
        entry.reviewing = false
        entry.loadingReview = false
        if (entry.action) delete entry.action.changes
      }
    }
  }

  /** Fetches the live status of a pending action (`GET /assistant/actions/{id}`). */
  async refreshPendingAction(exchange: Exchange, actionId: number): Promise<void> {
    const seq = (this.actionRefreshSeq.get(actionId) ?? 0) + 1
    this.actionRefreshSeq.set(actionId, seq)
    const states = (exchange.actionStates ??= {})
    const entry = (states[actionId] ??= {})
    if (entry.action) delete entry.action.changes
    entry.loadingReview = entry.reviewing
    try {
      const action = await this.assistant().getAction(actionId)
      if (this.actionRefreshSeq.get(actionId) !== seq) return
      if (action.id !== actionId) throw new Error('The server returned a different proposal.')
      const wasPending = entry.action?.status === 'PENDING'
      const showChanges = this.store.assistantOpen && action.status === 'PENDING' &&
        (entry.reviewing || action.toolName === 'save_dashboard')
      entry.action = showChanges ? action : { ...action, changes: undefined }
      if (wasPending && studioMetadataChanged(action)) this.store.reloadMetadata()
      entry.error = undefined
    } catch (e) {
      if (this.actionRefreshSeq.get(actionId) !== seq) return
      // ignore 404 on older servers/stubs without the action endpoint
      if (!(e instanceof Error && /404|not found/i.test(e.message))) entry.error = errorText(e)
    }
    entry.loadingReview = false
    this.store.bump()
  }

  /** Confirms (`confirm = true`) or cancels (`confirm = false`) a proposed write action. */
  async decideAction(exchange: Exchange, render: AssistantPendingActionRender, confirm: boolean): Promise<void> {
    const states = (exchange.actionStates ??= {})
    const entry = (states[render.actionId] ??= {})
    if (entry.busy) return
    if (confirm && render.actionKind === 'save_dashboard' && !dashboardProposalChanges(render, entry.action).length) return
    entry.busy = true
    this.actionRefreshSeq.set(render.actionId, (this.actionRefreshSeq.get(render.actionId) ?? 0) + 1)
    entry.reviewing = false
    entry.loadingReview = false
    if (entry.action) delete entry.action.changes
    entry.error = undefined
    this.store.bump()
    try {
      const api = this.assistant()
      const decided = confirm ? await api.confirmAction(render.actionId) : await api.rejectAction(render.actionId)
      if (decided.id !== render.actionId) throw new Error('The server returned a different proposal.')
      entry.action = { ...decided, changes: undefined }
      if (decided.status === 'EXECUTED') {
        this.store.flash(decided.resultSummary || `${render.summary} — done`)
        const changed = studioMetadataChanged(decided, render.actionKind)
        if (changed) this.store.reloadMetadata()
        if (!changed || this.store.screen?.kind !== 'home') this.store.screen?.refresh?.()
      } else if (decided.status === 'REJECTED') {
        this.store.flash('proposal cancelled; nothing changed')
      } else if (decided.status === 'FAILED') {
        this.store.flash(decided.resultSummary || 'action failed', 'error')
      }
    } catch (e) {
      entry.error = errorText(e)
      this.store.flash(entry.error, 'error')
      void this.refreshPendingAction(exchange, render.actionId)
    } finally {
      entry.busy = false
      this.store.bump()
    }
  }

  /** Ctrl+X: asks the server to stop running turn(s); a second press stops locally right away. */
  stop(): void {
    if (!this.runs.size) return
    let requestedServer = false
    for (const [exchange, run] of this.runs) {
      if (run.cancelling || run.turnId === undefined) {
        run.cancelling = true
        exchange.cancelling = true
        if (run.stopTimer) clearTimeout(run.stopTimer)
        run.abort.abort()
        continue
      }
      run.cancelling = true
      exchange.cancelling = true
      requestedServer = true
      const turnId = run.turnId
      run.stopTimer = setTimeout(() => run.abort.abort(), 15_000)
      void this.assistant().cancelTurn(turnId).then(({ status }) => {
        if (['FINISHED', 'COMPLETE', 'CANCELLED', 'ERROR'].includes(status)) run.abort.abort()
      }).catch(() => {
        if (run.stopTimer) clearTimeout(run.stopTimer)
        run.abort.abort()
      })
    }
    this.store.flash(requestedServer ? 'stopping the answer… (Ctrl+X again stops immediately)' : 'stopped the answer')
    this.store.bump()
  }

  /** Ctrl+L: a new conversation (the question history stays). */
  clear(): void {
    for (const [, run] of this.runs) {
      if (run.stopTimer) clearTimeout(run.stopTimer)
      run.abort.abort()
    }
    this.runs.clear()
    this.releaseTicker()
    this.exchanges = []
    this.conversationId = undefined
    this.conversation = undefined
    this.attachments = []
    this.writeMode = Boolean(this.config?.preferences?.defaultWriteMode)
    this.linkCursor = -1
    this.scrollBack = 0
    this.store.bump()
  }

  /** F4: toggles Read-only / Write mode on the current conversation. */
  toggleWriteMode(): void {
    if (!this.config?.features?.writeMode) {
      this.store.flash('write mode is not enabled on this server', 'error')
      return
    }
    const next = !this.writeMode
    this.writeMode = next
    if (this.conversationId !== undefined) {
      this.store.run(this.assistant().updateConversation(this.conversationId, { writeMode: next }), (updated) => {
        this.conversation = updated
        this.writeMode = Boolean(updated.writeMode ?? next)
        this.store.flash(this.writeMode ? 'Write mode on (writes still require your confirmation)' : 'Read-only mode on')
      })
    } else {
      this.store.flash(next ? 'Write mode on for this conversation' : 'Read-only mode on')
      this.store.bump()
    }
  }

  /** Loads an existing conversation, restores its messages, refreshes pending actions, and reattaches streaming turns. */
  async openConversation(id: number): Promise<void> {
    for (const [, run] of this.runs) {
      if (run.stopTimer) clearTimeout(run.stopTimer)
      run.abort.abort()
    }
    this.runs.clear()
    this.releaseTicker()
    this.attachments = []
    this.linkCursor = -1
    this.scrollBack = 0
    try {
      const api = this.assistant()
      const detail = await api.getConversation(id)
      this.conversationId = detail.conversation.id
      this.conversation = detail.conversation
      this.writeMode = Boolean(detail.conversation.writeMode)
      const exchanges: Exchange[] = []
      let current: Exchange | undefined
      for (const msg of detail.messages) {
        if (msg.role === 'USER') {
          const text = msg.parts.map((p) => (p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('').trim()
          current = { question: text || '(message)', startedAt: Date.parse(msg.createDate) || Date.now() }
          exchanges.push(current)
        } else if (msg.role === 'ASSISTANT') {
          const answer = answerFromMessage(detail.conversation.id, msg)
          if (current && !current.answer) {
            current.answer = answer
          } else {
            current = { question: '(assistant)', answer, startedAt: Date.parse(msg.createDate) || Date.now() }
            exchanges.push(current)
          }
          for (const pa of answer.pendingActions ?? []) void this.refreshPendingAction(current, pa.actionId)
          if (msg.status === 'STREAMING' && msg.turnId !== null) this.attachTurn(current, msg.turnId, detail.conversation.id)
        } else if (msg.role === 'SYSTEM_NOTICE') {
          const noticeText = msg.parts.map((p) => (typeof p.text === 'string' ? p.text : '')).filter(Boolean).join(' ')
          if (noticeText) {
            const target = current ?? (() => { const ex: Exchange = { question: '(notice)', startedAt: Date.parse(msg.createDate) || Date.now() }; exchanges.push(ex); return ex })()
            target.answer ??= { conversationId: detail.conversation.id, text: '', status: 'COMPLETE', notices: [], numbers: [], links: [], tools: [] }
            target.answer.notices.push({ level: 'info', text: noticeText })
          }
        }
      }
      this.exchanges = exchanges
      if (detail.conversation.unreadCount > 0) {
        void api.updateConversation(id, { read: true }).catch(() => undefined)
      }
      this.store.bump()
    } catch (e) {
      this.store.error(e)
    }
  }

  /** Reattaches a streaming exchange to a turn running on the server. */
  private attachTurn(exchange: Exchange, turnId: number, conversationId: number): void {
    if ([...this.runs.values()].some((r) => r.turnId === turnId)) return
    const abort = new AbortController()
    const run: ActiveRun = { abort, turnId, cancelling: false }
    this.runs.set(exchange, run)
    this.ensureTicker()
    this.assistant().resumeTurn(turnId, conversationId, exchange.answer?.lastSeq ?? 0, {
      signal: abort.signal,
      onEvent: (event, partial) => {
        exchange.answer = partial
        if (event.type === 'tool.start' && typeof event.summary === 'string') exchange.activity = event.summary
        if (event.type === 'turn.phase' && typeof event.label === 'string' && event.label) exchange.activity = event.label
        this.store.bump()
      },
    }).then((answer) => {
      exchange.answer = answer
      for (const pa of answer.pendingActions ?? []) void this.refreshPendingAction(exchange, pa.actionId)
    }).catch((e: unknown) => {
      exchange.error = abort.signal.aborted ? 'stopped' : errorText(e)
    }).finally(() => {
      if (run.stopTimer) clearTimeout(run.stopTimer)
      this.runs.delete(exchange)
      this.releaseTicker()
      this.store.bump()
    })
  }

  /** Refreshes pending actions on the current conversation and checks for active turns on the server. */
  async refreshActiveConversation(): Promise<void> {
    for (const ex of this.exchanges) {
      for (const pa of ex.answer?.pendingActions ?? []) void this.refreshPendingAction(ex, pa.actionId)
    }
    try {
      const active = await this.assistant().listActiveTurns()
      const forHere = this.conversationId !== undefined ? active.filter((t) => t.conversationId === this.conversationId) : []
      for (const turn of forHere) {
        if ([...this.runs.values()].some((r) => r.turnId === turn.turnId)) continue
        let ex = this.exchanges.find((e) => e.answer?.turnId === turn.turnId || e.answer?.messageId === turn.assistantMessageId)
        if (!ex) {
          ex = { question: '(active turn)', startedAt: Date.parse(turn.startedAt) || Date.now() }
          this.exchanges.push(ex)
        }
        this.attachTurn(ex, turn.turnId, turn.conversationId)
      }
      const other = active.filter((t) => t.conversationId !== this.conversationId)
      if (other.length) this.store.flash(`${other.length} assistant answer${other.length === 1 ? '' : 's'} running in another conversation (F3)`)
    } catch {
      // older servers without /turns/active
    }
  }

  /** F3: opens the conversations overlay. */
  openConversations(): void {
    this.store.open(new AssistantConversationsOverlay(this.store, () => this.assistant(), this.conversationId, {
      onSelect: (conv) => { void this.openConversation(conv.id) },
      onNew: () => this.clear(),
      onChanged: (conv) => {
        if (conv.id === this.conversationId) {
          this.conversation = conv
          this.writeMode = Boolean(conv.writeMode)
          this.store.bump()
        }
      },
      onDeleted: (id) => {
        if (id === this.conversationId) this.clear()
      },
    }))
  }

  /** F8: opens the explain-access overlay (`GET /assistant/access`). */
  openAccess(): void {
    const table = this.pageContext()?.tableName ?? this.pinned?.tableName
    this.store.open(new AssistantAccessOverlay(this.store, () => this.assistant(), table))
  }

  /** F7: attaches a local file (`POST /uploads`) or manages existing attachments. */
  openAttachments(): void {
    const bulk = Boolean((this.store.meta?.processes as Record<string, unknown> | undefined)?.storeSavedBulkLoadProfile)
    const policy = assistantAttachmentPolicy(this.config, bulk)
    if (!policy.enabled) {
      this.store.flash('attachments are not enabled on this server', 'error')
      return
    }
    if (!this.attachments.length) {
      this.pickAndUploadAttachment()
      return
    }
    const choices: Choice<string>[] = [
      { label: 'Attach another file…', value: '__add__', detail: `${this.attachments.length} attached` },
      ...this.attachments.map((a) => ({
        label: `Remove ${a.fileName || a.uploadRef}`,
        value: `remove:${a.uploadRef}`,
        detail: a.sizeBytes ? formatAttachmentBytes(a.sizeBytes) : undefined,
      })),
      { label: 'Clear all attachments', value: '__clear__' },
    ]
    this.store.open(new ChoiceOverlay<string>(this.store, 'Assistant attachments', choices, (picked) => {
      if (picked === '__add__') this.pickAndUploadAttachment()
      else if (picked === '__clear__') { this.attachments = []; this.store.flash('attachments cleared') }
      else if (picked.startsWith('remove:')) {
        const ref = picked.slice('remove:'.length)
        this.attachments = this.attachments.filter((a) => a.uploadRef !== ref)
        this.store.flash('attachment removed')
      }
      this.store.bump()
    }, 'Enter chooses'))
  }

  /** Uploads a local file at `path` and attaches it to the conversation. */
  async attachFilePath(filePath: string): Promise<void> {
    const bulk = Boolean((this.store.meta?.processes as Record<string, unknown> | undefined)?.storeSavedBulkLoadProfile)
    const policy = assistantAttachmentPolicy(this.config, bulk)
    const name = basename(filePath)
    let bytes: Uint8Array
    try {
      const fd = openSync(filePath, 'r')
      try {
        const { size } = fstatSync(fd)
        const problem = checkAssistantAttachment({ name, size }, policy, this.attachments.length)
        if (problem) {
          this.store.flash(problem, 'error')
          return
        }
        // Only read the approved size, even if the file grows during the read.
        bytes = new Uint8Array(size)
        let offset = 0
        while (offset < size) {
          const count = readSync(fd, bytes, offset, size - offset, null)
          if (!count) throw new Error('file changed while reading')
          offset += count
        }
      } finally {
        closeSync(fd)
      }
    } catch (e) {
      this.store.flash(`Cannot read ${name}: ${errorText(e)}`, 'error')
      return
    }
    try {
      const uploaded = await this.assistant().uploadAttachment({ name, bytes })
      this.attachments.push({ uploadRef: uploaded.ref, fileName: uploaded.fileName, sizeBytes: uploaded.sizeBytes, contentType: uploaded.contentType })
      this.store.flash(`attached ${uploaded.fileName} (${formatAttachmentBytes(uploaded.sizeBytes)})`)
      this.store.bump()
    } catch (e) {
      this.store.error(e)
    }
  }

  private pickAndUploadAttachment(): void {
    openFile(this.store, 'Attach file to assistant', (filePath) => {
      void this.attachFilePath(filePath)
    })
  }

  /** F6: Assistant Actions menu for every conversation/mode/setting control. */
  openActions(): void {
    const conv = this.conversation
    const hasConv = this.conversationId !== undefined
    const choices: Choice<() => void>[] = [
      { label: 'Conversations (history)…', value: () => this.openConversations(), detail: 'F3' },
      ...(this.config?.features?.writeMode ? [{
        label: this.writeMode ? 'Switch to Read-only mode' : 'Switch to Write mode',
        value: () => this.toggleWriteMode(),
        detail: 'F4',
      }] : []),
      ...(this.canAttach() ? [{
        label: this.attachments.length ? `Attachments (${this.attachments.length})…` : 'Attach a file…',
        value: () => this.openAttachments(),
        detail: 'F7',
      }] : []),
      { label: 'Explain my assistant access…', value: () => this.openAccess(), detail: 'F8' },
      {
        label: `When asking during an answer: ${this.concurrency === 'concurrent' ? 'Answer both' : 'Replace it'}`,
        value: () => {
          this.concurrency = this.concurrency === 'concurrent' ? 'supersede' : 'concurrent'
          this.store.flash(`concurrency: ${this.concurrency === 'concurrent' ? 'answer both' : 'replace earlier answer'}`)
          this.store.bump()
        },
        detail: 'toggle',
      },
      {
        label: `Auto-open navigated screens: ${this.autoNavigate ? 'On' : 'Off'}`,
        value: () => {
          this.autoNavigate = !this.autoNavigate
          this.store.flash(`auto-navigate ${this.autoNavigate ? 'on' : 'off'}`)
          this.store.bump()
        },
        detail: 'toggle',
      },
      {
        label: this.dropContext ? 'Include page context' : 'Drop page context',
        value: () => {
          this.dropContext = !this.dropContext
          this.store.flash(this.dropContext ? 'questions go without the page context' : 'questions carry the page context')
          this.store.bump()
        },
        detail: 'Ctrl+D',
      },
      { label: 'Check active turns / refresh', value: () => { void this.loadConfig(true) }, detail: 'F5' },
      ...(hasConv ? [
        {
          label: 'Rename this conversation…',
          value: () => this.store.open(new PromptOverlay(this.store, 'Rename conversation', 'Enter saves · Esc cancels', (t) => {
            const trimmed = t.trim()
            if (!trimmed || this.conversationId === undefined) return
            this.store.run(this.assistant().updateConversation(this.conversationId, { title: trimmed }), (u) => {
              this.conversation = u
              this.store.flash('conversation renamed')
            })
          }, conv?.title ?? '')),
        },
        {
          label: conv?.pinned ? 'Unpin this conversation' : 'Pin this conversation',
          value: () => {
            if (this.conversationId === undefined) return
            this.store.run(this.assistant().updateConversation(this.conversationId, { pinned: !conv?.pinned }), (u) => {
              this.conversation = u
              this.store.flash(u.pinned ? 'conversation pinned' : 'conversation unpinned')
            })
          },
        },
        {
          label: conv?.status === 'ARCHIVED' ? 'Unarchive this conversation' : 'Archive this conversation',
          value: () => {
            if (this.conversationId === undefined) return
            const next = conv?.status === 'ARCHIVED' ? 'ACTIVE' : 'ARCHIVED'
            this.store.run(this.assistant().updateConversation(this.conversationId, { status: next }), (u) => {
              this.conversation = u
              this.store.flash(next === 'ARCHIVED' ? 'conversation archived' : 'conversation restored')
            })
          },
        },
        {
          label: 'Delete this conversation…',
          value: () => {
            const id = this.conversationId
            if (id === undefined) return
            this.store.confirm('Delete this conversation and its messages? This cannot be undone.', () => {
              this.store.run(this.assistant().deleteConversation(id), () => {
                this.clear()
                this.store.flash('conversation deleted')
              })
            })
          },
        },
      ] : []),
      { label: 'New conversation', value: () => this.clear(), detail: 'Ctrl+L' },
    ]
    this.store.open(new ChoiceOverlay(this.store, 'Assistant actions', choices, (run) => run(), 'Enter runs'))
  }

  /** Sends thumbs up (+1) or opens a comment prompt for thumbs down (-1). */
  private submitFeedback(exchange: Exchange, messageId: number, rating: 1 | -1): void {
    const send = (comment?: string) => {
      exchange.feedback = rating
      this.store.bump()
      this.assistant().sendFeedback(messageId, comment ? { rating, comment } : { rating }).then(() => {
        this.store.flash('thanks for the feedback')
      }).catch((e) => {
        exchange.feedback = undefined
        this.store.error(e)
      })
    }
    if (rating === 1) {
      send()
      return
    }
    this.store.open(new PromptOverlay(
      this.store,
      'What went wrong? (optional)',
      'Enter sends feedback · Esc cancels',
      (comment) => send(comment.trim() || undefined),
      '',
    ))
  }

  /** A table's primary key field from the metadata (links that filter on it are that record). */
  readonly primaryKeyOf = (table: string): string | undefined => (this.store.meta?.tables?.[table] as { primaryKeyField?: string } | undefined)?.primaryKeyField

  /** Every link of the conversation, in reading order, once per target. */
  links(): Array<{ label: string; href: string }> {
    return chatLinks(this.exchanges, this.primaryKeyOf)
  }

  /** Builds the full current document (lines + interactive targets) for `width`. */
  private buildDoc(width: number): { lines: ChatLine[]; targets: ChatTarget[] } {
    if (this.exchanges.length) return chatDocument(this.exchanges, width, Date.now(), this.primaryKeyOf)
    return this.introDoc(width)
  }

  /** Returns the currently built targets (computing lazily if needed). */
  targets(): ChatTarget[] {
    return this.buildDoc(this.lastWidth).targets
  }

  /** `u` on a link target: its address, shown (never opened). */
  showUrl(index = this.linkCursor): void {
    const target = this.lastTargets[index] ?? this.targets()[index]
    if (target?.kind === 'link') this.store.message(`${target.label}\n${target.href}`, 'info', 'Link address')
  }

  /** Opens a link target in the screen beside (or, on a narrow terminal, under) the panel. */
  openLink(index = this.linkCursor): void {
    const target = this.lastTargets[index] ?? this.targets()[index]
    if (!target || target.kind !== 'link') return
    this.linkCursor = -1
    this.store.focus = 'content'
    if (this.store.width < SIDE_MIN_WIDTH) this.store.closeAssistant()
    followLink(this.store, target.href)
  }

  /** Activates any interactive target (link, confirm/cancel, prompt chip, retry, tools, feedback). */
  activateTarget(index = this.linkCursor): void {
    const target = this.lastTargets[index] ?? this.targets()[index]
    if (!target) return
    switch (target.kind) {
      case 'link':
        this.openLink(index)
        return
      case 'action-confirm': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          this.linkCursor = -1
          void this.decideAction(ex, target.render, true)
        }
        return
      }
      case 'action-cancel': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          this.linkCursor = -1
          void this.decideAction(ex, target.render, false)
        }
        return
      }
      case 'action-review': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          const states = (ex.actionStates ??= {})
          const entry = (states[target.actionId] ??= {})
          entry.reviewing = !entry.reviewing
          if (entry.reviewing) void this.refreshPendingAction(ex, target.actionId)
          else if (entry.action) delete entry.action.changes
          this.store.bump()
        }
        return
      }
      case 'action-toggle': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          const states = (ex.actionStates ??= {})
          const entry = (states[target.actionId] ??= {})
          entry.expanded = !entry.expanded
          this.store.bump()
        }
        return
      }
      case 'prompt':
        this.linkCursor = -1
        this.ask(target.prompt)
        return
      case 'retry': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          this.linkCursor = -1
          this.ask(ex.question)
        }
        return
      }
      case 'tools-toggle': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          ex.toolsExpanded = !ex.toolsExpanded
          this.store.bump()
        }
        return
      }
      case 'feedback': {
        const ex = this.exchanges[target.exchangeIndex]
        if (ex) {
          this.linkCursor = -1
          this.submitFeedback(ex, target.messageId, target.rating)
        }
        return
      }
    }
  }

  dispose(): void {
    for (const [, run] of this.runs) {
      if (run.stopTimer) clearTimeout(run.stopTimer)
      run.abort.abort()
    }
    this.runs.clear()
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = undefined
  }

  fkeys(): FKeyLabels {
    return {
      3: 'Chats',
      4: this.config?.features?.writeMode ? (this.writeMode ? 'Read' : 'Write') : null,
      5: 'Refresh',
      6: 'Actions',
      7: this.canAttach() ? 'Attach' : null,
      8: 'Access',
    }
  }

  helpKeys(): Array<[string, string]> {
    return [
      ['Enter', 'ask the question (on a link, button or prompt: activate it)'],
      ['Tab  Shift+Tab', 'move over links, Confirm/Cancel buttons, prompts, tools and feedback'],
      ['↑ ↓', 'question history of this profile (on items: previous / next item)'],
      ['PgUp PgDn', 'scroll the conversation'],
      ['F3', 'conversations (open, rename, pin, archive, delete)'],
      ['F4', 'toggle Read-only / Write mode'],
      ['F5', 'refresh assistant config, active turns and pending actions'],
      ['F6', 'assistant actions menu (concurrency, auto-navigate, rename, delete…)'],
      ['F7', 'attach or remove files'],
      ['F8', 'explain assistant data access for your account'],
      ['Ctrl+D', 'send without / with the page context'],
      ['Ctrl+L', 'new conversation'],
      ['Ctrl+X', 'stop the answer (press twice to stop immediately)'],
      ['u', 'on a link: show its address'],
      ['F12  Ctrl+G', 'hide the panel (the conversation, context and draft are kept); again shows it'],
      ['Esc', 'hide the panel (on an item: back to the question line)'],
    ]
  }

  onKey(key: Key): boolean {
    const targets = this.targets()
    this.lastTargets = targets
    if (this.linkCursor >= targets.length) this.linkCursor = targets.length ? targets.length - 1 : -1
    if (key.ctrl && key.name === 'x') return this.stop(), true
    if (key.ctrl && key.name === 'l') return this.clear(), true
    if (key.ctrl && key.name === 'd') {
      this.dropContext = !this.dropContext
      this.store.flash(this.dropContext ? 'questions go without the page context' : 'questions carry the page context')
      return true
    }
    switch (key.name) {
      case 'escape':
        // hides the panel; the draft on the question line stays for next time
        if (this.linkCursor >= 0) this.linkCursor = -1
        else this.store.closeAssistant()
        return true
      case 'f3':
        this.openConversations()
        return true
      case 'f4':
        this.toggleWriteMode()
        return true
      case 'f5':
        void this.loadConfig(true)
        return true
      case 'f6':
        this.openActions()
        return true
      case 'f7':
        this.openAttachments()
        return true
      case 'f8':
        this.openAccess()
        return true
      case 'tab':
        if (!targets.length) return this.store.flash('no links or actions in this conversation yet'), true
        this.linkCursor = key.shift ? (this.linkCursor <= 0 ? targets.length - 1 : this.linkCursor - 1) : (this.linkCursor + 1) % targets.length
        this.revealLink()
        return true
      case 'return': case 'enter':
        if (this.linkCursor >= 0) this.activateTarget()
        else this.ask()
        return true
      case 'pageup': this.scrollBack += Math.max(1, this.lastHeight - 1); return true
      case 'pagedown': this.scrollBack = Math.max(0, this.scrollBack - Math.max(1, this.lastHeight - 1)); return true
      case 'up': case 'down': {
        if (this.linkCursor >= 0) {
          this.linkCursor = key.name === 'up' ? Math.max(0, this.linkCursor - 1) : Math.min(targets.length - 1, this.linkCursor + 1)
          this.revealLink()
          return true
        }
        const entries = this.history.entries()
        if (!entries.length) return true
        this.historyIndex = key.name === 'up' ? Math.min(entries.length - 1, this.historyIndex + 1) : Math.max(-1, this.historyIndex - 1)
        this.editor.set(this.historyIndex < 0 ? '' : entries[this.historyIndex]!)
        return true
      }
      default:
        break
    }
    if (key.name.startsWith('f') && /^f\d+$/.test(key.name)) return false
    if (this.linkCursor >= 0 && !key.ctrl && !key.meta && key.sequence === 'u') {
      if (targets[this.linkCursor]?.kind === 'link') return this.showUrl(), true
    }
    if (this.editor.handle(key)) {
      this.linkCursor = -1
      return true
    }
    return false
  }

  paste(text: string): void {
    this.linkCursor = -1
    this.editor.insert(text)
    this.store.bump()
  }

  /** Scrolls so the focused item is on screen (set on the next render). */
  private pendingReveal = false
  private revealLink(): void {
    this.pendingReveal = true
  }

  private introDoc(width: number): { lines: ChatLine[]; targets: ChatTarget[] } {
    const c = this.config
    if (!c) return { lines: [{ text: 'checking the assistant…', role: 'activity' }], targets: [] }
    if (!c.installed) return { lines: wrap('The assistant extension is not installed on this server.', width).map((text) => ({ text, role: 'error' })), targets: [] }
    if (!c.enabled) {
      const base: ChatLine[] = [
        { text: `The assistant is off (${c.reason ?? 'unknown'}).`, role: 'error' },
        ...(c.message ? [{ text: c.message, role: 'meta' as const }] : []),
        { text: 'F5 checks again.', role: 'meta' },
      ]
      return { lines: base.flatMap((x) => wrap(x.text, width).map((text) => ({ ...x, text }))), targets: [] }
    }
    const greeting = c.greeting ?? `Ask about your data; answers use your permissions (model ${c.model ?? '?'}).`
    const lines: ChatLine[] = wrap(greeting, width).map((text) => ({ text, role: 'meta' }))
    const targets: ChatTarget[] = []
    for (const p of c.starterPrompts.slice(0, 5)) {
      const tid = targets.length
      targets.push({ kind: 'prompt', label: p, prompt: p })
      const text = trunc(`▸ ${p}`, width)
      lines.push({ text, role: 'link', target: tid, segs: [{ text, style: 'button', target: tid }] })
    }
    return { lines, targets }
  }

  private targetAt(l: ChatLine, x: number): number | undefined {
    if (!l.segs?.length) return l.target
    let col = 0
    for (const seg of l.segs) {
      const w = cellWidth(seg.text)
      if (x >= col && x < col + w && seg.target !== undefined) return seg.target
      col += w
    }
    return l.target
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    if (this.store.assistantLayout()?.mode === 'side') this.capturePageContext()
    const inner = Math.max(10, width - 2)
    this.lastWidth = inner
    const pageOnly = this.dropContext ? undefined : this.pinned
    const label = this.label(pageOnly)
    const modeTag = this.config?.features?.writeMode ? (this.writeMode ? '[Write] ' : '[Read-only] ') : ''
    const ctxLine = `${modeTag}${this.dropContext ? 'no page context (Ctrl+D adds it)' : label ? `on: ${label} (Ctrl+D drops)` : 'no page context'}`
    const hasAttachBar = this.attachments.length > 0
    const bodyHeight = Math.max(1, height - 2 - 3 - (hasAttachBar ? 1 : 0))
    this.lastHeight = bodyHeight

    const doc = this.buildDoc(inner)
    const all = doc.lines
    this.lastTargets = doc.targets
    if (this.linkCursor >= doc.targets.length) this.linkCursor = doc.targets.length ? doc.targets.length - 1 : -1

    if (this.pendingReveal && this.linkCursor >= 0) {
      const at = all.findIndex((l) => l.segs?.some((x) => x.target === this.linkCursor) || l.target === this.linkCursor)
      if (at >= 0) {
        const bottom = all.length - this.scrollBack
        if (at < bottom - bodyHeight) this.scrollBack = all.length - at - bodyHeight
        else if (at >= bottom) this.scrollBack = Math.max(0, all.length - at - 1)
      }
      this.pendingReveal = false
    }
    const maxScroll = Math.max(0, all.length - bodyHeight)
    this.scrollBack = Math.min(this.scrollBack, maxScroll)
    const end = all.length - this.scrollBack
    const shown = all.slice(Math.max(0, end - bodyHeight), end)

    const color = (l: ChatLine): string => {
      switch (l.role) {
        case 'question': case 'heading': case 'header': return t.acc
        case 'context': case 'meta': case 'activity': case 'rule': return t.dim
        case 'number': return t.acc2
        case 'link': case 'ok': return t.ok
        case 'warn': return t.warn
        case 'error': return t.err
        case 'card': return t.fg
        default: return t.fg
      }
    }
    const segColor = (l: ChatLine, seg: Seg): string => {
      switch (seg.style) {
        case 'link': return t.ok
        case 'code': return t.acc2
        case 'dim': return t.dim
        case 'ok': case 'buttonOk': return t.ok
        case 'warn': return t.warn
        case 'err': case 'buttonErr': return t.err
        case 'button': return t.acc
        default: return color(l)
      }
    }

    const rows = shown.map((l, i) => {
      const used = l.segs ? l.segs.reduce((n, x) => n + cellWidth(x.text), 0) : 0
      const body = l.segs
        ? (
          <text flexShrink={0} wrapMode="none">
            {l.segs.map((seg, k) => {
              const selected = seg.target !== undefined && seg.target === this.linkCursor
              const fg = selected ? t.selFg : segColor(l, seg)
              const bg = selected ? t.selBg : undefined
              const bold = seg.style === 'bold' || seg.style === 'buttonOk' || seg.style === 'buttonErr'
              return <span key={k} fg={fg} bg={bg}>{bold ? <strong>{seg.text}</strong> : seg.text}</span>
            })}
            <span>{' '.repeat(Math.max(0, inner - used))}</span>
          </text>
        )
        : <text flexShrink={0} wrapMode="none" fg={color(l)}>{pad(l.text, inner)}</text>
      const hasInteractive = l.target !== undefined || Boolean(l.segs?.some((s) => s.target !== undefined))
      return !hasInteractive
        ? <box key={i} height={1} width={inner}>{body}</box>
        : (
          <Zone
            key={i}
            onClick={(e) => {
              this.store.focus = 'assistant'
              const hit = this.targetAt(l, e.x)
              if (hit !== undefined) {
                this.linkCursor = hit
                this.activateTarget(hit)
              }
            }}
          >
            <box height={1} width={inner}>{body}</box>
          </Zone>
        )
    })
    while (rows.length < bodyHeight) rows.push(<box key={`p${rows.length}`} height={1} width={inner}><text flexShrink={0} wrapMode="none">{pad('', inner)}</text></box>)

    const view = this.editor.view(Math.max(1, inner - 2))
    const ready = !this.config || this.config.enabled
    const focusedTarget = this.linkCursor >= 0 ? doc.targets[this.linkCursor] : undefined
    const hint = focusedTarget
      ? focusedTarget.kind === 'link'
        ? 'Enter opens · u address · ↑↓ Tab items · Esc back to question'
        : `Enter: ${focusedTarget.label} · ↑↓ Tab items · Esc back to question`
      : this.streaming
        ? `answering${this.runs.size > 1 ? ` (${this.runs.size})` : ''}… Ctrl+X stops · F3 chats · PgUp PgDn scroll · F12/Esc hides`
        : 'Enter asks · Tab items · F3 chats · F6 actions · ↑↓ history · Ctrl+L new · F12/Esc hides'

    const convTitle = this.conversation?.title?.trim()
    const headName = convTitle || (this.config?.displayName?.trim() || 'Assistant')
    const title = `${headName}${!convTitle && this.config?.model && ready ? ` · ${this.config.model}` : ''}${this.scrollBack ? ` · ↑${this.scrollBack}` : ''}`
    const attachText = hasAttachBar
      ? `Attached (${this.attachments.length}): ${this.attachments.map((a) => a.fileName || a.uploadRef).join(', ')} · F7 manage`
      : ''

    return (
      <Zone
        onClick={() => { this.store.focus = 'assistant' }}
        onWheel={(e) => {
          this.store.focus = 'assistant'
          const step = 3
          if (e.direction === 'up') this.scrollBack = Math.min(maxScroll, this.scrollBack + step)
          else if (e.direction === 'down') this.scrollBack = Math.max(0, this.scrollBack - step)
          this.store.bump()
          return true
        }}
      >
        <box flexDirection="column" overflow="hidden" width={width} height={height} {...borderProps(focused)} title={` ${trunc(title, Math.max(1, width - 4))} `}>
          <text flexShrink={0} wrapMode="none" fg={this.writeMode && this.config?.features?.writeMode ? t.warn : t.dim}>{pad(trunc(ctxLine, inner), inner)}</text>
          {rows}
          {hasAttachBar && (
            <Zone onClick={() => { this.store.focus = 'assistant'; this.openAttachments() }}>
              <text flexShrink={0} wrapMode="none" fg={t.acc2}>{pad(trunc(attachText, inner), inner)}</text>
            </Zone>
          )}
          <Zone onClick={() => { this.store.focus = 'assistant'; this.linkCursor = -1 }}>
            <text flexShrink={0} wrapMode="none">
              <span fg={t.acc}>{'> '}</span>
              <span fg={ready ? t.fg : t.dim}>{view.before}</span>
              <span fg={focused && this.linkCursor < 0 ? t.selFg : t.fg} bg={focused && this.linkCursor < 0 ? t.selBg : undefined}>{view.at}</span>
              <span fg={ready ? t.fg : t.dim}>{pad(view.after, Math.max(0, inner - 2 - view.before.length - 1))}</span>
            </text>
          </Zone>
          <text flexShrink={0} wrapMode="none" fg={t.dim}>{hintLine(hint, inner)}</text>
        </box>
      </Zone>
    )
  }
}
