/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Performance guards: the work behind a big grid, a busy record view and a 2,000-table instance,
 * each timed as the median of 5 runs. The budgets are 5 to 20x what a developer machine needs (a floor of 50 ms for the quick ones), so a
 * busy CI machine passes and only a real regression (something gone quadratic, a cache lost) fails.
 * The measured numbers are printed; run alone with `bun run test:perf`.
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { MetaDataIndex, generateMetaData, type QueryRecord } from '@qrun-io/qqq-core'
import { TuiClient, type FieldMetaData, type TableMetaData } from '../src/client'
import { RecordScreen } from '../src/screens/record'
import { Sidebar } from '../src/screens/sidebar'
import { TableScreen, defaultColumns, layoutColumns } from '../src/screens/table'
import { fieldCell } from '../src/util/text'
import { fakeFetch } from './fake-server'
import { isolate, startTui, waitFor, type Harness } from './helpers'

beforeAll(() => isolate())

const RUNS = 5
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** The median of `RUNS` runs of `work`, in ms (after one warm-up run: the first run pays for JIT). */
async function median(work: () => unknown | Promise<unknown>): Promise<number> {
  await work()
  const times: number[] = []
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now()
    await work()
    times.push(performance.now() - t)
  }
  return times.sort((a, b) => a - b)[Math.floor(RUNS / 2)]!
}

/** Prints the measurement and fails when it is over its budget. */
function check(what: string, ms: number, budget: number): void {
  console.log(`  perf: ${what}: ${ms.toFixed(1)} ms (budget ${budget} ms)`)
  expect(ms).toBeLessThan(budget)
}

const field = (name: string, label: string, type = 'STRING', extra: Record<string, unknown> = {}) => ({ name, label, type, ...extra }) as FieldMetaData

/** A table with `n` columns of mixed types: numbers, dates, booleans, possible values and text. */
function bigTable(name: string, columns: number): TableMetaData {
  const fields: Record<string, FieldMetaData> = { id: field('id', 'Id', 'INTEGER') }
  const types = ['STRING', 'INTEGER', 'DECIMAL', 'DATE_TIME', 'BOOLEAN', 'STRING']
  for (let c = 1; c < columns; c++) fields[`c${c}`] = field(`c${c}`, `Column number ${c}`, types[c % types.length]!, c % 7 === 0 ? { possibleValueSourceName: 'status' } : {})
  return { name, label: `Big ${name}`, primaryKeyField: 'id', fields, sections: [{ name: 'all', label: 'All', tier: 'T1', fieldNames: Object.keys(fields) }] } as never
}

function bigRows(meta: TableMetaData, rows: number): QueryRecord[] {
  return Array.from({ length: rows }, (_, r) => {
    const values: Record<string, unknown> = {}
    const displayValues: Record<string, string> = {}
    for (const f of Object.values(meta.fields)) {
      const v = f.name === 'id' ? r + 1 : f.type === 'INTEGER' ? r * 7 : f.type === 'DECIMAL' ? r * 1.25 : f.type === 'BOOLEAN' ? r % 2 === 0 : f.type === 'DATE_TIME' ? '2026-03-04T10:15:30Z' : `value ${r} of ${f.name}`
      values[f.name] = v
      if (f.type === 'DECIMAL') displayValues[f.name] = (r * 1.25).toFixed(2)
    }
    return { values, displayValues, recordLabel: `Row ${r + 1}` }
  })
}

test('the grid: laying out and reading 1,000 rows x 50 columns (what a page load does with the answer)', async () => {
  const meta = bigTable('wide50', 50)
  const rows = bigRows(meta, 1000)
  const fields = defaultColumns(meta).map((n) => meta.fields[n]!)
  expect(fields.length).toBe(50)
  const ms = await median(() => {
    const cols = layoutColumns(fields, rows, 198, {})
    let n = 0
    for (const r of rows) for (const f of fields) n += fieldCell(r, f).length
    return cols.length + n
  })
  check('grid layout and cell text, 1,000 rows x 50 columns', ms, 800)
})

let h: Harness | undefined
afterEach(() => {
  h?.store.dispose()
  h?.setup.renderer.destroy()
  h = undefined
})

test('the grid: one frame of 50 columns at 200x60 through the renderer, from a 1,000-row answer', async () => {
  const meta = bigTable('wide50', 50)
  const rows = bigRows(meta, 1000)
  h = await startTui(200, 60)
  const base = fakeFetch(h.log)
  const served = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace('/qqq/v1', '')
    if (path === '/metaData/table/wide50') return Promise.resolve(json(meta))
    if (path === '/table/wide50/count') return Promise.resolve(json({ count: 10_000 }))
    if (path === '/table/wide50/query') return Promise.resolve(json({ records: rows }))
    return base(input, init)
  }) as typeof fetch
  h.store.client = new TuiClient({ server: h.store.client!.server, fetch: served, useCache: false, retry: false })
  const screen = new TableScreen(h.store, 'wide50')
  h.store.push(screen)
  await waitFor(h, () => screen.rows.length > 0 && !screen.loading, 10_000)
  const frame = h.frame()
  expect(frame).toContain('Column number 1')
  const harness = h
  const ms = await median(async () => {
    harness.store.bump()
    await harness.setup.renderOnce()
  })
  check('one grid frame, 50 columns at 200x60', ms, 250)
})

/** A record with 14 widget sections and 6 child lists of 500 rows each, as the record screen loads it. */
function busyRecord() {
  const widgets = Array.from({ length: 14 }, (_, i) => `widget${i}`)
  const child = (n: number): TableMetaData => ({ name: `child${n}`, label: `Child ${n}`, primaryKeyField: 'id', fields: { id: field('id', 'Id', 'INTEGER'), name: field('name', 'Name'), note: field('note', 'Note'), amount: field('amount', 'Amount', 'DECIMAL'), parentId: field('parentId', 'Parent', 'INTEGER') } }) as never
  const parent: TableMetaData = {
    name: 'parent', label: 'Parent', primaryKeyField: 'id',
    fields: { id: field('id', 'Id', 'INTEGER'), name: field('name', 'Name'), status: field('status', 'Status'), total: field('total', 'Total', 'DECIMAL') },
    sections: [
      { name: 'identity', label: 'Identity', tier: 'T1', fieldNames: ['id', 'name', 'status', 'total'] },
      ...widgets.map((w, i) => ({ name: `s${i}`, label: `Section ${i}`, tier: 'T2', widgetName: w })),
    ],
    associations: Array.from({ length: 6 }, (_, i) => ({ name: `children${i}`, associatedTableName: `child${i}`, join: { name: `j${i}`, leftTable: 'parent', rightTable: `child${i}` } })),
  } as never
  const associatedRecords = Object.fromEntries(Array.from({ length: 6 }, (_, c) => [`children${c}`, Array.from({ length: 500 }, (_, r) => ({ values: { id: r + 1, name: `Child ${c} row ${r}`, note: `note ${r}`.repeat(3), amount: r * 3.5, parentId: 3 }, displayValues: {}, recordLabel: `Child ${c} row ${r}` }))]))
  const store = {
    client: {
      tableMeta: async (name: string) => (name === 'parent' ? parent : child(Number(name.replace('child', '')))),
      record: async () => ({ values: { id: 3, name: 'Busy', status: 'OPEN', total: 12.5 }, recordLabel: 'Busy record', associatedRecords }),
      widget: async (name: string) => ({ type: 'html', content: `<h3>${name}</h3><p>${'A paragraph of widget text that wraps across the screen. '.repeat(6)}</p><ul>${Array.from({ length: 12 }, (_, i) => `<li>item ${i}</li>`).join('')}</ul>` }),
      server: 'http://fake.test', fetch,
    },
    meta: { tables: { parent: { name: 'parent', label: 'Parent' } }, widgets: Object.fromEntries(widgets.map((w) => [w, { name: w, type: 'html', label: w }])) },
    extensions: { has: () => false, registry: undefined, all: () => [] },
    width: 200, status: { profile: '' }, singleKeys: true, liveTimers: false, settings: {},
    remember: () => undefined, bump: () => undefined, flash: () => undefined, run: (p: Promise<unknown>) => p,
  }
  return new RecordScreen(store as never, 'parent', '3')
}

test('the record view: building 14 widget sections and 6 child lists of 500 rows', async () => {
  const screen = busyRecord()
  for (let i = 0; i < 400 && !(screen.loadProgress()?.finished && screen.widgetViews.size === 14 && screen.widgets.size === 14); i++) await new Promise((r) => setTimeout(r, 10))
  expect(screen.widgets.size).toBe(14)
  expect(screen.groups.length).toBe(6)
  expect(screen.groups.every((g) => g.records.length === 500)).toBe(true)
  const ms = await median(() => screen.build())
  console.log(`  perf: the record view has ${screen.list.rows.length} rows`)
  check('record view build, 14 widgets and 6 child lists x 500 rows', ms, 100)
  screen.dispose()
})

test('the search: building the index and filtering 2,000 tables', async () => {
  const big = generateMetaData({ tables: 2000, processes: 500, widgets: 500, reports: 100 })
  const built = await median(() => new MetaDataIndex(big))
  check('search index over 2,000 tables, 500 processes', built, 50)
  const index = new MetaDataIndex(big)
  const terms = ['o', 'ord', 'shpm', 'invoice 1', 'zzz', 'Order 19']
  const search = await median(() => {
    let n = 0
    for (const term of terms) n += index.search(term).entries.length
    return n
  })
  check(`palette search over 2,000 tables, ${terms.length} terms`, search, 100)
  expect(index.search('Order 19').total).toBeGreaterThan(0)
  // the sidebar: its filter-as-you-type over the same index, and the tree flattened with every app open
  const sidebar = new Sidebar({ index, meta: big } as never)
  const filtering = await median(() => {
    let n = 0
    for (const term of terms) {
      sidebar.filter.set(term)
      n += sidebar.matches().length
    }
    return n
  })
  check(`sidebar filter over 2,000 tables, ${terms.length} terms`, filtering, 100)
  for (let pass = 0; pass < 4; pass++) for (const f of sidebar.flatNodes()) if (f.hasChildren) sidebar.expanded.add(f.path)
  const flat = await median(() => sidebar.flatNodes().length)
  console.log(`  perf: the sidebar tree has ${sidebar.flatNodes().length} lines with every app open`)
  check('sidebar tree, every app open', flat, 50)
})
