/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { testRender } from '@opentui/react/test-utils'
import { App } from '../src/app'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatDocument, chatLines, chatLinks, contextLabel, plainText, wrap } from '../src/assistant/model'
import { fkeyAt } from '../src/mouse/hit'
import { boot, parseArgs } from '../src/boot'
import { linkFilter } from '../src/links'
import { fakeFetch, type FakeLog } from './fake-server'
import { command, isolate, press, sessionSecrets, waitFor, type Harness } from './helpers'

type J = Record<string, unknown>
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
const sse = (events: J[]) => events.map((e, i) => `event: ${String(e.type)}\nid: ${i + 1}\ndata: ${JSON.stringify({ seq: i + 1, ...e })}\n\n`).join('')

const TURN = sse([
  { type: 'message.start', turnId: 1, conversationId: 7, userMessageId: 1, messageId: 2 },
  { type: 'tool.start', messageId: 2, toolCallId: 'a', name: 'count_records', summary: 'Counting Person' },
  { type: 'tool.result', messageId: 2, toolCallId: 'a', name: 'count_records', outcome: 'OK', summary: 'Counted',
    render: { type: 'count', tableName: 'person', tableLabel: 'Person', count: 3, openHref: '/app/person' },
    recordRefs: [{ tableName: 'person', tableLabel: 'Person', id: 2, label: 'Blair Sample', href: '/app/person/2' }] },
  { type: 'text.delta', messageId: 2, text: 'There are **3** people.' },
  { type: 'message.end', messageId: 2, status: 'COMPLETE' },
])

interface AssistantFake {
  installed: boolean
  config: J
  turns: J[]
  conversations: J[]
  stream?: string | (() => Response)
  conversationList?: J[]
  archivedList?: J[]
  conversationDetail?: Record<number, J>
  actions?: Record<number, J>
  confirmedActions?: number[]
  rejectedActions?: number[]
  cancelledTurns?: number[]
  feedbacks?: Array<{ id: number; body: J }>
  patches?: Array<{ id: number; body: J }>
  deletedConversations?: number[]
  access?: J
  uploads?: number
}

function assistantFetch(log: FakeLog, state: AssistantFake): typeof fetch {
  const base = fakeFetch(log)
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init)
    const url = new URL(request.url)
    const path = url.pathname.replace('/qqq/v1', '')
    if (path === '/version') return json({ apiVersion: '1.9.0', features: ['metaData', 'tables', 'processes'], extensions: state.installed ? [{ name: 'assistant', version: '1.7.0', pathPrefix: '/assistant' }] : [] })
    if (path === '/uploads' && request.method === 'POST') {
      state.uploads = (state.uploads ?? 0) + 1
      return json({ ref: `up-${state.uploads}`, fileName: 'sample.csv', sizeBytes: 12, contentType: 'text/csv' })
    }
    if (!path.startsWith('/assistant')) return base(input, init)
    const body = ['POST', 'PATCH'].includes(request.method) ? await request.json().catch(() => undefined) as J | undefined : undefined
    log.requests.push({ method: request.method, path, body })
    if (path === '/assistant/config') return json(state.config)
    if (path === '/assistant/conversations' && request.method === 'GET') {
      const status = url.searchParams.get('status')
      return json(status === 'ARCHIVED' ? (state.archivedList ?? []) : (state.conversationList ?? []))
    }
    if (path === '/assistant/conversations' && request.method === 'POST') {
      state.conversations.push(body ?? {})
      return json({ id: 7, title: null, status: 'ACTIVE', pinned: false, lastMessageAt: null, unreadCount: 0, createDate: '2026-12-01' })
    }
    const convMatch = /^\/assistant\/conversations\/(\d+)$/.exec(path)
    if (convMatch) {
      const id = Number(convMatch[1])
      if (request.method === 'GET') {
        return json(state.conversationDetail?.[id] ?? { conversation: { id, title: `Chat #${id}`, status: 'ACTIVE', pinned: false, lastMessageAt: null, unreadCount: 0, createDate: '2026-12-01' }, messages: [] })
      }
      if (request.method === 'PATCH') {
        ;(state.patches ??= []).push({ id, body: body ?? {} })
        const existing = (state.conversationList ?? []).find((c) => c.id === id) ?? { id, title: null, status: 'ACTIVE', pinned: false, lastMessageAt: null, unreadCount: 0, createDate: '2026-12-01' }
        return json({ ...existing, ...(body ?? {}) })
      }
      if (request.method === 'DELETE') {
        ;(state.deletedConversations ??= []).push(id)
        return new Response(null, { status: 204 })
      }
    }
    if (/^\/assistant\/conversations\/\d+\/turns$/.test(path)) {
      state.turns.push(body ?? {})
      if (typeof state.stream === 'function') return state.stream()
      return new Response(state.stream ?? TURN, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const actionMatch = /^\/assistant\/actions\/(\d+)(?:\/(confirm|reject))?$/.exec(path)
    if (actionMatch) {
      const id = Number(actionMatch[1])
      const op = actionMatch[2]
      const current = state.actions?.[id] ?? { id, status: 'PENDING', toolName: 'create_record', tableName: 'person', summary: 'Create Person' }
      if (!op && request.method === 'GET') return json(current)
      if (op === 'confirm') {
        ;(state.confirmedActions ??= []).push(id)
        const next = { ...current, status: 'EXECUTED', resultSummary: 'Created Person #9', href: '/app/person/9' }
        if (state.actions) state.actions[id] = next
        return json(next)
      }
      if (op === 'reject') {
        ;(state.rejectedActions ??= []).push(id)
        const next = { ...current, status: 'REJECTED', resultSummary: 'Cancelled by the user; nothing changed.' }
        if (state.actions) state.actions[id] = next
        return json(next)
      }
    }
    const cancelMatch = /^\/assistant\/turns\/(\d+)\/cancel$/.exec(path)
    if (cancelMatch) {
      ;(state.cancelledTurns ??= []).push(Number(cancelMatch[1]))
      return json({ status: 'CANCELLING' })
    }
    if (path === '/assistant/turns/active') return json({ turns: [] })
    const fbMatch = /^\/assistant\/messages\/(\d+)\/feedback$/.exec(path)
    if (fbMatch) {
      ;(state.feedbacks ??= []).push({ id: Number(fbMatch[1]), body: body ?? {} })
      return new Response(null, { status: 204 })
    }
    if (path === '/assistant/access') {
      return json(state.access ?? { tables: [{ table: 'person', label: 'Person', dataAccess: 'READ_WRITE', dataAccessSource: 'policy', ui: { visible: true, read: true, insert: true, edit: true, delete: false }, operations: [{ tool: 'create_record', operation: 'insertRecord', allowed: true, reason: 'allowed by policy' }] }] })
    }
    return json({ code: 'NOT_FOUND', message: path }, 404)
  }) as typeof fetch
}

let h: Harness | undefined
beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

const ENABLED = { enabled: true, model: 'llama3.3:70b-instruct-q4_K_M', profile: { displayName: 'Assistant', starterPrompts: ['How many people are there?'] } }

async function start(state: AssistantFake, width = 120, height = 36): Promise<Harness> {
  const log: FakeLog = { requests: [] }
  const store = boot({ args: parseArgs(['--profile', 'fake']), quit: () => undefined, build: 'test', secrets: sessionSecrets, fetch: assistantFetch(log, state) })
  const setup = await testRender(<App store={store} />, { width, height })
  const harness: Harness = { setup, store, log, frame: () => setup.captureCharFrame() }
  await waitFor(harness, () => harness.store.screen?.kind === 'home' && Boolean(harness.store.meta))
  return harness
}

const key = (k: string, mods?: { ctrl?: boolean; shift?: boolean; meta?: boolean }) => press(h!, () => h!.setup.mockInput.pressKey(k as never, mods))
const type = (t: string) => press(h!, () => h!.setup.mockInput.typeText(t))
/** No frame line is wider than the terminal (the clipping rule). */
const fits = (frame: string, width: number) => frame.split('\n').every((l) => [...l].length <= width)
const fresh = (): AssistantFake => ({ installed: true, config: ENABLED, turns: [], conversations: [] })

test('without the extension: Ctrl+G and :ask say what is missing, the menu entry is disabled, no requests', async () => {
  h = await start({ ...fresh(), installed: false })
  await key('g', { ctrl: true })
  await waitFor(h, (f) => f.includes('needs the assistant extension'))
  expect(h.store.assistantOpen).toBe(false)
  await command(h, 'ask how many')
  expect(h.store.assistantOpen).toBe(false)
  const entry = (h.store.commandsImpl!(h.store) as unknown as { entries(t: string): Array<{ label: string; disabled?: string }> }).entries('').find((e) => e.label === 'Assistant')
  expect(entry?.disabled).toContain('needs the assistant extension')
  expect(h.log.requests.some((r) => r.path.startsWith('/assistant'))).toBe(false)
})

test('on a record at 120 columns: a right-hand pane, the record as context, the answer with numbers and links; Enter on a link opens it', async () => {
  const state = fresh()
  h = await start(state, 120, 36)
  await command(h, 'record person 1')
  await waitFor(h, () => h!.store.screen?.kind === 'record')
  await key('g', { ctrl: true })
  let f = await waitFor(h, (x) => x.includes('Assistant · llama3.3'))
  expect(f).toContain('on: Person #1')
  expect(f).toContain('How many people are there?')
  await type('how many people are there')
  await key('RETURN')
  f = await waitFor(h, (x) => x.includes('There are 3 people.'))
  expect(f).toContain('You: how many people are there')
  expect(f).toContain('# Person: 3')
  expect(f).toContain('→ Blair Sample (Person)')
  expect(fits(f, 120)).toBe(true)
  // the record stays visible on the left
  expect(h.store.screen?.kind).toBe('record')
  expect(state.conversations[0]).toEqual({ context: { route: '/app/person/1', tableName: 'person', recordId: '1' } })
  expect(state.turns[0]).toEqual({ text: 'how many people are there', pageContext: { route: '/app/person/1', tableName: 'person', recordId: '1' }, concurrency: 'supersede' })
  // Tab to the links (Blair Sample, then Person (3)); Enter opens the record beside the panel
  await key('TAB')
  await key('RETURN')
  await waitFor(h, () => (h!.store.screen as unknown as { primaryKey?: string })?.primaryKey === '2')
  expect(h.store.assistantOpen).toBe(true)
  expect(h.store.focus).toBe('content')
  // Ctrl+G back to the panel; ↑ recalls the question (history per profile); a follow-up continues the conversation
  await key('g', { ctrl: true })
  expect(h.store.focus).toBe('assistant')
  await key('ARROW_UP')
  expect(h.store.assistant!.editor.value).toBe('how many people are there')
  await key('RETURN')
  await waitFor(h, () => state.turns.length === 2)
  expect(state.conversations.length).toBe(1)
  expect((state.turns[1]!.pageContext as J).recordId).toBe('2')
  await key('ESCAPE')
  expect(h.store.assistantOpen).toBe(false)
})

test('at 80×24: the panel takes the whole body, fits, F1 lists its keys; Ctrl+D drops the context', async () => {
  const state = fresh()
  h = await start(state, 80, 24)
  await command(h, 'open person')
  await waitFor(h, () => h!.store.screen?.kind === 'table')
  await command(h, 'ask how many people are there')
  const f = await waitFor(h, (x) => x.includes('There are 3 people.'))
  expect(h.store.assistantLayout()?.mode).toBe('full')
  expect(fits(f, 80)).toBe(true)
  expect(f).toContain('on: Person (Ctrl+D drops)')
  expect(state.turns[0]!.pageContext).toEqual({ route: '/app/person', tableName: 'person' })
  await key('d', { ctrl: true })
  expect(await waitFor(h, (x) => x.includes('no page context (Ctrl+D adds it)'))).toBeTruthy()
  await key('F1')
  await waitFor(h, (x) => x.includes('Keys'))
  let seen = false
  for (let i = 0; i < 6 && !seen; i++) seen = (await key('f', { ctrl: true })).includes('question history of this profile')
  expect(seen).toBe(true)
  await key('ESCAPE')
  // Enter on a link closes the full-width panel so the grid shows
  await key('TAB')
  await key('RETURN')
  await waitFor(h, () => !h!.store.assistantOpen)
})

test('assistant off (no model provider): the panel shows the reason and what to configure; nothing is sent', async () => {
  const state = { ...fresh(), config: { enabled: false, reason: 'NOT_CONFIGURED', message: 'No model provider is configured on this server. An administrator adds an enabled provider on Assistant > Providers.' } }
  h = await start(state, 100, 30)
  await key('g', { ctrl: true })
  const f = await waitFor(h, (x) => x.includes('The assistant is off (NOT_CONFIGURED).'))
  expect(f).toContain('No model provider is configured')
  expect(fits(f, 100)).toBe(true)
  await type('hello')
  await key('RETURN')
  await waitFor(h, (x) => x.includes('assistant off (NOT_CONFIGURED)'))
  expect(state.turns.length).toBe(0)
})

test('link filters: JSON or the base64 form the server writes; empty criteria allowed', () => {
  const b64 = Buffer.from('{"booleanOperator":"AND","criteria":[{"fieldName":"lastName","operator":"EQUALS","values":["Odd"]}]}').toString('base64')
  expect(linkFilter(b64)?.criteria).toEqual([{ fieldName: 'lastName', operator: 'EQUALS', values: ['Odd'] }] as never)
  expect(linkFilter(Buffer.from('{"booleanOperator":"AND"}').toString('base64'))?.criteria).toEqual([])
  expect(linkFilter('not base64 json')).toBeUndefined()
})

test('chat lines wrap to the width, number links across exchanges and drop markdown', () => {
  expect(plainText('**42** `x` ## no')).toBe('42 x ## no')
  expect(wrap('alpha beta gamma delta', 11)).toEqual(['alpha beta', 'gamma delta'])
  expect(wrap('abcdefghijkl', 5)).toEqual(['abcde', 'fghij', 'kl'])
  const answer = (href: string) => ({ conversationId: 1, text: 'ok', status: 'COMPLETE' as const, notices: [], numbers: [], tools: [], links: [{ label: href, href, kind: 'record' as const }] })
  const lines = chatLines([{ question: 'q1', startedAt: 0, answer: answer('/app/a/1') }, { question: 'q2', startedAt: 0, answer: answer('/app/a/2') }], 30)
  expect(lines.filter((l) => l.role === 'link').map((l) => l.link)).toEqual([0, 1])
  expect(lines.every((l) => [...l.text].length <= 30)).toBe(true)
  expect(contextLabel({ tableName: 'order', recordId: 5 }, 'Order')).toBe('Order #5')
  expect(contextLabel({ tableName: 'order', filter: {} }, 'Order')).toBe('Order (filtered)')
})

/** The answer to "what services are not healthy right now?" as 8078 gave it (qqq assistant ask --json). */
const UNHEALTHY = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'core', 'src', 'test', 'fixtures', 'assistant-unhealthy.json'), 'utf8')) as J & { text: string; links: Array<{ label: string; href: string }> }
const unhealthyAnswer = () => ({ ...(UNHEALTHY as never as import('@qrun-io/qqq-core').AssistantAnswer), status: 'COMPLETE' as const })

test('before: the 8078 answer drawn as plain text had entities, a pipe table, URLs and a duplicate link list', () => {
  const before = plainText(UNHEALTHY.text)
  expect(before).toContain('healthy&#58;')
  expect(before).toContain('| --- |')
  expect(before).toContain('/app/health_component?filter=%7B')
  expect(UNHEALTHY.links.length).toBe(8)
})

for (const width of [98, 158]) {
  test(`after (${width} wide): entities decoded, a table, links as label ↗ once each, no URLs, no → list`, () => {
    const lines = chatLines([{ question: 'what services are not healthy right now?', startedAt: 0, answer: unhealthyAnswer() }], width)
    const text = lines.map((l) => l.text).join('\n')
    expect(text).not.toMatch(/&#|\/app\/|%7B|\| ---|^→/m)
    expect(text).toContain('3 services are not fully healthy: one degraded (email) and two with unknown status.')
    expect(text).toMatch(/Service\s+Status\s+Since/)
    expect(text).toMatch(/db_performance ↗\s+UNKNOWN/)
    expect(text).toContain('• Open unhealthy components ↗')
    expect(text).toContain('• email is degraded. Its only check is degraded.')
    expect(text).toContain('7.1 s · 10 in / 729 out tokens')
    expect(lines.every((l) => [...l.text].length <= width)).toBe(true)
    expect(lines.find((l) => l.role === 'meta' && l.text.includes('tokens'))).toBeTruthy()
    // four Tab targets in reading order: the three services, then the open-all link
    expect(chatLinks([{ question: 'q', startedAt: 0, answer: unhealthyAnswer() }]).map((l) => l.label)).toEqual(['email', 'db_performance', 'esb', 'Open unhealthy components'])
    const linked = lines.flatMap((l) => (l.segs ?? []).filter((x) => x.link !== undefined).map((x) => x.link))
    expect([...new Set(linked)]).toEqual([0, 1, 2, 3])
  })
}

test('narrow: the table keeps the columns that fit and names the rest', () => {
  const lines = chatLines([{ question: 'q', startedAt: 0, answer: unhealthyAnswer() }], 38)
  expect(lines.every((l) => [...l.text].length <= 38)).toBe(true)
  expect(lines.map((l) => l.text).join('\n')).toMatch(/more columns?:/)
})

test('duplicate paragraphs collapse; a link the text does not show is listed once under →', () => {
  const answer = { conversationId: 1, status: 'COMPLETE' as const, notices: [], numbers: [], tools: [], text: 'All good.\n\nAll good.',
    links: [{ label: 'Person (3)', href: '/app/person', kind: 'table' as const }, { label: 'People', href: '/app/person', kind: 'table' as const }] }
  const lines = chatLines([{ question: 'q', startedAt: 0, answer }], 60)
  expect(lines.filter((l) => l.text === 'All good.').length).toBe(1)
  expect(lines.filter((l) => l.text.startsWith('→ ')).map((l) => l.text)).toEqual(['→ Person (3) ↗'])
})

test('F12 shows and hides the panel; hiding keeps the conversation, context and draft; Esc hides without asking', async () => {
  const state = fresh()
  h = await start(state, 120, 36)
  await command(h, 'record person 1')
  await waitFor(h, () => h!.store.screen?.kind === 'record')
  await key('F12')
  expect(h.store.assistantOpen).toBe(true)
  expect(h.store.focus).toBe('assistant')
  await waitFor(h, (x) => x.includes('on: Person #1'))
  await type('draft question')
  await key('F12')
  expect(h.store.assistantOpen).toBe(false)
  expect(h.store.focus).toBe('content')
  // back on Home the panel keeps the record's context and the draft
  await key('ESCAPE')
  await key('F12')
  expect(h.store.assistantOpen).toBe(true)
  expect(h.store.assistant!.editor.value).toBe('draft question')
  expect(await waitFor(h, (x) => x.includes('on: Person #1'))).toBeTruthy()
  // Esc with text on the question line hides; nothing is asked; the draft stays
  await key('ESCAPE')
  expect(h.store.assistantOpen).toBe(false)
  expect(state.turns.length).toBe(0)
  expect(h.store.assistant!.editor.value).toBe('draft question')
  // Ctrl+G and :ask do the same
  await key('g', { ctrl: true })
  expect(h.store.assistantOpen).toBe(true)
  await key('g', { ctrl: true })
  expect(h.store.assistantOpen).toBe(false)
  await command(h, 'ask')
  expect(h.store.assistantOpen).toBe(true)
})

test('F-key bar: 11 and 12 from 120 columns, 12Ask lit with the extension, a click on it toggles', async () => {
  h = await start(fresh(), 120, 36)
  let keys = h.store.fkeys()
  expect(keys.map((k) => k.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  expect(keys.find((k) => k.n === 12)?.label).toBe('Ask')
  expect(keys.find((k) => k.n === 11)?.label).toBeNull()
  // the primary row (from 30 lines the Shift row is drawn under it)
  const bar = h.frame().split('\n').find((l) => l.includes(' 1Help'))!
  expect(bar).toContain('12Ask')
  expect(bar).toMatch(/11\s+12Ask/)
  expect([...bar].length).toBeLessThanOrEqual(120)
  const x = bar.indexOf('12Ask') + 2
  expect(fkeyAt(x, 120, keys.map((k) => k.n))).toBe(12)
  const y = h.frame().split('\n').findIndex((l) => l.includes('12Ask'))
  await press(h, () => h!.setup.mockMouse.click(x, y))
  expect(h.store.assistantOpen).toBe(true)
  await press(h, () => h!.setup.mockMouse.click(x, y))
  expect(h.store.assistantOpen).toBe(false)
  h.store.resize(100, 36)
  keys = h.store.fkeys()
  expect(keys.map((k) => k.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
})

test('F-key bar without the extension: 12Ask is dimmed (no label), the press says what is missing', async () => {
  h = await start({ ...fresh(), installed: false }, 120, 36)
  expect(h.store.fkeys().find((k) => k.n === 12)?.label).toBeNull()
  await key('F12')
  await waitFor(h, (f) => f.includes('needs the assistant extension'))
  expect(h.store.assistantOpen).toBe(false)
})

test('a markdown answer in the panel: a table and links as label ↗, Tab to a link, u shows its address', async () => {
  const state = { ...fresh(), stream: sse([
    { type: 'message.start', turnId: 1, conversationId: 7, userMessageId: 1, messageId: 2 },
    { type: 'text.delta', messageId: 2, text: 'Two people&#58;\n\n| Person | Last |\n| --- | --- |\n| [Blair](/app/person/2) | Odd |\n| [Casey](/app/person/3) | Even |\n' },
    { type: 'message.end', messageId: 2, status: 'COMPLETE' },
  ]) }
  h = await start(state, 100, 30)
  await command(h, 'ask who are they')
  const f = await waitFor(h, (x) => x.includes('Blair ↗'))
  expect(f).toContain('Two people:')
  expect(f).toMatch(/Person\s+Last/)
  expect(f).not.toContain('/app/person')
  await key('TAB')
  await key('u')
  expect(await waitFor(h, (x) => x.includes('/app/person/2') && x.includes('Link address'))).toBeTruthy()
})

for (const granted of [true, false]) {
  test('dashboard proposals review the live action before deciding, authorized=' + granted, async () => {
    const card = { id: 52, status: 'PENDING', toolName: 'save_dashboard', tableName: 'myDashboard', summary: 'Create a private dashboard draft' }
    const changes = [{ field: 'name', label: 'Dashboard', value: 'Weekly orders' },
      { field: 'widget0', label: 'Add widget', value: 'Source = report:dispatch:byStatus' },
      { field: 'widget1', label: 'Add widget', value: 'Source = api:exceptions' }]
    const state: AssistantFake = {
      ...fresh(),
      config: { ...ENABLED, features: { writes: false, pendingActions: true } },
      stream: sse([
        { type: 'message.start', turnId: 11, conversationId: 7, userMessageId: 1, messageId: 2 },
        { type: 'tool.result', messageId: 2, toolCallId: 'p', name: 'save_dashboard', outcome: 'OK',
          render: { ...card, type: 'pending_action', actionId: 52, actionKind: 'save_dashboard', toolName: 'create_record',
            tableLabel: 'My Dashboards', changes: [{ field: 'name', label: 'Dashboard', value: 'Old title' }] } },
        { type: 'message.end', messageId: 2, status: 'COMPLETE' },
      ]),
      actions: { 52: { ...card, changes: granted ? changes : [] } },
    }
    h = await start(state, 120, 36)
    await command(h, 'ask dashboard')
    const frame = await waitFor(h, text => text.includes(granted ? '[ Save draft ]' : 'Details unavailable'))
    expect(frame).not.toContain('Old title')
    expect(frame.includes('Weekly orders')).toBe(granted)
    expect(frame.includes('api:exceptions')).toBe(granted)
    expect(frame.includes('[ Save draft ]')).toBe(granted)
    expect(frame).toContain('[ Cancel ]')
    expect(state.confirmedActions).toBeUndefined()
    if (granted) {
      h.store.closeAssistant()
      h.store.openAssistant()
      await waitFor(h, text => text.includes('Weekly orders') && text.includes('[ Save draft ]'))
    }
    await key('TAB')
    await key('RETURN')
    await waitFor(h, text => text.includes(granted ? 'Created' : 'Cancelled'))
    expect(granted ? state.confirmedActions : state.rejectedActions).toEqual([52])
  })
}

test('pending_action confirmation card: renders proposed write, Tab + Enter confirms and cancels', async () => {
  const PROPOSAL_STREAM = sse([
    { type: 'message.start', turnId: 11, conversationId: 7, userMessageId: 1, messageId: 2 },
    {
      type: 'tool.result', messageId: 2, toolCallId: 'p1', name: 'create_record', outcome: 'OK', summary: 'Waiting for confirmation',
      render: {
        type: 'pending_action', actionId: 50, toolName: 'create_record', tableName: 'person', tableLabel: 'Person',
        summary: 'Create Person Acme',
        changes: [{ field: 'firstName', label: 'First Name', value: 'Acme' }, { field: 'lastName', label: 'Last Name', value: 'Corp' }],
      },
    },
    { type: 'text.delta', messageId: 2, text: 'I drafted the person. Please confirm in the panel.' },
    { type: 'message.end', messageId: 2, status: 'COMPLETE' },
  ])
  const state: AssistantFake = {
    ...fresh(),
    config: { ...ENABLED, features: { writes: true, pendingActions: true, writeMode: true } },
    stream: PROPOSAL_STREAM,
    actions: { 50: { id: 50, status: 'PENDING', toolName: 'create_record', tableName: 'person', summary: 'Create Person Acme' } },
  }
  h = await start(state, 120, 36)
  await command(h, 'ask create Acme')
  let f = await waitFor(h, (x) => x.includes('Proposed: Create Person Acme') && x.includes('[ Create ]') && x.includes('[ Cancel ]'))
  expect(f).toContain('Waiting for your confirmation')
  expect(f).toContain('First Name: Acme')
  expect(fits(f, 120)).toBe(true)
  // Tab to [ Create ], Enter confirms
  await key('TAB')
  await key('RETURN')
  f = await waitFor(h, (x) => x.includes('Created') && x.includes('Open Person'))
  expect(state.confirmedActions).toEqual([50])
  expect(f).toContain('Created Person #9')

  // Reject path on a second proposal
  state.actions![51] = { id: 51, status: 'PENDING', toolName: 'delete_record', tableName: 'person', summary: 'Delete Person #1' }
  state.stream = sse([
    { type: 'message.start', turnId: 12, conversationId: 7, userMessageId: 3, messageId: 4 },
    {
      type: 'tool.result', messageId: 4, toolCallId: 'p2', name: 'delete_record', outcome: 'OK', summary: 'Waiting',
      render: { type: 'pending_action', actionId: 51, toolName: 'delete_record', tableName: 'person', tableLabel: 'Person', recordId: '1', summary: 'Delete Person #1', changes: [] },
    },
    { type: 'text.delta', messageId: 4, text: 'Ready to delete.' },
    { type: 'message.end', messageId: 4, status: 'COMPLETE' },
  ])
  h.store.assistant!.clear()
  await command(h, 'ask delete 1')
  await waitFor(h, (x) => x.includes('[ Delete ]') && x.includes('[ Cancel ]'))
  // Tab 1 -> [ Delete ], Tab 2 -> [ Cancel ]
  await key('TAB')
  await key('TAB')
  await key('RETURN')
  f = await waitFor(h, (x) => x.includes('Cancelled, nothing changed'))
  expect(state.rejectedActions).toEqual([51])
})

test('write mode toggle (F4), conversations overlay (F3), and explain access overlay (F8)', async () => {
  const state: AssistantFake = {
    ...fresh(),
    config: { ...ENABLED, features: { writeMode: true, attachments: true } },
    conversationList: [
      { id: 7, title: 'Active chat', status: 'ACTIVE', pinned: true, lastMessageAt: null, unreadCount: 2, createDate: '2026-12-01', writeMode: true },
    ],
    archivedList: [
      { id: 9, title: 'Old archived', status: 'ARCHIVED', pinned: false, lastMessageAt: null, unreadCount: 0, createDate: '2026-11-01', writeMode: false },
    ],
    conversationDetail: {
      7: {
        conversation: { id: 7, title: 'Active chat', status: 'ACTIVE', pinned: true, lastMessageAt: null, unreadCount: 2, createDate: '2026-12-01', writeMode: true },
        messages: [
          { id: 100, role: 'USER', status: 'COMPLETE', turnId: null, createDate: '2026-12-01', parts: [{ type: 'text', text: 'Loaded question' }] },
          { id: 101, role: 'ASSISTANT', status: 'COMPLETE', turnId: 5, createDate: '2026-12-01', parts: [{ type: 'text', text: 'Loaded answer' }] },
        ],
      },
    },
  }
  h = await start(state, 120, 36)
  await key('F12')
  let f = await waitFor(h, (x) => x.includes('[Read-only]'))
  // F4 toggles Write mode before conversation exists
  await key('F4')
  f = await waitFor(h, (x) => x.includes('[Write]'))
  expect(f).toContain('[Write]')
  // F3 opens Conversations overlay, shows active list, Tab switches to archived, Tab back, Enter opens #7
  await key('F3')
  f = await waitFor(h, (x) => x.includes('Active chat') && x.includes('2 unread'))
  await key('TAB')
  f = await waitFor(h, (x) => x.includes('Old archived'))
  await key('TAB')
  await waitFor(h, (x) => x.includes('Active chat'))
  await key('RETURN')
  f = await waitFor(h, (x) => x.includes('Loaded question') && x.includes('Loaded answer'))
  // Opening unread conversation marks it read
  expect(state.patches?.some((p) => p.id === 7 && p.body.read === true)).toBe(true)
  // F4 on loaded conversation patches writeMode: false
  await key('F4')
  await waitFor(h, (x) => x.includes('[Read-only]'))
  expect(state.patches?.some((p) => p.id === 7 && p.body.writeMode === false)).toBe(true)
  // F8 opens Explain Access overlay
  await key('F8')
  f = await waitFor(h, (x) => x.includes('Assistant access') && x.includes('READ_WRITE') && x.includes('create_record'))
  expect(fits(f, 120)).toBe(true)
  await key('ESCAPE')
})

test('server-side cancel (Ctrl+X), starter prompt activation, feedback (+1), tools drawer, and attachments', async () => {
  let closeStream: (() => void) | undefined
  const state: AssistantFake = {
    ...fresh(),
    config: { ...ENABLED, features: { attachments: true } },
    stream: () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse([{ type: 'message.start', turnId: 88, conversationId: 7, userMessageId: 1, messageId: 2 }])))
        closeStream = () => {
          controller.enqueue(new TextEncoder().encode('event: message.end\nid: 2\ndata: {"seq":2,"type":"message.end","messageId":2,"status":"CANCELLED"}\n\n'))
          controller.close()
        }
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }
  h = await start(state, 120, 36)
  await key('F12')
  await waitFor(h, (x) => x.includes('▸ How many people are there?'))
  // Tab to starter prompt + Enter asks it
  await key('TAB')
  await key('RETURN')
  await waitFor(h, (x) => x.includes('You: How many people are there?'))
  // Ctrl+X calls server cancel
  await key('x', { ctrl: true })
  await waitFor(h, () => (state.cancelledTurns ?? []).includes(88))
  closeStream?.()
  await waitFor(h, (x) => x.includes('stopped'))

  // Attach a file and send a normal turn; verify pageContext.attachments, tools toggle, and +1 feedback
  const dir = mkdtempSync(join(tmpdir(), 'qqq-tui-attach-'))
  try {
    const tmpFile = join(dir, 'sample.csv')
    writeFileSync(tmpFile, 'a,b\n1,2\n', { flag: 'wx', mode: 0o600 })
    await h.store.assistant!.attachFilePath(tmpFile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  expect(h.store.assistant!.attachments.length).toBe(1)
  state.stream = TURN
  h.store.assistant!.ask('read this file')
  let f = await waitFor(h, (x) => x.includes('There are 3 people.') && x.includes('[ Tools (1) ▸ ]') && x.includes('[ +1 ]'))
  expect((state.turns[state.turns.length - 1]!.pageContext as J).attachments).toEqual([{ uploadRef: 'up-1', fileName: 'sample.csv' }])
  // Activate tools toggle and +1 feedback via targets
  const targets = h.store.assistant!.targets()
  const toolsIdx = targets.findIndex((t) => t.kind === 'tools-toggle')
  expect(toolsIdx).toBeGreaterThanOrEqual(0)
  h.store.assistant!.activateTarget(toolsIdx)
  f = await waitFor(h, (x) => x.includes('count_records · Done'))
  const upIdx = h.store.assistant!.targets().findIndex((t) => t.kind === 'feedback' && t.rating === 1)
  expect(upIdx).toBeGreaterThanOrEqual(0)
  h.store.assistant!.activateTarget(upIdx)
  await waitFor(h, (x) => x.includes('Helpful'))
  expect(state.feedbacks).toEqual([{ id: 2, body: { rating: 1 } }])
})

test('chatDocument renders set pending actions, history, widget, records table, presentation chart/actions and retry', () => {
  const doc = chatDocument([{
    question: 'show all',
    startedAt: 0,
    error: 'boom',
    answer: {
      conversationId: 1,
      messageId: 9,
      status: 'ERROR',
      text: 'Summary',
      notices: [],
      numbers: [],
      links: [],
      tools: [{ name: 'query_records', summary: 'Queried', outcome: 'OK' }],
      renders: [
        {
          type: 'pending_action', actionId: 7, toolName: 'update_record', actionKind: 'process_run', processName: 'person.bulkDelete',
          tableName: 'person', tableLabel: 'Person', summary: 'Bulk delete 6 people', changes: [], recordCount: 6,
          records: Array.from({ length: 6 }, (_, i) => ({ id: i + 1, label: `Person ${i + 1}`, href: `/app/person/${i + 1}` })),
        },
        {
          type: 'history', tableName: 'person', recordId: 2,
          entries: [{ timestamp: '2026-12-01', user: 'alice', message: 'Edited', details: [{ field: 'firstName', oldValue: 'A', newValue: 'B', truncated: false }] }],
        },
        {
          type: 'widget', widgetName: 'stats', label: 'Total', widgetType: 'statistics', data: { type: 'statistics', label: 'Total', value: 12 },
        },
      ],
      presentations: [{
        type: 'presentation', summary: 'Chart', markdown: '',
        blocks: [
          { kind: 'chart', chartType: 'bar', title: 'By status', points: [{ label: 'Open', value: 8, display: '8' }] },
          { kind: 'actions', items: [{ label: 'Show open', prompt: 'list open items' }] },
        ],
      }],
    },
  }], 60)
  const text = doc.lines.map((l) => l.text).join('\n')
  expect(text).toContain('6 Person records · showing 5')
  expect(text).toContain('[ See all 6 ]')
  expect(text).toContain('[ Delete 6 ]')
  expect(text).toContain('History · person #2')
  expect(text).toContain('firstName: A → B')
  expect(text).toContain('By status')
  expect(text).toContain('[ ▸ Show open ]')
  expect(text).toContain('[ Retry ]')
  expect(doc.lines.every((l) => [...l.text].length <= 60)).toBe(true)
  expect(contextLabel({ tableName: 'person', selectedIds: ['1', '2'] }, 'Person')).toBe('Person (2 selected)')

  // While a turn is still streaming (or action is PREPARING), buttons are held back until the turn finishes
  const preparing = chatDocument([{
    question: 'draft',
    startedAt: 0,
    answer: {
      conversationId: 1,
      status: 'RUNNING',
      text: '',
      notices: [],
      numbers: [],
      links: [],
      tools: [],
      renders: [{ type: 'pending_action', actionId: 9, toolName: 'create_record', tableName: 'person', tableLabel: 'Person', summary: 'Create Person', changes: [] }],
    },
  }], 60)
  const prepText = preparing.lines.map((l) => l.text).join('\n')
  expect(prepText).toContain('Preparing proposal…')
  expect(prepText).not.toContain('[ Create ]')
})

test('selectedIds from TableScreen travel in pageContext and ui.navigate opens target beside the panel', async () => {
  const state: AssistantFake = {
    ...fresh(),
    stream: sse([
      { type: 'message.start', turnId: 15, conversationId: 7, userMessageId: 1, messageId: 2 },
      { type: 'ui.navigate', messageId: 2, href: '/app/person/2' },
      { type: 'text.delta', messageId: 2, text: 'Opened Blair.' },
      { type: 'message.end', messageId: 2, status: 'COMPLETE' },
    ]),
  }
  h = await start(state, 120, 36)
  await command(h, 'open person')
  await waitFor(h, () => h!.store.screen?.kind === 'table')
  const table = h.store.screen as unknown as { selection: Set<string> }
  table.selection.add('1')
  table.selection.add('2')
  await key('F12')
  let f = await waitFor(h, (x) => x.includes('on: Person (2 selected)'))
  expect(f).toContain('on: Person (2 selected)')
  await type('open blair')
  await key('RETURN')
  await waitFor(h, () => (h!.store.screen as unknown as { kind?: string; primaryKey?: string })?.kind === 'record' && (h!.store.screen as unknown as { primaryKey?: string })?.primaryKey === '2')
  expect((state.turns[0]!.pageContext as J).selectedIds).toEqual(['1', '2'])
  // panel stays open in side mode after ui.navigate
  expect(h.store.assistantOpen).toBe(true)
})
