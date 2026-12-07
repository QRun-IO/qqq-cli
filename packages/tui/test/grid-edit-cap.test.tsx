/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { UNDO_LIMIT } from '../src/edit-guard'
import { resetGadgets } from './fake-edit'
import { command, isolate, press, startTui, waitFor, type Harness } from './helpers'

let h: Harness | undefined
beforeAll(() => isolate())
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

test('the undo stack keeps the last 20 changes of the session', async () => {
  resetGadgets()
  h = await startTui(120, 36)
  await command(h, 'open gadget')
  await waitFor(h, (x) => x.includes('Widget'))
  await press(h, () => h!.setup.mockInput.pressArrow('right'))
  for (let i = 0; i < UNDO_LIMIT + 2; i++) {
    await press(h, () => h!.setup.mockInput.typeText('i'))
    await press(h, () => h!.setup.mockInput.typeText(String(i % 10)))
    await press(h, () => h!.setup.mockInput.pressEnter())
    await waitFor(h, () => h!.store.undoStack.length === Math.min(i + 1, UNDO_LIMIT) && !(h!.store.screen as unknown as { edit?: unknown }).edit)
  }
  expect(UNDO_LIMIT).toBe(20)
  expect(h.store.undoStack.length).toBe(20)
}, 60000)
