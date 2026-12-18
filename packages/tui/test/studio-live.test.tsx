/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { testRender } from '@opentui/react/test-utils'
import { upsertProfile } from '@qrun-io/qqq-core'
import { App } from '../src/app'
import { ProcessScreen } from '../src/screens/process'
import { boot, parseArgs } from '../src/boot'
import { command, isolate, press, waitFor, type Harness } from './helpers'

const server = process.env.STUDIO_TEST_TERMINAL_URL

/** Only the disposable QBit Studio test host supplies these synthetic users and the scripted model. */
test.skipIf(!server)('CLI and TUI share a Studio draft, ERD, permissions and separate Assistant approvals', async () => {
  if (!server || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(server)) throw new Error('Expected a loopback test server')
  isolate()
  upsertProfile('studio-local', { server })
  process.env.QQQ_TOKEN = 'alice'
  const run = (user: string, ...args: string[]) => {
    const result = spawnSync('node', [resolve('../cli/dist/main.js'), '--server', server, ...args], {
      env: { ...process.env, QQQ_TOKEN: user }, encoding: 'utf8', timeout: 45000,
    })
    if (result.status !== 0) throw new Error(args.join(' ') + ' failed. ' + (result.stderr || result.error || result.stdout))
    return result.stdout
  }
  const cli = (...args: string[]) => JSON.parse(run('alice', '-O', 'json', ...args))
  const list = () => cli('studio', 'list').drafts
  const args = ['studio', 'new', 'Deliveries', '--key', 'deliveries', '--column', 'Reference', '--required', 'Reference',
    '--search', 'Reference', '--unique', 'Reference', '--column', 'Due:date']
  expect(cli(...args).diagram.entities[0].columns.join(' ')).toContain('DATE')
  expect(list()).toHaveLength(0)
  expect(cli(...args, '--save').draft.revision).toBe(1)
  expect(cli('studio', 'add-child', 'deliveries', '1', 'deliveries', 'Pallets', '--column', 'Code',
    '--action', 'Receive pallet', '--save').draft.revision).toBe(2)
  expect(JSON.parse(run('bob', '-O', 'json', 'studio', 'list')).drafts).toHaveLength(0)

  const store = boot({ args: parseArgs(['--profile', 'studio-local', '--no-splash']), quit: () => undefined, build: 'test' })
  const setup = await testRender(<App store={store} />, { width: 144, height: 48 })
  const h: Harness = { setup, store, log: { requests: [] }, frame: () => setup.captureCharFrame() }
  store.captureScreen = h.frame
  const see = (text: string) => waitFor(h, f => f.includes(text), 35000)
  const key = (name: string) => press(h, () => setup.mockInput.pressKey(name as never))
  const enter = () => key('RETURN')
  const type = (text: string) => press(h, () => setup.mockInput.typeText(text))
  try {
    await waitFor(h, () => store.screen?.kind === 'home', 12000)
    await command(h, 'studio')
    await see('Deliveries')
    await enter()
    const design = await see('pallets.parentid')
    expect(design).toContain('Receive pallet')
    expect(design).toContain('Edit a column')
    expect(design).toContain('Link to existing records')
    expect(design).toContain('Add a table to this app')
    expect(design).toContain('Add an index')
    expect(design).toContain('Change an index')
    expect(design).toContain('Change navigation')
    expect(design).toContain('Change a display name')
    expect(design).toContain('Share by name')
    await press(h, () => setup.mockInput.pressArrow('down'))
    await enter()
    await see('Choose a table')
    await enter()
    await see('Column name')
    await type('Weight')
    await enter()
    await see('Column type')
    await type('Decimal')
    await enter()
    await see('Preview changes')
    await enter()
    await see('Save draft')
    expect(list()[0].revision).toBe(2)
    await enter()
    await see('draft 3')
    await enter()
    await see('Publish private revision 3')
    const tables = (user: string) => JSON.parse(run(user, '-O', 'json', 'table', 'list')).map((t: { name: string }) => t.name)
    expect(tables('alice')).not.toContain('studio_deliveries_pallets')
    await enter()
    await see('Confirm')
    await key('y')
    await see('deliveries published')
    await waitFor(h, () => store.meta?.tables?.studio_deliveries_pallets?.label === 'Pallets', 12000)
    expect(cli('studio', 'erd', 'deliveries').draft.active).toBe(3)
    expect(tables('alice')).toContain('studio_deliveries_pallets')
    expect(tables('bob')).not.toContain('studio_deliveries_pallets')
    expect(tables('alice')).not.toContain('studio_warehouse_check')
    const answer = run('alice', '-O', 'table', 'assistant', 'ask', '--write', 'Use Studio to build a Warehouse app with three related tables and two actions. Propose the draft.')
    expect(answer).toContain('Studio review')
    expect(answer).toContain('Multiply')
    const action = answer.match(/qqq assistant confirm (\d+)/)?.[1]
    expect(action).toBeTruthy()
    expect(answer).toContain('qqq assistant review ' + action)
    const detail = run('alice', '-O', 'table', 'assistant', 'review', action!)
    expect(detail).toContain('one-to-many')
    expect(detail).toContain('Multiply Units by 12')
    expect(() => run('bob', '-O', 'json', 'assistant', 'review', action!)).toThrow()
    store.push(new ProcessScreen(store, 'studioReviewProposal', { values: { proposalId: Number(action) } }))
    await see('Pending proposal')
    await press(h, () => setup.mockInput.pressKey('s', { ctrl: true }))
    const review = await see('one-to-many')
    expect(review).toContain(answer.match(/Review [a-f0-9]{8}/)?.[0] ?? 'missing review code')
    expect(review).toContain('Multiply Units by 12')
    await enter()
    expect(list()).toHaveLength(1)
    expect(() => run('bob', '-O', 'json', 'assistant', 'confirm', action!)).toThrow()
    expect(list()).toHaveLength(1)
    expect(cli('assistant', 'confirm', action!).status).toBe('EXECUTED')
    expect(cli('studio', 'erd', 'warehouse').draft.active || 0).toBe(0)

    await command(h, 'studio')
    await see('Receiving checks')
    await key('END')
    await press(h, () => setup.mockInput.pressArrow('up'))
    await enter()
    await see('Describe the design')
    await type('Propose publishing my saved private warehouse app revision 1.')
    await enter()
    const card = await see('Waiting for your confirmation')
    expect(card).toContain('[ Publish ]')
    expect(cli('studio', 'erd', 'warehouse').draft.active || 0).toBe(0)
    await key('TAB')
    await enter()
    const open = await see('[ Hide details ]')
    expect(open).toContain('[ Publish ]')
    await see('Add index on Quality checks (Pallet)')
    expect(cli('studio', 'erd', 'warehouse').draft.active || 0).toBe(0)
    await enter()
    await see('[ Review details ]')
    await key('TAB')
    await see('Enter: Publish')
    await enter()
    await see('Published')
    await waitFor(h, () => store.meta?.tables?.studio_warehouse_check?.label === 'Quality checks', 12000)
    expect(cli('studio', 'erd', 'warehouse').draft.active).toBe(1)
    expect(tables('alice')).toContain('studio_warehouse_check')
    expect(tables('bob')).not.toContain('studio_warehouse_check')
    expect(store.index!.search('Quality checks').entries.some(e => e.name === 'studio_warehouse_check')).toBe(true)
    expect(JSON.parse(run('bob', '-O', 'json', 'studio', 'list')).drafts).toHaveLength(0)

    await key('ESCAPE')
    // Navigate from a completed record action to its child through the same table-get contract.
    cli('table', 'create', 'studio_warehouse_delivery', '--set', 'reference=DEL-52')
    const receipt = run('alice', '-O', 'table', 'process', 'run', 'studio_warehouse_receive',
      '--no-prompt', '--records', '1', '--values-json', '{"barcode":"PAL-CLI","cases":5}')
    expect(receipt).toContain('qqq table get studio_warehouse_pallet 1')
    expect(run('alice', '-O', 'table', 'table', 'get', 'studio_warehouse_pallet', '1')).toContain('PAL-CLI')
    store.push(new ProcessScreen(store, 'studio_warehouse_receive', { recordIds: ['1'], values: { barcode: 'PAL-TUI', cases: 3 } }))
    await see('PAL-TUI')
    await press(h, () => setup.mockInput.pressKey('s', { ctrl: true }))
    await see('o opens record')
    await key('o')
    const pallet = await see('PAL-TUI')
    expect(store.screen?.kind).toBe('record')
    expect(pallet).toContain('36')
    expect(pallet).toContain('DEL-52')
    await key('ESCAPE')
    await see('o opens record')
    await key('ESCAPE')
    const owner = (...args: string[]) => JSON.parse(run('second-builder', '-O', 'json', ...args))
    const form = (name: string, values: Record<string, unknown>) =>
      owner('process', 'run', name, '--no-prompt', '--values-json', JSON.stringify(values))
    const arrivals = owner('studio', 'new', 'Arrivals', '--key', 'arrivals', '--column', 'Code', '--save')
    const target = 'arrivals/1/' + arrivals.draft.definition.tables[0].name
    const recipients = owner('studio', 'recipients', 'Bobby').options
    expect(recipients).toEqual([{ id: 'USER/bob', label: 'Bobby Rivera · USER · bob' }])
    form('studioShareByName', { target, recipient: recipients[0].id, allowInsert: true, allowEdit: false,
      allowDelete: false, removeGrant: false, approveRelease: false })
    form('studioRequestPublication', { selection: 'arrivals/2/new', publisherId: 'alice', withdraw: false, confirmRequest: true })
    expect(owner('studio', 'erd', 'arrivals').draft.active || 0).toBe(0)
    const arrivalsTable = 'studio_arrivals_' + arrivals.draft.definition.tables[0].name
    expect(tables('bob')).not.toContain(arrivalsTable)
    await command(h, 'studio')
    await see('Review publication requests')
    await key('END')
    await press(h, () => setup.mockInput.pressArrow('up'))
    await press(h, () => setup.mockInput.pressArrow('up'))
    await enter()
    await see('Publication request')
    await enter()
    await see('from second-builder')
    await enter()
    const submit = () => press(h, () => setup.mockInput.pressKey('s', { ctrl: true }))
    await submit()
    const proposal = await see('Requested by second-builder')
    expect(proposal).toContain('USER bob')
    await enter()
    await see('Decision *')
    await enter()
    await see('Publish this revision')
    await type('Publish this revision')
    await waitFor(h, frame => frame.includes('1 shown') && frame.includes('Publish this revision') && !frame.includes('Decline this request') && !frame.includes('Leave pending'))
    await enter()
    await submit()
    await see('Published revision 2.')
    expect(owner('studio', 'erd', 'arrivals').draft.active).toBe(2)
    expect(tables('bob')).toContain(arrivalsTable)
    const permissions = owner('studio', 'permissions', 'bob').options
    expect(permissions).toHaveLength(2)
    const insert = permissions.find((p: { label: string }) => p.label.includes('Stop adding records'))
    expect(insert.label).toContain('USER bob')
    expect(cli('studio', 'permissions', 'bob').options).toHaveLength(0)
    form('studioRemoveAccess', { permission: insert.id, approveRelease: false })
    const restricted = owner('studio', 'erd', 'arrivals').draft
    expect(restricted.definition.grants[0].rights).toEqual(['READ'])
    expect(restricted.revision).toBe(3)
    expect(restricted.active).toBe(2)
    expect(list().some((draft: { definition: { name: string } }) => draft.definition.name === 'arrivals')).toBeFalse()

    await enter()
    cli('process', 'run', 'studioNewProcess', '--no-prompt', '--values-json', JSON.stringify({
      startOn: 'warehouse/1/pallet/update/units', actionLabel: 'Add spare units', approveRelease: false,
    }))
    const processDraft = cli('studio', 'erd', 'warehouse').draft
    expect(processDraft.revision).toBe(2)
    const processKey = processDraft.definition.processes.at(-1).name
    store.push(new ProcessScreen(store, 'studioEditStep', { values: {
      place: 'warehouse/2/' + processKey + '/1', change: 'REPLACE', operation: 'ADD',
      column: 'warehouse/2/pallet/units', copyFrom: 'warehouse/2/pallet/cases',
    } }))
    await see('Process and step')
    await submit()
    expect(await see('Add column Cases to Units')).toContain('Add spare units')
    await enter()
    await see('Publish this revision')
    await submit()
    await see('Draft retained')
    const updated = cli('studio', 'erd', 'warehouse').draft
    expect(updated.active).toBe(1)
    expect(updated.revision).toBe(3)
    expect(updated.definition.processes.at(-1).steps).toEqual([{ op: 'ADD', field: 'units', value: '@cases' }])
    expect(run('alice', '-O', 'table', 'studio', 'erd', 'warehouse')).toContain('Add column Cases to Units')

    await enter()
    cli('process', 'run', 'studioEditColumn', '--no-prompt', '--values-json', JSON.stringify({
      column: 'warehouse/3/delivery/reference', newLabel: 'Receiving reference', requiredMode: 'KEEP',
      searchMode: 'KEEP', indexMode: 'NONE', approveRelease: false,
    }))
    cli('process', 'run', 'studioAddLink', '--no-prompt', '--values-json', JSON.stringify({
      linkTable: 'warehouse/4/check', linkTo: 'host:appointment', columnLabel: 'Appointment',
      requiredColumn: false, oneToOne: true, approveRelease: false,
    }))
    store.push(new ProcessScreen(store, 'studioPlaceApp', { values: { design: 'warehouse/5', placement: 'app:operations' } }))
    await see('Show in')
    await submit()
    const changes = await see('Navigation · operations')
    expect(changes).toContain('Receiving reference')
    expect(changes).toContain('appointment — one-to-one — check.link1')
    await enter()
    await see('Publish this revision')
    await submit()
    await see('Draft retained')
    const placed = cli('studio', 'erd', 'warehouse').draft
    expect(placed.definition.parent).toBe('operations')
    expect(placed.revision).toBe(6)
    expect(placed.active).toBe(1)

    await enter()
    const runForm = (name: string, values: Record<string, unknown>) =>
      cli('process', 'run', name, '--no-prompt', '--values-json', JSON.stringify({ ...values, approveRelease: false }))
    runForm('studioNewTable', {
      tableLabel: 'Storage locations',
      columnRows: ['Lot', 'Depot', 'Bin'].map(columnLabel => ({ columnLabel, columnType: 'Text', requiredColumn: true })),
    })
    const storage = list().find((d: { definition: { label: string } }) => d.definition.label === 'Storage locations')
    const app = storage.definition.name
    const current = () => cli('studio', 'erd', app).draft
    const table = current().definition.tables[0]
    expect(table.fields.map((f: { label: string }) => f.label)).toEqual(['Lot', 'Depot', 'Bin'])
    expect(table.fields.every((f: { required: boolean }) => f.required)).toBe(true)
    const indexTable = app + '/1/' + table.name
    store.push(new ProcessScreen(store, 'studioAddIndex', { values: { indexTable, uniqueIndex: true } }))
    await see('1 · Column')
    await key('TAB')
    await key('TAB')
    await enter()
    const first = await see('Depot · Storage locations')
    expect(first).not.toContain('Reference · Deliveries')
    await type('Depot')
    expect(await see('1 shown')).toContain('Depot · Storage locations')
    await enter()
    await key('F7')
    await see('2 · Column')
    await enter()
    await see('Bin · Storage locations')
    await type('Bin')
    expect(await see('1 shown')).toContain('Bin · Storage locations')
    await enter()
    await key('F7')
    await see('3 · Column')
    await key('F8')
    await see('Remove row 3')
    await key('y')
    await waitFor(h, f => !f.includes('3 · Column'), 5000)
    await submit()
    await see('Add unique index on Storage locations (Depot, Bin)')
    await enter()
    await see('Publish this revision')
    await submit()
    await see('Draft retained')
    const updatedTable = current().definition.tables[0]
    expect(updatedTable.indexes).toEqual([{ fields: [table.fields[1].name, table.fields[2].name], unique: true }])
    expect(current().active || 0).toBe(0)
    runForm('studioChangeIndex', { existingIndex: app + '/2/' + table.name + '/1', indexChange: 'Remove this index' })
    expect(current().definition.tables[0].indexes ?? []).toHaveLength(0)
    runForm('studioAddIndex', { indexTable: app + '/3/' + table.name, uniqueIndex: false,
      indexRows: [{ indexColumn: 'Bin' }, { indexColumn: 'Depot' }],
    })
    expect(current().definition.tables[0].indexes).toEqual([{ fields: [table.fields[2].name, table.fields[1].name], unique: false }])
    runForm('studioAddTable', { app: app + '/4', tableLabel: 'Zones', columnRows: [{ columnLabel: 'Zone' }] })
    expect(current().definition.tables[1].label).toBe('Zones')
    expect(() => runForm('studioAddIndex', { indexTable, uniqueIndex: false, indexRows: [{ indexColumn: 'Lot' }] })).toThrow()
    expect(current().revision).toBe(5)
    await enter()
    runForm('studioNewTable', { tableLabel: 'Shipping lanes', columnRows: [{ columnLabel: 'Code' }] })
    const lanes = list().find((d: { definition: { label: string } }) => d.definition.label === 'Shipping lanes')
    const laneKey = lanes.definition.name
    const labelTarget = laneKey + '/1/table/' + lanes.definition.tables[0].name
    store.push(new ProcessScreen(store, 'studioChangeLabel', { values: { labelTarget } }))
    await see('New display name')
    await key('TAB')
    await type('Dock lanes')
    await submit()
    expect(await see('Private revision 2')).toContain('Dock lanes')
    await enter()
    await see('Publish this revision')
    await submit()
    await see('Draft retained')
    const laneDraft = () => cli('studio', 'erd', laneKey).draft
    expect(laneDraft().definition.tables[0]).toEqual({ ...lanes.definition.tables[0], label: 'Dock lanes' })
    expect(() => runForm('studioChangeLabel', { labelTarget, newLabel: 'Stale' })).toThrow()
    runForm('studioChangeLabel', { labelTarget: laneKey + '/2/app/' + laneKey, newLabel: 'Shipping plan' })
    const renamed = laneDraft()
    expect(renamed.revision).toBe(3)
    expect(renamed.active || 0).toBe(0)
    expect(renamed.definition.label).toBe('Shipping plan')
    expect(renamed.definition.tables[0].label).toBe('Dock lanes')
    expect(JSON.parse(run('bob', '-O', 'json', 'studio', 'list')).drafts).toHaveLength(0)
  } finally {
    store.dispose()
    setup.renderer.destroy()
    delete process.env.QQQ_TOKEN
  }
})
