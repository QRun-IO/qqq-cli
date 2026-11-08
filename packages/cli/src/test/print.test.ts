/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * `qqq print` and `qqq printer` against a small fake server with the printing extension: the
 * Print process (printer form, review, result with printingJobIds), the printing tables, jobs
 * that advance a state on each read, the cancel process; and the same commands against the shared
 * fake server that does not list printing (exit 5).
 */

import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli, sandbox, startFakeServer, type FakeServer } from './harness.js'
import { CLI_VERSION } from '../version.js'

type J = Record<string, unknown>

interface PrintServer {
  url: string
  runs: { process: string; values: J; recordIds?: string }[]
  lists: { process: string; values: J; recordsParam?: string }[]
  renders: J[]
  jobs: Map<string, { status: string[]; title: string; reads: number; message?: string }>
  close(): Promise<void>
}

const PRINTERS = [
  { values: { id: 'p1', name: 'Virtual PDF printer', printer_id: 'virtual-file', device_id: 'd1', status: 'READY', enabled: 1, available: 1, formats: '["PDF","ZPL"]' }, displayValues: { device_id: 'Virtual print agent' } },
  { values: { id: 'p2', name: 'Zebra', printer_id: 'zebra', device_id: 'd1', status: 'READY', enabled: 1, available: 1, formats: '["ZPL"]' }, displayValues: { device_id: 'Virtual print agent' } },
]
const PRINT_META = {
  name: 'printingPrintRecords_person', label: 'Print', tableName: 'person', minInputRecords: 1,
  frontendSteps: [
    { name: 'printer', label: 'Choose a printer', formFields: [{ name: 'printingPrinterId', type: 'STRING', isRequired: true, label: 'Printer' }, { name: 'printingCopies', type: 'INTEGER', isRequired: true, label: 'Copies' }] },
    { name: 'review', label: 'Review', components: [{ type: 'VALIDATION_REVIEW_SCREEN' }] },
    { name: 'result', label: 'Result', components: [{ type: 'PROCESS_SUMMARY_RESULTS' }] },
  ],
}
const LIST_META = (name: string) => ({ name, label: name, frontendSteps: [
  { name: 'options', label: 'Choose a printer', formFields: [{ name: 'printingPrinterId', type: 'STRING', isRequired: true, label: 'Printer' }, { name: 'printingCopies', type: 'INTEGER', isRequired: true, label: 'Copies' }] },
  { name: 'result', label: 'Result', viewFields: [{ name: 'result', type: 'STRING', label: 'Result' }] },
] })
const PERSON_META = { name: 'person', label: 'Person', primaryKeyField: 'id', fields: { id: { name: 'id', label: 'Id', type: 'INTEGER' }, firstName: { name: 'firstName', label: 'First name', type: 'STRING' }, lastName: { name: 'lastName', label: 'Last name', type: 'STRING' }, photo: { name: 'photo', label: 'Photo', type: 'BLOB' } } }
const CANCEL_META = { name: 'printingCancelSelectedJobs', label: 'Cancel queued jobs', tableName: 'printing_job', frontendSteps: [{ name: 'review', components: [{ type: 'VALIDATION_REVIEW_SCREEN' }] }, { name: 'result', components: [{ type: 'PROCESS_SUMMARY_RESULTS' }] }] }

async function startPrintServer(): Promise<PrintServer> {
  const runs: PrintServer['runs'] = []
  const lists: PrintServer['lists'] = []
  const renders: PrintServer['renders'] = []
  const jobs: PrintServer['jobs'] = new Map()
  const state = new Map<string, { process: string; values: J; recordIds?: string }>()
  let next = 1
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const field = (body: string, name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1]
  const jobRecord = (id: string) => {
    const job = jobs.get(id)!
    const status = job.status[Math.min(job.reads, job.status.length - 1)]!
    job.reads++
    return { values: { id, title: job.title, status, format: 'PDF', options_json: '{"copies":1,"scale":"FIT"}', created_at: '2026-11-01T10:00:00Z', printer_row_id: 'p1', message: job.message ?? null }, displayValues: { printer_row_id: 'Virtual PDF printer' } }
  }
  const handle = (req: IncomingMessage, body: string, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://fake').pathname.replace(/^\/qqq\/v1/, '')
    let m: RegExpExecArray | null
    if (path === '/version') return send(res, 200, { apiVersion: '1.9.0', features: ['metaData', 'tables', 'processes', 'version', 'extensions'], extensions: [{ name: 'printing', version: '2.1.0', pathPrefix: '/qbit/printing' }] })
    if (path === '/metaData/authentication') return send(res, 200, { type: 'MOCK' })
    if (path === '/metaData') return send(res, 200, { tables: { person: { name: 'person', label: 'Person' } }, processes: { printingPrintRecords_person: { name: 'printingPrintRecords_person', label: 'Print', tableName: 'person' }, printingCancelSelectedJobs: { name: 'printingCancelSelectedJobs', tableName: 'printing_job' }, printingPrintTableList: { name: 'printingPrintTableList' }, printingPrintText: { name: 'printingPrintText' }, printingRenderToPdf: { name: 'printingRenderToPdf' } }, apps: {} })
    if (path === '/metaData/process/printingPrintRecords_person') return send(res, 200, PRINT_META)
    if (path === '/metaData/process/printingCancelSelectedJobs') return send(res, 200, CANCEL_META)
    if (path === '/metaData/table/person') return send(res, 200, PERSON_META)
    if (path === '/metaData/process/printingRenderToPdf') return send(res, 200, { name: 'printingRenderToPdf', label: 'Save as PDF', frontendSteps: [{ name: 'download', label: 'Download', components: [{ type: 'DOWNLOAD_FORM' }], viewFields: [{ name: 'downloadFileName', type: 'STRING', label: 'File' }] }] })
    if (path === '/processes/printingRenderToPdf/init') {
      const v = JSON.parse(field(body, 'values') ?? '{}') as J
      renders.push(v)
      const name = v.kind === 'RECORD' ? `Person-${v.recordId}` : v.kind === 'LIST' ? 'Person' : String(v.title).replace(/[^A-Za-z0-9]+/g, '-')
      return send(res, 200, { processUUID: 'render', nextStep: 'download', type: 'COMPLETE', values: { downloadFileName: `${name}.pdf`, serverFilePath: `/tmp/r-${renders.length}.pdf`, ...(v.kind === 'LIST' ? { printingMessage: 'Saved the first 10000 of 12000 rows: the limit is 10000 rows. Narrow the filter to save the rest.' } : {}) } })
    }
    if (path.startsWith('/download/')) {
      res.writeHead(200, { 'Content-Type': 'application/pdf' })
      res.end(`%PDF-1.7 ${path}`)
      return
    }
    if ((m = /^\/metaData\/process\/(printingPrintTableList|printingPrintText)$/.exec(path))) return send(res, 200, LIST_META(m[1]!))
    if ((m = /^\/processes\/(printingPrintTableList|printingPrintText)\/init$/.exec(path))) {
      lists.push({ process: m[1]!, values: JSON.parse(field(body, 'values') ?? '{}') as J, recordsParam: field(body, 'recordsParam') })
      return send(res, 200, { processUUID: 'list-run', nextStep: 'options', type: 'COMPLETE', values: { printingRowCount: 12000 } })
    }
    if ((m = /^\/processes\/(printingPrintTableList|printingPrintText)\/list-run\/step\/options$/.exec(path))) {
      const run = lists.at(-1)!
      Object.assign(run.values, JSON.parse(field(body, 'values') ?? '{}') as J)
      const id = `list-${lists.length}`
      jobs.set(id, { status: ['QUEUED', 'SPOOLER_COMPLETED'], title: String(run.values.title ?? m[1]), reads: 0 })
      const truncated = m[1] === 'printingPrintTableList' && run.values.scope === 'ALL'
      return send(res, 200, { processUUID: 'list-run', nextStep: 'result', type: 'COMPLETE', values: { printingJobIds: id, ...(truncated ? { printingTruncated: true, printingMessage: 'Printed the first 10000 of 12000 rows: the print limit is 10000 rows. Narrow the filter to print the rest.' } : {}) } })
    }
    if ((m = /^\/table\/([^/]+)\/query$/.exec(path))) {
      const filter = (JSON.parse(body || '{}') as J).filter as J
      if (m[1] === 'printing_printer') return send(res, 200, { records: PRINTERS })
      if (m[1] === 'printing_device') return send(res, 200, { records: [{ values: { id: 'd1', name: 'Virtual print agent', device_status: 'ONLINE', agent_version: '0.3.1-virtual', last_seen_at: '2026-11-01T10:00:00Z' }, displayValues: { facility_id: 'Default facility' } }] })
      if (m[1] === 'printing_job') {
        const ids = ((filter.criteria as J[]).find((c) => c.fieldName === 'id')?.values as string[] | undefined) ?? [...jobs.keys()].reverse()
        return send(res, 200, { records: ids.filter((id) => jobs.has(id)).map(jobRecord) })
      }
    }
    if ((m = /^\/processes\/([^/]+)\/init$/.exec(path))) {
      const uuid = `run-${next++}`
      state.set(uuid, { process: m[1]!, values: JSON.parse(field(body, 'values') ?? '{}') as J, recordIds: field(body, 'recordIds') })
      return send(res, 200, { processUUID: uuid, nextStep: m[1] === 'printingCancelSelectedJobs' ? 'review' : 'printer', type: 'COMPLETE', values: {} })
    }
    if ((m = /^\/processes\/([^/]+)\/([^/]+)\/step\/([^/]+)$/.exec(path))) {
      const run = state.get(m[2]!)!
      Object.assign(run.values, JSON.parse(field(body, 'values') ?? '{}') as J)
      if (m[3] === 'printer') return send(res, 200, { processUUID: m[2], nextStep: 'review', type: 'COMPLETE', values: {} })
      runs.push(run)
      if (run.process === 'printingCancelSelectedJobs') {
        for (const id of (run.recordIds ?? '').split(',')) {
          const job = jobs.get(id)
          if (job) Object.assign(job, { status: ['FAILED'], reads: 0, message: 'Canceled by operator before dispatch' })
        }
        return send(res, 200, { processUUID: m[2], nextStep: 'result', type: 'COMPLETE', values: {} })
      }
      const ids: string[] = []
      for (const pk of (run.recordIds ?? '').split(',')) {
        const id = `job-${pk}`
        jobs.set(id, { status: ['QUEUED', 'RECEIVED', 'SPOOLER_COMPLETED'], title: `Person: ${pk}`, reads: 0 })
        ids.push(id)
      }
      return send(res, 200, { processUUID: m[2], nextStep: 'result', type: 'COMPLETE', values: { printingJobIds: ids.join(',') } })
    }
    return send(res, 404, { code: 'NOT_FOUND', message: `no route ${req.method} ${path}` })
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handle(req, Buffer.concat(chunks).toString('utf8'), res))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    runs,
    lists,
    renders,
    jobs,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

let printServer: PrintServer
let plain: FakeServer
let box: ReturnType<typeof sandbox>

before(async () => {
  printServer = await startPrintServer()
  plain = await startFakeServer()
  box = sandbox()
})
after(async () => {
  await printServer.close()
  await plain.close()
  box.dispose()
})

const qqq = (args: string[], server = printServer.url, input?: string) => runCli(['--server', server, '-O', 'table', ...args], { QQQ_TOKEN: 'test-token', ...box.env }, input)

describe('qqq print and qqq printer', () => {
  test('printer list and devices show the printers, printability and agent health', async () => {
    const list = await qqq(['printer', 'list'])
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /Virtual PDF printer\s+Virtual print agent\s+READY\s+yes\s+yes\s+PDF ZPL\s+p1/)
    assert.match(list.stdout, /\(2 printers; 1 can print; none remembered/)
    const devices = await qqq(['printer', 'devices'])
    assert.match(devices.stdout, /Virtual print agent\s+ONLINE\s+0\.3\.1-virtual\s+Default facility/)
    assert.match(devices.stdout, /1 online/)
  })

  test('print with no printer remembered picks the only printable one; a ZPL-only printer is refused', async () => {
    const zebra = await qqq(['print', 'person', '1', '--printer', 'zebra'])
    assert.equal(zebra.code, 2)
    assert.match(zebra.stderr, /Printer "Zebra" cannot print now: it does not take PDF/)
    const result = await qqq(['print', 'person', '1', '2', '--copies', '2'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /Printing 2 person records on "Virtual PDF printer", 2 copies each/)
    assert.match(result.stderr, /job-1 {2}QUEUED[\s\S]*job-1 {2}SPOOLER_COMPLETED/)
    assert.match(result.stdout, /job-1\s+Person: 1\s+SPOOLER_COMPLETED\s+Virtual PDF printer/)
    assert.match(result.stdout, /\(2 jobs; 2 SPOOLER_COMPLETED\)/)
    const run = printServer.runs.at(-1)!
    assert.equal(run.process, 'printingPrintRecords_person')
    assert.equal(run.recordIds, '1,2')
    assert.equal(run.values.printingPrinterId, 'p1')
    assert.equal(run.values.printingCopies, 2)
  })

  test('--printer is remembered for the profile; printer use, show and forget', async () => {
    await qqq(['print', 'person', '3', '--printer', 'virt', '--no-wait'])
    const config = JSON.parse(readFileSync(join(box.env.QQQ_CONFIG_DIR!, 'config.json'), 'utf8'))
    assert.deepEqual(Object.values(config.printing.printers), [{ id: 'p1', name: 'Virtual PDF printer' }])
    assert.match((await qqq(['printer', 'show'])).stdout, /Virtual PDF printer\s+p1/)
    assert.match((await qqq(['printer', 'list'])).stdout, /^\*\s+Virtual PDF printer/m)
    assert.match((await qqq(['printer', 'use', 'zebra'])).stderr, /"Zebra" \(it cannot print now: it does not take PDF\)/)
    const refused = await qqq(['print', 'person', '1'])
    assert.equal(refused.code, 2)
    assert.match(refused.stderr, /Printer "Zebra" cannot print now/)
    assert.match((await qqq(['printer', 'forget'])).stderr, /No printer remembered/)
  })

  test('--no-wait returns the queued jobs with how to follow them; job status --watch follows them', async () => {
    const queued = await qqq(['print', 'person', '4', '--no-wait'])
    assert.match(queued.stdout, /job-4\s+Person: 4\s+QUEUED/)
    assert.match(queued.stdout, /follow: qqq print job status job-4 --watch/)
    const watched = await qqq(['print', 'job', 'status', 'job-4', '--watch'])
    assert.equal(watched.code, 0, watched.stderr)
    assert.match(watched.stdout, /job-4\s+Person: 4\s+SPOOLER_COMPLETED/)
  })

  test('job list, cancel (confirmed with --yes) and a failed job exits 1 when followed', async () => {
    await qqq(['print', 'person', '5', '--no-wait'])
    assert.match((await qqq(['print', 'job', 'list'])).stdout, /job-5/)
    const unconfirmed = await qqq(['print', 'job', 'cancel', 'job-5'])
    assert.equal(unconfirmed.code, 2)
    assert.match(unconfirmed.stderr, /Pass --yes/)
    const cancelled = await qqq(['-y', 'print', 'job', 'cancel', 'job-5'])
    assert.equal(cancelled.code, 0, cancelled.stderr)
    assert.match(cancelled.stdout, /job-5\s+Person: 5\s+FAILED\s+Virtual PDF printer\s+1\s+.*Canceled by operator before dispatch/)
    assert.equal(printServer.runs.at(-1)!.process, 'printingCancelSelectedJobs')
    const followed = await qqq(['print', 'job', 'status', 'job-5', '--watch'])
    assert.equal(followed.code, 1)
  })

  test('a table without Print and an unknown job are refused clearly', async () => {
    const table = await qqq(['print', 'pet', '1'])
    assert.equal(table.code, 2)
    assert.match(table.stderr, /Print is not enabled for table "pet" on this server \(tables with Print: person\)/)
    const job = await qqq(['print', 'job', 'status', 'nope'])
    assert.equal(job.code, 1)
    assert.match(job.stderr, /No print job nope/)
  })

  test('on a server without the printing extension every command exits 5 with the installed list', async () => {
    for (const args of [['print', 'person', '1'], ['printer', 'list'], ['print', 'job', 'list']]) {
      const result = await qqq(args, plain.url)
      assert.equal(result.code, 5, `${args.join(' ')}: ${result.stderr}`)
      assert.match(result.stderr, /extension printing is not installed on this server \(installed: /)
    }
  })

  test('print list: all rows of the criteria in column order and sort; the row-limit note is shown; no record selection is sent', async () => {
    const result = await qqq(['print', 'list', 'person', '-w', 'lastName = Odd', '--order', '-id', '--columns', 'firstName,id', '--printer', 'virtual'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /Printing all rows of Person where lastName EQUALS Odd on "Virtual PDF printer"/)
    assert.match(result.stderr, /Printed the first 10000 of 12000 rows/)
    assert.match(result.stdout, /list-\d+\s+Person\s+SPOOLER_COMPLETED/)
    const run = printServer.lists.at(-1)!
    assert.equal(run.process, 'printingPrintTableList')
    assert.equal(run.recordsParam, undefined)
    assert.deepEqual([run.values.tableName, run.values.columns, run.values.scope, run.values.maxRows, run.values.orientation, run.values.printingPrinterId], ['person', 'firstName,id', 'ALL', 10000, 'AUTO', 'p1'])
    const filter = JSON.parse(String(run.values.filterJSON))
    assert.deepEqual(filter.criteria, [{ fieldName: 'lastName', operator: 'EQUALS', values: ['Odd'] }])
    assert.deepEqual(filter.orderBys, [{ fieldName: 'id', isAscending: false }])
    assert.equal(run.values.filterDescription, 'lastName EQUALS Odd')
    // the app header and footer
    assert.equal(String(run.values.footerLeft).replace(/:\d+$/, ':PORT'), `qqq ${CLI_VERSION} · 127.0.0.1:PORT`)
    assert.match(String(run.values.headerServer), /^127\.0\.0\.1:\d+$/)
    assert.equal(run.values.headerTitle, 'Person')
    assert.match(String(run.values.headerPrintedAt), /\d/)
  })

  test('print list --page prints one page; default columns skip hidden and binary fields; bad options are usage errors', async () => {
    const result = await qqq(['print', 'list', 'person', '--page', '3', '--page-size', '10', '--paper', 'a4', '--orientation', 'landscape', '--no-wait'])
    assert.equal(result.code, 0, result.stderr)
    const run = printServer.lists.at(-1)!
    assert.equal(run.values.scope, 'PAGE')
    assert.deepEqual([JSON.parse(String(run.values.filterJSON)).skip, JSON.parse(String(run.values.filterJSON)).limit], [20, 10])
    assert.deepEqual([run.values.columns, run.values.pageSize, run.values.orientation], ['id,firstName,lastName', 'A4', 'LANDSCAPE'])
    assert.equal((await qqq(['print', 'list', 'person', '--columns', 'nope'])).code, 2)
    assert.equal((await qqq(['print', 'list', 'person', '--orientation', 'sideways'])).code, 2)
  })

  test('print text prints stdin (or a file) as a monospace document', async () => {
    const result = await qqq(['print', 'text', '-', '--title', 'Build log', '--landscape'], printServer.url, 'line 1\nline 2\n')
    assert.equal(result.code, 0, result.stderr)
    const run = printServer.lists.at(-1)!
    assert.equal(run.process, 'printingPrintText')
    assert.deepEqual([run.values.title, run.values.text, run.values.orientation], ['Build log', 'line 1\nline 2\n', 'LANDSCAPE'])
    const empty = await qqq(['print', 'text', '-', '--title', 'Nothing'], printServer.url, '  \n')
    assert.equal(empty.code, 2)
  })

  test('--to-file saves record sheets instead of printing: a folder gets stamped names; no job is queued', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'qqq-cli-pdf-'))
    const before = printServer.runs.length
    const result = await qqq(['print', 'person', '1', '2', '--to-file', folder])
    assert.equal(result.code, 0, result.stderr)
    const files = readdirSync(folder).sort()
    assert.equal(files.length, 2)
    assert.match(files[0]!, /^Person-1_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/)
    assert.match(readFileSync(join(folder, files[0]!), 'utf8'), /^%PDF-1\.7 \/download\/Person-1\.pdf/)
    assert.match(result.stderr, /Saved .*Person-2_\d{4}/)
    assert.equal(printServer.runs.length, before, 'no print job')
    assert.deepEqual(printServer.renders.slice(-2).map((r) => [r.kind, r.tableName, r.recordId]), [['RECORD', 'person', '1'], ['RECORD', 'person', '2']])
    assert.match(String(printServer.renders.at(-1)!.footerLeft), /^qqq \d/)
    const two = await qqq(['print', 'person', '1', '2', '--to-file', join(folder, 'one.pdf')])
    assert.equal(two.code, 2)
    assert.match(two.stderr, /takes a folder/)
  })

  test('print list --to-file writes the named file as given and shows the limit note; without a path it goes to the download folder', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'qqq-cli-pdf-'))
    const named = join(folder, 'people.pdf')
    const result = await qqq(['print', 'list', 'person', '-w', 'lastName = Odd', '--to-file', named])
    assert.equal(result.code, 0, result.stderr)
    assert.match(readFileSync(named, 'utf8'), /^%PDF/)
    assert.match(result.stderr, /Saved the first 10000 of 12000 rows/)
    const render = printServer.renders.at(-1)!
    assert.deepEqual([render.kind, render.scope, render.printingPrinterId], ['LIST', 'ALL', undefined])
    const downloads = mkdtempSync(join(tmpdir(), 'qqq-cli-dl-'))
    assert.equal((await qqq(['config', 'set', 'download-dir', downloads])).code, 0)
    const text = await qqq(['print', 'text', '-', '--title', 'Build log', '--to-file'], printServer.url, 'hello\n')
    assert.equal(text.code, 0, text.stderr)
    assert.match(readdirSync(downloads)[0]!, /^Build-log_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/)
    assert.equal((await qqq(['config', 'set', 'download-dir', ''])).code, 0)
  })
})

