/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { studioLines, studioText, type StudioEdit, type StudioRequest, type StudioResponse } from '@qrun-io/qqq-core'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import type { AppStore } from '../store'
import type { Screen } from '../types'
import type { Key } from '../keys'
import { ChoiceOverlay, PromptOverlay } from '../overlays/basic'
import { wrap } from '../assistant/model'
import { openProcess } from '../nav'
import { ListModel, Panel, type Row } from './list'
import { StudioEditor } from './studio-editor'

/** Always load a saved revision before review. An Assistant turn never saves through this view. */
export class StudioScreen implements Screen {
  readonly id = 'studio:' + Date.now()
  readonly kind = 'studio'
  private abort = new AbortController()
  private list = new ListModel()
  private catalog: StudioResponse = {}
  private result: StudioResponse = {}
  private loading = false
  private editor?: StudioEditor
  private proposed?: StudioRequest
  private publish?: StudioRequest
  private returningFromForm = false

  constructor(private store: AppStore) { this.refresh() }
  title(): string { return 'Studio' }
  cliEquivalent(): string { return 'qqq studio list' }
  busy(): boolean { return this.loading }
  dispose(): void { this.abort.abort() }
  dirty(): boolean { return !!this.editor }
  refresh(): void { if (!this.dirty()) void this.send({ action: 'list' }) }
  onKey(key: Key): boolean { return this.loading ? key.name === 'return' : this.list.onKey(key) }

  private canRun(name: string): boolean {
    const process = this.store.meta?.processes?.[name] as { hasPermission?: boolean } | undefined
    return !!process && process.hasPermission !== false
  }

  private form(name: string, values?: Record<string, string>): void {
    this.returningFromForm = true
    openProcess(this.store, name, { values })
  }

  resume(): void {
    if (!this.returningFromForm) return
    this.returningFromForm = false
    if (this.dirty()) return
    const app = this.result.draft?.definition?.name
    void this.send(app ? { action: 'get', app } : { action: 'list' })
    this.store.reloadMetadata()
  }

  private async send(json: StudioRequest): Promise<void> {
    if (this.loading || this.abort.signal.aborted) return
    this.loading = true
    this.store.bump()
    try {
      const next = await this.store.client!.withSignal(this.abort.signal).data<StudioResponse>('studioWorkspace', { json })
      if (this.abort.signal.aborted) return
      this.proposed = json.action === 'preview' ? { ...json, action: 'save' } : undefined
      if (!this.proposed) this.editor = undefined
      this.publish = json.action === 'plan' && next.plan?.digest && !next.plan.blockers?.length && next.plan.revision === json.revision
        ? { action: 'publish', app: json.app, digest: next.plan.digest, request: crypto.randomUUID() } : undefined
      if (json.action === 'list') this.catalog = next
      if (next.release) this.store.reloadMetadata()
      this.result = next
      this.list = new ListModel()
    } catch (e) {
      if (!this.abort.signal.aborted) {
        // Forget revoked or stale designs. Network failures retain the exact reviewed request for a retry.
        if (e instanceof UiApiError && [401, 403, 404, 409].includes(e.status)) {
          this.catalog = this.result = {}
          this.editor = this.publish = this.proposed = undefined
          this.list = new ListModel()
        }
        this.store.error(e)
      }
    } finally {
      this.loading = false
      if (!this.abort.signal.aborted) this.store.bump()
    }
  }

  private edit(change: StudioEdit, revision: number): void {
    this.editor = new StudioEditor(this.store, change, revision, req => void this.send(req), () => {
      this.editor = this.proposed = undefined
      this.list = new ListModel()
      this.refresh()
    })
    this.list = new ListModel()
    this.editor.add()
    this.store.bump()
  }

  private extend(child: boolean): void {
    const draft = this.result.draft
    const design = draft?.definition
    if (!design || !draft?.revision) return
    const revision = draft.revision
    const choices = (design.tables ?? []).map(t => ({ label: studioText(t.label ?? ''), value: t.name!, detail: t.name }))
    const choose = (target: string) => {
      if (!child) return this.edit({ kind: 'column', design, target }, revision)
      this.store.open(new PromptOverlay(this.store, 'Add child table', 'Table name', label => {
        if (label.trim()) this.edit({ kind: 'child', design, target, label }, revision)
      }))
    }
    if (choices.length === 1) choose(choices[0]!.value)
    else this.store.open(new ChoiceOverlay(this.store, child ? 'Choose a parent table' : 'Choose a table', choices, choose))
  }

  private rows(width: number): Row[] {
    const { draft, drafts, plan } = this.result
    const app = draft?.definition?.name
    const save = this.proposed
    if (this.editor && !save) return this.editor.rows()
    const rows: Row[] = (drafts ?? []).map(d => ({
      text: studioText(d.definition?.label + ' · ' + d.definition?.name + ' · revision ' + d.revision),
      action: () => void this.send({ action: 'get', app: d.definition?.name }),
    }))
    if (drafts && this.catalog.canCreate) rows.push({ text: 'New private table', action: () => {
      this.store.open(new PromptOverlay(this.store, 'New private table', 'Table name', label => {
        if (label.trim()) this.edit({ kind: 'new', label, app: 'app' + crypto.randomUUID().replaceAll('-', '').slice(0, 16) }, 0)
      }))
    } })
    if (save) {
      rows.push({ text: 'Save draft', action: () => void this.send(save) })
      rows.push({ text: 'Back to editing', action: () => { this.proposed = undefined; this.list = new ListModel() } })
    } else if (app && !plan) {
      rows.push({ text: 'Review changes', action: () => void this.send({ action: 'plan', app, revision: draft?.revision }) })
      rows.push({ text: 'Add column', action: () => this.extend(false) })
      rows.push({ text: 'Add child table', action: () => this.extend(true) })
      const tables = draft?.definition?.tables ?? []
      const key = app + '/' + draft?.revision
      if (this.canRun('studioEditColumn')) {
        const columns = tables.flatMap(t => (t.fields ?? []).map(f => ({
          label: studioText(f.label || f.name || ''), detail: studioText(t.label || t.name || '') + ' · ' + f.name,
          value: key + '/' + t.name + '/' + f.name,
        })))
        rows.push({ text: 'Edit a column', action: () => this.store.open(new ChoiceOverlay(this.store,
          'Choose a column', columns, column => this.form('studioEditColumn', { column }))) })
      }
      if (this.canRun('studioAddTable')) {
        rows.push({ text: 'Add a table to this app', action: () => this.form('studioAddTable', { app: key }) })
      }
      const chooseTable = (title: string, choose: (table: string) => void) => {
        const choices = tables.map(t => ({ label: studioText(t.label ?? ''), detail: t.name, value: key + '/' + t.name }))
        if (choices.length === 1) choose(choices[0]!.value)
        else this.store.open(new ChoiceOverlay(this.store, title, choices, choose))
      }
      if (this.canRun('studioAddLink')) {
        rows.push({ text: 'Link to existing records', action: () => chooseTable('Table receiving the link', linkTable => this.form('studioAddLink', { linkTable })) })
      }
      if (this.canRun('studioAddIndex')) {
        rows.push({ text: 'Add an index', action: () => chooseTable('Table to index', indexTable => this.form('studioAddIndex', { indexTable })) })
      }
      if (this.canRun('studioChangeIndex')) {
        const indexes = tables.flatMap(t => (t.indexes ?? []).map((index, position) => ({
          label: studioText((index.fields ?? []).map(n => t.fields?.find(f => f.name === n)?.label ?? n).join(', ')),
          detail: studioText((t.label ?? t.name) + (index.unique ? ' · unique' : ' · non-unique')),
          value: key + '/' + t.name + '/' + (position + 1),
        })))
        if (indexes.length) rows.push({ text: 'Change an index', action: () => this.store.open(new ChoiceOverlay(this.store,
          'Choose an index', indexes, existingIndex => this.form('studioChangeIndex', { existingIndex }))) })
      }
      if ((this.catalog.parents?.length || draft?.definition?.parent) && this.canRun('studioPlaceApp')) {
        rows.push({ text: 'Change navigation', action: () => this.form('studioPlaceApp', { design: key }) })
      }
      if (this.canRun('studioChangeLabel')) {
        rows.push({ text: 'Change a display name', action: () => this.form('studioChangeLabel') })
      }
      if (this.canRun('studioNewProcess')) {
        rows.push({ text: 'Create a process', action: () => this.form('studioNewProcess') })
      }
      if (draft?.definition?.processes?.length && this.canRun('studioEditStep')) {
        rows.push({ text: 'Edit a process step', action: () => this.form('studioEditStep') })
      }
      if (this.canRun('studioShareByName')) {
        rows.push({ text: 'Share by name', action: () => this.form('studioShareByName') })
      }
      if (this.canRun('studioChangeAccess')) {
        rows.push({ text: 'Change access', action: () => this.form('studioChangeAccess') })
      }
      if (draft?.definition?.grants?.length && this.canRun('studioRemoveAccess')) {
        rows.push({ text: 'Remove access', action: () => this.form('studioRemoveAccess') })
      }
      rows.push({ text: 'Publication history', action: () => void this.send({ action: 'history', app }) })
    }
    if (app && plan?.blockers?.length && !save) {
      rows.push({ text: 'Check again', action: () => void this.send({ action: 'plan', app, revision: draft?.revision }) })
      rows.push({ text: 'Back to editing', action: () => void this.send({ action: 'get', app }) })
    }
    const release = this.publish
    if (release && plan) {
      if (plan.shared && !this.catalog.canPublishShared) {
        rows.push({ text: 'Shared publishing permission required' })
        if (this.canRun('studioRequestPublication')) {
          rows.push({ text: 'Request publication', action: () => this.form('studioRequestPublication') })
        }
      } else {
        const text = (plan.shared ? 'Publish shared revision ' : 'Publish private revision ') + plan.revision
        rows.push({ text, action: () => this.store.confirm(text + ' of ' + studioText(draft?.definition?.label || app || '') + '?', () => void this.send(release)) })
      }
    }
    if (drafts && this.catalog.canPublishShared && this.canRun('studioReviewPublication')) {
      rows.push({ text: 'Review publication requests', action: () => this.form('studioReviewPublication') })
    }
    if (this.catalog.canAskAssistant && this.store.extensions.has('assistant') && !save) {
      rows.push({ text: 'Build with Assistant', action: () => this.store.open(new PromptOverlay(this.store, 'Build with Assistant', 'Describe the design', prompt => {
        if (prompt.trim()) this.store.openAssistant('Use Studio. ' + (app ? 'I am viewing ' + app + ' at revision ' + draft?.revision + '. ' : '') + 'Preview design edits before saving. ' + prompt)
      })) })
    }
    rows.push({ text: save ? 'Discard preview' : 'Refresh app list', action: () => void this.send({ action: 'list' }) })
    if (!drafts) {
      // All review lines must be reachable even when the ERD fills multiple screens.
      const details = studioLines(this.result)
      if (this.result.history && !details.length) rows.push({ text: 'No publications yet' })
      for (const line of details) {
        for (const text of wrap(line, width)) rows.push({ text, action: () => this.store.message(line) })
      }
    }
    return rows
  }

  render(width: number, height: number, focused: boolean) {
    this.list.setRows(this.rows(Math.max(1, width - 3)))
    return <Panel title={this.title()} width={width} height={height} focused={focused}
      bottomTitle={this.loading ? 'Loading…' : '↑↓ move · Enter select · Esc close'}>
      {this.list.view(width - 2, height - 2, focused)}
    </Panel>
  }
}
