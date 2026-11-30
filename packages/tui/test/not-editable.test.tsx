/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Fields that are not editable on the record forms. On the edit form: shown read-only with their
 * values, passed over by the cursor, never sent. On a form that creates a record: one that was given
 * a value (a preset, a new child's link to its parent) is an input and is sent; the others are shown
 * as what the server will set. A save the server refuses puts each message by its field and keeps
 * what was typed; a write the server refuses with 403 shows its message.
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { FormSession, type FieldMeta } from '@qrun-io/qqq-core'
import { FormEditor, SET_BY_SERVER } from '../src/screens/form'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

const key = (k: string, mods?: { ctrl?: boolean }) => press(h!, () => h!.setup.mockInput.pressKey(k, mods))
const type = (t: string) => press(h!, () => h!.setup.mockInput.typeText(t))
const arrow = (d: 'up' | 'down') => press(h!, () => h!.setup.mockInput.pressArrow(d))
const tab = () => press(h!, () => h!.setup.mockInput.pressTab())
const editor = () => (h!.store.screen as unknown as { editor: FormEditor }).editor
const sent = (method: string, path: string) => h!.log.requests.filter((r) => r.method === method && r.path === path).map((r) => r.body)

test('the edit form shows fields that are not editable read-only with their values, the cursor passes over them, and a save sends only what was changed', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update ticket 1')
  const f = await waitFor(h, (x) => x.includes('Edit Ticket 1') && x.includes('Printer jam'))
  // every visible field is a row, in section order; the hidden one is not
  expect(editor().names).toEqual(['id', 'subject', 'status', 'note', 'pin', 'createDate'])
  expect(f).not.toContain('Internal')
  // the read-only rows carry their values where an input would be, and say why they take none
  expect(f).toMatch(/Id\s+1\s+not editable/)
  expect(f).toMatch(/Status\s+OPEN\s+not editable/)
  expect(f).toMatch(/Create Date\s+2026-01-0\d \d\d:\d\d(:\d\d)?( [AP]M)?\s+not editable/)
  // a REVEAL value stays behind its mask, as on the record view
  expect(f).toMatch(/Pin\s+•+\s+not editable/)
  expect(f).not.toContain('4711')
  // a required mark is for fields the person fills in
  expect(f).toMatch(/Subject\s+\*/)
  expect(f).not.toMatch(/Status\s+\*/)
  // the cursor starts on the first input and passes over the read-only rows in both directions
  expect(editor().current).toBe('subject')
  await arrow('up')
  expect(editor().current).toBe('subject')
  await arrow('down')
  expect(editor().current).toBe('note')
  await arrow('down')
  expect(editor().current).toBe('note')
  await tab()
  expect(editor().current).toBe('note')
  await arrow('up')
  expect(editor().current).toBe('subject')
  await arrow('down')
  // no key changes a read-only row, even with the cursor put on it
  editor().index = editor().names.indexOf('status')
  await type('X')
  await key('backspace')
  expect(editor().session.values.status).toBe('OPEN')
  expect(editor().dirty()).toBe(false)
  await press(h, () => h!.setup.mockInput.pressEnter())
  expect(editor().current).toBe('note')
  await type('!')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('saved Ticket 1'))
  expect(sent('PATCH', '/table/ticket/1')).toEqual([{ note: 'tray 2!' }])
})

test('a save the server refuses puts each message by its field, read-only ones too, and keeps what was typed', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update ticket 1')
  await waitFor(h, (x) => x.includes('Edit Ticket 1') && x.includes('Printer jam'))
  await key('u', { ctrl: true })
  await type('refuse')
  await arrow('down')
  await type('!')
  await key('s', { ctrl: true })
  let f = await waitFor(h, (x) => x.includes('Error updating Ticket'))
  expect(h.store.screen?.kind).toBe('form')
  expect(f).toMatch(/Subject\s+\*\s+refuse\s+! Subject may not be refuse\./)
  expect(f).toMatch(/Status\s+OPEN\s+! Status cannot be changed\./)
  expect(f).toContain('Error updating Ticket: Subject may not be refuse. and Status cannot be changed.')
  // the other input is as it was typed, and the cursor is on the first field the person can correct
  expect(f).toMatch(/Note\s+tray 2!/)
  expect(editor().current).toBe('subject')
  expect(sent('PATCH', '/table/ticket/1')).toEqual([{ subject: 'refuse', note: 'tray 2!' }])
  // a refusal that names only a field the person cannot change: the cursor goes to that row, so it is on the screen
  await key('u', { ctrl: true })
  await type('locked')
  await key('s', { ctrl: true })
  f = await waitFor(h, (x) => x.includes('Error updating Ticket: Status cannot be changed.'))
  expect(editor().current).toBe('status')
  expect(f).toMatch(/Status\s+OPEN\s+! Status cannot be changed\./)
  expect(f).toMatch(/Subject\s+\*\s+locked/)
  // corrected, the same form saves, with everything typed along the way
  await arrow('up')
  expect(editor().current).toBe('subject')
  await key('u', { ctrl: true })
  await type('Paper tray')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('saved Ticket 1'))
  expect(sent('PATCH', '/table/ticket/1').at(-1)).toEqual({ subject: 'Paper tray', note: 'tray 2!' })
})

test('the create form shows what the server will set, asks only for the rest, and sends only that', async () => {
  h = await startTui(120, 36)
  await command(h, 'table create ticket')
  const f = await waitFor(h, (x) => x.includes('New Ticket') && x.includes('Subject'))
  expect(editor().names).toEqual(['id', 'subject', 'status', 'note', 'pin', 'createDate'])
  for (const label of ['Id', 'Status', 'Pin', 'Create Date']) expect(f).toMatch(new RegExp(`${label}\\s+\\(set by the server\\)`))
  expect(SET_BY_SERVER).toBe('(set by the server)')
  expect(editor().current).toBe('subject')
  expect(editor().inputs).toEqual(['subject', 'note'])
  await type('Hello')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('created Ticket 12'))
  expect(sent('POST', '/table/ticket')).toEqual([{ subject: 'Hello' }])
})

test('a create opened with a value for a field that is not editable has it as an input and sends it', async () => {
  h = await startTui(120, 36)
  await command(h, 'table create ticket -s status=CLOSED')
  const f = await waitFor(h, (x) => x.includes('New Ticket') && x.includes('CLOSED'))
  expect(f).not.toContain('is not editable')
  // the given field takes input like any other (it is required, and marked so); the rest of what the server sets stays as rows
  expect(editor().inputs).toEqual(['subject', 'status', 'note'])
  expect(f).toMatch(/Status\s+\*\s+CLOSED/)
  for (const label of ['Id', 'Pin', 'Create Date']) expect(f).toMatch(new RegExp(`${label}\\s+\\(set by the server\\)`))
  expect(editor().current).toBe('subject')
  await type('Hello')
  await arrow('down')
  expect(editor().current).toBe('status')
  await type('!')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('created Ticket 12'))
  expect(sent('POST', '/table/ticket')).toEqual([{ subject: 'Hello', status: 'CLOSED!' }])
})

test('a copy starts without the values the server sets and sends none of them', async () => {
  h = await startTui(120, 36)
  await command(h, 'table get ticket 1')
  await waitFor(h, (x) => x.includes('Printer jam') && h!.store.screen?.kind === 'record')
  await key('c')
  const f = await waitFor(h, (x) => x.includes('Copy Ticket') && x.includes('Printer jam'))
  for (const label of ['Id', 'Status', 'Pin', 'Create Date']) expect(f).toMatch(new RegExp(`${label}\\s+\\(set by the server\\)`))
  expect(f).not.toContain('OPEN')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('created Ticket 12'))
  expect(sent('POST', '/table/ticket')).toEqual([{ subject: 'Printer jam', note: 'tray 2' }])
})

test('a child whose link to its parent is not editable is offered from the parent, opens with the link filled in, and is sent with it', async () => {
  h = await startTui(130, 44)
  await command(h, 'table get ticket 1')
  await waitFor(h, (x) => x.includes('Ticket Note (0)'))
  const rec = h.store.screen as unknown as { groups: unknown[]; newChild(g: unknown): void; newChildRefusal(g: unknown): string | undefined; currentAssociation(): unknown; fkeys(): Record<number, string | null> }
  expect(rec.newChildRefusal(rec.groups[0])).toBeUndefined()
  // with the cursor on the child list, F7 is labelled NewChild
  rec.currentAssociation = () => rec.groups[0]
  expect(rec.fkeys()[7]).toBe('NewChild')
  rec.newChild(rec.groups[0])
  const f = await waitFor(h, (x) => x.includes('New Ticket Note') && x.includes('Text'))
  expect(h.store.flashText?.kind).not.toBe('error')
  expect(f).toMatch(/Ticket\s+1/)
  expect(editor().inputs).toEqual(['ticketId', 'text'])
  await arrow('down')
  expect(editor().current).toBe('text')
  await type('called back')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('created Ticket Note 5'))
  expect(sent('POST', '/table/ticketNote')).toEqual([{ ticketId: 1, text: 'called back' }])
})

test('the link of an existing child is read-only on its edit form and is never sent', async () => {
  h = await startTui(120, 36)
  await command(h, 'table update ticketNote 5')
  const f = await waitFor(h, (x) => x.includes('Edit Ticket Note 5') && x.includes('old'))
  expect(f).toMatch(/Ticket\s+1\s+not editable/)
  expect(editor().inputs).toEqual(['text'])
  expect(editor().current).toBe('text')
  // no key changes the link, even with the cursor put on it
  editor().index = editor().names.indexOf('ticketId')
  await type('9')
  expect(editor().session.values.ticketId).toBe(1)
  editor().index = editor().names.indexOf('text')
  await type('er')
  await key('s', { ctrl: true })
  await waitFor(h, (x) => x.includes('saved Ticket Note 5'))
  expect(sent('PATCH', '/table/ticketNote/5')).toEqual([{ text: 'older' }])
})

test('a 403 the server answers a write with is shown as its message; a delete the table does not take is not sent', async () => {
  h = await startTui(120, 36)
  await command(h, 'table get ticket 1')
  await waitFor(h, (x) => x.includes('Printer jam') && h!.store.screen?.kind === 'record')
  await key('d')
  await waitFor(h, (x) => x.includes('Delete Ticket 1'))
  await key('y')
  await waitFor(h, (x) => x.includes('Records of Ticket cannot be deleted.'))
  expect(h.store.screen?.kind).toBe('record')
  await press(h, () => h!.setup.mockInput.pressEscape())
  // ro lists no TABLE_DELETE: the command line of the terminal UI refuses before asking or sending
  await command(h, 'table delete ro 1')
  await waitFor(h, (x) => x.includes('you may not delete records of this table'))
  expect(h.log.requests.some((r) => r.method === 'DELETE' && r.path.startsWith('/table/ro'))).toBe(false)
})

test('read-only rows at either end of a long form scroll into view with the nearest input', async () => {
  h = await startTui(120, 36)
  const field = (name: string, isEditable = true): FieldMeta => ({ name, label: name, type: 'STRING', isEditable })
  const fields = [field('r1', false), field('a'), field('b'), field('c'), field('d'), field('r2', false), field('r3', false)]
  const session = new FormSession({ baseUrl: 'http://fake.test', fetch: h.store.client!.fetch, scope: { table: 'x' }, fields, initialValues: { r1: 'one', r2: 'two' } })
  const form = new FormEditor(h.store, session, fields.map((f) => f.name))
  expect(form.current).toBe('a')
  form.render(80, 3, true)
  expect(form.top).toBe(0)
  for (let i = 0; i < 3; i++) form.move(1)
  expect(form.current).toBe('d')
  form.render(80, 3, true)
  // d is the last input: the two read-only rows after it are on the screen with it
  expect(form.top).toBe(4)
  form.move(8)
  expect(form.current).toBe('d')
  form.move(-8)
  expect(form.current).toBe('a')
  form.render(80, 3, true)
  // a is the first input: the read-only row before it is on the screen with it
  expect(form.top).toBe(0)
  // a form with nothing to type into keeps its cursor still
  const locked = new FormEditor(h.store, new FormSession({ baseUrl: 'http://fake.test', fetch: h.store.client!.fetch, scope: { table: 'x' }, fields: [field('r1', false), field('r2', false)] }), ['r1', 'r2'])
  locked.move(1)
  expect(locked.index).toBe(0)
  expect(locked.inputs).toEqual([])
})
