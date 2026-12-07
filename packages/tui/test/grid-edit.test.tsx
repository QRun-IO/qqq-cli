/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Editing a grid cell in place, the conflict check on every save (grid, form, undo) and undo of the
 * last change, against the fake gadget table (test/fake-edit.ts).
 */

import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { gadgets, resetGadgets, serverDelete, serverEdit } from './fake-edit'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
beforeAll(() => isolate())
beforeEach(() => resetGadgets())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

const key = (k: string, mods?: { ctrl?: boolean; shift?: boolean }) => press(h!, () => h!.setup.mockInput.pressKey(k, mods))
const type = (t: string) => press(h!, () => h!.setup.mockInput.typeText(t))
const right = (n = 1) => (async () => { for (let i = 0; i < n; i++) await press(h!, () => h!.setup.mockInput.pressArrow('right')) })()
const arrow = (d: 'up' | 'down') => press(h!, () => h!.setup.mockInput.pressArrow(d))
const enter = () => press(h!, () => h!.setup.mockInput.pressEnter())
const tab = (shift = false) => press(h!, () => h!.setup.mockInput.pressTab(shift ? { shift: true } : undefined))
const esc = () => press(h!, () => h!.setup.mockInput.pressEscape())
const sent = (method: string, path: string) => h!.log.requests.filter((r) => r.method === method && r.path === path).map((r) => r.body)
const count = (method: string, path: string) => sent(method, path).length

async function openGrid(): Promise<string> {
  h = await startTui(120, 36)
  await command(h, 'open gadget')
  return waitFor(h, (x) => x.includes('Widget') && x.includes('Doohickey'))
}

test('i edits the text cell in place, Enter saves through update, and the row shows the new value without a reload', async () => {
  await openGrid()
  const queries = count('POST', '/table/gadget/query')
  await right()
  let f = await type('i')
  expect(f).toContain('editing Name')
  await type('!')
  await enter()
  f = await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ name: 'Widget!' }])
  expect(f).toContain('Widget!')
  expect(f).not.toContain('editing Name')
  // the conflict check read the record just before; the grid was not reloaded
  expect(count('GET', '/table/gadget/1')).toBe(1)
  expect(count('POST', '/table/gadget/query')).toBe(queries)
  expect(h!.store.screen?.kind).toBe('table')
  expect((h!.store.screen as unknown as { colCursor: number }).colCursor).toBe(1)
})

test('Ctrl+E starts the edit too, and Esc cancels without any request', async () => {
  await openGrid()
  await right()
  let f = await key('e', { ctrl: true })
  expect(f).toContain('editing Name')
  await type('xyz')
  f = await esc()
  expect(f).not.toContain('editing Name')
  expect(f).not.toContain('Widgetxyz')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
  expect(count('GET', '/table/gadget/1')).toBe(0)
})

test('a cell that cannot be edited refuses and says why', async () => {
  await openGrid()
  // the primary key
  let f = await type('i')
  expect(f).toContain('primary key')
  expect(f).not.toContain('editing')
  // a field the server sets (Serial is the last column)
  await right(5)
  f = await type('i')
  expect(f).toContain('is not editable')
  expect(f).not.toContain('editing')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('a table without the edit permission refuses', async () => {
  await openGrid()
  const screen = h!.store.screen as unknown as { meta: { editPermission?: boolean } }
  screen.meta = { ...screen.meta, editPermission: false }
  await right()
  const f = await type('i')
  expect(f).toContain('you may not edit records of this table')
})

test('Tab saves and moves to the next editable cell, which is edited next; Shift+Tab goes back', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  let f = await tab()
  await waitFor(h!, (x) => x.includes('editing Status'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ name: 'Widget!' }])
  f = await type('?')
  f = await tab()
  await waitFor(h!, (x) => x.includes('editing Qty'))
  expect(sent('PATCH', '/table/gadget/1').at(-1)).toEqual({ status: 'Draft?' })
  f = await tab(true)
  await waitFor(h!, (x) => x.includes('editing Status'))
  f = await esc()
  expect(f).not.toContain('editing')
  expect(gadgets[0]).toMatchObject({ name: 'Widget!', status: 'Draft?' })
})

test('Tab on the last editable cell stops; unchanged cells send nothing', async () => {
  await openGrid()
  await right(4)
  await type('i')
  expect(await tab()).toContain('no editable cell further right')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('Down saves and edits the same column on the next row', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  await arrow('down')
  await waitFor(h!, (x) => x.includes('editing Name'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ name: 'Widget!' }])
  expect((h!.store.screen as unknown as { cursor: { index: number } }).cursor.index).toBe(1)
  await type('?')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 2'))
  expect(gadgets[1]!.name).toBe('Gizmo?')
})

test('a boolean cell toggles with Space and saves', async () => {
  await openGrid()
  await right(4)
  let f = await type('i')
  expect(f).toContain('editing Active')
  f = await press(h!, () => h!.setup.mockInput.pressKey(' '))
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ active: true }])
})

test('a refused save keeps the editor open with the server error on the status line, and a corrected value saves', async () => {
  await openGrid()
  await right()
  await type('i')
  await key('u', { ctrl: true })
  await type('boom')
  await enter()
  let f = await waitFor(h!, (x) => x.includes('Name may not be boom.'))
  expect(f).toContain('! Name may not be boom.')
  expect((h!.store.screen as unknown as { edit?: unknown }).edit).toBeDefined()
  expect(h!.store.flashText?.kind).toBe('error')
  expect(gadgets[0]!.name).toBe('Widget')
  // still the editor, with what was typed
  expect(f).toContain('boom')
  await key('u', { ctrl: true })
  await type('Fine')
  await enter()
  f = await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  expect(gadgets[0]!.name).toBe('Fine')
})

test('a required field cannot be saved empty', async () => {
  await openGrid()
  await right()
  await type('i')
  await key('u', { ctrl: true })
  await enter()
  const f = await press(h!, () => undefined)
  expect(f).toContain('! Name: is required')
  expect((h!.store.screen as unknown as { edit?: unknown }).edit).toBeDefined()
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('F1 help and the F9 menu list the keys', async () => {
  await openGrid()
  let f = await key('F1')
  expect(f).toContain('Ctrl+E')
  expect(f).toContain('Ctrl+Z')
  await esc()
  // the grid's own menu entries (F9 Context) and the Work entries (found by typing in the menu)
  const entries = (h!.store.screen as unknown as { menu(): Array<{ label: string; key?: string }> }).menu()
  expect(entries.find((e) => e.label.startsWith('Edit the cell in place'))?.key).toBe('i Ctrl+E')
  f = await key('F9')
  f = await type('undo')
  expect(f).toContain('Undo the last change')
  expect(f).toContain('Undo history')
})

// ---- the conflict check ----

test('a record changed on the server between load and save shows the dialog with the changed field', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverEdit(1, { status: 'Closed' })
  await enter()
  const f = await waitFor(h!, (x) => x.includes('Changed on the server'))
  expect(f).toContain('Status: Draft -> Closed')
  expect(f).not.toContain('Name:')
  expect(f).toContain('Save mine anyway')
  expect(f).toContain('Reload (discard mine)')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('Save mine anyway writes only the fields the user changed', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverEdit(1, { status: 'Closed' })
  await enter()
  await waitFor(h!, (x) => x.includes('Changed on the server'))
  await type('s')
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ name: 'Widget!' }])
  expect(gadgets[0]).toMatchObject({ name: 'Widget!', status: 'Closed' })
})

test('the dialog marks a field the user changed too', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverEdit(1, { name: 'Other' })
  await enter()
  const f = await waitFor(h!, (x) => x.includes('Changed on the server'))
  expect(f).toContain('* Name: Widget -> Other')
  expect(f).toContain('you changed it to Widget!')
})

test('Reload discards the change and shows the server row', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverEdit(1, { name: 'Renamed' })
  await enter()
  await waitFor(h!, (x) => x.includes('Changed on the server'))
  await type('r')
  const f = await waitFor(h!, (x) => x.includes('Renamed'))
  expect(f).not.toContain('Widget!')
  expect(f).not.toContain('editing')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('Cancel goes back to editing', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverEdit(1, { status: 'Closed' })
  await enter()
  await waitFor(h!, (x) => x.includes('Changed on the server'))
  const f = await esc()
  expect(f).not.toContain('Changed on the server')
  expect(f).toContain('editing Name')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('a record deleted meanwhile is reported and nothing is saved', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('!')
  serverDelete(1)
  await enter()
  const f = await waitFor(h!, (x) => x.includes('was deleted'))
  expect(f).toContain('Nothing was saved')
  expect(count('PATCH', '/table/gadget/1')).toBe(0)
})

test('the edit form saves through the conflict check too: an unchanged record saves without a dialog', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update gadget 2')
  await waitFor(h, (x) => x.includes('Edit Gadget 2') && x.includes('Gizmo'))
  await type('!')
  await key('s', { ctrl: true })
  const f = await waitFor(h, (x) => x.includes('saved Gadget 2'))
  expect(f).not.toContain('Changed on the server')
  expect(sent('PATCH', '/table/gadget/2')).toEqual([{ name: 'Gizmo!' }])
  expect(count('GET', '/table/gadget/2')).toBe(2)
})

test('the edit form asks when the record changed after it was opened; Reload starts the form over from the server', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update gadget 2')
  await waitFor(h, (x) => x.includes('Edit Gadget 2') && x.includes('Gizmo'))
  await type('!')
  serverEdit(2, { qty: 99 })
  await key('s', { ctrl: true })
  let f = await waitFor(h, (x) => x.includes('Changed on the server'))
  expect(f).toContain('Qty: 7 -> 99')
  await type('r')
  f = await waitFor(h, (x) => x.includes('99') && x.includes('Edit Gadget 2'))
  expect(f).not.toContain('Gizmo!')
  expect(count('PATCH', '/table/gadget/2')).toBe(0)
  expect(h.store.screen?.kind).toBe('form')
})

test('the form saves its own changes anyway when asked', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update gadget 2')
  await waitFor(h, (x) => x.includes('Edit Gadget 2') && x.includes('Gizmo'))
  await type('!')
  serverEdit(2, { qty: 99 })
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('Changed on the server'))
  await type('s')
  await waitFor(h, (x) => x.includes('saved Gadget 2'))
  expect(sent('PATCH', '/table/gadget/2')).toEqual([{ name: 'Gizmo!' }])
  expect(gadgets[1]).toMatchObject({ name: 'Gizmo!', qty: 99 })
})

// ---- undo ----

test('Ctrl+Z puts the previous value back through update, refreshes the grid and says what it did', async () => {
  await openGrid()
  await right(2)
  await type('i')
  await key('u', { ctrl: true })
  await type('Open')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  expect(gadgets[0]!.status).toBe('Open')
  const f = await key('z', { ctrl: true })
  const after = await waitFor(h!, (x) => x.includes('undid Status on Widget (was Open, now Draft)'))
  expect(sent('PATCH', '/table/gadget/1')).toEqual([{ status: 'Open' }, { status: 'Draft' }])
  expect(gadgets[0]!.status).toBe('Draft')
  expect(after).toContain('Draft')
  expect(f).toBeDefined()
})

test(':undo does the same, and says so when there is nothing to undo', async () => {
  await openGrid()
  await command(h!, 'undo')
  await waitFor(h!, (x) => x.includes('nothing to undo'))
  await right()
  await type('i')
  await type('!')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  await command(h!, 'undo')
  await waitFor(h!, (x) => x.includes('undid Name on Widget! (was Widget!, now Widget)'))
  expect(gadgets[0]!.name).toBe('Widget')
  expect(h!.store.undoStack.length).toBe(1)
})

test('undo after the field was changed again on the server asks first', async () => {
  await openGrid()
  await right(2)
  await type('i')
  await key('u', { ctrl: true })
  await type('Open')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  serverEdit(1, { status: 'Shipped' })
  await key('z', { ctrl: true })
  const f = await waitFor(h!, (x) => x.includes('Changed on the server'))
  expect(f).toContain('Status: Open -> Shipped')
  expect(gadgets[0]!.status).toBe('Shipped')
  await type('s')
  await waitFor(h!, (x) => x.includes('undid Status on Widget'))
  expect(gadgets[0]!.status).toBe('Draft')
})

test(':undo list shows the stack newest first and undoes the chosen entry', async () => {
  await openGrid()
  await right()
  await type('i')
  await type('1')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 1'))
  await arrow('down')
  await type('i')
  await type('2')
  await enter()
  await waitFor(h!, (x) => x.includes('saved Gadget 2'))
  await command(h!, 'undo list')
  const f = await waitFor(h!, (x) => x.includes('Undo history'))
  expect(f.indexOf('Name on Gizmo2')).toBeGreaterThan(-1)
  expect(f.indexOf('Name on Gizmo2')).toBeLessThan(f.indexOf('Name on Widget1'))
  await arrow('down')
  await enter()
  await waitFor(h!, (x) => x.includes('undid Name on Widget1'))
  expect(gadgets[0]!.name).toBe('Widget')
  expect(gadgets[1]!.name).toBe('Gizmo2')
})
