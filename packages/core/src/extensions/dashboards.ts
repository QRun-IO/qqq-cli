/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** Shared kernel for My Dashboards. Authorization and version checks stay on the server. */
import type { components } from '@qrun-io/qqq-ui-api-client'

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

export class DashboardSession {
  screen?: DashboardScreen
  values: Record<string, string> = {}
  constructor(private send: (body: Request) => Promise<DashboardScreen>) {}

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
    if (typeof next?.state !== 'string' || !Array.isArray(next.actions)) throw new Error('Invalid My Dashboards response.')
    this.screen = next
    this.values = Object.fromEntries((next.fields ?? []).map(f => [f.key, f.value ?? '']))
    return next
  }
}
