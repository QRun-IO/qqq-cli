/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appHome, deniedTableReason, findNavigationTargets, homePage, listReports, navigationTargets, tablePermits, tableTakesWrite } from '../metadata/navigation.js'
import { buildPivot, findSavedReport, readSavedReport, reportFormat, reportRunPlan, savedReportFilterValues, shareScope } from '../reports/reports.js'

const metaData = {
  appTree: [{ type: 'APP', name: 'ops' }, { type: 'APP', name: 'dash' }],
  apps: {
    ops: { name: 'ops', label: 'Operations', children: [{ type: 'TABLE', name: 'order' }, { type: 'PROCESS', name: 'ship' }, { type: 'REPORT', name: 'sales' }, { type: 'APP', name: 'sub' }, { type: 'TABLE', name: 'secret' }] },
    sub: { name: 'sub', label: 'Sub App', children: [{ type: 'REPORT', name: 'denied' }] },
    dash: { name: 'dash', label: 'Dashboard', widgets: ['w1'], children: [] },
  },
  tables: { order: { name: 'order', label: 'Orders' }, secret: { name: 'secret', label: 'Secret', readPermission: false } },
  processes: { ship: { name: 'ship', label: 'Ship Orders' } },
  reports: { sales: { name: 'sales', label: 'Sales Report', processName: 'sales.run', tableName: 'order' }, denied: { name: 'denied', label: 'Denied', hasPermission: false } },
  widgets: { w1: { name: 'w1', label: 'W1' } },
}

test('navigation targets list permitted apps, tables, processes and reports with their app', () => {
  assert.deepEqual(navigationTargets(metaData).map((t) => `${t.type}:${t.name}@${t.app}`), ['APP:ops@', 'TABLE:order@Operations', 'PROCESS:ship@Operations', 'REPORT:sales@Operations', 'APP:sub@Operations', 'APP:dash@'])
  assert.deepEqual(findNavigationTargets(metaData, 'ord').map((t) => t.name), ['order', 'ship'])
  assert.deepEqual(findNavigationTargets(metaData, 'ord', ['TABLE']).map((t) => t.name), ['order'])
})

test('home page: counts, quick actions and app cards', () => {
  const home = homePage(metaData)
  assert.deepEqual(home.counts, { apps: 3, tables: 1, processes: 1, reports: 1, widgets: 1 })
  assert.deepEqual(home.quickActions.map((a) => a.name), ['ship'])
  assert.deepEqual(home.apps.map((a) => [a.label, a.tables, a.processes, a.reports, a.widgets, a.apps]), [['Operations', 1, 1, 1, 0, 1], ['Dashboard', 0, 0, 0, 1, 0]])
})

test('reports are listed under their app and in the app home Reports group', () => {
  assert.deepEqual(listReports(metaData).map((r) => [r.name, r.app]), [['sales', 'ops']])
  assert.deepEqual(appHome(metaData, 'ops')!.sections.find((s) => s.label === 'Reports')!.items.map((i) => i.name), ['sales'])
  assert.deepEqual(reportRunPlan(metaData, 'sales'), { label: 'Sales Report', processName: 'sales.run', hasPermission: true })
  assert.equal(reportRunPlan(metaData, 'denied')!.hasPermission, false)
  assert.equal(reportFormat('xlsx'), 'XLSX')
  assert.throws(() => reportFormat('doc'), /Unknown report format/)
})

test('saved reports: read, find, filter values, pivot definitions, share scopes', () => {
  const r = readSavedReport({ values: { id: 3, label: 'Open orders', tableName: 'order', userId: 'me', queryFilterJson: '{"criteria":[{"fieldName":"status","operator":"EQUALS","values":["open"]}],"booleanOperator":"AND"}', columnsJson: '{"columns":[{"name":"id","isVisible":true}]}', pivotTableJson: '{"rows":[{"fieldName":"state"}],"columns":[],"values":[{"fieldName":"total","function":"SUM"}]}' } })
  assert.equal(r.filter!.criteria[0]!.fieldName, 'status')
  assert.deepEqual(r.columns, [{ name: 'id', isVisible: true }])
  assert.equal(r.pivot!.values[0]!.function, 'SUM')
  assert.equal(findSavedReport([r], 'open ORDERS').id, 3)
  assert.throws(() => findSavedReport([r], 'x'), /No saved report "x"/)
  assert.deepEqual(savedReportFilterValues({ criteria: [], booleanOperator: 'AND' }, ['id', 'name']), { queryFilterJson: '{"criteria":[],"booleanOperator":"AND"}', columnsJson: '{"columns":[{"name":"id","isVisible":true},{"name":"name","isVisible":true}]}' })
  assert.deepEqual(buildPivot({ rows: ['state'], values: ['total', 'count:id'] }, ['state', 'total', 'id']), { rows: [{ fieldName: 'state' }], columns: [], values: [{ fieldName: 'total', function: 'SUM' }, { fieldName: 'id', function: 'COUNT' }] })
  assert.throws(() => buildPivot({ values: ['MEDIAN:x'] }), /one of SUM/)
  assert.throws(() => buildPivot({ rows: ['nope'], values: ['x'] }, ['x']), /nope: not a field/)
  assert.equal(shareScope('read-only'), 'READ_ONLY')
  assert.equal(shareScope('Read and Edit'), 'READ_WRITE')
  assert.throws(() => shareScope('admin'))
})

test('a table without the capability for a write does not take it: the reason is the sentence the server answers with', () => {
  const ledger = { name: 'ledger', label: 'Ledger', readPermission: true, insertPermission: true, editPermission: true, deletePermission: true, capabilities: ['TABLE_QUERY', 'TABLE_GET', 'TABLE_COUNT'] }
  assert.equal(tableTakesWrite(ledger, 'insert'), false)
  assert.equal(tableTakesWrite(ledger, 'read'), true)
  assert.equal(deniedTableReason(ledger, 'insert'), 'Records cannot be added to Ledger.')
  assert.equal(deniedTableReason(ledger, 'edit'), 'Records of Ledger cannot be changed.')
  assert.equal(deniedTableReason(ledger, 'delete'), 'Records of Ledger cannot be deleted.')
  assert.equal(deniedTableReason(ledger, 'read'), undefined)
  // each write by itself
  const noDelete = { ...ledger, capabilities: [...ledger.capabilities, 'TABLE_INSERT', 'TABLE_UPDATE'] }
  assert.equal(deniedTableReason(noDelete, 'insert'), undefined)
  assert.equal(deniedTableReason(noDelete, 'edit'), undefined)
  assert.equal(deniedTableReason(noDelete, 'delete'), 'Records of Ledger cannot be deleted.')
  assert.equal(tablePermits(noDelete, 'delete'), false)
  assert.equal(tablePermits(noDelete, 'edit'), true)
  // a permission that is off is still said first, and metadata without the list rules nothing out
  assert.equal(deniedTableReason({ ...ledger, insertPermission: false }, 'insert'), 'You do not have permission to create records in Ledger.')
  assert.equal(deniedTableReason({ name: 'old', label: 'Old' }, 'delete'), undefined)
  assert.equal(tablePermits(undefined, 'insert'), true)
})

test('an empty capability list is no list: it rules no write out', () => {
  assert.equal(tableTakesWrite({ name: 'x', label: 'X', capabilities: [] }, 'insert'), true)
  assert.equal(deniedTableReason({ name: 'x', label: 'X', capabilities: [] }, 'delete'), undefined)
})
