/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import type { CallInput, CallResult } from '../api/call.js'
import {
  Assistant,
  AssistantUnavailableError,
  SseParser,
  answerFromMessage,
  applyAssistantEvent,
  assistantAttachmentPolicy,
  assistantContextFor,
  checkAssistantAttachment,
  describeAssistantConfig,
  emptyAnswer,
  formatAttachmentBytes,
  parseAppHref,
  type AssistantEvent,
} from '../extensions/assistant.js'
import { ExtensionNotInstalledError, ExtensionRegistry } from '../extensions/registry.js'

const withAssistant = ExtensionRegistry.fromVersion({ extensions: [{ name: 'assistant', version: '1.7.0' }] })
const without = ExtensionRegistry.fromVersion({ extensions: [{ name: 'esb', version: '1.1.0' }] })
const result = (data: unknown): CallResult => ({ status: 200, headers: new Headers(), data, contentType: 'application/json' })

/** SSE frames as the qbit writes them: event name, id, one JSON data line. */
function frames(events: AssistantEvent[]): string {
  return events.map((e, i) => `event: ${e.type}\nid: ${i + 1}\ndata: ${JSON.stringify({ seq: i + 1, ...e })}\n\n`).join('')
}

const TURN: AssistantEvent[] = [
  { type: 'message.start', turnId: 7, conversationId: 3, userMessageId: 10, messageId: 11 },
  { type: 'turn.phase', phase: 'tool', toolName: 'count_records' },
  { type: 'tool.start', messageId: 11, toolCallId: 't1', name: 'count_records', summary: 'Counting Customer' },
  { type: 'tool.result', messageId: 11, toolCallId: 't1', name: 'count_records', outcome: 'OK', summary: 'Counted 42 Customer records',
    render: { type: 'count', tableName: 'customer', tableLabel: 'Customer', count: 42, openHref: '/app/customer' } },
  { type: 'text.delta', messageId: 11, text: 'There are ' },
  { type: 'text.delta', messageId: 11, text: '**42** customers.' },
  { type: 'tool.result', messageId: 11, toolCallId: 't2', name: 'get_record', outcome: 'OK', summary: 'Read one',
    recordRefs: [{ tableName: 'customer', tableLabel: 'Customer', id: 5, label: 'Acme', href: '/app/customer/5' }] },
  { type: 'usage', turnId: 7, inputTokens: 900, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, costMicros: 0 },
  { type: 'message.end', messageId: 11, status: 'COMPLETE' },
]

/** A fake server: records calls and the turn request, streams the frames in small chunks. */
function fake(config: unknown, stream: string, status = 200) {
  const calls: { id: string; input: CallInput }[] = []
  const requests: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init })
    if (status !== 200) return new Response(JSON.stringify({ error: 'nope', code: 'NOT_CONFIGURED', message: 'No model provider is configured.' }), { status, headers: { 'Content-Type': 'application/json' } })
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < stream.length; i += 17) controller.enqueue(encoder.encode(stream.slice(i, i + 17)))
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as typeof fetch
  const assistant = (registry = withAssistant) => new Assistant(registry, {
    baseUrl: 'http://server',
    fetch: fetchImpl,
    call: async (id, input) => {
      calls.push({ id, input })
      if (id === 'getAssistantConfig') return result(config)
      if (id === 'postAssistantConversations') return result({ id: 3, title: null, status: 'ACTIVE' })
      throw new Error(`unexpected ${id}`)
    },
  })
  return { calls, requests, assistant }
}

test('SSE frames split across chunks and CRLF; pings and comments dropped', () => {
  const parser = new SseParser()
  const out = [
    ...parser.push(': hello\r\nevent: ping\r\ndata: {}\r\n\r\nevent: text.del'),
    ...parser.push('ta\ndata: {"seq":1,"text":"Hi"}\n\n'),
    ...parser.push('data: {"type":"message.end","status":"COMPLETE"}'),
    ...parser.flush(),
  ]
  assert.deepEqual(out.map((e) => e.type), ['text.delta', 'message.end'])
  assert.equal(out[0]!.text, 'Hi')
})

test('model text resumes after a tool as a new paragraph in streamed and saved answers', () => {
  const live = emptyAnswer(42)
  applyAssistantEvent(live, { type: 'text.delta', text: 'Looking up pallets.' })
  applyAssistantEvent(live, { type: 'tool.start', toolCallId: 'read', name: 'query_records' })
  applyAssistantEvent(live, { type: 'tool.result', toolCallId: 'read', outcome: 'OK' })
  assert.equal(live.text, 'Looking up pallets.')
  applyAssistantEvent(live, { type: 'text.delta', text: '' })
  applyAssistantEvent(live, { type: 'turn.phase', phase: 'writing' })
  applyAssistantEvent(live, { type: 'text.delta', text: '**To' })
  applyAssistantEvent(live, { type: 'text.delta', text: 'tal**' })
  applyAssistantEvent(live, { type: 'tool.result', name: 'present_results', outcome: 'OK' })
  applyAssistantEvent(live, { type: 'text.delta', text: ' 208 units.' })
  const saved = answerFromMessage(42, {
    id: 8, role: 'ASSISTANT', status: 'COMPLETE', turnId: 3, createDate: '2026-12-18T00:00:00Z',
    parts: [
      { type: 'text', text: 'Looking up pallets.' },
      { type: 'tool', name: 'query_records', outcome: 'OK' },
      { type: 'record_refs', refs: [] },
      { type: 'text', text: '**Total**' },
      { type: 'tool', name: 'present_results', outcome: 'OK' },
      { type: 'text', text: ' 208 units.' },
    ],
  })
  assert.equal(live.text, 'Looking up pallets.\n\n**Total** 208 units.')
  assert.equal(saved.text, live.text)
})

test('ask creates a conversation with the page context, streams the turn, folds the answer', async () => {
  const { calls, requests, assistant } = fake({ enabled: true, model: 'llama3.3' }, frames(TURN))
  const seen: string[] = []
  const answer = await assistant().ask('how many customers are there', {
    context: assistantContextFor({ tableName: 'customer', recordId: 5 }),
    onEvent: (event) => seen.push(event.type),
  })
  assert.deepEqual(calls.map((c) => c.id), ['getAssistantConfig', 'postAssistantConversations'])
  assert.deepEqual(calls[1]!.input.json, { context: { route: '/app/customer/5', tableName: 'customer', recordId: 5 } })
  assert.equal(requests[0]!.url, 'http://server/qqq/v1/assistant/conversations/3/turns')
  assert.equal((requests[0]!.init!.headers as Record<string, string>).Accept, 'text/event-stream')
  assert.deepEqual(JSON.parse(String(requests[0]!.init!.body)), { text: 'how many customers are there', pageContext: { route: '/app/customer/5', tableName: 'customer', recordId: 5 }, concurrency: 'supersede' })
  assert.ok(seen.includes('text.delta') && !seen.includes('ping'))
  assert.equal(answer.text, 'There are **42** customers.')
  assert.equal(answer.status, 'COMPLETE')
  assert.equal(answer.turnId, 7)
  assert.deepEqual(answer.numbers, [{ label: 'Customer', value: '42', href: '/app/customer' }])
  assert.deepEqual(answer.links.map((l) => [l.kind, l.tableName, l.recordId ?? null, l.href]), [
    ['table', 'customer', null, '/app/customer'],
    ['record', 'customer', '5', '/app/customer/5'],
  ])
  assert.deepEqual(answer.tools.map((t) => [t.name, t.outcome]), [['count_records', 'OK'], ['get_record', 'OK']])
  assert.equal(answer.usage?.inputTokens, 900)
})

test('ask continues a conversation without probing again', async () => {
  const { calls, requests, assistant } = fake({ enabled: true }, frames([{ type: 'text.delta', text: 'ok' }, { type: 'message.end', status: 'COMPLETE' }]))
  const answer = await assistant().ask('and orders?', { conversationId: 9 })
  assert.equal(calls.length, 0)
  assert.match(requests[0]!.url, /conversations\/9\/turns$/)
  assert.equal(answer.text, 'ok')
})

test('unavailable: reason and the server message, or the client wording before 1.7.0', async () => {
  const off = fake({ enabled: false, reason: 'NOT_CONFIGURED', message: 'No model provider is configured on this server. An administrator adds one.' }, '')
  await assert.rejects(off.assistant().ask('hi'), (error: unknown) => {
    assert.ok(error instanceof AssistantUnavailableError && error instanceof UiApiError)
    assert.equal(error.code, 'NOT_CONFIGURED')
    assert.equal(error.status, 503)
    assert.match(error.message, /No model provider/)
    return true
  })
  const view = await fake({ enabled: false, reason: 'NO_PERMISSION' }, '').assistant().config()
  assert.equal(view.message, 'You do not have access to the assistant.')
  assert.equal(describeAssistantConfig(view), 'off (NO_PERMISSION): You do not have access to the assistant.')
  assert.equal(describeAssistantConfig(await fake({ enabled: true, model: 'm' }, '').assistant().config()), 'enabled, model m')
})

test('without the extension: config says so with no request; ask throws ExtensionNotInstalledError', async () => {
  const { calls, assistant } = fake({}, '')
  const view = await assistant(without).config()
  assert.deepEqual(view, { installed: false, enabled: false, starterPrompts: [] })
  assert.equal(describeAssistantConfig(view), 'not installed on this server')
  await assert.rejects(assistant(without).ask('hi'), ExtensionNotInstalledError)
  assert.equal(calls.length, 0)
})

test('a refused turn surfaces as UiApiError with the server code', async () => {
  const { assistant } = fake({ enabled: true }, '', 503)
  await assert.rejects(assistant().ask('hi', { conversationId: 1 }), (error: unknown) => error instanceof UiApiError && error.code === 'NOT_CONFIGURED')
})

test('stream errors and presentation blocks', () => {
  const answer = emptyAnswer(1)
  applyAssistantEvent(answer, { type: 'presentation', part: { type: 'presentation', summary: 's', markdown: '42 customers', blocks: [
    { kind: 'metrics', items: [{ label: 'Customers', value: 42, display: '42', href: '/app/customer' }] },
    { kind: 'recordLinks', items: [{ label: 'Acme', tableName: 'customer', recordId: 5, href: '/app/customer/5' }] },
    { kind: 'filterLinks', items: [{ label: 'Active', tableName: 'customer', href: '/app/customer?filter=%7B%22criteria%22%3A%5B%5D%7D' }] },
    { kind: 'mystery', items: [] },
  ] } })
  applyAssistantEvent(answer, { type: 'error', code: 'TIMEOUT', message: 'Took too long.' })
  assert.equal(answer.text, '42 customers')
  assert.deepEqual(answer.numbers, [{ label: 'Customers', value: '42', href: '/app/customer' }])
  assert.equal(answer.links.length, 3)
  assert.equal(answer.status, 'ERROR')
  assert.deepEqual(answer.error, { code: 'TIMEOUT', message: 'Took too long.' })
})

test('app hrefs: record, table, filter, nested apps', () => {
  assert.deepEqual(parseAppHref('/app/customer/5'), { path: '/app/customer/5', tableName: 'customer', recordId: '5' })
  assert.deepEqual(parseAppHref('/app/customer'), { path: '/app/customer', tableName: 'customer' })
  assert.deepEqual(parseAppHref('/app/customer?filter=' + encodeURIComponent('{"criteria":[{"fieldName":"id","operator":"EQUALS","values":[1]}]}'))?.filter,
    { criteria: [{ fieldName: 'id', operator: 'EQUALS', values: [1] }] })
  const b64 = Buffer.from('{"booleanOperator":"AND","criteria":[{"fieldName":"name","operator":"EQUALS","values":["Zoë"]}]}', 'utf8').toString('base64')
  assert.deepEqual(parseAppHref(`/app/customer?filter=${encodeURIComponent(b64)}`)?.filter, { booleanOperator: 'AND', criteria: [{ fieldName: 'name', operator: 'EQUALS', values: ['Zoë'] }] })
  assert.deepEqual(parseAppHref('/app/sales/customer/7', new Set(['customer'])), { path: '/app/sales/customer/7', tableName: 'customer', recordId: '7' })
  assert.equal(parseAppHref('/app/customer/create')?.recordId, undefined)
  assert.equal(parseAppHref('https://evil.example/x'), undefined)
  assert.equal(parseAppHref('/other'), undefined)
})

test('page context for a filtered grid keeps criteria only when there are some', () => {
  assert.deepEqual(assistantContextFor({ tableName: 'order', filter: { criteria: [] } }), { route: '/app/order', tableName: 'order' })
  assert.deepEqual(assistantContextFor({ tableName: 'order', filter: { criteria: [{ fieldName: 'status', operator: 'EQUALS', values: ['open'] }] } }),
    { route: '/app/order', tableName: 'order', filter: { criteria: [{ fieldName: 'status', operator: 'EQUALS', values: ['open'] }], booleanOperator: 'AND' } })
  assert.deepEqual(assistantContextFor({ tableName: 'order', selectedIds: ['1', '2'], attachments: [{ uploadRef: 'u1', fileName: 'a.csv', sizeBytes: 12 }] }),
    { route: '/app/order', tableName: 'order', selectedIds: ['1', '2'], attachments: [{ uploadRef: 'u1', fileName: 'a.csv' }] })
  assert.deepEqual(assistantContextFor({ attachments: [{ uploadRef: 'u1', fileName: 'a.pdf' }] }),
    { attachments: [{ uploadRef: 'u1', fileName: 'a.pdf' }] })
  assert.equal(assistantContextFor({}), undefined)
})

test('pending_action, history, widget, records, record renders and presentation actions/charts/tables', () => {
  const answer = emptyAnswer(5)
  applyAssistantEvent(answer, { type: 'turn.phase', seq: 1, phase: 'tool', label: 'Proposing create' })
  applyAssistantEvent(answer, {
    type: 'tool.result', seq: 2, toolCallId: 'c1', name: 'create_record', outcome: 'OK', summary: 'Waiting',
    render: {
      type: 'pending_action', actionId: 91, toolName: 'create_record', tableName: 'company', tableLabel: 'Company',
      summary: 'Create Company Acme Co.', changes: [{ field: 'name', label: 'Name', value: 'Acme Co.' }],
    },
  })
  applyAssistantEvent(answer, {
    type: 'tool.result', seq: 3, toolCallId: 'c2', name: 'record_history', outcome: 'OK', summary: 'History',
    render: {
      type: 'history', tableName: 'company', recordId: 4,
      entries: [{ timestamp: '2026-12-01T10:00:00Z', user: 'alice', message: 'Updated', details: [{ field: 'name', oldValue: 'Old', newValue: 'New', truncated: false }] }],
    },
  })
  applyAssistantEvent(answer, {
    type: 'tool.result', seq: 4, toolCallId: 'c3', name: 'widget_data', outcome: 'OK', summary: 'Widget',
    render: { type: 'widget', widgetName: 'rev', label: 'Revenue', widgetType: 'statistics', data: { type: 'statistics', value: 42 } },
  })
  applyAssistantEvent(answer, {
    type: 'presentation', seq: 5, part: {
      type: 'presentation', summary: 'Summary', markdown: 'Done',
      blocks: [
        { kind: 'table', title: 'Top', columns: [{ key: 'name', label: 'Name' }, { key: 'n', label: 'Count', align: 'right' }], rows: [{ cells: { name: 'Acme', n: 3 }, href: '/app/company/1' }] },
        { kind: 'chart', chartType: 'bar', title: 'By status', points: [{ label: 'Open', value: 5, display: '5', href: '/app/order' }] },
        { kind: 'actions', items: [{ label: 'Drill down', prompt: 'show open orders' }, { label: 'Open all', href: '/app/order' }] },
      ],
    },
  })
  applyAssistantEvent(answer, { type: 'ui.navigate', seq: 6, href: '/app/company/1' })
  // duplicate seq is ignored
  applyAssistantEvent(answer, { type: 'text.delta', seq: 5, text: 'DUPLICATE' })
  assert.equal(answer.phase, 'tool')
  assert.equal(answer.phaseLabel, 'Proposing create')
  assert.equal(answer.pendingActions?.length, 1)
  assert.equal(answer.pendingActions?.[0]?.actionId, 91)
  assert.equal(answer.renders?.length, 3)
  assert.equal(answer.presentations?.length, 1)
  assert.deepEqual(answer.promptActions, [{ label: 'Drill down', prompt: 'show open orders' }])
  assert.deepEqual(answer.navigations, ['/app/company/1'])
  assert.equal(answer.text, 'Done')
})

test('persisted Studio batches and scripts keep their review action without embedding protected details', () => {
  for (const toolName of ['studio_script', 'studio_create_records']) {
    for (const kind of [{ toolName }, { toolName: 'update_record', actionKind: toolName }]) {
      const answer = answerFromMessage(9, {
        id: 42, role: 'ASSISTANT', status: 'COMPLETE', turnId: 7, createDate: '2026-12-10T00:00:00Z',
        parts: [{ type: 'tool', toolCallId: 't1', name: toolName, outcome: 'OK', render: {
          type: 'pending_action', actionId: 15, ...kind, summary: 'Proposal',
          changes: [{ field: 'Review', label: 'Review', value: 'private data' }],
        } }],
      })
      assert.equal(answer.pendingActions?.[0]?.actionKind, toolName)
      assert.deepEqual(answer.pendingActions?.[0]?.changes, [])
      assert.doesNotMatch(JSON.stringify(answer.renders), /private data/)
    }
  }
})

test('answerFromMessage reconstructs persisted parts including pending_action and presentation', () => {
  const answer = answerFromMessage(9, {
    id: 42, role: 'ASSISTANT', status: 'COMPLETE', turnId: 7, createDate: '2026-12-10T00:00:00Z',
    parts: [
      { type: 'text', text: 'Proposed a company.' },
      { type: 'tool', toolCallId: 't1', name: 'create_record', summary: 'Create', outcome: 'OK', render: { type: 'pending_action', actionId: 15, toolName: 'create_record', tableName: 'company', tableLabel: 'Company', summary: 'Create Company', changes: [] } },
      { type: 'notice', level: 'warning', text: 'Heads up' },
    ],
  })
  assert.equal(answer.messageId, 42)
  assert.equal(answer.turnId, 7)
  assert.equal(answer.text, 'Proposed a company.')
  assert.equal(answer.pendingActions?.[0]?.actionId, 15)
  assert.deepEqual(answer.notices, [{ level: 'warning', text: 'Heads up' }])
})

test('stream resumes after mid-stream disconnect and deduplicates replayed events', async () => {
  let reqCount = 0
  const fetchImpl = (async (url: string | URL | Request) => {
    reqCount++
    const href = String(url)
    if (reqCount === 1) {
      // first stream cuts off before message.end
      return new Response(frames([
        { type: 'message.start', turnId: 77, conversationId: 3, userMessageId: 1, messageId: 2 },
        { type: 'text.delta', text: 'Part 1 ' },
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    assert.match(href, /\/turns\/77\/events\?after=2$/)
    // server replays seq 2 and sends seq 3 + 4
    return new Response(
      'event: text.delta\nid: 2\ndata: {"seq":2,"text":"Part 1 "}\n\n'
      + 'event: text.delta\nid: 3\ndata: {"seq":3,"text":"Part 2"}\n\n'
      + 'event: message.end\nid: 4\ndata: {"seq":4,"status":"COMPLETE"}\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const assistant = new Assistant(withAssistant, {
    baseUrl: 'http://server',
    fetch: fetchImpl,
    call: async () => result({}),
  })
  const answer = await assistant.ask('hello', { conversationId: 3, resumeDelayMs: 5 })
  assert.equal(reqCount, 2)
  assert.equal(answer.text, 'Part 1 Part 2')
  assert.equal(answer.status, 'COMPLETE')
})

test('conversations, actions, cancel, active turns, feedback, access, upload, attachment policy', async () => {
  const seen: Array<{ id: string; input: CallInput }> = []
  const assistant = new Assistant(withAssistant, {
    baseUrl: 'http://server',
    fetch: (async () => new Response('', { status: 200 })) as typeof fetch,
    call: async (id, input) => {
      seen.push({ id, input })
      if (id === 'getAssistantConversations') return result([{ id: 1, title: 'Chat', status: 'ACTIVE', pinned: true, lastMessageAt: null, unreadCount: 2, createDate: '2026-12-01', writeMode: true }])
      if (id === 'getAssistantConversationsById') return result({ conversation: { id: 1, title: 'Chat', status: 'ACTIVE', pinned: true, lastMessageAt: null, unreadCount: 0, createDate: '2026-12-01', writeMode: true }, messages: [] })
      if (id === 'patchAssistantConversationsById') return result({ id: 1, title: 'Renamed', status: 'ACTIVE', pinned: true, lastMessageAt: null, unreadCount: 0, createDate: '2026-12-01', writeMode: false })
      if (id === 'deleteAssistantConversationsById') return result(undefined)
      if (id === 'getAssistantActionsById') return result({ id: 9, status: 'PENDING', toolName: 'create_record', tableName: 'company', summary: 'Create' })
      if (id === 'postAssistantActionsByIdConfirm') return result({ id: 9, status: 'EXECUTED', toolName: 'create_record', tableName: 'company', summary: 'Create', resultSummary: 'Created #1', href: '/app/company/1' })
      if (id === 'postAssistantActionsByIdReject') return result({ id: 9, status: 'REJECTED', toolName: 'create_record', tableName: 'company', summary: 'Create', resultSummary: 'Cancelled' })
      if (id === 'postAssistantTurnsByTurnIdCancel') throw new UiApiError(409, { message: 'already done' })
      if (id === 'getAssistantTurnsActive') throw new UiApiError(404, { message: 'not found' })
      if (id === 'postAssistantMessagesByIdFeedback') return result(undefined)
      if (id === 'getAssistantAccess') return result({ tables: [{ table: 'company', label: 'Company', dataAccess: 'READ_WRITE', dataAccessSource: 'policy', ui: { visible: true, read: true, insert: true, edit: true, delete: false }, operations: [{ tool: 'create_record', operation: 'insertRecord', allowed: true, reason: 'ok' }] }] })
      if (id === 'upload') return result({ ref: 'up-1', fileName: 'data.csv', sizeBytes: 5, contentType: 'text/csv' })
      throw new Error(`unexpected ${id}`)
    },
  })
  assert.equal((await assistant.listConversations('ACTIVE'))[0]?.writeMode, true)
  assert.equal((await assistant.getConversation(1)).conversation.id, 1)
  assert.equal((await assistant.updateConversation(1, { title: 'Renamed', writeMode: false })).title, 'Renamed')
  await assistant.deleteConversation(1)
  assert.equal((await assistant.getAction(9)).status, 'PENDING')
  assert.equal((await assistant.confirmAction(9)).href, '/app/company/1')
  assert.equal((await assistant.rejectAction(9)).status, 'REJECTED')
  assert.deepEqual(await assistant.cancelTurn(55), { status: 'FINISHED' })
  assert.deepEqual(await assistant.listActiveTurns(), [])
  await assistant.sendFeedback(10, { rating: -1, comment: 'Wrong count' })
  assert.equal((await assistant.explainAccess({ table: 'company' })).tables[0]?.dataAccess, 'READ_WRITE')
  assert.equal((await assistant.uploadAttachment({ name: 'data.csv', bytes: new TextEncoder().encode('a,b\n1') })).ref, 'up-1')

  const policy = assistantAttachmentPolicy({ installed: true, enabled: true, starterPrompts: [], features: { attachments: true }, limits: { maxAttachmentBytes: 1024 } })
  assert.equal(policy.enabled, true)
  assert.equal(checkAssistantAttachment({ name: 'a.txt', size: 0 }, policy, 0), 'a.txt is empty.')
  assert.match(checkAssistantAttachment({ name: 'big.pdf', size: 2048 }, policy, 0) ?? '', /up to 1 KB/)
  assert.equal(checkAssistantAttachment({ name: 'ok.txt', size: 100 }, policy, 0), null)
  assert.equal(formatAttachmentBytes(1536), '1.5 KB')
})
