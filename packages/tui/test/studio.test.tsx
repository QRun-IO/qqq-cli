/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { beforeAll, expect, test } from 'bun:test'
import { FormSession, studioLines, studioProcessPublished } from '@qrun-io/qqq-core'
import { FormEditor } from '../src/screens/form'
import { chatLines, describePendingAction, type Exchange } from '../src/assistant/model'
import { AssistantPanel } from '../src/assistant/panel'
import { TuiClient } from '../src/client'
import { ProcessScreen } from '../src/screens/process'
import { command, isolate, press, startTui, waitFor } from './helpers'

beforeAll(() => isolate())

test('shared Studio preview names nested menus and keeps standalone destinations at the app root', () => {
  const lines = studioLines({ draft: { definition: {
    tables: [{ name: 'pallet', label: 'Pallets' }, { name: 'supplier', label: 'Suppliers' }],
    processes: [
      { name: 'receive', label: 'Receive pallet', mode: 'INSERT' },
      { name: 'inspect', label: 'Inspect', mode: 'INSERT', steps: [{ op: 'LINK' }] },
      { name: 'edit', label: 'Edit pallet', mode: 'UPDATE' },
    ],
    menu: [{ path: ['Warehouse', 'In\nbound'], items: ['pallet', 'receive'] }],
  } } })
  expect(lines.filter(line => line.startsWith('Menu · '))).toEqual([
    'Menu · Warehouse › In bound · Pallets, Receive pallet',
    'Menu · App root · Suppliers',
  ])
})

test('terminal previews distinguish column operands from fixed values and literal text', () => {
  const lines = studioLines({ definition: {
    tables: [{ name: 'line', fields: [
      { name: 'price', label: 'Price' }, { name: 'qty', label: 'Quantity' }, { name: 'cost', label: 'Total' },
    ] }],
    processes: [{ table: 'line', steps: [
      { op: 'MULTIPLY', field: 'cost', value: '@qty' }, { op: 'ADD', field: 'cost', value: '@price' },
      { op: 'ADD', field: 'cost', value: '5' }, { op: 'SET', field: 'note', value: '@qty' },
    ] }],
  } }).join('\n')
  expect(lines).toContain('Multiply Total by column Quantity')
  expect(lines).toContain('Add column Price to Total')
  expect(lines).toContain('ADD cost 5')
  expect(lines).toContain('SET note @qty')
})

test('terminal previews include defaults, conditional requirements and process conditions alongside a diagram', () => {
  const when = { field: 'passed', equalsValue: 'false' }
  const lines = studioLines({ diagram: { entities: [{ name: 'inspection', label: 'Inspections' }] }, definition: {
    tables: [{ name: 'inspection', fields: [
      { name: 'passed', label: 'Passed', defaultValue: 'true' },
      { name: 'reason', requiredWhen: when }, { name: 'fee', label: 'Fee' }, { name: 'cost', label: 'Total' },
    ] }],
    processes: [{ table: 'inspection', steps: [
      { op: 'ADD', field: 'cost', value: '@fee', when }, { op: 'SET', field: 'hold', value: 'yes', when },
    ] }],
  } }).join('\n')
  expect(lines).toContain('default "true"')
  expect(lines).toContain('required when Passed equals "false"')
  expect(lines).toContain('Add column Fee to Total when Passed equals "false"')
  expect(lines).toContain('SET hold yes when Passed equals "false"')
})

test('Studio only offers removal when the draft has direct grants and the server allows the form', async () => {
  for (const [allowed, shared] of [[true, true], [false, true], [true, false]] as const) {
    const h = await startTui()
    try {
      h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })
      h.store.meta = { ...h.store.meta, processes: {
        studioRemoveAccess: { name: 'studioRemoveAccess', label: 'Remove access', hasPermission: allowed },
      } } as never
      const grants = shared ? [{ kind: 'GROUP', subject: 'receiving', target: 'orders', rights: ['READ', 'EDIT'] }] : []
      const draft = { revision: 4, definition: { name: 'shop', label: 'Orders', grants } }
      h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, init: RequestInit) => {
        const request = JSON.parse(String(init.body))
        return Response.json(request.action === 'list' ? { drafts: [draft] } : { draft })
      }) as typeof fetch })
      await command(h, 'studio')
      const screen = await press(h, () => h.setup.mockInput.pressEnter())
      expect(screen).toContain('Publication history')
      expect(screen.includes('Remove access')).toBe(allowed && shared)
    } finally {
      h.store.dispose()
      h.setup.renderer.destroy()
    }
  }
})

test('Studio displays the server ERD and guards a shared release', async () => {
  const h = await startTui()
  const calls: unknown[] = []
  const draft = { revision: 4, definition: { name: 'shop', label: 'Orders' } }
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })
    h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      calls.push(request)
      if (request.action === 'list') return Response.json({ drafts: [draft], canPublishShared: false })
      if (request.action === 'get') return Response.json({ draft, diagram: { relations: [{ parent: 'orders', child: 'lines', field: 'parentid', cardinality: 'one-to-many' }] } })
      return Response.json({ draft, plan: { shared: true, digest: 'hash', revision: 4, changes: ['Add lines'] } })
    }) as typeof fetch })
    await command(h, 'studio')
    expect(h.frame()).toContain('Orders')
    const input = h.setup.mockInput
    expect(await press(h, () => input.pressEnter())).toContain('lines.parentid')
    const review = await press(h, () => input.pressEnter())
    expect(review).toContain('Add lines')
    expect(review).toContain('Shared publishing permission required')
    expect(calls).toEqual([{ action: 'list' }, { action: 'get', app: 'shop' }, { action: 'plan', app: 'shop', revision: 4 }])
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('Studio opens the selected column at the saved revision and refreshes the design after the form', async () => {
  const h = await startTui()
  let revision = 4
  let reloads = 0
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })
    h.store.reloadMetadata = () => { reloads++ }
    h.store.meta = { ...h.store.meta, processes: {
      studioEditColumn: { name: 'studioEditColumn', label: 'Edit a column' },
      studioAddIndex: { name: 'studioAddIndex', label: 'Add an index', hasPermission: false },
      studioAddTable: { name: 'studioAddTable', label: 'Add a table to this app', hasPermission: false },
      studioPlaceApp: { name: 'studioPlaceApp', label: 'Change navigation', hasPermission: false },
      studioChangeLabel: { name: 'studioChangeLabel', label: 'Change a display name', hasPermission: false },
    } } as never
    const client = new TuiClient({ server: 'https://stub.invalid', retry: false, fetch: (async (url: RequestInfo | URL, init: RequestInit) => {
      if (String(url).endsWith('/init')) {
        revision = 5
        return Response.json({ type: 'COMPLETE', processUUID: 'r', nextStep: 'done', values: { overview: 'Label saved' } })
      }
      const request = JSON.parse(String(init.body))
      const draft = { revision, definition: { name: 'shop', label: 'Orders',
        tables: [{ name: 'lines', label: 'Lines', fields: [{ name: 'code', label: 'Item code' }] }] } }
      return Response.json(request.action === 'list' ? { drafts: [draft], parents: ['operations'] } : { draft })
    }) as typeof fetch })
    client.processMeta = async (name: string) => ({ name, label: 'Change label', frontendSteps: [{
      name: 'done', label: 'Result', components: [{ type: 'VIEW_FORM' }], viewFields: [{ name: 'overview', label: 'Review', type: 'TEXT' }],
    }] }) as never
    h.store.client = client
    const enter = () => press(h, () => h.setup.mockInput.pressEnter())
    await command(h, 'studio')
    const screen = await enter()
    expect(screen).toContain('Edit a column')
    expect(screen).not.toContain('Change navigation')
    expect(screen).not.toContain('Change a display name')
    expect(screen).not.toContain('Add an index')
    expect(screen).not.toContain('Add a table to this app')
    for (let i = 0; i < 3; i++) await press(h, () => h.setup.mockInput.pressArrow('down'))
    expect(await enter()).toContain('Item code')
    await enter()
    const form = h.store.screen as ProcessScreen
    expect(form.processName).toBe('studioEditColumn')
    expect(form.options.values).toEqual({ column: 'shop/4/lines/code' })
    await waitFor(h, frame => frame.includes('Label saved'))
    h.store.back()
    await waitFor(h, frame => frame.includes('draft 5'))
    expect(reloads).toBe(1)
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('Studio withholds publication and rechecks a saved revision after a data conflict', async () => {
  const h = await startTui()
  const draft = { revision: 4, definition: { name: 'shop', label: 'Orders' } }
  let attempts = 0
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })
    h.store.client = new TuiClient({ server: 'https://stub.invalid', fetch: (async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      if (request.action === 'list') return Response.json({ drafts: [draft] })
      if (request.action === 'get') return Response.json({ draft })
      expect(request).toEqual({ action: 'plan', app: 'shop', revision: 4 })
      const blockers = ++attempts === 1 ? ['Fill in missing codes.'] : []
      return Response.json({ draft, plan: { shared: false, digest: 'hash', revision: 4, blockers } })
    }) as typeof fetch })
    await command(h, 'studio')
    const enter = () => press(h, () => h.setup.mockInput.pressEnter())
    await enter()
    const review = await enter()
    expect(review).toContain('Fill in missing codes.')
    expect(review).toContain('Check again')
    expect(review).not.toContain('Publish private')
    expect(review).not.toContain('Digest hash')
    expect(await enter()).toContain('Publish private revision 4')
    expect(attempts).toBe(2)
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('publication refresh follows completed Studio process decisions only', () => {
  const approved = { studioResult: 'OK', approveRelease: true }
  expect(studioProcessPublished('studioNewTable', approved)).toBeTrue()
  expect(studioProcessPublished('studioAddColumn', { ...approved, approveRelease: 'true' })).toBeTrue()
  expect(studioProcessPublished('studioAddColumn', { ...approved, approveRelease: 'false' })).toBeFalse()
  expect(studioProcessPublished('studioNewTable', { approveRelease: true })).toBeFalse()
  expect(studioProcessPublished('otherProcess', approved)).toBeFalse()
  expect(studioProcessPublished('studioReviewPublication', { ...approved, decision: 'DECLINE' })).toBeFalse()
  expect(studioProcessPublished('studioReviewPublication', { ...approved, decision: 'PUBLISH' })).toBeTrue()
})

test('Studio proposals identify the exact operation that needs approval', () => {
  const card = { type: 'pending_action' as const, actionId: 1, tableName: '', tableLabel: 'Studio', summary: 'Review',
    toolName: 'update_record', changes: [] }
  expect(describePendingAction({ ...card, actionKind: 'studio_publish' }).confirmLabel).toBe('Publish')
  expect(describePendingAction({ ...card, actionKind: 'studio_save_draft' }).confirmLabel).toBe('Save draft')
  expect(describePendingAction({ ...card, actionKind: 'studio_script' }).confirmLabel).toBe('Confirm script action')
  expect(describePendingAction({ ...card, actionKind: 'studio_save_publish' }).confirmLabel).toBe('Save and publish')
  expect(describePendingAction({ ...card, actionKind: 'studio_create_records' }).confirmLabel).toBe('Create all records')
  expect(describePendingAction({ ...card, actionKind: 'studio_archive' }).confirmLabel).toBe('Archive app')
  expect(describePendingAction({ ...card, toolName: 'studio_archive' }).confirmLabel).toBe('Archive app')
  expect(describePendingAction(card).confirmLabel).toBe('Save')
})

test('a replayed archive uses its receipt to refresh once and discards private review fields', async () => {
  const h = await startTui()
  try {
    h.store.extensions.load({ apiVersion: '1.14.0', extensions: [{ name: 'assistant', version: '1.11.0' }] })
    let reloads = 0
    h.store.reloadMetadata = () => { reloads++ }
    const requests: string[] = []
    const receipt = { id: 7, toolName: 'studio_archive', status: 'EXECUTED', changes: [{ label: 'Details', value: 'private' }] }
    h.store.client = new TuiClient({ server: 'https://stub.invalid', useCache: false, retry: false,
      fetch: (async (input: RequestInfo | URL) => {
        requests.push(new URL(input instanceof Request ? input.url : String(input)).pathname)
        return Response.json(receipt)
      }) as typeof fetch })
    const panel = new AssistantPanel(h.store)
    const exchange: Exchange = { startedAt: 1, question: 'Archive' }
    const card = { type: 'pending_action' as const, actionId: 7, toolName: 'update_record', tableName: '', tableLabel: 'Studio', summary: 'Archive', changes: [] }
    await panel.decideAction(exchange, card, true)
    expect(requests).toEqual(['/qqq/v1/assistant/actions/7/confirm'])
    expect(exchange.actionStates?.[7]?.action?.status).toBe('EXECUTED')
    expect(exchange.actionStates?.[7]?.action?.changes).toBeUndefined()
    expect(reloads).toBe(1)
    panel.dispose()
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('table and process reads in flight cannot refill a refreshed terminal cache', async () => {
  const pending: Array<(r: Response) => void> = []
  let updated = false
  const fetchImpl = (async (_input: RequestInfo | URL) => updated ? Response.json({ label: 'Current' }) : new Promise<Response>(resolve => pending.push(resolve))) as typeof fetch
  const client = new TuiClient({ server: 'https://cache.invalid', profile: 'warehouse', retry: false, fetch: fetchImpl })
  const child = client.withSignal(new AbortController().signal)
  const snapshot = Promise.all([child.tableMeta('pallet'), child.processMeta('receive')])
  expect(pending).toHaveLength(2)
  expect(client.invalidateMetadata()).toBe(true)
  updated = true
  for (const reply of pending) reply(Response.json({ label: 'Old' }))
  await snapshot
  expect((await client.tableMeta('pallet')).label).toBe('Current')
  expect((await child.processMeta('receive')).label).toBe('Current')
})

test('only a matching live Studio review can display script contents', () => {
  const card = {
    type: 'pending_action' as const, actionId: 7, tableName: '', tableLabel: 'Studio', toolName: 'update_record',
    actionKind: 'studio_script', summary: 'Save revision',
    changes: [{ label: 'main.ts', field: 'main.ts', value: 'Old private script' }],
  }
  const answer = { conversationId: 1, status: 'COMPLETE' as const, text: 'Ready.', renders: [card],
    notices: [], numbers: [], links: [], tools: [] }
  const view = (reviewing: boolean, id = 7, status: 'PENDING' | 'EXPIRED' = 'PENDING') =>
    chatLines([{ startedAt: 1, question: 'Save', answer, actionStates: { 7: { reviewing, action: {
      id, status, summary: card.summary, tableName: '', toolName: 'studio_script',
      changes: [{ label: 'Review', field: 'Review', value: 'main.ts\nreturn quantity * 12\u001b[2J' }],
    } } } }], 60).map((line) => line.text).join('\n')
  expect(view(false)).toContain('[ Review details ]')
  expect(view(false)).not.toContain('quantity')
  expect(view(true)).toContain('[ Hide details ]')
  expect(view(true)).toContain('return quantity * 12')
  expect(view(true)).not.toContain('\u001b')
  expect(view(true)).not.toContain('Old private script')
  expect(view(true, 99)).not.toContain('quantity')
  expect(view(true, 7, 'EXPIRED')).not.toContain('quantity')
})

test('a long Studio proposal keeps the revision, review code and status next to its controls', () => {
  const card = {
    type: 'pending_action' as const, actionId: 7, tableName: '', tableLabel: 'Studio', toolName: 'update_record',
    actionKind: 'studio_publish', summary: 'Review 2af34de1 · Publish Deliveries · revision 5 · shared changes',
    changes: Array.from({ length: 85 }, (_, i) => ({ label: 'Change', field: 'Change', value: `Indexed field ${i}` })),
  }
  const answer = {
    conversationId: 1, status: 'COMPLETE' as const, text: 'Ready.', renders: [card],
    notices: [], numbers: [], links: [], tools: [],
  }
  const exchange = { startedAt: 1, question: 'Publish revision 5', answer }
  const lines = chatLines([exchange], 50).map((line) => line.text)
  expect(lines.join('\n')).toContain('Indexed field 0')
  const tail = lines.slice(lines.findIndex((line) => line.includes('Indexed field 84'))).join('\n')
  expect(tail).toContain('Review 2af34de1')
  expect(tail).toContain('revision 5')
  expect(tail).toContain('Waiting for your confirmation')
  expect(tail).toContain('[ Publish ]')
  expect(tail).toContain('[ Cancel ]')
  const done = chatLines([{ ...exchange, actionStates: { 7: { action: {
    id: 7, status: 'EXECUTED', tableName: '', summary: card.summary, toolName: card.toolName,
  } } } }], 50).slice(-10).map((line) => line.text).join('\n')
  expect(done).toContain('Published')
  expect(done).not.toContain('[ Publish ]')
})

test('Studio allows scrolling the whole review and retries a lost response with the same release identity', async () => {
  const h = await startTui()
  const releases: unknown[] = []
  const draft = { revision: 5, definition: { name: 'shop', label: 'Orders' } }
  let reloaded = 0
  const digest = 'a'.repeat(64)
  try {
    h.store.extensions.load({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })
    h.store.reloadMetadata = () => { reloaded++ }
    h.store.client = new TuiClient({ server: 'https://stub.invalid', retry: false, fetch: (async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      if (request.action === 'list') return Response.json({ drafts: [draft], canPublishShared: true })
      if (request.action === 'get') return Response.json({ draft })
      if (request.action === 'plan') return Response.json({ draft, plan: {
        shared: true, digest, revision: 5, changes: [...Array.from({ length: 50 }, (_, i) => 'Add column ' + i), 'Grant inspectors READ'],
      } })
      releases.push(request)
      if (releases.length === 1) throw new Error('Lost connection')
      return Response.json({ release: { app: 'shop', revision: 5 } })
    }) as typeof fetch })
    const key = (name: string) => press(h, () => h.setup.mockInput.pressKey(name as never))
    await command(h, 'studio')
    await key('RETURN')
    expect(await key('RETURN')).toContain('Publish shared revision 5')
    expect(await key('END')).toContain('Grant inspectors READ')
    await key('HOME')
    await key('RETURN')
    await key('y')
    expect(releases.length).toBe(1)
    await key('ESCAPE')
    await key('RETURN')
    expect(await key('y')).toContain('shop published')
    expect(releases.length).toBe(2)
    expect(releases[1]).toEqual(releases[0])
    expect(releases[1]).toMatchObject({ app: 'shop', digest, action: 'publish', request: expect.any(String) })
    expect(reloaded).toBe(1)
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('the native review waits before continuing and scrolls the whole proposed design', async () => {
  const h = await startTui()
  const steps: string[] = []
  try {
    const client = new TuiClient({ server: 'https://stub.invalid', retry: false, fetch: (async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname
      const initial = path.endsWith('/init')
      if (!initial) steps.push(path)
      const overview = [initial ? 'Review delivery design' : 'Proposed delivery design',
        ...Array.from({ length: 60 }, (_, i) => 'Add field ' + i), 'Grant inspectors READ'].join('\n')
      return Response.json({ type: 'COMPLETE', processUUID: 'r', nextStep: initial ? 'review' : 'done', values: { overview } })
    }) as typeof fetch })
    client.processMeta = async (name: string) => ({ name, label: 'Design', frontendSteps: ['review', 'done'].map(step => ({
      name: step, label: step, components: [{ type: 'VIEW_FORM' }], viewFields: [{ name: 'overview', label: 'Review', type: 'TEXT' }],
    })) }) as never
    h.store.client = client
    h.store.push(new ProcessScreen(h.store, 'studioReview'))
    const key = (name: string) => press(h, () => h.setup.mockInput.pressKey(name as never))
    await waitFor(h, frame => frame.includes('Review delivery design'))
    expect(await key('END')).toContain('Grant inspectors READ')
    expect(steps).toEqual([])
    await key('RETURN')
    await waitFor(h, frame => frame.includes('Proposed delivery design'))
    expect(await key('END')).toContain('Grant inspectors READ')
    expect(await key('HOME')).toContain('Proposed delivery design')
    expect(steps).toHaveLength(1)
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})

test('submitting a publisher decision waits for the picker and refuses a failed replacement', async () => {
  const h = await startTui()
  try {
    const session = new FormSession({
      baseUrl: 'https://stub.invalid', scope: { process: 'studioReviewPublication' }, fetch: h.store.client!.fetch,
      fields: [{ name: 'decision', type: 'STRING', label: 'Decision', possibleValueSourceName: 'decisions', isRequired: true }] as never,
      initialValues: { decision: 'PUBLISH' },
    })
    const editor = new FormEditor(h.store, session, ['decision'])
    session.options = async () => [{ id: 'DECLINE', label: 'Decline this request' }]
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    session.set = async () => {
      await pending
      throw new Error('Choice no longer available')
    }
    const choose = async () => {
      editor.openPicker('decision')
      await waitFor(h, frame => frame.includes('Decline this request'))
      await press(h, () => h.setup.mockInput.pressEnter())
    }
    await choose()
    let finished = false
    const submitting = editor.check().then(problems => { finished = true; return problems })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(finished).toBeFalse()
    release()
    expect((await submitting).decision).toContain('Choice no longer available')
    expect((await editor.check()).decision).toBeTruthy()
    session.set = async (name, value) => {
      session.values[name] = value
      return { cleared: [] }
    }
    await choose()
    expect(await editor.check()).toEqual({})
    expect(session.values.decision).toBe('DECLINE')
  } finally {
    h.store.dispose()
    h.setup.renderer.destroy()
  }
})
