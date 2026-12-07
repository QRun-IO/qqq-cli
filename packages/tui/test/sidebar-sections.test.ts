/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { describe, expect, test } from 'bun:test'
import { MetaDataIndex, type MetaDataDocument } from '@qrun-io/qqq-core'
import { flatten, organizeAppChildren, sectionRole, Sidebar, sidebarLabel } from '../src/screens/sidebar'
import type { AppTreeNode } from '../src/client'
import type { AppStore } from '../src/store'

function sampleMeta(): MetaDataDocument {
  const appTree: AppTreeNode[] = [
    {
      type: 'APP',
      name: 'omsOrders',
      label: 'Omnichannel Order Management',
      navLabel: 'OMS Orders',
      keywords: ['oms', 'orders', 'fulfillment'],
      children: [
        { type: 'TABLE', name: 'oms_order', label: 'Orders' },
        { type: 'TABLE', name: 'oms_shipment', label: 'Shipments' },
        { type: 'TABLE', name: 'oms_order_event', label: 'Order Events' },
        { type: 'TABLE', name: 'oms_routing_rule', label: 'Routing Rules' },
        { type: 'TABLE', name: 'oms_internal_tmp', label: 'Hidden Tmp' },
      ],
    },
    {
      type: 'APP',
      name: 'platformOps',
      label: 'System & Operations',
      children: [
        { type: 'APP', name: 'systemHealth', label: 'System Health', children: [{ type: 'TABLE', name: 'health_check', label: 'Health Checks' }] },
        { type: 'APP', name: 'audits', label: 'Audits', children: [{ type: 'TABLE', name: 'audit_log', label: 'Audit Logs' }] },
        { type: 'APP', name: 'jobs', label: 'Jobs', children: [{ type: 'TABLE', name: 'job_run', label: 'Job Runs' }] },
      ],
    },
  ]

  return {
    appTree,
    apps: {
      omsOrders: {
        name: 'omsOrders',
        label: 'Omnichannel Order Management',
        navLabel: 'OMS Orders',
        keywords: ['oms', 'orders', 'fulfillment'],
        sections: [
          { name: 'primary', label: '', role: 'PRIMARY', collapsedByDefault: false, tables: ['oms_order', 'oms_shipment'] },
          { name: 'history', label: 'History', role: 'HISTORY', collapsedByDefault: true, tables: ['oms_order_event'] },
          { name: 'settings', label: 'Settings', role: 'SETTINGS', collapsedByDefault: true, tables: ['oms_routing_rule'] },
        ],
      },
      platformOps: {
        name: 'platformOps',
        label: 'System & Operations',
        sections: [
          { name: 'primary', label: '', role: 'PRIMARY', collapsedByDefault: false, apps: ['systemHealth'] },
          { name: 'observability', label: 'Observability & Audit', role: 'GROUP', collapsedByDefault: false, apps: ['audits'] },
          { name: 'automation', label: 'Automation & Jobs', role: 'GROUP', collapsedByDefault: true, apps: ['jobs'] },
        ],
      },
      systemHealth: { name: 'systemHealth', label: 'System Health' },
      audits: { name: 'audits', label: 'Audits' },
      jobs: { name: 'jobs', label: 'Jobs' },
    },
    tables: {
      oms_order: { name: 'oms_order', label: 'OMS Order', navLabel: 'Orders', readPermission: true },
      oms_shipment: { name: 'oms_shipment', label: 'Shipments', readPermission: true },
      oms_order_event: { name: 'oms_order_event', label: 'Order Events', readPermission: true },
      oms_routing_rule: { name: 'oms_routing_rule', label: 'Routing Rules', readPermission: true },
      oms_internal_tmp: { name: 'oms_internal_tmp', label: 'Hidden Tmp', isHidden: true, readPermission: true },
      health_check: { name: 'health_check', label: 'Health Checks', readPermission: true },
      audit_log: { name: 'audit_log', label: 'Audit Logs', readPermission: true },
      job_run: { name: 'job_run', label: 'Job Runs', readPermission: true },
    },
    processes: {},
    reports: {},
    widgets: {},
  } as unknown as MetaDataDocument
}

describe('Sidebar collapsible sections & IA parity', () => {
  test('renders PRIMARY inline, hides isHidden nodes, and groups HISTORY/SETTINGS into collapsed virtual sections', () => {
    const meta = sampleMeta()
    const omsApp = (meta.appTree as AppTreeNode[])[0]!
    const organized = organizeAppChildren(omsApp, meta)

    expect(organized.map((n) => `${n.type}:${n.name}:${n.label}`)).toEqual([
      'TABLE:oms_order:Orders',
      'TABLE:oms_shipment:Shipments',
      'SECTION:__section__:history:History (1)',
      'SECTION:__section__:settings:Settings (1)',
    ])

    const expanded = new Set<string>(['/omsOrders'])
    const flat = flatten(meta.appTree as AppTreeNode[], expanded, 0, '', meta)
    expect(flat.map((f) => `${' '.repeat(f.depth)}${f.node.name}`)).toEqual([
      'omsOrders',
      ' oms_order',
      ' oms_shipment',
      ' __section__:history',
      ' __section__:settings',
      'platformOps',
    ])

    // Expanding History reveals its child table at depth 2
    expanded.add('/omsOrders/__section__:history')
    const flatOpen = flatten(meta.appTree as AppTreeNode[], expanded, 0, '', meta)
    expect(flatOpen.map((f) => `${' '.repeat(f.depth)}${f.node.name}`)).toContain('  oms_order_event')
  })

  test('honors GROUP sections with collapsedByDefault false (open by default) vs true (closed by default)', () => {
    const meta = sampleMeta()
    const expanded = new Set<string>(['/platformOps'])
    const collapsed = new Set<string>()

    const flat = flatten(meta.appTree as AppTreeNode[], expanded, 0, '', meta, collapsed)
    const names = flat.map((f) => `${' '.repeat(f.depth)}${f.node.name}`)

    expect(names).toContain(' systemHealth')
    expect(names).toContain(' __section__:observability')
    expect(names).toContain('  audits')
    expect(names).toContain(' __section__:automation')
    expect(names).not.toContain('  jobs')

    // Explicitly collapsing a default-open GROUP hides its children
    collapsed.add('/platformOps/__section__:observability')
    const flatCollapsed = flatten(meta.appTree as AppTreeNode[], expanded, 0, '', meta, collapsed)
    expect(flatCollapsed.map((f) => f.node.name)).not.toContain('audits')
  })

  test('Enter and Space toggle virtual SECTION folders without navigating', () => {
    const meta = sampleMeta()
    let opened = 0
    const store = {
      meta,
      index: new MetaDataIndex(meta),
      setScreen: () => { opened++ },
    } as unknown as AppStore

    const sidebar = new Sidebar(store)
    sidebar.expanded.add('/omsOrders')
    // Move cursor to __section__:history (index 3: omsOrders, oms_order, oms_shipment, __section__:history)
    sidebar.cursor = 3
    expect(sidebar.flatNodes()[sidebar.cursor]?.isSection).toBe(true)
    expect(sidebar.flatNodes()[sidebar.cursor]?.expanded).toBe(false)

    // Pressing Enter toggles section open without calling openNode
    sidebar.onKey({ name: 'return', sequence: '\r' })
    expect(opened).toBe(0)
    expect(sidebar.flatNodes()[sidebar.cursor]?.expanded).toBe(true)
    expect(sidebar.flatNodes().map((f) => f.node.name)).toContain('oms_order_event')

    // Pressing Space collapses it again
    sidebar.onKey({ name: 'space', sequence: ' ' })
    expect(sidebar.flatNodes()[sidebar.cursor]?.expanded).toBe(false)
    expect(sidebar.flatNodes().map((f) => f.node.name)).not.toContain('oms_order_event')
  })

  test('sidebarLabel prefers navLabel over full label', () => {
    const meta = sampleMeta()
    const omsApp = (meta.appTree as AppTreeNode[])[0]!
    expect(sidebarLabel(omsApp, meta)).toBe('OMS Orders')
    expect(sidebarLabel({ type: 'TABLE', name: 'oms_order', label: 'OMS Order' }, meta)).toBe('Orders')
  })

  test('an app without sections metadata flattens exactly as without metadata', () => {
    const meta = sampleMeta()
    const plain = (meta.appTree as AppTreeNode[]).map((n) => ({ ...n, name: `${n.name}Plain` }))
    const expanded = new Set<string>(plain.map((n) => `/${n.name}`))
    const shape = (fs: ReturnType<typeof flatten>) => fs.map((f) => `${f.depth}:${f.path}:${f.expanded}`)
    // the plain copies have no meta.apps entry, so no sections: only the hidden table drops out
    const withMeta = flatten(plain, expanded, 0, '', meta)
    const without = flatten(plain, expanded).filter((f) => f.node.name !== 'oms_internal_tmp')
    expect(shape(withMeta)).toEqual(shape(without))
    expect(withMeta.some((f) => f.isSection)).toBe(false)
  })

  test('sectionRole: an unknown explicit role is PRIMARY, never inferred from the name', () => {
    expect(sectionRole({ name: 'settings', role: 'SOMETHING_NEW' })).toBe('PRIMARY')
    expect(sectionRole({ name: 'x', role: 'settings' })).toBe('SETTINGS')
    expect(sectionRole({ name: 'settings' })).toBe('SETTINGS')
    expect(sectionRole({ name: 'g', apps: ['a'] })).toBe('GROUP')
  })

  test('sections sharing a name (or with none) get distinct folder paths', () => {
    const meta = sampleMeta()
    ;(meta.apps as unknown as Record<string, { sections: unknown[] }>).platformOps!.sections = [
      { role: 'GROUP', label: 'One', collapsedByDefault: true, apps: ['audits'] },
      { role: 'GROUP', label: 'Two', collapsedByDefault: true, apps: ['jobs'] },
    ]
    const platform = (meta.appTree as AppTreeNode[])[1]!
    const names = organizeAppChildren(platform, meta).filter((n) => n.type === 'SECTION').map((n) => n.name)
    expect(names.length).toBe(2)
    expect(new Set(names).size).toBe(2)
    const expanded = new Set<string>(['/platformOps', `/platformOps/${names[1]}`])
    const flat = flatten(meta.appTree as AppTreeNode[], expanded, 0, '', meta)
    // opening the second folder does not open the first
    expect(flat.map((f) => f.node.name)).toContain('jobs')
    expect(flat.map((f) => f.node.name)).not.toContain('audits')
  })

  test('MetaDataIndex indexes keywords and navLabel for instant filter matching', () => {
    const meta = sampleMeta()
    const index = new MetaDataIndex(meta)
    const res = index.search('fulfillment')
    expect(res.entries.map((e) => e.name)).toContain('omsOrders')
  })
})
