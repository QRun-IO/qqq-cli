/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StudioRequest } from '@qrun-io/qqq-core'
import { runCli, sandbox } from './harness.js'
import { startStub, StubResponse, type J } from './stub.js'

test('Assistant review reads a single fresh proposal and never confirms or prints terminal controls', async () => {
  const box = sandbox()
  let visible = true
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.9.0', extensions: [{ name: 'assistant', version: '1.8.0' }] })],
    [/^GET \/assistant\/actions\/42$/, () => ({ id: 42, toolName: 'studio_script', status: 'PENDING', summary: 'Save revision',
      changes: visible ? [{ field: 'Review', label: 'Review', value: 'main.ts\n  return quantity * 12\u001b[2J' }] : [] })],
  ])
  try {
    const read = (format: string, id = '42') => runCli(['--server', stub.url, '-O', format, 'assistant', 'review', id], { ...box.env, QQQ_TOKEN: 'test' })
    const result = await read('table')
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /main.ts\n  return quantity \* 12/)
    assert.ok(!result.stdout.includes('\u001b'))
    assert.match(JSON.parse((await read('json')).stdout).changes[0].value, /quantity/)
    visible = false
    const denied = await read('text')
    assert.match(denied.stdout, /Details unavailable/)
    assert.doesNotMatch(denied.stdout, /quantity/)
    assert.notEqual((await read('table', '0')).code, 0)
    assert.equal(stub.requests.filter(r => r.path === '/assistant/actions/42').length, 3)
    assert.ok(stub.requests.every(r => r.method === 'GET'))
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Assistant write mode is explicit and shows the Studio review without sending confirmation', async () => {
  const box = sandbox()
  const summary = 'Review c90704e2 · Save draft of Receiving checks · revision 3 · private · replaces pending changes'
  const events = [
    { type: 'message.start', turnId: 4, conversationId: 12, userMessageId: 1, messageId: 2 },
    { type: 'tool.result', messageId: 2, toolCallId: 't1', name: 'studio_publish', outcome: 'OK', summary: 'Proposed',
      render: { type: 'pending_action', actionId: 42, toolName: 'update_record', actionKind: 'studio_publish', tableName: '', tableLabel: 'Studio',
        summary: summary + '\u001b[2J\u202e', changes: [{ field: 'Grant', label: 'Grant', value: 'GROUP inspectors READ' }] } },
    { type: 'message.end', messageId: 2, status: 'COMPLETE' },
  ]
  const sse = events.map((e, i) => 'event: ' + e.type + '\nid: ' + (i+1) + '\ndata: ' + JSON.stringify({seq:i+1,...e}) + '\n\n').join('')
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.9.0', extensions: [{ name: 'assistant', version: '1.7.0' }] })],
    [/^GET \/assistant\/config$/, () => ({ enabled: true, features: { writeMode: true } })],
    [/^POST \/assistant\/conversations$/, () => ({ id: 12, status: 'ACTIVE' })],
    [/^PATCH \/assistant\/conversations\/12$/, () => ({ id: 12, status: 'ACTIVE', writeMode: true })],
    [/^POST \/assistant\/conversations\/12\/turns$/, () => new StubResponse(200, sse, { 'content-type': 'text/event-stream' })],
  ])
  try {
    const result = await runCli(['--server',stub.url,'-O','table','assistant','ask','--write','Publish warehouse'], { ...box.env, QQQ_TOKEN: 'test' })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /GROUP inspectors READ/)
    assert.match(result.stdout, /qqq assistant review 42/)
    assert.ok(result.stdout.includes(summary))
    assert.doesNotMatch(result.stdout, /[\u001b\u202e]/)
    assert.equal(result.stdout.split('Review c90704e2').length, 2)
    assert.match(result.stdout, /qqq assistant confirm 42/)
    assert.deepEqual(stub.requests.find(r => r.path === '/assistant/conversations/12')?.json, { writeMode: true })
    assert.ok(!stub.requests.some(r => r.path.endsWith('/confirm')))
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Assistant on RC.37 offers confirmed proposals without a conversation switch and refuses unverifiable read-only mode', async () => {
  const box = sandbox()
  const events = [
    { type: 'message.start', turnId: 4, conversationId: 12, userMessageId: 1, messageId: 2 },
    { type: 'tool.result', toolCallId: 'p', name: 'studio_save_draft', outcome: 'OK',
      render: { type: 'pending_action', actionId: 42, actionKind: 'studio_save_draft', summary: 'Save draft of Warehouse', changes: [] } },
    { type: 'message.end', messageId: 2, status: 'COMPLETE' },
  ]
  const stream = events.map((event, i) => 'event: ' + event.type + '\nid: ' + (i+1) + '\ndata: ' + JSON.stringify({seq:i+1,...event}) + '\n\n').join('')
  let autoConfirm = false
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.9.0', extensions: [{ name: 'assistant', version: '1.8.0' }] })],
    [/^GET \/assistant\/config$/, () => ({ enabled: true, features: { pendingActions: true, writes: false, autoConfirm } })],
    [/^POST \/assistant\/conversations$/, () => ({ id: 12, status: 'ACTIVE' })],
    [/^POST \/assistant\/conversations\/12\/turns$/, () => new StubResponse(200, stream, { 'content-type': 'text/event-stream' })],
  ])
  try {
    const ask = (flag: string) => runCli(['--server', stub.url, '-O', 'table', 'assistant', 'ask', flag, 'Propose a warehouse'], { ...box.env, QQQ_TOKEN: 'test' })
    const answer = await ask('--write')
    assert.equal(answer.code, 0, answer.stderr)
    assert.match(answer.stdout, /qqq assistant confirm 42/)
    assert.notEqual((await ask('--read-only')).code, 0)
    autoConfirm = true
    assert.notEqual((await ask('--write')).code, 0)
    assert.equal(stub.requests.filter(r => r.path.endsWith('/turns')).length, 1)
    assert.ok(!stub.requests.some(r => r.path.endsWith('/confirm') || r.path === '/assistant/conversations/12'))
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Studio lists direct permission removal choices without making changes', async () => {
  const box = sandbox()
  const options = [{ id: 'dock/3/0/EDIT', label: 'Remove edit · ROLE dispatch · Orders' }]
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })],
    [/^POST \/possibleValues\/studioRevocation$/, () => options.length ? { options } : {}],
  ])
  try {
    const response = await runCli(['--server', stub.url, '-O', 'json', 'studio', 'permissions', ' dispatch '],
      { ...box.env, QQQ_TOKEN: 'test' })
    assert.equal(response.code, 0, response.stderr)
    assert.deepEqual(JSON.parse(response.stdout), { options })
    assert.deepEqual(stub.requests.filter(r => r.path !== '/version').map(r => r.json), [{ searchTerm: 'dispatch' }])
    // QQQ can omit empty option arrays, including for a publisher with no design grant.
    options.length = 0
    const empty = await runCli(['--server', stub.url, '-O', 'json', 'studio', 'permissions'],
      { ...box.env, QQQ_TOKEN: 'test' })
    assert.equal(empty.code, 0, empty.stderr)
    assert.deepEqual(JSON.parse(empty.stdout), { options: [] })
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Studio searches eligible recipients without writing or guessing which match is intended', async () => {
  const box = sandbox()
  const options = [{ id: 'ROLE/red', label: 'Receiving · ROLE · red' }, { id: 'GROUP/red', label: 'Receiving · GROUP · red' }]
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })],
    [/^POST \/possibleValues\/studioRecipient$/, () => ({ options })],
  ])
  try {
    const find = (query: string) => runCli(['--server', stub.url, '-O', 'json', 'studio', 'recipients', query], { ...box.env, QQQ_TOKEN: 'test' })
    assert.notEqual((await find(' ')).code, 0)
    const response = await find('  Receiving ')
    assert.equal(response.code, 0, response.stderr)
    assert.deepEqual(JSON.parse(response.stdout), { options })
    assert.deepEqual(stub.requests.filter(r => r.path !== '/version').map(r => r.json), [{ searchTerm: 'Receiving' }])
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Studio displays links and requires the exact reviewed digest and retry id to publish', async () => {
  const box = sandbox()
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'studio', version: '1.0.0' }] })],
    [/^POST \/qbit\/studio\/workspace$/, r => (r.json as J).action === 'get'
      ? { diagram: { relations: [{ child: 'lines', field: 'parentid', parent: 'orders', cardinality: 'one-to-many' }] } }
      : { release: { app: 'shop', revision: 3 } }],
  ])
  try {
    const run = (...args: string[]) => runCli(['--server', stub.url, 'studio', ...args], { ...box.env, QQQ_TOKEN: 'test' })
    const erd = await run('erd', 'shop', '-O', 'table')
    assert.equal(erd.code, 0, erd.stderr)
    assert.match(erd.stdout, /orders.*one-to-many.*lines\.parentid/)
    assert.notEqual((await run('publish', 'shop')).code, 0)
    assert.notEqual((await run('plan', 'shop', '2.5')).code, 0)
    const digest = 'b'.repeat(64), request = '093e68ab-b98e-4b3f-914b-285d9dd59f61'
    const result = await run('publish', 'shop', digest, request, '--json')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).release.revision, 3)
    assert.deepEqual(stub.requests.filter(r => r.json).map(r => r.json), [
      { action: 'get', app: 'shop' },
      { action: 'publish', app: 'shop', digest, request },
    ])
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Studio terminal shortcuts preview by default, preserve the loaded design and refuse stale revisions', async () => {
  const box = sandbox()
  const design = {
    label: 'Purchases', name: 'purchases', parent: 'operations',
    tables: [{ label: 'Orders', name: 'orders', apiFields: ['ref'], fields: [{ name: 'ref', type: 'STRING', label: 'Ref' }] }],
    grants: [{ kind: 'GROUP', subject: 'inspectors', target: 'orders', rights: ['READ'] }],
    processes: [{ name: 'receive', mode: 'INSERT', label: 'Receive', table: 'orders', steps: [{ op: 'INPUT', field: 'ref' }] }],
  }
  const sent: StudioRequest[] = []
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.9.0', extensions: [{ name: 'studio', version: '1.0.0' }] })],
    [/^POST \/qbit\/studio\/workspace$/, r => {
      const request = r.json as StudioRequest
      if (request.action === 'get') return { draft: { definition: design, revision: 3 } }
      sent.push(request)
      return { plan: { changes: ['Validated'] } }
    }],
  ])
  try {
    const run = (...args: string[]) => runCli(['--server', stub.url, 'studio', ...args], { ...box.env, QQQ_TOKEN: 'test' })
    const first = await run('new', 'Deliveries', '--column', 'Reference', '--column', 'Due:date', '--unique', 'Reference')
    assert.equal(first.code, 0, first.stderr)
    assert.equal(sent[0]?.action, 'preview')
    assert.equal(sent[0]?.revision, 0)
    assert.equal(sent[0]?.definition?.tables?.[0]?.fields?.[1]?.type, 'DATE')
    assert.deepEqual(sent[0]?.definition?.tables?.[0]?.indexes, [{ fields: ['reference'], unique: true }])
    const add = await run('add-child', 'purchases', '3', 'orders', 'Pallets', '--column', 'Count:integer', '--action', 'Receive pallet', '--save')
    assert.equal(add.code, 0, add.stderr)
    assert.equal(sent[1]?.action, 'save')
    assert.equal(sent[1]?.revision, 3)
    const changed = sent[1]!.definition!
    assert.deepEqual(changed.tables![0], design.tables[0])
    assert.deepEqual(changed.grants, design.grants)
    assert.equal(changed.parent, design.parent)
    assert.deepEqual(changed.processes![0], design.processes[0])
    assert.equal(changed.tables![1]!.fields![0]!.reference, 'local:orders')
    assert.deepEqual(changed.processes![1]!.steps, [{ op: 'LINK', field: 'parentid' }, { op: 'INPUT', field: 'count' }])
    assert.notEqual((await run('add-column', 'purchases', '2', 'orders', '--column', 'Value:decimal', '--save')).code, 0)
    assert.notEqual((await run('new', 'Orders', '--column', 'Eta:unknown', '--save')).code, 0)
    assert.notEqual((await run('new', 'Orders', '--column', 'Units', '--required', 'Typo', '--save')).code, 0)
    assert.equal(sent.length, 2)
  } finally {
    await stub.close()
    box.dispose()
  }
})
