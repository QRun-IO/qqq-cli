/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Assistant overlays:
 * - {@link AssistantConversationsOverlay}: browse, search, open/resume, create, rename, pin,
 *   archive/unarchive, and delete past conversations (Active or Archived).
 * - {@link AssistantAccessOverlay}: inspect `GET /assistant/access` (data access level, source,
 *   UI permissions, and per-tool verdicts for each table).
 */

import type { Assistant, AssistantAccessReport, AssistantConversation, AssistantConversationStatus } from '@qrun-io/qqq-core'
import type { Key } from '../keys'
import { LineEditor } from '../line-editor'
import { pickRow } from '../mouse/keys'
import { Zone } from '../mouse/zone'
import { EditorLine, PromptOverlay, overlayId, wrap } from '../overlays/basic'
import { Frame, Line } from '../overlays/frame'
import type { AppStore } from '../store'
import { theme } from '../theme'
import type { Overlay } from '../types'
import { errorText, hintLine, pad, trunc } from '../util/text'

export interface ConversationsCallbacks {
  onSelect: (conversation: AssistantConversation) => void
  onNew: () => void
  onChanged?: (conversation: AssistantConversation) => void
  onDeleted?: (id: number) => void
}

/** Browse and manage the user's assistant conversations (Active and Archived). */
export class AssistantConversationsOverlay implements Overlay {
  readonly id = overlayId('assistant-conversations')
  readonly filter = new LineEditor('')
  status: AssistantConversationStatus = 'ACTIVE'
  conversations: AssistantConversation[] = []
  loading = true
  error?: string
  index = 0

  constructor(
    private readonly store: AppStore,
    private readonly assistant: () => Assistant,
    private readonly activeId: number | undefined,
    private readonly callbacks: ConversationsCallbacks,
  ) {
    void this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.error = undefined
    this.store.bump()
    try {
      this.conversations = await this.assistant().listConversations(this.status)
      const current = this.activeId !== undefined ? this.conversations.findIndex((c) => c.id === this.activeId) : -1
      this.index = current >= 0 ? current : 0
    } catch (e) {
      this.error = errorText(e)
    } finally {
      this.loading = false
      this.store.bump()
    }
  }

  matches(): AssistantConversation[] {
    const q = this.filter.value.trim().toLowerCase()
    if (!q) return this.conversations
    return this.conversations.filter((c) => (c.title ?? '(untitled)').toLowerCase().includes(q) || String(c.id).includes(q))
  }

  private selected(): AssistantConversation | undefined {
    const list = this.matches()
    if (!list.length) return undefined
    this.index = Math.max(0, Math.min(this.index, list.length - 1))
    return list[this.index]
  }

  private renameSelected(): void {
    const conv = this.selected()
    if (!conv) return
    this.store.open(new PromptOverlay(
      this.store,
      'Rename conversation',
      'Enter saves · Esc cancels',
      (title) => {
        const trimmed = title.trim()
        if (!trimmed || trimmed === conv.title) return
        this.store.run(this.assistant().updateConversation(conv.id, { title: trimmed }), (updated) => {
          this.conversations = this.conversations.map((c) => (c.id === updated.id ? updated : c))
          this.callbacks.onChanged?.(updated)
          this.store.flash('conversation renamed')
        })
      },
      conv.title ?? '',
    ))
  }

  private togglePin(): void {
    const conv = this.selected()
    if (!conv) return
    this.store.run(this.assistant().updateConversation(conv.id, { pinned: !conv.pinned }), (updated) => {
      this.conversations = this.conversations.map((c) => (c.id === updated.id ? updated : c))
      this.callbacks.onChanged?.(updated)
      this.store.flash(updated.pinned ? 'conversation pinned' : 'conversation unpinned')
    })
  }

  private toggleArchive(): void {
    const conv = this.selected()
    if (!conv) return
    const next: AssistantConversationStatus = conv.status === 'ARCHIVED' ? 'ACTIVE' : 'ARCHIVED'
    this.store.run(this.assistant().updateConversation(conv.id, { status: next }), (updated) => {
      this.conversations = this.conversations.filter((c) => c.id !== updated.id)
      this.index = Math.max(0, Math.min(this.index, this.conversations.length - 1))
      this.callbacks.onChanged?.(updated)
      this.store.flash(next === 'ARCHIVED' ? 'conversation archived' : 'conversation restored')
    })
  }

  private deleteSelected(): void {
    const conv = this.selected()
    if (!conv) return
    const title = conv.title?.trim() || `Conversation #${conv.id}`
    this.store.confirm(`Delete "${title}" and its messages? This cannot be undone.`, () => {
      this.store.run(this.assistant().deleteConversation(conv.id), () => {
        this.conversations = this.conversations.filter((c) => c.id !== conv.id)
        this.index = Math.max(0, Math.min(this.index, this.conversations.length - 1))
        this.callbacks.onDeleted?.(conv.id)
        this.store.flash('conversation deleted')
      })
    })
  }

  onKey(key: Key): void {
    const list = this.matches()
    if (key.name === 'escape') {
      this.store.closeOverlay(this)
      return
    }
    if (key.ctrl && key.name === 'n') {
      this.store.closeOverlay(this)
      this.callbacks.onNew()
      return
    }
    switch (key.name) {
      case 'tab':
        this.status = this.status === 'ACTIVE' ? 'ARCHIVED' : 'ACTIVE'
        this.index = 0
        void this.load()
        return
      case 'down':
        this.index = Math.min(Math.max(0, list.length - 1), this.index + 1)
        return
      case 'up':
        this.index = Math.max(0, this.index - 1)
        return
      case 'pagedown':
        this.index = Math.min(Math.max(0, list.length - 1), this.index + 10)
        return
      case 'pageup':
        this.index = Math.max(0, this.index - 10)
        return
      case 'return': case 'enter': {
        const picked = this.selected()
        if (!picked) return
        this.store.closeOverlay(this)
        this.callbacks.onSelect(picked)
        return
      }
      case 'f2':
        this.renameSelected()
        return
      case 'f4':
        this.togglePin()
        return
      case 'f5':
        void this.load()
        return
      case 'f6':
        this.toggleArchive()
        return
      case 'f8':
        this.deleteSelected()
        return
      default:
        break
    }
    if (this.filter.handle(key)) this.index = 0
  }

  render(sw: number, sh: number) {
    const t = theme()
    const list = this.matches()
    const width = Math.min(sw - 4, Math.max(54, Math.min(96, sw - 8)))
    const inner = width - 2
    const rows = Math.max(4, Math.min(Math.max(list.length, 4), sh - 10))
    const clamped = Math.max(0, Math.min(this.index, Math.max(0, list.length - 1)))
    const top = Math.max(0, Math.min(clamped - Math.floor(rows / 2), Math.max(0, list.length - rows)))
    const shown = list.slice(top, top + rows)
    const tabLabel = this.status === 'ACTIVE' ? '[Active]  Archived' : ' Active  [Archived]'
    const title = `Assistant conversations · ${this.status === 'ACTIVE' ? 'Active' : 'Archived'}`
    const hint = 'Enter opens · Tab active/archived · F2 rename · F4 pin · F6 archive · F8 delete · Ctrl+N new · Esc'

    return (
      <Frame title={title} width={width} height={rows + 6} screenWidth={sw} screenHeight={sh}>
        <Zone onClick={() => { this.status = this.status === 'ACTIVE' ? 'ARCHIVED' : 'ACTIVE'; void this.load() }}>
          <Line text={` ${tabLabel}   (Tab switches · Ctrl+N new)`} width={inner} fg={t.acc} />
        </Zone>
        <box paddingLeft={1}><EditorLine editor={this.filter} width={width - 4} placeholder="type to filter conversations" /></box>
        {this.loading ? (
          <>
            <Line text=" Loading conversations…" width={inner} fg={t.dim} />
            {Array.from({ length: Math.max(0, rows - 1) }, (_, i) => <Line key={`l${i}`} text="" width={inner} />)}
          </>
        ) : this.error ? (
          <>
            <Line text={` ${trunc(this.error, inner - 1)}`} width={inner} fg={t.err} />
            {Array.from({ length: Math.max(0, rows - 1) }, (_, i) => <Line key={`e${i}`} text="" width={inner} />)}
          </>
        ) : (
          <>
            {shown.map((c, i) => {
              const sel = top + i === clamped
              const activeMark = c.id === this.activeId ? '● ' : '  '
              const pinMark = c.pinned ? '★ ' : ''
              const badges: string[] = []
              if (c.running) badges.push('running')
              if (c.unreadCount > 0) badges.push(`${c.unreadCount} unread`)
              if (c.writeMode) badges.push('write')
              const right = badges.length ? ` [${badges.join(' · ')}]` : ''
              const name = c.title?.trim() || `(untitled #${c.id})`
              const maxName = Math.max(8, inner - 2 - activeMark.length - pinMark.length - right.length)
              const lineText = ` ${activeMark}${pinMark}${pad(trunc(name, maxName), maxName)}${right}`
              return (
                <Zone key={c.id} {...pickRow(() => { this.index = top + i }, () => { this.store.closeOverlay(this); this.callbacks.onSelect(c) })}>
                  <text flexShrink={0} wrapMode="none" fg={sel ? t.selFg : c.id === this.activeId ? t.acc : t.fg} bg={sel ? t.selBg : undefined}>
                    {pad(lineText, inner)}
                  </text>
                </Zone>
              )
            })}
            {Array.from({ length: Math.max(0, rows - shown.length) }, (_, i) => (
              <Line key={`p${i}`} text={i === 0 && !shown.length ? ` (no ${this.status.toLowerCase()} conversations)` : ''} width={inner} fg={t.dim} />
            ))}
          </>
        )}
        <Line text={` ${hintLine(hint, inner - 1)}`} width={inner} fg={t.dim} />
      </Frame>
    )
  }
}

/** Shows the server's `GET /assistant/access` report (per-table data access and tool verdicts). */
export class AssistantAccessOverlay implements Overlay {
  readonly id = overlayId('assistant-access')
  report?: AssistantAccessReport
  loading = true
  error?: string
  scroll = 0
  onlyCurrentTable: boolean

  constructor(
    private readonly store: AppStore,
    private readonly assistant: () => Assistant,
    private readonly currentTable?: string,
  ) {
    this.onlyCurrentTable = Boolean(currentTable)
    void this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.error = undefined
    this.scroll = 0
    this.store.bump()
    try {
      this.report = await this.assistant().explainAccess(this.onlyCurrentTable && this.currentTable ? { table: this.currentTable } : {})
    } catch (e) {
      this.error = errorText(e)
    } finally {
      this.loading = false
      this.store.bump()
    }
  }

  private lines(width: number): Array<{ text: string; tone?: 'head' | 'dim' | 'ok' | 'err' }> {
    const out: Array<{ text: string; tone?: 'head' | 'dim' | 'ok' | 'err' }> = []
    if (this.loading) return [{ text: 'Checking assistant access…', tone: 'dim' }]
    if (this.error) return wrap(this.error, width).map((text) => ({ text, tone: 'err' as const }))
    const tables = this.report?.tables ?? []
    if (!tables.length) return [{ text: 'No accessible tables reported for this user.', tone: 'dim' }]
    for (const table of tables) {
      if (out.length) out.push({ text: '' })
      const uiPerms = [
        table.ui.read ? 'read' : '',
        table.ui.insert ? 'create' : '',
        table.ui.edit ? 'edit' : '',
        table.ui.delete ? 'delete' : '',
      ].filter(Boolean).join(', ') || 'none'
      out.push({ text: trunc(`${table.label} (${table.table}) · ${table.dataAccess}`, width), tone: 'head' })
      for (const l of wrap(`Source: ${table.dataAccessSource || 'policy'} · UI permissions: ${uiPerms}`, width)) {
        out.push({ text: l, tone: 'dim' })
      }
      for (const op of table.operations) {
        const mark = op.allowed ? '✓' : '✗'
        const line = `  ${mark} ${op.tool} (${op.operation}): ${op.reason}`
        for (const l of wrap(line, width)) out.push({ text: l, tone: op.allowed ? 'ok' : 'err' })
      }
    }
    return out
  }

  onKey(key: Key): void {
    if (key.name === 'escape') {
      this.store.closeOverlay(this)
      return
    }
    if (key.name === 'tab' && this.currentTable) {
      this.onlyCurrentTable = !this.onlyCurrentTable
      void this.load()
      return
    }
    if (key.name === 'f5') {
      void this.load()
      return
    }
    if (key.name === 'down') this.scroll++
    else if (key.name === 'up') this.scroll = Math.max(0, this.scroll - 1)
    else if (key.name === 'pagedown') this.scroll += 10
    else if (key.name === 'pageup') this.scroll = Math.max(0, this.scroll - 10)
    else if (key.name === 'home') this.scroll = 0
  }

  render(sw: number, sh: number) {
    const t = theme()
    const width = Math.min(sw - 4, Math.max(56, Math.min(104, sw - 6)))
    const inner = width - 2
    const bodyHeight = Math.max(6, Math.min(24, sh - 8))
    const all = this.lines(inner - 2)
    const maxScroll = Math.max(0, all.length - bodyHeight)
    this.scroll = Math.min(this.scroll, maxScroll)
    const shown = all.slice(this.scroll, this.scroll + bodyHeight)
    const scope = this.onlyCurrentTable && this.currentTable ? this.currentTable : 'all tables'
    const hint = `${this.currentTable ? 'Tab table/all · ' : ''}↑↓ PgUp PgDn scroll · F5 refresh · Esc closes`
    const color = (tone?: 'head' | 'dim' | 'ok' | 'err') => tone === 'head' ? t.acc : tone === 'dim' ? t.dim : tone === 'ok' ? t.ok : tone === 'err' ? t.err : t.fg
    return (
      <Frame title={`Assistant access · ${scope}`} width={width} height={bodyHeight + 4} screenWidth={sw} screenHeight={sh}>
        {shown.map((l, i) => <Line key={i} text={` ${l.text}`} width={inner} fg={color(l.tone)} />)}
        {Array.from({ length: Math.max(0, bodyHeight - shown.length) }, (_, i) => <Line key={`p${i}`} text="" width={inner} />)}
        <Line text={` ${hintLine(hint, inner - 1)}`} width={inner} fg={t.dim} />
      </Frame>
    )
  }
}
