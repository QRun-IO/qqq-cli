/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Fields that are not editable and tables that do not take a write, against a stub: a value for
 * such a field is sent with a NEW record (create, copy, a child's link to its parent) and refused
 * before anything is sent when a record is CHANGED (one sentence, whatever flag carried it), what
 * an update sends never has one, help and completion say so, a write the table's capabilities
 * rule out is not made, and what the server refuses (400 with fieldErrors, 403) is printed as it
 * was said.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { BASE_ROUTES, StubResponse, startStub, type J, type Stub } from './stub.js'

const ALL = ['TABLE_QUERY', 'TABLE_GET', 'TABLE_COUNT', 'TABLE_INSERT', 'TABLE_UPDATE', 'TABLE_DELETE']
const PERMISSIONS = { readPermission: true, insertPermission: true, editPermission: true, deletePermission: true }

const orderFields = {
  id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false },
  name: { name: 'name', label: 'Name', type: 'STRING' },
  status: { name: 'status', label: 'Status', type: 'STRING', isEditable: false, defaultValue: 'NEW' },
  countryId: { name: 'countryId', label: 'Country', type: 'INTEGER' },
  // its choices depend on the country, and the server sets it
  regionCode: { name: 'regionCode', label: 'Region Code', type: 'STRING', isEditable: false, possibleValueSourceDependsOn: ['countryId'] },
  photo: { name: 'photo', label: 'Photo', type: 'BLOB' },
  receipt: { name: 'receipt', label: 'Receipt', type: 'BLOB', isEditable: false },
  createDate: { name: 'createDate', label: 'Create Date', type: 'DATE_TIME', isEditable: false },
  secret: { name: 'secret', label: 'Secret', type: 'STRING', isHidden: true },
}
const order = { name: 'order', label: 'Order', primaryKeyField: 'id', ...PERMISSIONS, capabilities: ALL, fields: orderFields, sections: [{ name: 'w', label: 'Settings', widgetName: 'statusForm', tier: 'T2' }], associations: [{ name: 'lines', associatedTableName: 'line', join: { name: 'orderJoinLine', type: 'ONE_TO_MANY', leftTable: 'order', rightTable: 'line', joinOns: [{ leftField: 'id', rightField: 'orderId' }] } }] }
// a line whose link to its order is set by the server
const line = {
  name: 'line', label: 'Order Line', primaryKeyField: 'id', ...PERMISSIONS, capabilities: ALL,
  fields: { id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false }, orderId: { name: 'orderId', label: 'Order', type: 'INTEGER', isEditable: false }, sku: { name: 'sku', label: 'SKU', type: 'STRING' } },
}
// takes no insert, update or delete: the capabilities are off, the permissions are not
const ledger = { name: 'ledger', label: 'Ledger', primaryKeyField: 'id', ...PERMISSIONS, capabilities: ['TABLE_QUERY', 'TABLE_GET', 'TABLE_COUNT'], fields: { id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false }, amount: { name: 'amount', label: 'Amount', type: 'DECIMAL' } } }
// its metadata offers every write, and the server refuses them (a server whose rule the metadata does not show)
const vault = { name: 'vault', label: 'Vault', primaryKeyField: 'id', ...PERMISSIONS, capabilities: ALL, fields: { id: { name: 'id', label: 'Id', type: 'INTEGER', isEditable: false }, amount: { name: 'amount', label: 'Amount', type: 'DECIMAL' } } }
// takes no update itself, and the application offers a bulk edit of its own for it
const journal = { ...ledger, name: 'journal', label: 'Journal' }
const TABLES: Record<string, J> = { order, line, ledger, vault, journal }
const listed = (t: J) => ({ name: t.name, label: t.label, ...PERMISSIONS, capabilities: t.capabilities })

const NOT_EDITABLE = (label: string, name: string) => `Error: ${label} (${name}) is not editable: its value is set by the server\n`

describe('fields that are not editable, and writes a table does not take', () => {
  let stub: Stub
  let box: ReturnType<typeof sandbox>
  let dir: string
  let stored: J
  const qqq = (args: string[]) => runCli(args, { QQQ_SERVER: stub.url, QQQ_TOKEN: 't', ...box.env })
  /** The writes the stub was asked for (inserts, updates, deletes and process starts). */
  const writes = () => stub.requests.filter((r) => r.method !== 'GET' && !r.path.startsWith('/widget/'))

  before(async () => {
    box = sandbox()
    dir = mkdtempSync(join(tmpdir(), 'qqq-not-editable-'))
    writeFileSync(join(dir, 'file.txt'), 'hello')
    writeFileSync(join(dir, 'whole-record.json'), JSON.stringify({ name: 'Rush', status: 'SHIPPED' }))
    stub = await startStub([...BASE_ROUTES,
      [/^GET \/metaData$/, () => ({ tables: Object.fromEntries(Object.values(TABLES).map((t) => [t.name, listed(t)])), processes: { 'order.bulkEdit': { name: 'order.bulkEdit', label: 'Order Bulk Edit', tableName: 'order' }, 'journal.bulkEdit': { name: 'journal.bulkEdit', label: 'Journal Bulk Edit', tableName: 'journal' } }, widgets: { statusForm: { name: 'statusForm', type: 'dynamicForm' } }, apps: {} })],
      [/^GET \/metaData\/table\/(\w+)$/, (r) => TABLES[r.path.split('/').pop()!] ?? new StubResponse(404, { code: 'NOT_FOUND', message: 'no table' })],
      [/^POST \/widget\/statusForm$/, () => ({ type: 'dynamicForm', mergedDynamicFormValuesIntoFieldName: 'status', fieldList: [{ name: 'note', label: 'Note', type: 'STRING' }] })],
      [/^GET \/table\/order\/7$/, () => ({ record: { values: stored, recordLabel: 'Seven' } })],
      // the server's own refusal of a save, as QQQ answers it: 400, the message, and the field it is about
      [/^(PATCH|POST) \/table\/order(\/7)?$/, (r) => {
        const sent = (r.json ?? {}) as J
        if (sent.name === 'refuse-me' || r.body.includes('refuse-me')) {
          const verb = r.method === 'POST' ? 'inserting' : 'updating'
          return new StubResponse(400, { error: `Error ${verb} Order: Name may not be refuse-me.`, code: 'BAD_REQUEST', message: `Error ${verb} Order: Name may not be refuse-me.`, fieldErrors: [{ field: 'name', message: 'Name may not be refuse-me.' }, { field: 'countryId', message: 'Country is not open for orders.' }], traceId: 'trace-1' })
        }
        stored = { ...stored, ...sent, id: 7 }
        return { record: { values: stored, recordLabel: 'Seven' } }
      }],
      [/^GET \/table\/line\/3$/, () => ({ record: { values: { id: 3, orderId: 7, sku: 'A1' }, recordLabel: 'Line 3' } })],
      [/^POST \/table\/line$/, (r) => ({ record: { values: { ...(r.json as J), id: 3 }, recordLabel: 'Line 3' } })],
      [/^(PATCH|POST|DELETE) \/table\/vault(\/1)?$/, (r) => new StubResponse(403, { error: 'x', code: 'PERMISSION_DENIED', message: r.method === 'POST' ? 'Records cannot be added to Vault.' : r.method === 'PATCH' ? 'Records of Vault cannot be changed.' : 'Records of Vault cannot be deleted.', traceId: 'trace-2' })],
      [/^GET \/table\/vault\/1$/, () => ({ record: { values: { id: 1, amount: 5 } } })],
    ])
  })
  beforeEach(() => {
    stored = { id: 7, name: 'Seven', status: 'NEW', countryId: 1, regionCode: 'US-MO', createDate: '2026-01-02T03:04:05Z' }
    stub.requests.length = 0
  })
  after(async () => {
    await stub.close()
    box.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  test('create sends a value given for a field that is not editable, from --set, --input-json and --upload', async () => {
    const set = await qqq(['table', 'create', 'order', '--set', 'name=Rush', '--set', 'status=SHIPPED', '-O', 'json'])
    assert.equal(set.code, 0, set.stderr)
    const json = await qqq(['table', 'create', 'order', '--input-json', join(dir, 'whole-record.json'), '-O', 'json'])
    assert.equal(json.code, 0, json.stderr)
    assert.deepEqual(writes().map((w) => [w.method, w.path, w.json]), [['POST', '/table/order', { name: 'Rush', status: 'SHIPPED' }], ['POST', '/table/order', { name: 'Rush', status: 'SHIPPED' }]])
    const upload = await qqq(['table', 'create', 'order', '--set', 'name=Rush', '--set', 'countryId=1', '--set', 'regionCode=US-MO', '--upload', `receipt=${join(dir, 'file.txt')}`, '-O', 'json'])
    assert.equal(upload.code, 0, upload.stderr)
    const body = writes()[2]!.body
    assert.match(body, /name="name"\r\n\r\nRush/)
    assert.match(body, /name="regionCode"\r\n\r\nUS-MO/)
    assert.match(body, /name="receipt"; filename="file.txt"/)
    // what was not given is not sent: the default of a field that is not editable stays the server's
    assert.doesNotMatch(body, /name="status"/)
  })

  test('copy sends a --set value for a field that is not editable; what it copies still leaves such fields out', async () => {
    const r = await qqq(['table', 'copy', 'order', '7', '--set', 'status=SHIPPED', '-O', 'json'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(writes().map((w) => [w.method, w.path, w.json]), [['POST', '/table/order', { name: 'Seven', status: 'SHIPPED', countryId: 1 }]])
  })

  test('update and --editor refuse it with the one sentence, and send nothing', async () => {
    for (const args of [
      ['table', 'update', 'order', '7', '--set', 'status=SHIPPED'],
      ['table', 'update', 'order', '7', '--input-json', '{"name":"x","status":"SHIPPED"}'],
      ['table', 'update', 'order', '7', '--input-json', join(dir, 'whole-record.json')],
      ['table', 'update', 'order', '7', '--editor', 'status'],
    ]) {
      const r = await qqq(args)
      assert.equal(r.code, 2, args.join(' '))
      assert.equal(r.stderr, NOT_EDITABLE('Status', 'status'), args.join(' '))
    }
    const upload = await qqq(['table', 'update', 'order', '7', '--upload', `receipt=${join(dir, 'file.txt')}`])
    assert.equal(upload.code, 2)
    assert.equal(upload.stderr, NOT_EDITABLE('Receipt', 'receipt'))
    assert.deepEqual(writes(), [])
  })

  test('bulk edit refuses it by name or by label, for --set and --clear, before the process is started', async () => {
    for (const args of [['--set', 'status=SHIPPED'], ['--set', 'Status=SHIPPED'], ['--clear', 'status'], ['--set', 'name=x', '--clear', 'Region Code']]) {
      const r = await qqq(['table', 'bulk-edit', 'order', '-r', '7', ...args, '--yes'])
      assert.equal(r.code, 2, args.join(' '))
      assert.equal(r.stderr, args.includes('Region Code') ? NOT_EDITABLE('Region Code', 'regionCode') : NOT_EDITABLE('Status', 'status'), args.join(' '))
    }
    assert.deepEqual(stub.requests.filter((r) => r.path.includes('/processes/') || r.path.includes('/metaData/process/')), [])
  })

  test('a child is given its parent on create when the linking field is not editable, by --set and by --parent; an update of the link is refused', async () => {
    const set = await qqq(['table', 'create', 'line', '--set', 'orderId=7', '--set', 'sku=A1', '-O', 'json'])
    assert.equal(set.code, 0, set.stderr)
    const parent = await qqq(['table', 'create', 'line', '--parent', 'order=7', '--set', 'sku=A2', '-O', 'csv'])
    assert.equal(parent.code, 0, parent.stderr)
    assert.match(parent.stdout, /Order Line 3,Line 3,"Order 7 \(Seven\), association lines"/)
    assert.deepEqual(writes().map((w) => [w.method, w.path, w.json]), [['POST', '/table/line', { orderId: '7', sku: 'A1' }], ['POST', '/table/line', { orderId: '7', sku: 'A2' }]])
    // a --set that contradicts the parent is still caught
    const contradiction = await qqq(['table', 'create', 'line', '--parent', 'order=7', '--set', 'orderId=8', '--set', 'sku=A3'])
    assert.equal(contradiction.code, 2)
    assert.equal(contradiction.stderr, 'Error: --set orderId=8 contradicts --parent order=7 (orderId is 7)\n')
    stub.requests.length = 0
    const moved = await qqq(['table', 'update', 'line', '3', '--set', 'orderId=8'])
    assert.equal(moved.code, 2)
    assert.equal(moved.stderr, NOT_EDITABLE('Order', 'orderId'))
    assert.deepEqual(writes(), [])
  })

  test('a widget form that saves into a field that is not editable is refused before it is sent', async () => {
    const r = await qqq(['table', 'widget-form', 'order', '7', 'statusForm', '--set', 'note=rush'])
    assert.equal(r.code, 2)
    assert.equal(r.stderr, NOT_EDITABLE('Status', 'status'))
    assert.deepEqual(writes(), [])
  })

  test('what create sends has the editable fields that were given and nothing else, whatever the metadata defaults', async () => {
    const r = await qqq(['table', 'create', 'order', '--set', 'name=Rush', '-O', 'json'])
    assert.equal(r.code, 0, r.stderr)
    const sent = writes()
    assert.equal(sent.length, 1)
    // status has a default (NEW) and is not editable: it is not sent
    assert.deepEqual(sent[0]!.json, { name: 'Rush' })
  })

  test('what update sends does not clear a dependent field that is not editable', async () => {
    const r = await qqq(['table', 'update', 'order', '7', '--set', 'countryId=2', '-O', 'json'])
    assert.equal(r.code, 0, r.stderr)
    assert.doesNotMatch(r.stderr, /cleared/)
    assert.deepEqual(writes().map((w) => w.json), [{ countryId: '2' }])
    const multipart = await qqq(['table', 'update', 'order', '7', '--set', 'countryId=3', '--upload', `photo=${join(dir, 'file.txt')}`, '-O', 'json'])
    assert.equal(multipart.code, 0, multipart.stderr)
    const body = writes()[1]!.body
    assert.match(body, /name="countryId"/)
    assert.match(body, /name="photo"; filename="file.txt"/)
    for (const name of ['regionCode', 'status', 'id', 'createDate', 'receipt']) assert.doesNotMatch(body, new RegExp(`name="${name}"`))
  })

  for (const format of ['table', 'json']) {
    test(`a save the server refuses prints each message with its field and exits 6 (-O ${format})`, async () => {
      const expected = (verb: string) => `Error: Error ${verb} Order: Name may not be refuse-me. (BAD_REQUEST, HTTP 400, trace trace-1)\n  name: Name may not be refuse-me.\n  countryId: Country is not open for orders.\n`
      const update = await qqq(['table', 'update', 'order', '7', '--set', 'name=refuse-me', '-O', format])
      assert.equal(update.code, 6)
      assert.equal(update.stderr, expected('updating'))
      assert.equal(update.stdout, '')
      const create = await qqq(['table', 'create', 'order', '--set', 'name=refuse-me', '-O', format])
      assert.equal(create.code, 6)
      assert.equal(create.stderr, expected('inserting'))
      assert.equal(create.stdout, '')
      // the same through the multipart route an upload takes
      const upload = await qqq(['table', 'update', 'order', '7', '--set', 'name=refuse-me', '--upload', `photo=${join(dir, 'file.txt')}`, '-O', format])
      assert.equal(upload.code, 6)
      assert.equal(upload.stderr, expected('updating'))
      assert.equal(upload.stdout, '')
    })
  }

  test('a write the table does not take is refused here with the sentence the server uses, and nothing is sent', async () => {
    const cases: Array<[string[], string]> = [
      [['table', 'create', 'ledger', '--set', 'amount=5'], 'Records cannot be added to Ledger.'],
      [['table', 'copy', 'ledger', '1'], 'Records cannot be added to Ledger.'],
      [['table', 'bulk-insert', 'ledger', '--file', join(dir, 'file.txt')], 'Records cannot be added to Ledger.'],
      [['table', 'update', 'ledger', '1', '--set', 'amount=5'], 'Records of Ledger cannot be changed.'],
      [['table', 'bulk-edit', 'ledger', '-r', '1', '--set', 'amount=5', '--yes'], 'Records of Ledger cannot be changed.'],
      [['table', 'delete', 'ledger', '1', '--yes'], 'Records of Ledger cannot be deleted.'],
      [['table', 'bulk-delete', 'ledger', '-r', '1', '--yes'], 'Records of Ledger cannot be deleted.'],
    ]
    for (const [args, message] of cases) {
      const r = await qqq(args)
      assert.equal(r.code, 3, args.join(' '))
      assert.equal(r.stderr, `Error: ${message} (PERMISSION_DENIED, HTTP 403)\n`, args.join(' '))
    }
    assert.deepEqual(stub.requests.filter((r) => r.method !== 'GET' || r.path.startsWith('/table/')), [])
    // a bulk process the server does offer for such a table is the application's own: it is started, not refused here
    const own = await qqq(['table', 'bulk-edit', 'journal', '-r', '1', '--set', 'amount=5', '--yes'])
    assert.doesNotMatch(own.stderr, /cannot be changed/)
    assert.ok(stub.requests.some((r) => r.path === '/metaData/process/journal.bulkEdit'))
    assert.equal((await qqq(['table', 'update', 'journal', '1', '--set', 'amount=5'])).stderr, 'Error: Records of Journal cannot be changed. (PERMISSION_DENIED, HTTP 403)\n')
    const list = await qqq(['table', 'list', '-O', 'csv'])
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /^ledger,Ledger,,,$/m)
    assert.match(list.stdout, /^order,Order,yes,yes,yes$/m)
  })

  test('a 403 the server answers a write with is shown as its message and exits 3', async () => {
    const cases: Array<[string[], string]> = [
      [['table', 'create', 'vault', '--set', 'amount=5'], 'Records cannot be added to Vault.'],
      [['table', 'update', 'vault', '1', '--set', 'amount=5'], 'Records of Vault cannot be changed.'],
      [['table', 'delete', 'vault', '1', '--yes'], 'Records of Vault cannot be deleted.'],
    ]
    for (const format of ['table', 'json']) {
      for (const [args, message] of cases) {
        const r = await qqq([...args, '-O', format])
        assert.equal(r.code, 3, args.join(' '))
        assert.equal(r.stderr, `Error: ${message} (PERMISSION_DENIED, HTTP 403, trace trace-2)\n`, args.join(' '))
        assert.equal(r.stdout, '')
      }
    }
  })

  test('completion offers a flag that changes a record the editable fields only, a flag that fills a new record every field, and a write command only the tables that take it', async () => {
    // completion reads the cached metadata: these fill the cache
    assert.equal((await qqq(['table', 'list', '-O', 'json'])).code, 0)
    assert.equal((await qqq(['table', 'describe', 'order', '-O', 'json'])).code, 0)
    const complete = async (...words: string[]) => (await qqq(['__complete', '--', ...words])).stdout.split('\n').filter(Boolean)
    const editable = ['countryId', 'name', 'photo']
    const every = ['countryId', 'createDate', 'id', 'name', 'photo', 'receipt', 'regionCode', 'secret', 'status']
    assert.deepEqual(await complete('table', 'update', 'order', '7', '-s', ''), editable)
    assert.deepEqual(await complete('table', 'update', 'order', '7', '--upload', ''), editable)
    assert.deepEqual(await complete('table', 'bulk-edit', 'order', '--set', ''), editable)
    assert.deepEqual(await complete('table', 'bulk-edit', 'order', '--clear', ''), editable)
    assert.deepEqual(await complete('table', 'update', 'order', '7', '--editor', ''), editable)
    assert.deepEqual(await complete('table', 'update', 'order', '7', '--set', 's'), [])
    // a new record may be given a value for any field
    assert.deepEqual(await complete('table', 'create', 'order', '--set', ''), every)
    assert.deepEqual(await complete('table', 'create', 'order', '-s', 's'), ['secret', 'status'])
    assert.deepEqual(await complete('table', 'copy', 'order', '7', '--set', ''), every)
    assert.deepEqual(await complete('table', 'create', 'order', '--upload', ''), every)
    // reading flags still offer every field
    assert.deepEqual(await complete('table', 'query', 'order', '--where', 's'), ['secret', 'status'])
    assert.deepEqual(await complete('table', 'query', 'order', '--fields', 'cr'), ['createDate'])
    // tables: a command that writes offers those that take the write
    const everyTable = ['journal', 'ledger', 'line', 'order', 'vault']
    const writable = ['line', 'order', 'vault']
    assert.deepEqual(await complete('table', 'query', ''), everyTable)
    assert.deepEqual(await complete('table', 'get', ''), everyTable)
    for (const verb of ['create', 'copy', 'update', 'delete', 'bulk-insert', 'bulk-edit', 'bulk-delete', 'widget-form']) assert.deepEqual(await complete('table', verb, ''), writable, verb)
  })

  test('help says that only editable fields take a value when a record is changed, and that a new record may be given the others', async () => {
    const help = async (verb: string) => {
      const r = await qqq(['table', verb, '--help'])
      assert.equal(r.code, 0)
      return r.stdout.replace(/\s+/g, ' ')
    }
    const update = await help('update')
    assert.match(update, /Only editable fields take a value \(`qqq table describe <table>` lists them\): the server sets the others\./)
    assert.match(update, /-s, --set <name=value\.\.\.> values of editable fields/)
    assert.match(await help('bulk-edit'), /-s, --set <name=value\.\.\.> an editable field and its new value/)
    const create = await help('create')
    assert.doesNotMatch(create, /Only editable fields take a value/)
    assert.match(create, /A new record may also be given a value for a field that is not editable \(`qqq table describe <table>` shows which are\); once the record exists, `qqq table update` refuses one\./)
    assert.match(create, /-s, --set <name=value\.\.\.> field values/)
    assert.doesNotMatch(create, /the linking field must be editable/)
    assert.doesNotMatch(create, /editable file field/)
    assert.match(await help('copy'), /-s, --set <name=value\.\.\.> values to change or add in the copy \(a field that is not editable takes one too\)/)
    const load = await help('bulk-insert')
    assert.doesNotMatch(load, /map an editable field|a value of an editable field/)
  })
})
