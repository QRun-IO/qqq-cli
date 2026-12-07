/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { conflictLines, findConflicts, sameValue, serverChanges, undoneText, valueText, type UndoEntry } from '../src/edit-guard'

test('values compare as text: null, undefined and empty are the same; numbers and their text are the same', () => {
  expect(valueText(null)).toBe('')
  expect(valueText(undefined)).toBe('')
  expect(valueText({ a: 1 })).toBe('{"a":1}')
  expect(sameValue(null, '')).toBe(true)
  expect(sameValue(undefined, null)).toBe(true)
  expect(sameValue(5, '5')).toBe(true)
  expect(sameValue(true, 'true')).toBe(true)
  expect(sameValue('a', 'A')).toBe(false)
  expect(sameValue(0, '')).toBe(false)
  expect(sameValue(false, null)).toBe(false)
})

test('serverChanges lists the starting fields whose server value differs, and skips fields the start has no value for', () => {
  const start = { id: 1, name: 'A', status: null, qty: 5, note: undefined }
  expect(serverChanges(start, { id: 1, name: 'A', status: '', qty: '5', note: 'new' })).toEqual([])
  expect(serverChanges(start, { id: 1, name: 'B', status: 'Open', qty: 5 })).toEqual(['name', 'status'])
  expect(serverChanges({ qty: 5 }, {})).toEqual(['qty'])
})

test('findConflicts reports start and server values (display values when there are some) and marks the fields the user changed too', () => {
  const conflicts = findConflicts({
    start: { name: 'A', status: 'D', owner: 7 }, current: { name: 'A', status: 'O', owner: 8 }, changes: { owner: 9 },
    labels: { status: 'Status', owner: 'Owner' }, startDisplay: { owner: 'Ann' }, currentDisplay: { owner: 'Bob' }, changesDisplay: { owner: 'Cy' },
  })
  expect(conflicts).toEqual([
    { field: 'status', label: 'Status', start: 'D', server: 'O' },
    { field: 'owner', label: 'Owner', start: 'Ann', server: 'Bob', mine: 'Cy' },
  ])
  expect(conflictLines(conflicts)).toEqual(['  Status: D -> O', '* Owner: Ann -> Bob   (you changed it to Cy)'])
  expect(findConflicts({ start: { a: null }, current: { a: 'x' }, changes: {} })[0]!.start).toBe('(empty)')
  expect(findConflicts({ start: { a: 1 }, current: { a: 1 }, changes: { a: 2 } })).toEqual([])
})

test('undoneText says what was undone', () => {
  const entry: UndoEntry = { id: 1, server: 's', table: 'order', tableLabel: 'Order', primaryKey: '1', recordLabel: 'SO-1001', at: 0, changes: [{ field: 'status', label: 'Status', before: 'Draft', after: 'Open', beforeText: 'Draft', afterText: 'Open' }] }
  expect(undoneText(entry)).toBe('undid Status on SO-1001 (was Open, now Draft)')
  entry.changes.push({ field: 'qty', label: 'Qty', before: 1, after: 2, beforeText: '1', afterText: '2' })
  expect(undoneText(entry)).toBe('undid Status, Qty on SO-1001 (Status was Open, now Draft; Qty was 2, now 1)')
})
