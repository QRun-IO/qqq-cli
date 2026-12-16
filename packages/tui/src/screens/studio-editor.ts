/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { studioEdit, studioText, studioTypes, type StudioColumn, type StudioEdit, type StudioRequest, type StudioType } from '@qrun-io/qqq-core'
import { ChoiceOverlay, PromptOverlay, type Choice } from '../overlays/basic'
import type { AppStore } from '../store'
import type { Row } from './list'

/** Keep edits local until the user previews the complete proposed revision. */
export class StudioEditor {
  private columns: StudioColumn[] = []

  constructor(private store: AppStore, private change: StudioEdit, private revision: number,
    private preview: (request: StudioRequest) => void, private cancel: () => void) {}

  private pickType(label: string, apply: (type: StudioType) => void, selected: StudioType = 'STRING'): void {
    const types = Object.keys(studioTypes) as StudioType[]
    this.store.open(new ChoiceOverlay(this.store, 'Column type', types.map(value => ({
      value, label: studioTypes[value], detail: value,
    })), apply, studioText(label), types.indexOf(selected)))
  }

  add(): void {
    this.store.open(new PromptOverlay(this.store, 'Add column', 'Column name', raw => {
      const label = raw.trim()
      if (!label) return
      this.pickType(label, type => {
        this.columns.push({ label, type, search: !this.columns.length && this.change.kind !== 'column' && type === 'STRING' })
        this.store.bump()
      })
    }))
  }

  private configure(c: StudioColumn): void {
    const choices: Choice<() => void>[] = [
      { label: 'Rename', value: () => this.store.open(new PromptOverlay(this.store, 'Rename column', 'Column name',
          label => { if (label.trim()) c.label = label.trim() }, c.label)) },
      { label: 'Change type', value: () => this.pickType(c.label, type => { c.type = type; c.search = false }, c.type) },
      { label: c.required ? 'Make optional' : 'Make required', value: () => { c.required = !c.required } },
      { label: c.search ? 'Exclude from quick search' : 'Include in quick search', value: () => { c.search = !c.search },
        disabled: ['STRING', 'TEXT', 'INTEGER', 'LONG'].includes(c.type) ? undefined : 'Search supports text and whole numbers.' },
      { label: 'Index', value: () => { c.index = 'index' } },
      { label: 'Unique index', value: () => { c.index = 'unique' } },
      { label: 'No index', value: () => { delete c.index } },
      { label: 'Remove column', value: () => { this.columns = this.columns.filter(x => x !== c) } },
    ]
    this.store.open(new ChoiceOverlay(this.store, studioText(c.label), choices, run => { run(); this.store.bump() }))
  }

  rows(): Row[] {
    const change = this.change
    const title = change.kind === 'column' ? 'Add columns to ' + change.target :
      change.kind === 'new' ? 'Private table · ' + change.label : change.target + ' → ' + change.label
    const rows: Row[] = [{ text: studioText(title), bold: true }]
    if (this.columns.length) rows.push({ text: 'Preview changes', action: () => {
      try { this.preview({ action: 'preview', revision: this.revision, definition: studioEdit(change, this.columns) }) }
      catch (e) { this.store.error(e) }
    } })
    rows.push({ text: 'Add column', action: () => this.add() })
    if (change.kind === 'child') rows.push({ text: 'Parent record action · ' + studioText(change.action || 'None'), action: () => {
      this.store.open(new PromptOverlay(this.store, 'Parent record action', 'Action name (blank for none)',
        label => { change.action = label.trim() }, change.action))
    } })
    for (const c of this.columns) rows.push({
      text: studioText([c.label, studioTypes[c.type], c.required && 'required', c.search && 'search', c.index].filter(Boolean).join(' · ')),
      action: () => this.configure(c),
    })
    rows.push({ text: 'Discard changes', action: this.cancel })
    return rows
  }
}
