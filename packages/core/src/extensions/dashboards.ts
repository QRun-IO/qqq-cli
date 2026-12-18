/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Shared kernel for My Dashboards. Authorization and version checks stay on the server. */
import type { components } from '@qrun-io/qqq-ui-api-client'
import type { AssistantPendingAction, AssistantPendingActionRender } from './assistant.js'

type Schemas = components['schemas']
export type DashboardScreen = Schemas['DashboardsScreenV1']
export type DashboardAction = Schemas['DashboardsActionV1']
export type DashboardField = Schemas['DashboardsFieldV1']
export type DashboardCard = Schemas['DashboardsCardV1']
type Request = Schemas['DashboardsRequestV1']

/** Never let a label or a data cell control the terminal. */
export function dashboardText(value?: string): string {
  return (value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
}

/** Only an individual, current action can authorize a review. Transcript data can be stale. */
export function dashboardProposalChanges(render: AssistantPendingActionRender, action?: AssistantPendingAction) {
  if (render.actionKind !== 'save_dashboard' || action?.toolName !== render.actionKind ||
      action.status !== 'PENDING' || action.id !== render.actionId || action.tableName !== render.tableName ||
      action.summary !== render.summary || action.changes?.[0]?.field !== 'name' ||
      !action.changes.every(change => change.label && change.value?.trim())) return []
  return action.changes
}

/** Resolve only explicit, row-aligned QQQ destinations. Never use a formatted cell as the key. */
export function dashboardRecord(card: DashboardCard, index: number) {
  const { tableName, primaryKeys } = card.recordLinks ?? {}
  if (card.kind !== 'table' || typeof tableName !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(tableName) ||
      !Array.isArray(primaryKeys) || primaryKeys.length !== card.rows?.length) return
  const primaryKey = primaryKeys[index]
  if (typeof primaryKey !== 'string' || !primaryKey.trim() || primaryKey === '.' || primaryKey === '..' || dashboardText(primaryKey) !== primaryKey) return
  return { tableName, primaryKey }
}

export function dashboardLines(card: DashboardCard): string[] {
  const lines = [card.title, card.subtitle, card.message].filter(Boolean).map(dashboardText)
  const rows = card.rows ?? []
  if (!rows.length) return lines
  const numbers = rows.map(row => row[1]?.trim() ? Number(row[1]) : Number.NaN)
  const comparison = ['change', 'progress', 'gauge', 'bullet'].includes(card.kind ?? '')
  if (comparison && rows[0]?.[3]?.trim()) {
    const ratio = Number(rows[0][3])
    if (Number.isFinite(ratio)) {
      const n = Math.max(0, Math.min(20, Math.round(ratio / 5)))
      const meter = card.kind === 'change' ? (ratio > 0 ? '↑' : ratio < 0 ? '↓' : '→') : '[' + '█'.repeat(n) + '·'.repeat(20 - n) + ']'
      lines.push(meter + ' ' + dashboardText(rows[0][3]) + '%')
    }
  }
  const chart = ['bar', 'line', 'area', 'scatter', 'pie', 'donut', 'histogram', 'ranked', 'step', 'sparkline', 'pareto', 'waterfall', 'treemap', 'funnel', 'calendar', 'timeline'].includes(card.kind ?? '') && numbers.every(Number.isFinite)
  const peak = chart ? Math.max(1, ...numbers.map(Math.abs)) : 1
  if (chart && ['line', 'area', 'step', 'sparkline', 'timeline'].includes(card.kind!)) {
    const min = Math.min(...numbers)
    const range = Math.max(Number.EPSILON, Math.max(...numbers) - min)
    lines.push(numbers.map(n => '▁▂▃▄▅▆▇█'[Math.round((n - min) / range * 7)]).join(''))
  }
  if (card.columns?.length) lines.push(card.columns.map(dashboardText).join('  |  '))
  rows.forEach((row, i) => {
    const value = numbers[i]!
    const bar = chart ? '  ' + (value < 0 ? '-' : '') + '█'.repeat(Math.round(18 * Math.abs(value / peak))) : ''
    lines.push(row.map(dashboardText).join('  |  ') + bar)
  })
  return lines
}

type DashboardObject = Record<string, unknown>

function record(value: unknown): value is DashboardObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(cell => typeof cell === 'string')
}

function optionalStrings(item: DashboardObject, ...keys: string[]): boolean {
  return keys.every(key => item[key] === undefined || typeof item[key] === 'string')
}

function actions(value: unknown): boolean {
  return Array.isArray(value) && value.every(action => record(action) &&
    typeof action.id === 'string' && action.id.length > 0 && typeof action.label === 'string' &&
    optionalStrings(action, 'confirm') &&
    (action.primary === undefined || typeof action.primary === 'boolean') &&
    (action.destructive === undefined || typeof action.destructive === 'boolean'))
}

/** Validate the entire screen before replacing the last usable screen or submitting its actions. */
function validScreen(value: unknown): value is DashboardScreen {
  if (!record(value) || typeof value.state !== 'string' || typeof value.title !== 'string' ||
    !optionalStrings(value, 'subtitle', 'message', 'view', 'asOf', 'dashboardId') || !actions(value.actions)) return false
  const fields = value.fields === undefined ? [] : value.fields
  const cards = value.cards === undefined ? [] : value.cards
  return Array.isArray(fields) && fields.every(field => record(field) &&
    typeof field.key === 'string' && typeof field.label === 'string' && typeof field.type === 'string' &&
    optionalStrings(field, 'value', 'fieldType') && (field.required === undefined || typeof field.required === 'boolean') &&
    (field.options === undefined ? field.type !== 'choice' : Array.isArray(field.options) &&
      field.options.every((option: unknown) => record(option) && typeof option.value === 'string' && typeof option.label === 'string'))) &&
    Array.isArray(cards) && cards.every(card => record(card) && typeof card.title === 'string' &&
      typeof card.kind === 'string' && optionalStrings(card, 'subtitle', 'message') &&
      (card.controlApplied === undefined || typeof card.controlApplied === 'boolean') &&
      (card.width === undefined || Number.isInteger(card.width)) &&
      (card.actions === undefined || actions(card.actions)) &&
      (card.columns === undefined || strings(card.columns)) &&
      (card.rows === undefined || (Array.isArray(card.rows) && card.rows.every(strings))))
}

export class DashboardSession {
  screen?: DashboardScreen
  values: Record<string, string> = {}
  constructor(private send: (body: Request) => Promise<DashboardScreen>) {}

  get isBoard(): boolean {
    const screen = this.screen
    if (screen?.view) return screen.view === 'board'
    return !!screen?.actions?.some(a => a.id === 'refresh') && screen.actions.some(a => ['add', 'list', 'filter'].includes(a.id ?? ''))
  }

  /** Reading and editing are presentation modes only. The server supplies every action. */
  editing = false
  get canToggleEdit(): boolean {
    return this.screen?.view === 'board' && !!this.screen.cards?.length && !!this.screen.actions?.some(a => a.id === 'add')
  }

  visibleActions(actions: DashboardAction[] = []): DashboardAction[] {
    if (!this.canToggleEdit || this.editing) return actions
    return actions.filter(a => !/^(add|review|rename|delete|edit|up|down|duplicate|remove)(:|$)/.test(a.id ?? ''))
  }

  actions(): DashboardAction[] {
    return [...(this.screen?.actions ?? []), ...(this.screen?.cards ?? []).flatMap(card => card.actions ?? [])]
  }

  async step(action: string, overrides: Record<string, string> = {}): Promise<DashboardScreen> {
    if (action !== 'list' && !this.actions().some(a => a.id === action)) {
      throw new Error('Dashboard action unavailable. Check access and the current revision.')
    }
    for (const [key, value] of Object.entries(overrides)) {
      const field = this.screen?.fields?.find(f => f.key === key)
      if (!field || (field.type === 'choice' && !field.options?.some(option => option.value === value))) {
        throw new Error('Invalid dashboard field or choice: ' + dashboardText(key))
      }
    }
    const next = await this.send(action === 'list' ? { action, state: '', values: {} } :
      { action, state: this.screen?.state ?? '', values: { ...this.values, ...overrides } })
    if (!validScreen(next)) throw new Error('Invalid My Dashboards response.')
    if (/^(list|open:|go:|publish)/.test(action)) this.editing = false
    if (['add', 'create', 'save'].includes(action)) this.editing = true
    this.screen = next
    this.values = Object.fromEntries((next.fields ?? []).map(f => [f.key, f.value ?? '']))
    return next
  }
}
