/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { BACK, summaryRecords, type SummaryRecord, studioProcessPublished, processRows, type ProcessRows, adHocControls, FormSession, fetchProcessRecords, dateTimesToUtc, defaultTimeZone, isInstant, utcToLocalInput, ProcessError, checkInputRecords, downloadProcessFile, runProcess, safeFileName, saveDownload, screenToText, stripTags, studioText, type FieldMeta, type FieldValues, type ProcessMeta, type ProcessStep, type QueryFilter, type ScreenBlock } from '@qrun-io/qqq-core'
import { wrap as wrapCells } from '../assistant/model'
import { saveFile } from '../overlays/files-helpers'
import { ChoiceOverlay } from '../overlays/basic'
import { openRecord } from '../nav'
import { blockLines, tableLines } from '../widgets'
import type { Key } from '../keys'
import { charOf } from '../keys'
import type { AppStore } from '../store'
import { glyphs, theme } from '../theme'
import type { FKeyLabels, MenuEntry, Screen } from '../types'
import { wrap } from '../overlays/basic'
import { cell, errorText, pad, trunc, hintLine } from '../util/text'
import { FormEditor } from './form'
import { Panel } from './list'
import { history, processEvent } from '../history/record'
import { LoadProgress } from '../loading'

class Cancelled extends Error {
  constructor() {
    super('cancelled')
  }
}

export interface ProcessOptions {
  /** Reports: save the DOWNLOAD_FORM file as soon as the run finishes. */
  autoDownload?: boolean
  /** The table variant the records come from (sent on init, every step and status). */
  tableVariant?: string
  recordIds?: string[]
  filter?: QueryFilter
  values?: FieldValues
}

type Phase = 'starting' | 'form' | 'review' | 'inspect' | 'running' | 'done' | 'error' | 'cancelled'

/**
 * A process wizard over the kernel's runProcess: each step's form through a FormSession (the
 * provider waits for Ctrl+S), the validation review choice, progress with N/M and elapsed time,
 * summary results, and Esc to cancel (POST cancel on the server).
 */
export class ProcessScreen implements Screen {
  readonly kind = 'process'
  readonly id: string
  meta?: ProcessMeta
  phase: Phase = 'starting'
  step?: ProcessStep
  stepValues: FieldValues = {}
  editor?: FormEditor
  private builders: ProcessRows[] = []
  private changedRows = false
  reviewChoice = 0
  progress: { message?: string; current?: number; total?: number } = {}
  stepStarted = Date.now()
  started = Date.now()
  finished?: number
  result?: { values: FieldValues; lastStep?: ProcessStep }
  error?: string
  log: string[] = []
  processUUID?: string
  private cancelled = false
  /** The current step's screen (help, HTML, view values, records, widgets, downloads) as text lines, from the kernel. */
  screenLines: string[] = []
  private resultRecords: SummaryRecord[] = []
  private viewTop = 0
  private viewHeight = 1
  private wrapped?: { width: number; lines: string[] }
  backStep?: string
  /** A scanner-format step: no heading or action bar; Enter in an input submits. */
  scanner = false
  downloads: Array<{ fileName: string; query: Record<string, string> }> = []
  /** Files chosen in a step's form, handed to the kernel runner (sent with that step). */
  private stepFiles: Record<string, { name: string; bytes: Uint8Array }> = {}
  private pending?: { resolve: (v: FieldValues) => void; reject: (e: Error) => void }

  constructor(private store: AppStore, readonly processName: string, readonly options: ProcessOptions = {}) {
    this.id = `process:${processName}:${Date.now()}`
    this.start()
  }

  title(): string {
    return this.meta?.label ?? (this.store.meta?.processes?.[this.processName]?.label ?? this.processName)
  }

  helpTopic() {
    return { kind: 'process' as const, name: this.processName }
  }

  cliEquivalent(): string {
    return `process run ${this.processName}${this.options.recordIds?.length ? ` -r ${this.options.recordIds.join(',')}` : ''}`
  }

  busy(): boolean {
    return this.phase === 'running' || this.phase === 'starting'
  }

  dirty(): boolean {
    return this.phase === 'form' && (this.changedRows || !!this.editor?.dirty())
  }

  capturesText(): boolean {
    return this.phase === 'form'
  }

  dispose(): void {
    this.cancelled = true
    this.loadState?.cancel()
    this.pending?.reject(new Cancelled())
    this.pending = undefined
  }

  claimsKey(key: Key): boolean {
    return this.phase === 'form' && (this.editor?.claimsKey(key) ?? false)
  }

  /** A fetch that stops when cancelled and notes the processUUID for the cancel call. */
  private fetchFor(): typeof fetch {
    const base = this.store.client!.fetch
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (this.cancelled) throw new Cancelled()
      // init and each submitted step are parts of a load; polling a running step is the job's own progress
      const url = String(input instanceof Request ? input.url : input)
      const call = init?.method === 'POST' ? /\/processes\/[^/]+\/(init|[^/]+\/step\/([^/?]+))(?:\?|$)/.exec(url) : null
      const end = call ? this.openProgress().begin(call[2] ? `Step ${decodeURIComponent(call[2])}` : `Starting ${this.title()}`) : undefined
      const response = await base(input, init).then((r) => { end?.(r.ok ? undefined : new Error(`HTTP ${r.status}`)); return r }, (e: unknown) => { end?.(e ?? 'failed'); throw e })
      if (!this.processUUID && /\/processes\//.test(String(input instanceof Request ? input.url : input))) {
        try {
          const body = await response.clone().json() as { processUUID?: string }
          if (body.processUUID) this.processUUID = body.processUUID
        } catch {
          // not JSON
        }
      }
      return response
    }) as typeof fetch
  }

  /**
   * The requests made before the person sees a step (the definition, the check of the input records,
   * init, a submitted step's call) as parts of one load. It closes when a form or result is shown
   * or the run goes to the background: a running step shows the job's own progress, not this.
   */
  loadState?: LoadProgress
  private progressOpen = false

  loadProgress(): LoadProgress | undefined {
    return this.loadState
  }

  private openProgress(): LoadProgress {
    if (this.loadState && this.progressOpen) return this.loadState
    this.loadState?.cancel()
    const progress = new LoadProgress(this.title(), () => { if (this.loadState === progress) this.store.bump() }, Date.now, { tick: this.store.liveTimers ? 100 : undefined })
    this.loadState = progress
    this.progressOpen = true
    return progress
  }

  private closeProgress(): void {
    if (this.progressOpen) this.loadState?.close()
    this.progressOpen = false
  }

  start(): void {
    this.progressOpen = false
    this.phase = 'starting'
    this.cancelled = false
    this.processUUID = undefined
    this.result = undefined
    this.resultRecords = []
    this.error = undefined
    this.log = []
    this.started = Date.now()
    this.finished = undefined
    const client = this.store.client!
    const progress = this.openProgress()
    const work = async () => {
      this.meta = await progress.track('Process definition', client.processMeta(this.processName))
      progress.title = this.title()
      await checkInputRecords(this.meta, this.options.recordIds?.length ? { ids: this.options.recordIds } : this.options.filter ? { filter: this.options.filter } : undefined, (f) => progress.track('Count of the input records', client.count(this.meta!.tableName ?? '', f as QueryFilter)))
      this.store.remember({ kind: 'process', name: this.processName, label: this.meta.label ?? this.processName })
      return runProcess({
        baseUrl: client.server,
        fetch: this.fetchFor(),
        meta: this.meta,
        values: this.options.values,
        records: this.options.recordIds?.length ? { ids: this.options.recordIds } : this.options.filter ? { filter: this.options.filter } : undefined,
        stepFiles: this.stepFiles,
        tableVariant: this.options.tableVariant,
        stepTimeoutMillis: 0,
        pollMillis: 250,
        always: true,
        screen: { widgets: this.store.meta?.widgets },
        onProgress: (e) => {
          if (e.phase === 'init') this.note('starting')
          else if (e.phase === 'step') {
            this.phase = 'running'
            this.stepStarted = Date.now()
            this.progress = {}
            this.note(`step ${e.step}`)
          } else if (e.phase === 'running') {
            this.closeProgress()
            this.phase = 'running'
            this.progress = { message: e.message, current: e.current, total: e.total }
          }
          this.store.bump()
        },
        provide: (context) => {
          this.closeProgress()
          this.showScreen(context.screen)
          this.backStep = context.backStep
          return this.provide(context.step, context.fields, context.values, context.response.values ?? {})
        },
        present: (context) => {
          this.closeProgress()
          this.showScreen(context.screen)
          this.note(`${context.step.label ?? context.step.name}${context.isLast ? '' : ' (shown)'}`)
        },
      })
    }
    work().then((outcome) => {
      this.closeProgress()
      if (outcome.lastScreen) this.showScreen(outcome.lastScreen)
      this.resultRecords = summaryRecords(outcome.lastScreen ?? [])
      this.result = { values: outcome.values, lastStep: outcome.lastStep }
      this.phase = 'done'
      if (studioProcessPublished(this.processName, outcome.values)) this.store.reloadMetadata()
      this.finished = Date.now()
      history.record(this.store, processEvent(this.store, this.processName, 'complete', this.cliEquivalent(), this.finished - this.started))
      this.note('complete')
      if (this.options.autoDownload && this.downloads.length) this.saveDownloadFile()
      this.store.bump()
    }).catch((e) => {
      this.closeProgress()
      if (e instanceof Cancelled || this.cancelled) {
        this.phase = 'cancelled'
      } else {
        this.phase = 'error'
        this.error = e instanceof ProcessError ? e.message : errorText(e)
      }
      this.finished = Date.now()
      history.record(this.store, processEvent(this.store, this.processName, this.phase === 'cancelled' ? 'cancelled' : 'failed', this.cliEquivalent(), this.finished - this.started, this.error))
      this.store.bump()
    })
  }

  /** Turns the kernel's screen blocks into lines (tables aligned, widgets drawn) and notes downloads. */
  showScreen(blocks: ScreenBlock[]): void {
    this.blocks = blocks
    this.viewTop = 0
    this.wrapped = undefined
    this.recordsSkip = 0
    this.recordsPage = 0
    this.renderScreen()
  }

  /** The current step's blocks, and the RECORD_LIST page shown (n / p page through the run's records). */
  blocks: ScreenBlock[] = []
  recordsSkip = 0
  recordsPage = 0

  pageRecords(direction: 1 | -1): void {
    const block = this.blocks.find((b): b is Extract<ScreenBlock, { kind: 'records' }> => b.kind === 'records')
    if (!block || !this.processUUID) return this.store.flash('this step has no record list')
    const size = Math.max(1, this.recordsPage || block.rows.length || 50)
    this.recordsPage = size
    const skip = Math.max(0, this.recordsSkip + direction * size)
    if (skip >= block.total) return this.store.flash('last page of records')
    const c = this.store.client!
    this.store.run(fetchProcessRecords(c.server, c.fetch, this.processName, this.processUUID, skip, size, this.options.tableVariant), (page) => {
      this.recordsSkip = skip
      block.rows = page.records.map((r) => Object.fromEntries(block.columns.map((col) => [col, cell(r as never, col)])))
      block.total = page.totalRecords
      this.renderScreen()
    })
  }

  renderScreen(): void {
    const blocks = this.blocks
    const width = 100
    this.downloads = blocks.filter((b): b is Extract<ScreenBlock, { kind: 'download' }> => b.kind === 'download').map((b) => ({ fileName: b.fileName, query: b.query }))
    const visible = blocks.filter((b) => b.kind !== 'form' && b.kind !== 'review' && b.kind !== 'summary')
    const text = screenToText(visible, {
      table: (rows, columns, headers) => tableLines(headers, rows.map((r) => columns.map((c) => String(r[c] ?? ''))), width).map((l) => l.text).join('\n'),
      widget: (w) => blockLines(w, width).map((l) => l.text).join('\n'),
    })
    this.screenLines = text ? text.split('\n') : []
    const rec = blocks.find((b) => b.kind === 'records') as Extract<ScreenBlock, { kind: 'records' }> | undefined
    if (rec && rec.total > rec.rows.length) this.screenLines.unshift(`records ${this.recordsSkip + 1}-${this.recordsSkip + rec.rows.length} of ${rec.total} · n next page · p previous page`)
    this.store.bump()
  }

  /** Saves a DOWNLOAD_FORM file through the save dialog. */
  saveDownloadFile(): void {
    const d = this.downloads[0]
    if (!d) return this.store.flash('this step offers no file')
    const c = this.store.client!
    this.store.run(downloadProcessFile(c.server, c.fetch, d), ({ bytes }) => saveFile(this.store, `Save ${d.fileName}`, safeFileName(d.fileName), (path) => this.store.message(`Saved ${saveDownload(path, bytes, { explicit: true })} (${bytes.length} bytes).`)))
  }

  note(text: string): void {
    this.log.push(`${new Date().toLocaleTimeString('en-GB')} ${text}`)
    if (this.log.length > 50) this.log.shift()
  }

  /** The runner's provider: shows the step and resolves when the person submits it. */
  private async provide(step: ProcessStep, fields: FieldMeta[], values: FieldValues, serverValues: FieldValues): Promise<FieldValues> {
    this.step = step
    this.builders = processRows(this.blocks)
    this.changedRows = false
    this.stepValues = { ...serverValues, ...values }
    const types = (step.components ?? []).map((c) => c.type)
    if (types.includes('VALIDATION_REVIEW_SCREEN') && !fields.length && !this.builders.length) {
      this.phase = 'review'
      this.reviewChoice = this.stepValues.validationSummary ? 1 : 0
    } else if (!fields.length && !this.builders.length && adHocControls(step, this.stepValues).buttons.some((b) => b.actionCode)) {
      // an ad hoc widget with buttons only: the chosen button's actionCode is the step's answer
      this.buttons = adHocControls(step, this.stepValues).buttons.filter((b) => b.actionCode)
      this.phase = 'form'
      this.editor = undefined
      this.store.bump()
      return new Promise<FieldValues>((resolve, reject) => {
        this.pending = { resolve, reject }
        this.chooseButton((code) => {
          this.pending = undefined
          this.phase = 'running'
          this.stepStarted = Date.now()
          resolve({ actionCode: code })
        })
      })
    } else if (fields.length || this.builders.length) {
      const client = this.store.client!
      const local = { ...values }
      for (const f of fields) if (f.type === 'DATE_TIME' && isInstant(local[f.name])) local[f.name] = utcToLocalInput(String(local[f.name]), defaultTimeZone())
      const session = new FormSession({ baseUrl: client.server, fetch: this.fetchFor(), scope: { process: this.processName }, fields, initialValues: local })
      for (const builder of this.builders) await builder.attach(session, values[builder.config.output])
      if (this.cancelled) throw new Cancelled()
      this.scanner = String(step.format ?? '').toLowerCase() === 'scanner'
      const controls = adHocControls(step, this.stepValues)
      this.buttons = controls.buttons.filter((b) => b.actionCode)
      const enterSubmits = this.scanner || controls.inputs.some((i) => i.submitOnEnter)
      this.editor = new FormEditor(this.store, session, session.promptOrder(session.order), { bulkEdit: types.includes('BULK_EDIT_FORM'), ...(enterSubmits ? { submitOnEnter: () => this.submit() } : {}) })
      this.phase = 'form'
    } else if (this.multilineView()) {
      // A review may precede a separate approval form. Wait for the user to read it.
      this.phase = 'inspect'
      this.editor = undefined
      this.buttons = []
    } else {
      // nothing to ask (a view step that is not the last): continue
      return Promise.resolve({})
    }
    this.store.bump()
    return new Promise<FieldValues>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  /** Ad hoc widget buttons of the current step (an actionCode submits the step with it). */
  buttons: Array<{ label: string; actionCode?: string }> = []

  chooseButton(then: (code: string) => void): void {
    if (this.buttons.length === 1) return then(this.buttons[0]!.actionCode!)
    this.store.open(new ChoiceOverlay(this.store, `${this.step?.label ?? this.processName}: choose`, this.buttons.map((b) => ({ label: b.label, value: b.actionCode!, detail: b.actionCode })), then))
  }

  submit(): void {
    const pending = this.pending
    if (!pending) return
    if (!this.editor && this.buttons.length) return this.chooseButton((code) => {
      this.pending = undefined
      this.phase = 'running'
      this.stepStarted = Date.now()
      pending.resolve({ actionCode: code })
    })
    if (this.phase === 'inspect') {
      this.pending = undefined
      this.phase = 'running'
      pending.resolve({})
      return
    }
    if (this.phase === 'review') {
      this.pending = undefined
      this.phase = 'running'
      pending.resolve({ doFullValidation: this.reviewChoice === 0 ? 'true' : 'false' })
      return
    }
    const editor = this.editor
    if (!editor || editor.saving) return
    editor.saving = true
    editor.check().then((problems) => {
      editor.saving = false
      if (Object.keys(problems).length) {
        editor.formError = `${Object.keys(problems).length} field(s) need attention`
        editor.index = Math.max(0, editor.names.findIndex((n) => problems[n]))
        return
      }
      let out: FieldValues = {}
      const enabled = editor.options.bulkEdit ? editor.enabled : undefined
      for (const n of editor.names) if (editor.session.values[n] !== undefined && (!enabled || enabled.has(n))) out[n] = editor.session.values[n]
      if (enabled) out.bulkEditEnabledFields = [...enabled].join(',')
      for (const [name, file] of editor.files) {
        this.stepFiles[name] = { name: file.name, bytes: file.bytes }
        out[name] = file.name
      }
      // DATE_TIME inputs are typed in the local zone and sent as UTC instants
      out = dateTimesToUtc(Object.values(editor.session.fields), out)
      for (const builder of this.builders) builder.write(editor.session, out)
      const go = (code?: string) => {
        if (code) out.actionCode = code
        this.pending = undefined
        this.phase = 'running'
        this.stepStarted = Date.now()
        pending.resolve(out)
        this.store.bump()
      }
      if (this.buttons.length) this.chooseButton(go)
      else go()
    }).finally(() => this.store.bump())
  }

  cancel(): void {
    if (this.phase === 'done' || this.phase === 'error' || this.phase === 'cancelled') return this.store.back()
    this.store.confirm('Cancel this process?', () => {
      this.cancelled = true
      this.pending?.reject(new Cancelled())
      this.pending = undefined
      this.phase = 'cancelled'
      const uuid = this.processUUID
      if (uuid) this.store.client!.call('cancelProcess', { path: { processName: this.processName, processUUID: uuid } }).then(() => this.note('cancelled on the server')).catch((e) => this.note(`cancel: ${errorText(e)}`)).finally(() => this.store.bump())
    })
  }

  private editRows(editor: FormEditor, remove: boolean): void {
    const owner = this.builders.find(b => b.rows.some(row => row.names.includes(editor.current ?? '')))
    if (remove) {
      const row = owner?.rows.find(r => r.names.includes(editor.current ?? ''))
      if (!owner || !row) return this.store.flash('Select a row to remove')
      this.store.confirm('Remove row ' + (owner.rows.indexOf(row) + 1) + ' from ' + owner.config.label + '?', () => {
        this.store.run(editor.updateRows(() => {
          owner.remove(editor.session, row)
          this.changedRows = true
          return undefined
        }))
      })
      return
    }
    const add = (builder: ProcessRows) => this.store.run(editor.updateRows(() => {
      const row = builder.add(editor.session)
      this.changedRows = true
      return row.names
    }))
    if (this.builders.length === 1) add(this.builders[0]!)
    else this.store.open(new ChoiceOverlay(this.store, 'Add a row', this.builders.map(b => ({ label: b.config.label, value: b })), add))
  }

  fkeys(): FKeyLabels {
    const rows = this.phase === 'form' && this.builders.length > 0
    return { 3: null, 4: this.pending && this.backStep ? 'Back' : null, 6: null, 7: rows ? 'Add row' : null, 8: rows ? 'Remove row' : null, 5: this.phase === 'done' || this.phase === 'error' || this.phase === 'cancelled' ? 'Re-run' : null }
  }

  private openResult(): void {
    if (this.phase !== 'done' || !this.resultRecords.length) return
    const open = (record: SummaryRecord) => openRecord(this.store, record.tableName, record.primaryKey)
    if (this.resultRecords.length === 1) return open(this.resultRecords[0]!)
    this.store.open(new ChoiceOverlay(this.store, 'Open record', this.resultRecords.map(record => ({
      label: `${this.store.meta?.tables?.[record.tableName]?.label ?? record.tableName} #${record.primaryKey}`,
      value: record,
    })), open))
  }

  private multilineView(): boolean {
    const block = this.blocks[0]
    return this.blocks.length === 1 && block?.kind === 'view' && block.pairs.some(pair => pair.value.includes('\n'))
  }

  onKey(key: Key): boolean {
    if ((this.phase === 'inspect' || this.phase === 'done') && this.multilineView()) {
      const last = Math.max(0, (this.wrapped?.lines.length ?? 0) - this.viewHeight)
      switch (key.name) {
        case 'up': this.viewTop = Math.max(0, this.viewTop - 1); return true
        case 'down': this.viewTop = Math.min(last, this.viewTop + 1); return true
        case 'home': this.viewTop = 0; return true
        case 'end': this.viewTop = last; return true
        case 'pageup': this.viewTop = Math.max(0, this.viewTop - this.viewHeight); return true
        case 'pagedown': this.viewTop = Math.min(last, this.viewTop + this.viewHeight); return true
        case 'return': if (this.phase === 'inspect') { this.submit(); return true } break
      }
    }
    if (key.name === 'escape') {
      this.cancel()
      return true
    }
    if (key.name === 'f4' && this.pending && this.backStep) {
      const pending = this.pending
      this.pending = undefined
      this.phase = 'running'
      pending.resolve(BACK as unknown as FieldValues)
      return true
    }
    if ((charOf(key) === 'n' || charOf(key) === 'p') && this.phase !== 'form' && this.blocks.some((b) => b.kind === 'records')) {
      this.pageRecords(charOf(key) === 'n' ? 1 : -1)
      return true
    }
    if (charOf(key) === 'w' && this.downloads.length && this.phase !== 'form') {
      this.saveDownloadFile()
      return true
    }
    if (this.phase === 'form') {
      if (this.builders.length && this.editor && (key.name === 'f7' || key.name === 'f8')) {
        if (!this.editor.saving) this.editRows(this.editor, key.name === 'f8')
        return true
      }
      if ((key.ctrl && key.name === 's')) {
        this.submit()
        return true
      }
      return this.editor?.onKey(key) ?? true
    }
    if (this.phase === 'review') {
      if (key.name === 'up' || key.name === 'down' || key.name === 'tab') this.reviewChoice = 1 - this.reviewChoice
      else if (key.name === 'return' || (key.ctrl && key.name === 's')) this.submit()
      return true
    }
    if ((this.phase === 'done' || this.phase === 'error' || this.phase === 'cancelled') && (key.name === 'f5' || charOf(key) === 'r')) {
      this.start()
      return true
    }
    if (this.phase === 'done' && this.resultRecords.length && charOf(key) === 'o') {
      this.openResult()
      return true
    }
    if (this.phase === 'done' && key.name === 'return') {
      this.store.back()
      return true
    }
    return false
  }

  menu(): MenuEntry[] {
    const finished = this.phase === 'done' || this.phase === 'error' || this.phase === 'cancelled'
    return [
      ...(this.phase === 'done' && this.resultRecords.length ? [{ section: 'Context' as const, label: 'Open record', key: 'o', run: () => this.openResult() }] : []),
      { section: 'Context', label: 'Cancel the process', key: 'Esc', disabled: finished ? 'finished' : undefined, run: () => this.cancel() },
      { section: 'Context', label: 'Run it again', key: 'F5 r', disabled: finished ? undefined : 'still running', run: () => this.start() },
      { section: 'Context', label: 'Copy as a CLI command', detail: `qqq ${this.cliEquivalent()}`, run: () => this.store.showCli(`qqq ${this.cliEquivalent()}`) },
    ]
  }

  private elapsed(from: number): string {
    const s = Math.max(0, Math.round(((this.finished ?? Date.now()) - from) / 1000))
    return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`
  }

  private summaryLines(width: number): Array<{ text: string; fg?: string }> {
    const t = theme()
    const out: Array<{ text: string; fg?: string }> = []
    const values = this.result?.values ?? {}
    const lines = (values.processResults ?? values.recordListSummary) as Array<{ status?: string; count?: number; message?: string }> | undefined
    if (Array.isArray(lines) && lines.length) {
      for (const l of lines) {
        const status = String(l.status ?? 'INFO')
        out.push({ text: trunc(`${pad(status, 8)} ${l.count !== undefined && l.count !== null ? String(l.count).padStart(6) : '      '}  ${String(l.message ?? '').replace(/\s+/g, ' ').trim()}`, width), fg: status === 'OK' ? t.ok : status === 'ERROR' ? t.err : status === 'WARNING' ? t.warn : t.fg })
      }
      return out
    }
    const viewFields = (this.result?.lastStep?.viewFields ?? []) as FieldMeta[]
    const names = viewFields.length ? viewFields.map((f) => f.name) : Object.keys(values).filter((k) => values[k] !== null && typeof values[k] !== 'object').slice(0, 30)
    const labelWidth = Math.min(30, Math.max(6, ...names.map((n) => (viewFields.find((f) => f.name === n)?.label ?? n).length)))
    for (const n of names) out.push({ text: trunc(`${pad(viewFields.find((f) => f.name === n)?.label ?? n, labelWidth)}  ${cell({ values }, n)}`, width) })
    if (!out.length) out.push({ text: 'Done.' })
    return out
  }

  render(width: number, height: number, focused: boolean) {
    const t = theme()
    const g = glyphs()
    const inner = width - 2
    if ((this.phase === 'inspect' || this.phase === 'done') && this.multilineView()) {
      if (this.wrapped?.width !== inner) {
        const lines = this.screenLines.flatMap(line => wrapCells(studioText(line), Math.max(1, inner - 2)))
        this.wrapped = { width: inner, lines }
      }
      const lines = this.wrapped.lines
      this.viewHeight = Math.max(1, height - 2)
      this.viewTop = Math.max(0, Math.min(this.viewTop, lines.length - this.viewHeight))
      const count = (this.viewTop + 1) + '–' + Math.min(this.viewTop + this.viewHeight, lines.length) + '/' + lines.length
      const hint = this.phase === 'inspect' ? 'Enter continues · Esc cancels' : 'Enter or Esc closes'
      return <Panel title={this.title()} width={width} height={height} focused={focused}
        bottomTitle={count + ' · ↑↓ scroll · ' + hint}>
        {lines.slice(this.viewTop, this.viewTop + this.viewHeight).map((line, i) =>
          <text key={i} flexShrink={0} wrapMode="none" fg={t.fg}>{pad(' ' + line, inner)}</text>)}
      </Panel>
    }
    const steps = (this.meta?.frontendSteps ?? []) as ProcessStep[]
    const currentIdx = steps.findIndex((s) => s.name === this.step?.name)
    const stepper = steps.map((s, i) => `${i < currentIdx || this.phase === 'done' ? g.check : i === currentIdx ? g.pointer + ' ' : g.uncheck} ${s.label ?? s.name}`).join('   ')
    const body: React.ReactNode[] = []
    const lines: Array<{ text: string; fg?: string; bold?: boolean }> = []
    const help = (this.step?.components ?? []).filter((c) => c.type === 'HELP_TEXT' || c.type === 'HTML').map((c) => stripTags(String(c.values?.text ?? c.values?.html ?? '')))
    if (this.phase === 'starting') lines.push({ text: 'starting…', fg: t.dim })
    if (this.phase === 'running') {
      const p = this.progress
      const determinate = p.total !== undefined && p.total > 0 && p.current !== undefined
      const barWidth = Math.max(10, Math.min(60, inner - 30))
      const filled = determinate ? Math.round((p.current! / p.total!) * barWidth) : (Math.floor(Date.now() / 250) % barWidth)
      const bar = determinate ? g.bar.repeat(filled).padEnd(barWidth, '·') : '·'.repeat(filled) + g.bar.repeat(3) + '·'.repeat(Math.max(0, barWidth - filled - 3))
      lines.push({ text: `Running ${this.step?.label ?? this.step?.name ?? ''}`, fg: t.acc, bold: true })
      lines.push({ text: `${bar.slice(0, barWidth)}  ${determinate ? `${p.current}/${p.total}` : 'working'}  · ${this.elapsed(this.stepStarted)} elapsed` })
      if (p.message) lines.push({ text: p.message, fg: t.dim })
      lines.push({ text: 'Esc cancels', fg: t.dim })
    }
    if (this.phase === 'review') {
      const v = this.stepValues
      lines.push({ text: this.step?.label ?? 'Review', fg: t.acc, bold: true })
      if (v.recordCount !== undefined) lines.push({ text: `${String(v.recordCount)} record(s) will be processed.` })
      const summary = v.validationSummary as Array<{ status?: string; count?: number; message?: string }> | undefined
      for (const l of summary ?? []) lines.push({ text: `${pad(String(l.status ?? ''), 8)} ${String(l.count ?? '').padStart(5)}  ${String(l.message ?? '')}`, fg: l.status === 'ERROR' ? t.err : l.status === 'OK' ? t.ok : t.fg })
      lines.push({ text: '' })
      const opts = v.validationSummary ? ['Validate again', 'Run with these results'] : ['Validate first (check every record before running)', 'Skip validation and run']
      opts.forEach((o, i) => lines.push({ text: `${i === this.reviewChoice ? g.radioOn : g.radioOff} ${o}`, fg: i === this.reviewChoice ? t.acc2 : t.fg }))
      lines.push({ text: '' })
      lines.push({ text: '↑↓ choose · Enter continues · Esc cancels', fg: t.dim })
    }
    if (this.phase === 'done') {
      lines.push({ text: `Finished in ${this.elapsed(this.started)}`, fg: t.ok, bold: true })
      if (!this.screenLines.length) lines.push(...this.summaryLines(inner))
      else lines.push(...this.summaryLines(inner).filter((l) => /^(OK|ERROR|WARNING|INFO)/.test(l.text)))
      lines.push({ text: '' })
      if (this.resultRecords.length) lines.push({ text: 'o opens record', fg: t.acc2 })
      lines.push({ text: 'Enter or Esc closes · F5 or r runs it again', fg: t.dim })
    }
    if (this.phase === 'error') {
      lines.push({ text: 'The process failed', fg: t.err, bold: true })
      for (const l of wrap(this.error ?? '', inner - 2)) lines.push({ text: l, fg: t.err })
      lines.push({ text: '' })
      lines.push({ text: 'Esc closes · F5 or r runs it again', fg: t.dim })
    }
    if (this.phase === 'cancelled') {
      lines.push({ text: 'Cancelled', fg: t.warn, bold: true })
      lines.push({ text: 'Esc closes · F5 or r runs it again', fg: t.dim })
    }
    const scannerForm = this.scanner && this.phase === 'form'
    if (!scannerForm) {
      body.push(<text flexShrink={0} wrapMode="none" key="stepper" fg={t.dim}>{pad(` ${trunc(stepper, inner - 1)}`, inner)}</text>)
      body.push(<text flexShrink={0} wrapMode="none" key="sp">{pad('', inner)}</text>)
    }
    // the step's screen from the kernel (help, HTML, view values, records, widgets, downloads), else the step's help text
    const screen = this.screenLines.length ? this.screenLines : help.flatMap((h) => wrap(h, inner - 2))
    const maxScreen = this.phase === 'form' ? Math.max(0, Math.min(screen.length, Math.floor(height / 3))) : Math.max(0, Math.min(screen.length, height - 12))
    for (const l of screen.slice(0, maxScreen)) body.push(<text flexShrink={0} wrapMode="none" key={`h${body.length}`} fg={t.fg}>{pad(` ${l}`, inner)}</text>)
    if (screen.length > maxScreen) body.push(<text flexShrink={0} wrapMode="none" key="hmore" fg={t.dim}>{pad(` … ${screen.length - maxScreen} more lines`, inner)}</text>)
    if (this.downloads.length && this.phase !== 'form') body.push(<text flexShrink={0} wrapMode="none" key="dl" fg={t.acc2}>{pad(` w saves ${this.downloads[0]!.fileName}`, inner)}</text>)
    let used = body.length
    if (scannerForm && this.editor) {
      const formHeight = Math.max(3, height - 2 - used)
      body.push(<box key="form" flexDirection="column" height={formHeight}>{this.editor.render(inner, formHeight, focused)}</box>)
    } else if (this.phase === 'form' && this.editor) {
      body.push(<text flexShrink={0} wrapMode="none" key="title" fg={t.acc}><strong>{pad(` ${this.step?.label ?? this.step?.name ?? ''}${this.editor.options.bulkEdit ? '  (Ctrl+T marks a field to apply)' : ''}`, inner)}</strong></text>)
      used++
      const formHeight = Math.max(3, height - 2 - used - 1)
      body.push(<box key="form" flexDirection="column" height={formHeight}>{this.editor.render(inner, formHeight, focused)}</box>)
      body.push(<text flexShrink={0} wrapMode="none" key="ft" fg={t.dim}>{hintLine(this.editor.saving ? 'sending…' : this.builders.length ? 'F7 add row · F8 remove row · Ctrl+S continues · Esc cancels' : 'Ctrl+S continues · Esc cancels · Tab ↓ next · Enter or typing opens a picker', inner)}</text>)
    } else {
      for (const l of lines.slice(0, Math.max(0, height - 2 - used - 4))) body.push(<text flexShrink={0} wrapMode="none" key={`l${body.length}`} fg={l.fg ?? t.fg}>{l.bold ? <strong>{pad(` ${l.text}`, inner)}</strong> : pad(` ${l.text}`, inner)}</text>)
      const logRows = Math.max(0, Math.min(this.log.length, height - 2 - body.length - 1))
      const pad2 = height - 2 - body.length - logRows
      for (let i = 0; i < pad2; i++) body.push(<text flexShrink={0} wrapMode="none" key={`p${i}`}>{pad('', inner)}</text>)
      for (const l of this.log.slice(-logRows)) body.push(<text flexShrink={0} wrapMode="none" key={`g${body.length}`} fg={t.dim}>{pad(` ${l}`, inner)}</text>)
    }
    return <Panel title={this.title()} width={width} height={height} focused={focused}>{body}</Panel>
  }
}
