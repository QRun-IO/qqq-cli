/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { DashboardSession, dashboardLines, dashboardRecord, dashboardText, type DashboardAction, type DashboardField } from '@qrun-io/qqq-core'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import type { Key } from '../keys'
import type { AppStore } from '../store'
import type { Screen } from '../types'
import { openRecord } from '../nav'
import { theme } from '../theme'
import { ChoiceOverlay, PromptOverlay } from '../overlays/basic'
import { ListModel, Panel, type Row } from './list'

/** Personal workspace. Server actions are the only way to advance a draft or change a grant. */
export class DashboardsScreen implements Screen {
  readonly kind = 'dashboards'
  readonly id = 'dashboards:' + Date.now()
  private readonly abort = new AbortController()
  private readonly session: DashboardSession
  private readonly list = new ListModel()
  private loading = false

  constructor(private store: AppStore) {
    const client = store.client!.withSignal(this.abort.signal)
    this.session = new DashboardSession(json => client.data('dashboardsWorkspace', { json }))
    void this.step('list')
  }

  title(): string { return dashboardText(this.session.screen?.title) || 'My Dashboards' }
  cliEquivalent(): string { return 'qqq dashboards browse' }
  dispose(): void { this.abort.abort() }
  busy(): boolean { return this.loading }
  dirty(): boolean {
    return !!this.session.screen?.fields?.some(field => this.session.values[field.key!] !== (field.value ?? ''))
  }
  refresh(): void {
    const action = this.session.screen?.actions?.find(a => a.id === 'refresh' && this.session.isBoard)
    if (!this.dirty() && (!this.session.screen || action)) void this.step(action?.id ?? 'list')
  }

  private async step(id: string): Promise<void> {
    if (this.loading || this.abort.signal.aborted) return
    this.loading = true
    this.store.bump()
    try {
      await this.session.step(id)
      this.list.setRows([])
      this.list.top = this.list.cursor = 0
    } catch (e) {
      if (e instanceof UiApiError && [401, 403, 404].includes(e.status)) {
        this.session.screen = undefined
        this.session.values = {}
        this.list.setRows([])
      }
      if (!this.abort.signal.aborted) this.store.error(e)
    } finally {
      this.loading = false
      if (!this.abort.signal.aborted) this.store.bump()
    }
  }

  private edit(field: DashboardField): void {
    const key = field.key!
    const initial = this.session.values[key] ?? ''
    const update = (value: string) => {
      this.session.values[key] = value
      if ((key === 'filter' || /^binding\d+$/.test(key)) && value !== initial && this.session.actions().some(a => a.id === 'configure')) {
        if (key === 'filter') this.session.values.match = ''
        void this.step('configure')
      }
      this.store.bump()
    }
    const label = dashboardText(field.label)
    if (field.type === 'choice') {
      const choices = (field.options ?? []).map(o => ({ label: dashboardText(o.label), value: o.value ?? '' }))
      this.store.open(new ChoiceOverlay(this.store, label, choices, update, 'Type to filter', choices.findIndex(o => o.value === initial)))
    } else {
      this.store.open(new PromptOverlay(this.store, label, field.required ? 'Required' : 'Enter to accept', update, initial))
    }
  }

  private actionRow(a: DashboardAction): Row {
    const run = () => void this.step(a.id!)
    return {
      key: a.id, text: '  ' + dashboardText(a.label), bold: a.primary,
      fg: a.destructive ? theme().err : theme().acc2,
      action: () => {
        if (this.loading) return
        if (a.confirm) this.store.confirm(dashboardText(a.confirm), run)
        else run()
      },
    }
  }

  private rows(): Row[] {
    const screen = this.session.screen
    if (!screen) return this.loading ? [{ text: 'Loading…' }] : [{ text: 'Retry', action: () => void this.step('list') }]
    const rows: Row[] = []
    for (const text of [screen.subtitle, screen.message]) if (text) rows.push({ text: dashboardText(text), fg: theme().dim })
    if (screen.asOf) rows.push({ text: 'Updated ' + dashboardText(screen.asOf), fg: theme().dim })
    for (const f of screen.fields ?? []) {
      const value = this.session.values[f.key!]
      const label = f.options?.find(o => o.value === value)?.label ?? value
      rows.push({ text: '  ' + dashboardText(f.label) + '  ›  ' + dashboardText(label), key: 'field:' + f.key, action: () => this.edit(f) })
    }
    const controls = this.session.isBoard ? screen.fields?.filter(f => /^scope\d*$/.test(f.key ?? '')) ?? [] : []
    if (controls.some(f => f.value) && this.session.actions().some(a => a.id === 'filter')) rows.push({
      key: 'clearFilters', text: '  Clear all filters',
      action: () => {
        for (const field of controls) this.session.values[field.key!] = ''
        void this.step('filter')
      },
    })
    if (this.session.canToggleEdit) rows.push({
      key: 'editMode', text: this.session.editing ? '  Preview' : '  Edit dashboard', fg: theme().acc2,
      action: () => { this.session.editing = !this.session.editing; this.store.bump() },
    })
    for (const a of this.session.visibleActions(screen.actions)) if (a.id !== 'configure') rows.push(this.actionRow(a))
    for (const card of screen.cards ?? []) {
      rows.push({ text: '' })
      const [title, ...lines] = dashboardLines(card)
      rows.push({ text: title ?? '', bold: true, fg: theme().acc })
      if (card.controlApplied === false && controls.some(f => f.value))
        rows.push({ text: 'Filter does not apply', fg: theme().dim })
      const detail = card.kind === 'kpi' && card.actions?.find(a => a.id?.startsWith('detail:'))
      const firstRow = lines.length - (card.rows?.length ?? 0)
      for (const [i, text] of lines.entries()) {
        const record = dashboardRecord(card, i - firstRow)
        if (record) {
          rows.push({ text: text + '  ›', fg: theme().acc2, action: () => openRecord(this.store, record.tableName, record.primaryKey) })
        } else {
          rows.push({ text, action: detail && i === lines.length - 1 ? () => void this.step(detail.id!) : () => this.store.message(text, 'info', title) })
        }
      }
      for (const a of this.session.visibleActions(card.actions)) rows.push(this.actionRow(a))
    }
    if (!rows.some(r => r.action)) rows.push({ text: 'Reload', action: () => void this.step('list') })
    return rows
  }

  onKey(key: Key): boolean {
    if (this.loading) return key.name === 'return'
    return this.list.onKey(key)
  }

  render(width: number, height: number, focused: boolean) {
    this.list.setRows(this.rows())
    return <Panel title={this.title()} width={width} height={height} focused={focused}
      bottomTitle={this.loading ? 'Loading…' : '↑↓ move · Enter select or expand · Esc close'}>
      {this.list.view(width - 2, height - 2, focused)}
    </Panel>
  }
}
