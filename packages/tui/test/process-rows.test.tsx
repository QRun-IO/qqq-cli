/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { FormSession, type PossibleValue } from '@qrun-io/qqq-core'
import { PickerOverlay } from '../src/overlays/picker'
import type { AppStore } from '../src/store'

test('typing invalidates the previous result before debounce or a late response can select it', async () => {
  const picked: PossibleValue[] = []
  const store = { bump() {}, closeOverlay() {} } as unknown as AppStore
  const session = new FormSession({ baseUrl: 'http://qqq.test', fetch, fields: [], scope: { process: 'pick' } })
  const replies: Array<(values: PossibleValue[]) => void> = []
  session.options = async () => new Promise(resolve => replies.push(resolve))
  const picker = new PickerOverlay(store, session, 'item', o => { if (o) picked.push(o) })
  const enter = () => picker.onKey({ name: 'return', sequence: '\r' })
  const key = (name: string) => picker.onKey({ name, sequence: name })
  replies.shift()!([{ label: 'Lot', id: 'lot' }])
  await Bun.sleep(0)
  expect(picker.options[0]?.id).toBe('lot')
  key('b')
  enter()
  expect(picked).toEqual([])
  picker.fetch()
  key('i')
  replies.shift()!([{ label: 'Box', id: 'box' }])
  await Bun.sleep(0)
  enter()
  expect(picked).toEqual([])
  picker.fetch()
  replies.shift()!([{ label: 'Bin', id: 'bin' }])
  await Bun.sleep(0)
  enter()
  expect(picked).toEqual([{ label: 'Bin', id: 'bin' }])
})
