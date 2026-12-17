/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { startStub, type J } from './stub.js'

test('direct dashboard commands reach a later page without inventing an open action', async () => {
  const box = sandbox()
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.0.0' }] })],
    [/^GET \/metaData$/, () => ({ tables: { order: { name: 'order', label: 'Order' } }, processes: {}, apps: {} })],
    [/^GET \/metaData\/table\/order$/, () => ({ name: 'order', label: 'Order', primaryKeyField: 'id', fields: { id: { name: 'id', label: 'Id', type: 'INTEGER' } } })],
    [/^GET \/table\/order\/10001$/, () => ({ record: { values: { id: 10001 }, recordLabel: 'Order 10001' } })],
    [/^POST \/qbit\/dashboards\/workspace$/, r => {
      const { action } = r.json as J
      if (action === 'detail:w' || String(action).startsWith('records:')) {
        const page = action === 'detail:w' ? 0 : Number(String(action).split(':')[1])
        return { title: 'Rows', state: String(page), cards: [{ title: 'Exceptions', kind: 'table', rows: [['On hold'], ['Other']],
          recordLinks: { tableName: 'order', primaryKeys: [page === 1 ? '10001' : '2', ''] } }], actions: [{ id: 'records:' + (page + 1), label: 'Next records' }] }
      }
      if (action === 'list') return { title: 'Library', state: 'first', actions: [{ id: 'next', label: 'Next' }] }
      if (action === 'next') return { title: 'Library', state: 'last', actions: [], cards: [{ title: 'Later', kind: 'text', actions: [{ id: 'open:z', label: 'Open' }] }] }
      return { title: 'Later', state: 'ready', view: 'board', actions: [{ id: 'filter', label: 'Apply' }, { id: 'detail:w', label: 'View rows' }],
        fields: [{ key: 'scope', type: 'choice', label: 'Location', options: [{ value: '', label: 'All' }, { value: 'B', label: 'West' }] },
          { key: 'scope2', type: 'text', label: 'Service', value: '' }] }
    }],
  ])
  try {
    const run = (...args: string[]) => runCli(['--server', stub.url, 'dashboards', ...args, '--json'], { ...box.env, QQQ_TOKEN: 'test' })
    const shown = await run('show', 'z')
    assert.equal(shown.code, 0, shown.stderr)
    assert.deepEqual(stub.requests.filter(r => r.json).map(r => (r.json as J).action), ['list', 'next', 'open:z'])
    assert.equal(JSON.parse((await run('list', '--page', '2')).stdout).state, 'last')
    const fields = JSON.parse((await run('controls', 'z')).stdout)
    assert.deepEqual(fields[0].options.map((o: J) => o.value), ['', 'B'])
    assert.equal((await run('show', 'z', '--filter', 'B')).code, 0)
    assert.notEqual((await run('show', 'z', '--filter', 'A')).code, 0)
    assert.equal(fields[1].key, 'scope2')
    assert.equal((await run('show', 'z', '--filter', 'Location=B', '--filter', 'Service=Express')).code, 0)
    assert.deepEqual((stub.requests.at(-1)?.json as J).values, { scope: 'B', scope2: 'Express' })
    assert.notEqual((await run('show', 'z', '--filter', 'scope=B', '--filter', 'Location=B')).code, 0)
    const detail = await run('detail', 'z', 'w', '--page', '13', '--filter', 'B', '--filter', 'scope2=Express')
    assert.equal(detail.code, 0, detail.stderr)
    assert.equal(JSON.parse(detail.stdout).state, '12')
    const opened = await run('detail', 'z', 'w', '--page', '2', '--record', '1')
    assert.equal(opened.code, 0, opened.stderr)
    assert.equal(JSON.parse(opened.stdout).values.id, 10001)
    assert.notEqual((await run('detail', 'z', 'w', '--record', '2')).code, 0)
    assert.notEqual((await run('list', '--page', '0')).code, 0)
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('dashboard uses only advertised actions and reviews the current draft before publishing', async () => {
  const box = sandbox()
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.0.0' }] })],
    [/^POST \/qbit\/dashboards\/workspace$/, r => {
      const { action } = r.json as J
      const actions = (id: string) => [{ id, label: id }]
      if (action === 'list') return { title: 'Library', state: 'start', actions: [], cards: [{ title: 'Sales', kind: 'text', actions: actions('open:1') }] }
      if (action === 'open:1') return { title: 'Sales', state: 'draft', actions: actions('review'), cards: [{ title: 'Orders', kind: 'text', actions: actions('edit:y') }] }
      if (action === 'edit:y') return { title: 'Widget', state: 'widget', actions: actions('save'), fields: [{ key: 'title', label: 'Title', type: 'text', value: 'Orders' }, { key: 'display', label: 'Display', type: 'text', value: 'bar' }] }
      if (action === 'review') return { title: 'Publish revision 2?', state: 'confirmed', actions: actions('publish') }
      return { title: 'Sales', state: 'done', actions: [], cards: [{ kind: 'kpi', title: 'Orders', rows: [['42']] }] }
    }],
  ])
  try {
    const run = (...args: string[]) => runCli(['--server', stub.url, 'dashboards', ...args], { ...box.env, QQQ_TOKEN: 'test' })
    const result = await run('publish', '1', '--yes', '--if-state', 'draft', '--json')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).cards[0].rows[0][0], '42')
    assert.deepEqual(stub.requests.filter(r => r.json).map(r => r.json), [
      { action: 'list', state: '', values: {} },
      { action: 'open:1', state: 'start', values: {} },
      { action: 'review', state: 'draft', values: {} },
      { action: 'publish', state: 'confirmed', values: {} },
    ])
    assert.match((await run('publish', '1', '--yes')).stderr, /--if-state/)
    assert.match((await run('publish', '1', '--yes', '--if-state', 'earlier')).stderr, /dashboard changed/)
    assert.equal(stub.requests.filter(r => (r.json as J)?.action === 'review').length, 1)
    assert.equal(stub.requests.filter(r => (r.json as J)?.action === 'publish').length, 1)
    const denied = await run('share', '1', 'role', 'ops', 'editor')
    assert.notEqual(denied.code, 0)
    assert.equal(stub.requests.some(r => (r.json as J)?.action === 'sharing'), false)
    const edit = await run('edit', '1', 'y', '--set', 'title=Orders West')
    assert.equal(edit.code, 0, edit.stderr)
    assert.deepEqual(stub.requests.at(-1)?.json, { action: 'save', state: 'widget', values: { title: 'Orders West', display: 'bar' } })
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('sharing follows authorized recipient pages and keeps the last access revision', async () => {
  const box = sandbox()
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.8.0', extensions: [{ name: 'dashboards', version: '1.0.0' }] })],
    [/^POST \/qbit\/dashboards\/workspace$/, r => {
      const action = String((r.json as J).action)
      const next: Record<string, string> = { list: 'open:1', 'open:1': 'sharing', sharing: 'audience:user', 'audience:user': 'recipientNext:user', 'recipientNext:user': 'grant:user' }
      const value = action === 'recipientNext:user' ? 'b' : 'a'
      return { title: 'Access', state: action, actions: next[action] ? [{ id: next[action], label: 'Next' }] : [], fields:
        action.endsWith(':user') ? [{ key: 'audience', label: 'Audience', type: 'choice', value, options: [{ value, label: value }] }, { key: 'scope', type: 'text', label: 'Scope', value: 'READ_ONLY' }] : [] }
    }],
  ])
  try {
    const run = await runCli(['--server', stub.url, 'dashboards', 'share', '1', 'user', 'b', 'editor'], { ...box.env, QQQ_TOKEN: 'test' })
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(stub.requests.at(-1)?.json, { action: 'grant:user', state: 'recipientNext:user', values: { audience: 'b', scope: 'READ_WRITE' } })
  } finally {
    await stub.close()
    box.dispose()
  }
})
