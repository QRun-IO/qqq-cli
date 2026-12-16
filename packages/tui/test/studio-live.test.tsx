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
    expect(design).toContain('Change navigation')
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
    await enter()
    await see('Confirm')
    await key('y')
    await see('deliveries published')
    await waitFor(h, () => store.meta?.tables?.studio_deliveries_pallets?.label === 'Pallets', 12000)
    expect(cli('studio', 'erd', 'deliveries').draft.active).toBe(3)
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
    expect(JSON.parse(run('bob', '-O', 'json', 'studio', 'list')).drafts).toHaveLength(0)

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
    await waitFor(h, frame => frame.includes('Publish this revision') && !frame.includes('Decline this request') && !frame.includes('Leave pending'))
    await enter()
    await submit()
    await see('Published revision 2.')
    expect(owner('studio', 'erd', 'arrivals').draft.active).toBe(2)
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
  } finally {
    store.dispose()
    setup.renderer.destroy()
    delete process.env.QQQ_TOKEN
  }
})
