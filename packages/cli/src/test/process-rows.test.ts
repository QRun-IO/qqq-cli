/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { startStub } from './stub.js'

test('process describe and run discover editable rows, defer arrays and resolve choices by label', async () => {
  const box = sandbox()
  const parts = { type: 'rowBuilder', defaultValues: { isEditable: true, fields: [
    { name: 'part', type: 'STRING', label: 'Part', isRequired: true, possibleValueSourceName: 'partsBySite', possibleValueSourceDependsOn: ['site'] },
    { name: 'urgent', type: 'BOOLEAN', label: 'Urgent' },
  ] } }
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.9.0' })],
    [/^GET \/metaData$/, () => ({ tables: {}, processes: { restock: {} }, widgets: { parts } })],
    [/^GET \/metaData\/process\/restock$/, () => ({ name: 'restock', frontendSteps: [{
      name: 'choose', components: [{ type: 'EDIT_FORM' }, { type: 'WIDGET', values: { widgetName: 'parts' } }],
      formFields: [{ name: 'site', type: 'STRING', label: 'Site' }],
    }] })],
    [/^POST \/processes\/restock\/init$/, () => ({ type: 'COMPLETE', processUUID: 'u', nextStep: 'choose', values: {
      parts: { records: [], defaultValuesForNewRecords: { urgent: false } },
    } })],
    [/^POST \/possibleValues\/partsBySite$/, () => ({ options: [{ id: 'v1', label: 'Valve' }] })],
    [/^POST \/processes\/restock\/u\/step\/choose$/, () => ({ type: 'COMPLETE', processUUID: 'u', values: { ok: true } })],
  ])
  try {
    const cli = (...args: string[]) => runCli(['--server', stub.url, '-O', 'table', 'process', ...args], { ...box.env, QQQ_TOKEN: 'test' })
    const description = await cli('describe', 'restock')
    assert.equal(description.code, 0, description.stderr)
    assert.match(description.stdout, /records\[\]\.part/)
    const run = (records: unknown) => cli('run', 'restock', '--no-prompt', '--values-json', JSON.stringify({ site: 'WA', records }))
    const response = await run([{ part: 'Valve' }])
    assert.equal(response.code, 0, response.stderr)
    assert.deepEqual(stub.requests.find(r => r.path.endsWith('/init'))?.values, { site: 'WA' })
    const options = stub.requests.find(r => r.path.endsWith('/partsBySite'))
    assert.deepEqual((options?.json as { values: unknown }).values, { site: 'WA' })
    const submissions = () => stub.requests.filter(r => r.path.endsWith('/step/choose'))
    const sent = submissions()[0]!.values
    assert.deepEqual(Object.keys(sent).sort(), ['records', 'site'])
    assert.deepEqual(JSON.parse(String(sent.records)), [{ part: 'v1', urgent: false, _qRowIndex: 0 }])
    assert.notEqual((await run([{}])).code, 0)
    assert.notEqual((await run([{ part: 'invalid' }])).code, 0)
    assert.equal(submissions().length, 1)
  } finally {
    await stub.close()
    box.dispose()
  }
})
