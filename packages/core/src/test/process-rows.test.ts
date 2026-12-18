/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FormSession } from '../forms/form-session.js'
import { ProcessRows, processRows, rowBuilderConfig } from '../process/rows.js'
import { runProcess } from '../process/runner.js'

const baseUrl = 'http://qqq.test'
const fields = [
  { name: 'item', type: 'STRING', label: 'Item', isRequired: true, possibleValueSourceName: 'items', possibleValueSourceDependsOn: ['warehouse'] },
  { name: 'rush', type: 'BOOLEAN', label: 'Rush' },
  { name: 'plan', type: 'STRING', label: 'Plan', inlinePossibleValueSource: { enumValues: [{ id: 'A', label: 'Air' }] } },
  { name: 'private', type: 'STRING', label: 'Internal', isHidden: true },
]
const widget = { type: 'rowBuilder', label: 'Lines', defaultValues: { isEditable: true, outputFieldName: 'orderLines', frontendFields: fields } }
const config = rowBuilderConfig({ lines: widget }, 'lines')!
const seed = { records: [{ values: { _qRowIndex: 4, private: 'omit' } }], defaultValuesForNewRecords: { rush: false } }
const form = () => new FormSession({
  baseUrl, scope: { process: 'ship' }, fields: [{ name: 'warehouse', label: 'Warehouse', type: 'STRING' }],
  initialValues: { unrelated: 'never forward' },
  fetch: async (url, init) => {
    assert.equal(String(url), baseUrl + '/qqq/v1/possibleValues/items')
    const body = JSON.parse(String(init?.body))
    assert.deepEqual(body.values, { warehouse: 3 })
    assert.equal(body.processValues, undefined)
    return Response.json({ options: [{ id: 'abc', label: 'Tablet' }] })
  },
})

test('row choices follow the parent, preserve stable IDs, and send only the expected columns', async () => {
  const session = form()
  const builder = new ProcessRows(config, seed)
  await builder.attach(session)
  const first = builder.rows[0]!
  assert.deepEqual(await session.options(first.names[0]!), [])
  await session.set('warehouse', 3)
  await session.set(first.names[0]!, 'Tablet')
  const second = builder.add(session)
  await session.set(second.names[0]!, 'abc')
  await session.set(second.names[2]!, 'Air')
  assert.deepEqual(session.validate(), {})
  const out = { ...session.values }
  builder.write(session, out)
  assert.deepEqual(JSON.parse(String(out.orderLines)), [
    { item: 'abc', rush: null, plan: null, _qRowIndex: 4 },
    { item: 'abc', rush: false, plan: 'A', _qRowIndex: 5 },
  ])
  assert.deepEqual(Object.keys(out).sort(), ['orderLines', 'unrelated', 'warehouse'])
  const change = await session.set('warehouse', 7)
  assert.deepEqual(change.cleared, [first.names[0], second.names[0]])
  builder.remove(session, first)
  assert.equal(session.fields[first.names[0]!], undefined)
  assert.equal(session.widgetChoices.size, 1)
  assert.equal(session.fields[second.names[0]!]!.label, '1 · Item')
  assert.deepEqual(Object.keys(session.validate()), [second.names[0]])
  assert.equal(builder.add(session).id, 6)
})

test('row inputs resolve labels, convert booleans and reject inconsistent input', async () => {
  const session = form()
  await session.set('warehouse', 3)
  const builder = new ProcessRows(config, seed)
  await builder.attach(session, '[{"item":"Tablet","plan":"Air","rush":"yes"}]')
  const out: Record<string, unknown> = {}
  builder.write(session, out)
  assert.deepEqual(JSON.parse(String(out.orderLines)), [{ item: 'abc', rush: true, plan: 'A', _qRowIndex: 0 }])
  for (const value of ['bad', {}, [{ private: 'hidden' }], [{ item: {} }], [{ _qRowIndex: 2 }, { _qRowIndex: 2 }]]) {
    await assert.rejects(new ProcessRows(config, seed).attach(form(), value))
  }
  assert.throws(() => new ProcessRows(config, { hasPermission: false }))
  assert.throws(() => rowBuilderConfig({ lines: { ...widget, defaultValues: { isEditable: true,
    fields: [{ name: 'secret', type: 'PASSWORD' }] } } }, 'lines'))
  assert.throws(() => rowBuilderConfig({ lines: { ...widget, hasPermission: false } }, 'lines'))
  for (const settings of [{ isEditable: false }, { useModalEditor: true }, { isForRecordViewAndEditScreen: true }]) {
    assert.equal(rowBuilderConfig({ lines: { ...widget, defaultValues: { ...widget.defaultValues, ...settings } } }, 'lines'), undefined)
  }
})

test('ordinary process pickers never send synthetic cell names or unfinished row text', async () => {
  const session = new FormSession({
    baseUrl, scope: { process: 'order' }, fields: [{ name: 'site', label: 'Site', type: 'STRING', possibleValueSourceName: 'sites' }],
    initialValues: { country: 'US' },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      assert.deepEqual(body.processValues, { country: 'US' })
      return Response.json({ options: [] })
    },
  })
  const builder = new ProcessRows(config, { records: [{ values: { item: 'abc', rush: true } }] })
  await builder.attach(session)
  await session.options('site')
  builder.remove(session, builder.rows[0]!)
  assert.equal(session.widgetCells.size, 0)
})

test('a final process screen containing only an editable row builder still waits for submission', async () => {
  const posts: string[] = []
  const result = await runProcess({
    baseUrl, meta: { name: 'ship', frontendSteps: [{ name: 'items', components: [{ type: 'WIDGET', values: { widgetName: 'lines' } }] }] },
    screen: { widgets: { lines: widget } }, present: () => {},
    fetch: async (url, init) => {
      posts.push(String(url).split('/').at(-1)!)
      if (String(url).endsWith('/init')) return Response.json({ type: 'COMPLETE', processUUID: 'p', nextStep: 'items', values: { lines: seed } })
      const values = JSON.parse(String((init!.body as FormData).get('values')))
      assert.equal(values.orderLines, '[]')
      return Response.json({ type: 'COMPLETE', processUUID: 'p' })
    },
    provide: async ({ screen }) => {
      const builder = processRows(screen)[0]!
      const session = form()
      await builder.attach(session)
      assert.equal(builder.rows.length, 1)
      builder.remove(session, builder.rows[0]!)
      const out = {}
      builder.write(session, out)
      return out
    },
  })
  assert.deepEqual(posts, ['init', 'items'])
  assert.equal(result.values.orderLines, '[]')
})
