/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { DashboardSession, dashboardLines, dashboardRecord, loginFetch, type DashboardCard } from '@qrun-io/qqq-core'
import { TUI_CHANNEL, TuiClient } from '../src/client'
import { command, isolate, press, startTui, waitFor } from './helpers'

beforeAll(() => isolate())

test('only explicit, aligned table records can open, even if the first column looks like a key', () => {
  const card = { kind: 'table', rows: [['123'], ['456']], recordLinks: { tableName: 'orders', primaryKeys: ['A & 1', ''] } }
  expect(dashboardRecord(card, 0)).toEqual({ tableName: 'orders', primaryKey: 'A & 1' })
  expect(dashboardRecord(card, 1)).toBeUndefined()
  expect(dashboardRecord({ ...card, rows: [['123']] }, 0)).toBeUndefined()
  expect(dashboardRecord({ ...card, kind: 'pivot' }, 0)).toBeUndefined()
  expect(dashboardRecord({ ...card, recordLinks: undefined }, 0)).toBeUndefined()
})

test('Enter opens the native record and Back retains the dashboard', async () => {
  const h = await startTui()
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.1.0' }] })
    const client = h.store.client!
    h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, _init: RequestInit) => Response.json({
      title: 'Exceptions', state: 'a', actions: [], cards: [
        { title: 'People', kind: 'table', rows: [['Example']], recordLinks: { tableName: 'person', primaryKeys: ['1'] } },
      ],
    })) as typeof fetch })
    await command(h, 'dashboards')
    expect(h.frame()).toContain('Example')
    h.store.client = client
    await press(h, () => h.setup.mockInput.pressEnter())
    expect(h.store.screen).toMatchObject({ kind: 'record', tableName: 'person', primaryKey: '1' })
    await press(h, () => h.setup.mockInput.pressEscape())
    expect(h.store.screen?.kind).toBe('dashboards')
    expect(h.frame()).toContain('Example')
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

const prompt = process.env.QQQ_DASHBOARD_ASSISTANT_PROMPT
if (prompt) test('review a live Assistant draft and save it through the terminal panel', async () => {
  const server = process.env.QQQ_DASHBOARD_TEST_URL!
  expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(process.env.QQQ_DASHBOARD_TEST_LOGIN).toBeTruthy()
  const h = await startTui()
  try {
    const login = JSON.stringify({ kind: 'session', authType: 'MOCK', sessionUUID: process.env.QQQ_DASHBOARD_TEST_LOGIN, createdAt: new Date().toISOString() })
    const signedIn = loginFetch({
      store: { kind: 'memory', get: async () => login, set: async () => undefined, delete: async () => true },
      target: { name: 'live', server }, clientChannel: TUI_CHANNEL,
    })
    const client = h.store.client = new TuiClient({ server, fetch: signedIn })
    h.store.extensions.load(await client.version())
    await command(h, 'ask ' + prompt)
    await waitFor(h, frame => frame.includes('Save draft'), 90000)
    const panel = h.store.assistant!
    const targets = panel.targets()
    const index = targets.findIndex(target => target.kind === 'action-confirm' && target.render.actionKind === 'save_dashboard')
    expect(index).toBeGreaterThanOrEqual(0)
    const current = panel.exchanges.at(-1)!
    const proposal = current.answer!.pendingActions![0]!
    const changes = current.actionStates![proposal.actionId]!.action!.changes!
    const lines = changes.map(line => line.value).join(' ')
    for (const source of ['table:orders', 'report:dispatch:byStatus', 'api:exceptions']) expect(lines).toContain(source)
    for (let tab = 0; tab <= index; tab++) await press(h, () => h.setup.mockInput.pressKey('TAB'))
    await press(h, () => h.setup.mockInput.pressEnter())
    await waitFor(h, () => current.actionStates?.[proposal.actionId]?.action?.status === 'EXECUTED', 10000)
    const session = new DashboardSession(json => client.data('dashboardsWorkspace', { json }))
    const library = await session.step('list')
    const saved = library.cards!.find(card => card.title === changes[0]!.value)!
    const board = await session.step(saved.actions!.find(action => action.id?.startsWith('open:'))!.id!)
    expect(board.cards!.length).toBe(changes.length - 1)
    expect(board.cards!.every(card => card.rows?.length)).toBe(true)
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
}, 120000)

test('My Dashboards navigates a card, edits a field and renders the draft without publishing', async () => {
  const h = await startTui()
  const requests: unknown[] = []
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.0.0' }] })
    h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      requests.push(request)
      if (request.action === 'list') return Response.json({ title: 'My Dashboards', state: 'A', actions: [], cards: [{ title: 'Sales', kind: 'text', actions: [{ id: 'open:1', label: 'Open' }] }] })
      if (request.action === 'open:1') return Response.json({ title: 'Rename', state: 'B', fields: [{ key: 'name', label: 'Name', type: 'text' }], actions: [{ id: 'save', label: 'Save draft' }] })
      return Response.json({ title: 'Draft 2', state: 'C', actions: [{ id: 'review', label: 'Review and publish' }], cards: [{ title: 'Orders', kind: 'bar', columns: ['Day','Count'], rows: [['Monday','42']] }] })
    }) as typeof fetch })
    await command(h, 'dashboards')
    expect(h.frame()).toContain('Sales')
    const input = h.setup.mockInput
    expect(await press(h, () => input.pressEnter())).toContain('Save draft')
    await press(h, () => input.pressEnter())
    await press(h, () => input.typeText('West'))
    await press(h, () => input.pressEnter())
    await press(h, () => input.pressArrow('down'))
    const frame = await press(h, () => input.pressEnter())
    expect(frame).toContain('Monday')
    expect(frame).toContain('42')
    expect(requests).toEqual([{ action: 'list', state: '', values: {} }, { action: 'open:1', state: 'A', values: {} }, { action: 'save', state: 'B', values: { name: 'West' } }])
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('board shows both applied controls and clears them in a single action', async () => {
  const h = await startTui()
  const requests: unknown[] = []
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.0.0' }] })
    h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      requests.push(request)
      if (request.action === 'list') return Response.json({ title: 'Library', state: 'A', actions: [{ id: 'open:1', label: 'Dispatch' }] })
      const filtered = request.action === 'open:1'
      return Response.json({ title: 'Dispatch', state: 'B', view: 'board', fields: [
        { key: 'scope', label: 'Region', type: 'text', value: filtered ? 'West' : '' },
        { key: 'scope2', label: 'Service', type: 'text', value: filtered ? 'Express' : '' },
      ], actions: [{ id: 'filter', label: 'Apply filters' }], cards: [
        { title: 'Shipped', kind: 'kpi', rows: [[filtered ? '863' : '4340']] },
      ] })
    }) as typeof fetch })
    await command(h, 'dashboards')
    const input = h.setup.mockInput
    const board = await press(h, () => input.pressEnter())
    expect(board).toContain('West')
    expect(board).toContain('Express')
    expect(board).toContain('Clear all filters')
    await press(h, () => input.pressArrow('down'))
    await press(h, () => input.pressArrow('down'))
    await press(h, () => input.pressEnter())
    expect(requests.at(-1)).toEqual({ action: 'filter', state: 'B', values: { scope: '', scope2: '' } })
    expect(h.frame()).not.toContain('Clear all filters')
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

// LiveClientsIT starts an isolated QQQ host and creates this draft through the built CLI.
if (process.env.QQQ_DASHBOARD_TEST_URL) test('edit the shared CLI draft at 80x24 against QQQ', async () => {
  const server = process.env.QQQ_DASHBOARD_TEST_URL!
  expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  const h = await startTui()
  try {
    await press(h, () => h.setup.resize(80, 24))
    const login = JSON.stringify({ kind: 'session', authType: 'MOCK', sessionUUID: process.env.QQQ_DASHBOARD_TEST_LOGIN, createdAt: new Date().toISOString() })
    const signedIn = loginFetch({
      store: { kind: 'memory', get: async () => login, set: async () => undefined, delete: async () => true },
      target: { name: 'live', server }, clientChannel: TUI_CHANNEL,
    })
    h.store.client = new TuiClient({ server, fetch: signedIn })
    h.store.extensions.load(await h.store.client.version())
    await command(h, 'dashboards')
    await waitFor(h, frame => frame.includes('Dispatch'))
    const input = h.setup.mockInput
    const enter = () => press(h, () => input.pressEnter())
    const down = () => press(h, () => input.pressArrow('down'))
    // Find, New, Search and the expandable access summary precede Open.
    for (let i = 0; i < 4; i++) await down()
    await enter()
    const draft = await waitFor(h, frame => frame.includes('Orders by site'))
    expect(draft).toContain('Edit dashboard')
    expect(draft).not.toContain('Rename')
    expect(draft).not.toContain('Share with')
    // Move from Site to Edit dashboard. Apply filter and Add widget precede Rename.
    await down()
    expect(await enter()).toContain('Rename')
    for (let i = 0; i < 3; i++) await down()
    await enter()
    await waitFor(h, frame => frame.includes('Dashboard details'))
    await enter()
    await press(h, () => input.typeText(' revised'))
    await enter()
    await down()
    await down()
    await enter()
    await waitFor(h, frame => frame.includes('Dispatch revised') && frame.includes('Orders by site'))

    const client = h.store.client
    const session = new DashboardSession(json => client.data('dashboardsWorkspace', { json }))
    await session.step('list')
    await session.step(session.actions().find(a => a.id?.startsWith('open:'))!.id!)
    const pivot = session.screen!.cards!.find(card => card.title === 'Site pivot')!
    const detail = await session.step(pivot.actions!.find(action => action.id?.startsWith('detail:'))!.id!)
    const group = (key: string, label: string) => detail.fields!.find(f => f.key === key)!.options!.find(o => o.label === label)!.value!
    const matching = await session.step('drill', { rowGroup: group('rowGroup', 'B'), columnGroup: group('columnGroup', 'West') })
    expect(matching.cards![0]!.rows).toEqual([['B', 'West'], ['B', 'West']])
    await session.step('refresh')
    await session.step('add')
    await session.step('choose', { source: 'sample' })
    const gallery: { values: Record<string, string>; expected: DashboardCard }[] =
      JSON.parse(readFileSync(process.env.QQQ_DASHBOARD_TEST_GALLERY!, 'utf8'))
    expect(gallery).toHaveLength(37)
    for (const { values, expected } of gallery) {
      const preview = await session.step('preview', values)
      expect(preview.cards).toEqual([expected])
      const lines = dashboardLines(preview.cards![0]!)
      for (const row of expected.rows!) expect(lines.some(line => line.startsWith(row.join('  |  ')))).toBe(true)
      await expect(session.step('preview', { ...values, measure: '', operation: 'SUM' })).rejects.toMatchObject({ status: 400 })
      expect(session.screen).toBe(preview)
    }
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
}, 45000)
