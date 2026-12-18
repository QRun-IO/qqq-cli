/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The assistant panel's conversation as lines for a width: each question, its attachments and page
 * context, the answer's markdown rendered (entities decoded, headings, wrapped paragraphs, lists,
 * **bold**, `code`, pipe tables), structured tool renders (pending write confirmation cards, query
 * tables, record cards, audit history, inline widgets), structured presentations (tables, charts,
 * follow-up prompt chips), numbers, links, expandable tool steps, retry, and feedback controls.
 *
 * Interactive items (links, Confirm/Cancel buttons, record-set toggles, follow-up prompts, Retry,
 * tool steps, feedback) are numbered in reading order as {@link ChatTarget}s so Tab/Shift+Tab and
 * mouse clicks reach every control. Links also carry their reading-order `link` index for backward
 * compatibility. Every line fits the width it was built for.
 */

import {
  answerDocument,
  dashboardProposalChanges,
  dashboardText,
  studioText,
  fitColumns,
  widgetToBlocks,
  type AssistantAnswer,
  type AssistantHistoryRender,
  type AssistantPageContext,
  type AssistantPendingAction,
  type AssistantPendingActionRender,
  type AssistantPresentationChart,
  type AssistantPresentationTable,
  type AssistantRecordRender,
  type AssistantRecordsRender,
  type AssistantWidgetRender,
  type MdBlock,
  type MdInline,
  type MdLink,
  type PrimaryKeyOf,
} from '@qrun-io/qqq-core'
import { glyphs } from '../theme'
import { cellWidth, trunc } from '../util/text'
import { blockLines } from '../widgets'

/** Local UI state for one proposed write action card. */
export interface PendingActionState {
  action?: AssistantPendingAction
  busy?: boolean
  error?: string
  expanded?: boolean
  reviewing?: boolean
  loadingReview?: boolean
}

/** One question and its answer (streaming until `answer.status` leaves RUNNING). */
export interface Exchange {
  question: string
  /** "Person #3" when the question was asked from a record or grid. */
  contextLabel?: string
  context?: AssistantPageContext
  answer?: AssistantAnswer
  /** What the assistant is doing while nothing is written yet (the last tool summary). */
  activity?: string
  /** A refusal or failure, shown in red. */
  error?: string
  startedAt: number
  /** Server/local state for each `pending_action` card in this exchange, keyed by actionId. */
  actionStates?: Record<number, PendingActionState>
  /** Whether the tool-call details drawer is expanded. */
  toolsExpanded?: boolean
  /** Feedback rating sent for this reply (1 or -1). */
  feedback?: 1 | -1
  /** File names attached to this question. */
  attachments?: string[]
  /** True after the user requested server-side cancellation while the turn is winding down. */
  cancelling?: boolean
}

export type LineRole =
  | 'question'
  | 'context'
  | 'text'
  | 'heading'
  | 'header'
  | 'rule'
  | 'number'
  | 'link'
  | 'activity'
  | 'error'
  | 'meta'
  | 'blank'
  | 'card'
  | 'ok'
  | 'warn'

/** A run of a line with one look; `link` is the link index, `target` is the interactive target index. */
export interface Seg {
  text: string
  style?: 'bold' | 'code' | 'link' | 'dim' | 'ok' | 'warn' | 'err' | 'button' | 'buttonOk' | 'buttonErr'
  link?: number
  target?: number
}

export interface ChatLine {
  /** The line as plain text (what the segments add up to). */
  text: string
  role: LineRole
  /** The first link on the line (for link compatibility). */
  link?: number
  /** The first interactive target on the line. */
  target?: number
  segs?: Seg[]
}

/** One keyboard-navigable / clickable item in the conversation or intro view. */
export type ChatTarget =
  | { kind: 'link'; label: string; href: string }
  | { kind: 'action-confirm'; exchangeIndex: number; render: AssistantPendingActionRender; label: string }
  | { kind: 'action-cancel'; exchangeIndex: number; render: AssistantPendingActionRender; label: string }
  | { kind: 'action-review'; exchangeIndex: number; actionId: number; label: string }
  | { kind: 'action-toggle'; exchangeIndex: number; actionId: number; label: string }
  | { kind: 'prompt'; label: string; prompt: string }
  | { kind: 'retry'; exchangeIndex: number; label: string }
  | { kind: 'tools-toggle'; exchangeIndex: number; label: string }
  | { kind: 'feedback'; exchangeIndex: number; messageId: number; rating: 1 | -1; label: string }

export interface ChatDocument {
  lines: ChatLine[]
  targets: ChatTarget[]
}

const NAMES_IN_VIEW = 5
const BULK_DELETE_SUFFIX = '.bulkDelete'
const BULK_EDIT_SUFFIX = '.bulkEdit'

type ActionVerb = 'create' | 'save' | 'delete' | 'run'

const VERB_TEXT: Record<ActionVerb, { label: string; running: string; done: string; notDone: string; failed: string }> = {
  create: { label: 'Create', running: 'Creating…', done: 'Created', notDone: 'Not created', failed: 'Create failed' },
  save: { label: 'Save', running: 'Saving…', done: 'Saved', notDone: 'Not saved', failed: 'Save failed' },
  delete: { label: 'Delete', running: 'Deleting…', done: 'Deleted', notDone: 'Not deleted', failed: 'Delete failed' },
  run: { label: 'Run', running: 'Running…', done: 'Run finished', notDone: 'Not run', failed: 'Run failed' },
}

const STUDIO_VERBS = new Map<string, typeof VERB_TEXT.save>([
  ['studio_save_draft', { ...VERB_TEXT.save, label: 'Save draft', done: 'Draft saved' }],
  ['studio_publish', { label: 'Publish', running: 'Publishing…', done: 'Published', notDone: 'Not published', failed: 'Publication failed' }],
  ['studio_save_publish', { label: 'Save and publish', running: 'Saving and publishing…', done: 'Saved and published', notDone: 'Not published', failed: 'Publication failed' }],
  ['studio_create_records', { ...VERB_TEXT.create, label: 'Create all records', done: 'Records created' }],
  ['studio_archive', { label: 'Archive app', running: 'Archiving…', done: 'App archived', notDone: 'App not archived', failed: 'Archive failed' }],
  ['studio_script', { ...VERB_TEXT.run, label: 'Confirm script action', done: 'Script action finished' }],
])

const OUTCOME_LABEL: Record<string, string> = {
  OK: 'Done',
  DENIED: 'Not permitted',
  NOT_FOUND: 'Not found',
  INVALID_INPUT: 'Invalid request',
  TRUNCATED: 'Partial result',
  ERROR: 'Failed',
}

/** Describes a pending action's verb, button text, set status, and display text (matches web UI). */
export function describePendingAction(render: AssistantPendingActionRender, action?: AssistantPendingAction, turnRunning = false): {
  verb: ActionVerb
  deletes: boolean
  isSet: boolean
  total: number
  noun: string
  confirmLabel: string
  status: NonNullable<AssistantPendingAction['status']>
  statusLabel: string
} {
  const rawStatus = action?.status ?? (turnRunning ? 'PREPARING' : 'PENDING')
  const status = turnRunning && rawStatus === 'PENDING' ? 'PREPARING' : rawStatus
  const records = render.records ?? action?.records ?? []
  const total = render.recordCount ?? action?.recordCount ?? records.length
  const isSet = total > 0 || records.length > 0
  const noun = `${render.tableLabel ? `${render.tableLabel} ` : ''}${total === 1 ? 'record' : 'records'}`
  const deletes = render.toolName === 'delete_record' || (isSet && (render.processName ?? '').endsWith(BULK_DELETE_SUFFIX))
  const runsOther = isSet && render.actionKind === 'process_run' && !deletes && !(render.processName ?? '').endsWith(BULK_EDIT_SUFFIX)
  const verb: ActionVerb = deletes ? 'delete' : runsOther ? 'run' : render.toolName === 'create_record' ? 'create' : 'save'
  const kind = render.actionKind || action?.toolName || render.toolName
  const vt = STUDIO_VERBS.get(kind) ?? VERB_TEXT[verb]
  const confirmLabel = !isSet ? vt.label : verb === 'run' ? `Run on ${total}` : `${vt.label} ${total}`
  let statusLabel: string
  switch (status) {
    case 'PREPARING': statusLabel = 'Preparing proposal…'; break
    case 'RUNNING': statusLabel = vt.running; break
    case 'EXECUTED': statusLabel = vt.done; break
    case 'FAILED': statusLabel = isSet ? vt.failed : vt.notDone; break
    case 'REJECTED': statusLabel = 'Cancelled, nothing changed'; break
    case 'EXPIRED': statusLabel = 'Expired, nothing changed'; break
    default: statusLabel = 'Waiting for your confirmation'; break
  }
  return { verb, deletes, isSet, total, noun, confirmLabel, status, statusLabel }
}

function showingText(shown: number, listed: number, total: number): string {
  if (listed === 0) return 'no names listed'
  if (listed === total) return shown === total && total > 1 ? `showing all ${total}` : `showing ${shown}`
  return listed < total ? `showing ${shown} of ${total} names` : `showing ${shown} names`
}

/** The answer's markdown as plain text (bold, code and heading markers dropped). */
export function plainText(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^#{1,6}\s+/gm, '')
}

/** Word-wraps text to a width in cells (long words are cut); keeps blank lines. */
export function wrap(text: string, width: number): string[] {
  const w = Math.max(1, width)
  const out: string[] = []
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    if (!paragraph.trim()) {
      out.push('')
      continue
    }
    let line = ''
    for (const word of paragraph.split(/(\s+)/)) {
      if (!word) continue
      const candidate = line + word
      if (cellWidth(candidate) <= w) {
        line = candidate
        continue
      }
      if (line.trim()) out.push(line.trimEnd())
      line = /^\s+$/.test(word) ? '' : word
      while (cellWidth(line) > w) {
        let cut = ''
        for (const ch of line) {
          if (cellWidth(cut + ch) > w) break
          cut += ch
        }
        if (!cut) cut = [...line][0]!
        out.push(cut)
        line = line.slice(cut.length)
      }
    }
    if (line.trim()) out.push(line.trimEnd())
  }
  return out
}

/** An answer's links in reading order with their offset into the conversation's numbering. */
function answerLinks(answer: AssistantAnswer, primaryKeyOf?: PrimaryKeyOf): { blocks: MdBlock[]; text: MdLink[]; extra: MdLink[] } {
  const { doc, extraLinks } = answerDocument(answer, primaryKeyOf)
  return { blocks: doc.blocks, text: doc.links, extra: extraLinks }
}

/** Every link of the conversation, in reading order, once per target per answer (what the link cursor moves over). */
export function chatLinks(exchanges: Exchange[], primaryKeyOf?: PrimaryKeyOf): Array<{ label: string; href: string }> {
  return exchanges.flatMap((e) => {
    if (!e.answer) return []
    const { text, extra } = answerLinks(e.answer, primaryKeyOf)
    return [...text, ...extra]
  })
}

function segsFrom(inlines: MdInline[], linkOffset: number, targetOfLink: (localIndex: number) => number): Seg[] {
  return inlines.map((p) => {
    if (p.style === 'link') {
      const local = p.link!
      return { text: `${p.text} ↗`, style: 'link' as const, link: linkOffset + local, target: targetOfLink(local) }
    }
    return { text: p.text, ...(p.style ? { style: p.style } : {}) }
  })
}

/** Wraps styled runs to a width, word by word; `first`/`rest` go before the first and later lines. */
export function wrapSegs(segs: Seg[], width: number, role: LineRole, first = '', rest = first): ChatLine[] {
  const words: Seg[] = []
  for (const s of segs) {
    // keep interactive buttons/chips unbroken when splitting on spaces
    if (s.style === 'button' || s.style === 'buttonOk' || s.style === 'buttonErr') {
      words.push(s)
      continue
    }
    for (const part of s.text.split(/(\s+)/)) if (part) words.push({ ...s, text: part })
  }
  const lines: ChatLine[] = []
  let cur: Seg[] = [{ text: first }]
  let used = cellWidth(first)
  let content = false
  let pendingSpace: Seg | undefined
  const flush = () => {
    lines.push(makeLine(cur, role))
    cur = [{ text: rest }]
    used = cellWidth(rest)
    content = false
    pendingSpace = undefined
  }
  for (const word of words) {
    if (/^\s+$/.test(word.text) && word.target === undefined) {
      if (content) pendingSpace = { ...word, text: ' ' }
      continue
    }
    let text = word.text
    let w = cellWidth(text)
    if (content && used + (pendingSpace ? 1 : 0) + w > width) flush()
    if (pendingSpace && content) {
      cur.push(pendingSpace)
      used += 1
    }
    pendingSpace = undefined
    while (used + w > width) {
      let cut = ''
      for (const ch of text) {
        if (used + cellWidth(cut + ch) > width) break
        cut += ch
      }
      if (!cut) break
      cur.push({ ...word, text: cut })
      flush()
      text = text.slice(cut.length)
      w = cellWidth(text)
    }
    if (text) {
      cur.push({ ...word, text })
      used += w
      content = true
    }
  }
  if (content) flush()
  return lines
}

function makeLine(segs: Seg[], role: LineRole): ChatLine {
  const merged: Seg[] = []
  for (const s of segs) {
    if (!s.text) continue
    const last = merged[merged.length - 1]
    if (last && last.style === s.style && last.link === s.link && last.target === s.target) last.text += s.text
    else merged.push({ ...s })
  }
  const link = merged.find((s) => s.link !== undefined)?.link
  const target = merged.find((s) => s.target !== undefined)?.target
  return {
    text: merged.map((s) => s.text).join(''),
    role,
    segs: merged,
    ...(link !== undefined ? { link } : {}),
    ...(target !== undefined ? { target } : {}),
  }
}

function clipChatLine(l: ChatLine, width: number): ChatLine {
  if (cellWidth(l.text) <= width) return l
  const cut = trunc(l.text, width)
  if (!l.segs?.length) return { ...l, text: cut }
  const segs: Seg[] = []
  let used = 0
  for (const s of l.segs) {
    const remaining = width - used
    if (remaining <= 0) break
    const sw = cellWidth(s.text)
    if (sw <= remaining) {
      segs.push(s)
      used += sw
    } else {
      segs.push({ ...s, text: trunc(s.text, remaining) })
      break
    }
  }
  return makeLine(segs, l.role)
}

/** A pipe table laid out like the grid: columns fitted to the width (the rest left out), cells cut with `…`. */
function mdTableLines(block: Extract<MdBlock, { kind: 'table' }>, width: number, linkOffset: number, targetOfLink: (i: number) => number): ChatLine[] {
  const cellSegs = (inl: MdInline[]) => segsFrom(inl, linkOffset, targetOfLink)
  const plain = (segs: Seg[]) => segs.map((s) => s.text).join('').replace(/\s+/g, ' ')
  const headers = block.headers.map((h) => plain(cellSegs(h)))
  const rows = block.rows.map((r) => block.headers.map((_, i) => cellSegs(r[i] ?? [])))
  const natural = headers.map((h, i) => Math.max(cellWidth(h), ...rows.map((r) => cellWidth(plain(r[i]!)))))
  const { widths, shown } = fitColumns(natural, width)
  const fit = (text: string, w: number, align: string) => {
    const t = trunc(text, w)
    const room = Math.max(0, w - cellWidth(t))
    return align === 'right' ? ' '.repeat(room) + t : t + ' '.repeat(room)
  }
  const out: ChatLine[] = []
  out.push(makeLine(headers.slice(0, shown).flatMap((h, i) => [{ text: fit(h, widths[i]!, block.aligns[i] ?? 'left'), style: 'bold' as const }, { text: i < shown - 1 ? '  ' : '' }]), 'header'))
  out.push(makeLine([{ text: widths.map((w) => glyphs().rule.repeat(w)).join('  '), style: 'dim' }], 'rule'))
  for (const r of rows) {
    const segs: Seg[] = []
    r.slice(0, shown).forEach((cell, i) => {
      const text = fit(plain(cell), widths[i]!, block.aligns[i] ?? 'left')
      const linked = cell.find((s) => s.link !== undefined)
      segs.push(linked ? { text, style: 'link', link: linked.link, target: linked.target } : { text })
      if (i < shown - 1) segs.push({ text: '  ' })
    })
    out.push(makeLine(segs, 'text'))
  }
  if (shown < headers.length) out.push(makeLine([{ text: trunc(`(${headers.length - shown} more column${headers.length - shown === 1 ? '' : 's'}: ${headers.slice(shown).join(', ')})`, width), style: 'dim' }], 'meta'))
  return out.map((l) => clipChatLine(l, width))
}

/** An answer's markdown as lines (links numbered from `offset`). */
export function answerLines(blocks: MdBlock[], width: number, offset: number, targetOfLink: (i: number) => number = (i) => offset + i): ChatLine[] {
  const out: ChatLine[] = []
  for (const block of blocks) {
    if (out.length) out.push({ text: '', role: 'blank' })
    if (block.kind === 'heading') out.push(...wrapSegs(segsFrom(block.inlines, offset, targetOfLink).map((s) => ({ ...s, style: s.style ?? 'bold' })), width, 'heading'))
    else if (block.kind === 'paragraph') out.push(...wrapSegs(segsFrom(block.inlines, offset, targetOfLink), width, 'text'))
    else if (block.kind === 'list') block.items.forEach((item, n) => {
      const bullet = block.ordered ? `${n + 1}. ` : '• '
      out.push(...wrapSegs(segsFrom(item, offset, targetOfLink), width, 'text', bullet, ' '.repeat(cellWidth(bullet))))
    })
    else out.push(...mdTableLines(block, width, offset, targetOfLink))
  }
  return out
}

function renderSimpleTable(
  headers: string[],
  aligns: Array<'left' | 'center' | 'right'>,
  rows: Array<{ cells: string[]; href?: string }>,
  width: number,
  addTarget: (target: ChatTarget) => number,
): ChatLine[] {
  if (!headers.length) return []
  const natural = headers.map((h, i) => Math.max(cellWidth(h), ...rows.map((r) => cellWidth(r.cells[i] ?? ''))))
  const { widths, shown } = fitColumns(natural, width)
  const fit = (text: string, w: number, align: string) => {
    const t = trunc(text, w)
    const room = Math.max(0, w - cellWidth(t))
    return align === 'right' ? ' '.repeat(room) + t : t + ' '.repeat(room)
  }
  const out: ChatLine[] = []
  out.push(makeLine(headers.slice(0, shown).flatMap((h, i) => [{ text: fit(h, widths[i]!, aligns[i] ?? 'left'), style: 'bold' as const }, { text: i < shown - 1 ? '  ' : '' }]), 'header'))
  out.push(makeLine([{ text: widths.map((w) => glyphs().rule.repeat(w)).join('  '), style: 'dim' }], 'rule'))
  for (const r of rows) {
    const segs: Seg[] = []
    for (let i = 0; i < shown; i++) {
      const raw = r.cells[i] ?? ''
      if (i === 0 && r.href) {
        const label = raw || r.href
        const tid = addTarget({ kind: 'link', label, href: r.href })
        segs.push({ text: fit(`${label} ↗`, widths[i]!, aligns[i] ?? 'left'), style: 'link', target: tid })
      } else {
        segs.push({ text: fit(raw, widths[i]!, aligns[i] ?? 'left') })
      }
      if (i < shown - 1) segs.push({ text: '  ' })
    }
    out.push(makeLine(segs, 'text'))
  }
  if (shown < headers.length) out.push(makeLine([{ text: trunc(`(${headers.length - shown} more column${headers.length - shown === 1 ? '' : 's'}: ${headers.slice(shown).join(', ')})`, width), style: 'dim' }], 'meta'))
  return out.map((l) => clipChatLine(l, width))
}

function renderPendingActionCard(
  render: AssistantPendingActionRender,
  exchangeIndex: number,
  state: PendingActionState | undefined,
  width: number,
  addTarget: (target: ChatTarget) => number,
  turnRunning = false,
): ChatLine[] {
  const g = glyphs()
  const b = g.border
    ? { tl: g.border.topLeft, tr: g.border.topRight, bl: g.border.bottomLeft, br: g.border.bottomRight, h: g.border.horizontal, v: g.border.vertical }
    : { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│' }
  const inner = Math.max(8, width - 4)
  const info = describePendingAction(render, state?.action, turnRunning)
  const action = state?.action
  const records = render.records ?? action?.records ?? []
  const out: ChatLine[] = []
  const isStudio = render.actionKind?.startsWith('studio_')
  const dashboard = render.actionKind === 'save_dashboard'
  const clean = (text: string) => isStudio ? studioText(text) : dashboardText(text)
  const topTitle = ` Proposed: ${clean(render.summary || `${info.confirmLabel} ${render.tableLabel}`)} `
  const topFill = Math.max(0, width - 2 - cellWidth(topTitle))
  const topText = topFill > 0
    ? `${b.tl}${b.h}${trunc(topTitle, Math.max(1, width - 3))}${b.h.repeat(Math.max(0, topFill - 1))}${b.tr}`
    : `${b.tl}${trunc(topTitle, Math.max(1, width - 2))}${b.tr}`
  out.push(clipChatLine(makeLine([{ text: topText, style: info.status === 'EXECUTED' ? 'ok' : info.status === 'FAILED' ? 'err' : info.status === 'PENDING' ? 'warn' : 'dim' }], 'card'), width))

  const pushBoxSegs = (segs: Seg[], role: LineRole = 'card') => {
    for (const l of wrapSegs(segs, width - 2, role, `${b.v} `, `${b.v} `)) {
      out.push(clipChatLine(l, width))
    }
  }
  const pushBoxText = (text: string, style?: Seg['style'], role: LineRole = 'card') => {
    for (const w of wrap(text, inner)) {
      out.push(clipChatLine(makeLine([{ text: `${b.v} `, style: 'dim' }, { text: w, ...(style ? { style } : {}) }], role), width))
    }
  }

  const statusText = `${info.statusLabel}${action?.resultSummary && info.status !== 'PENDING' && info.status !== 'PREPARING' ? ` · ${action.resultSummary}` : ''}`
  const statusStyle: Seg['style'] = info.status === 'EXECUTED' ? 'ok' : info.status === 'FAILED' ? 'err' : info.status === 'PENDING' || info.status === 'RUNNING' || info.status === 'PREPARING' ? 'warn' : 'dim'
  const pushStatus = () => pushBoxText(clean(statusText), statusStyle, info.status === 'EXECUTED' ? 'ok' : info.status === 'FAILED' ? 'error' : 'card')
  if (!isStudio) pushStatus()

  const showReview = isStudio && state?.reviewing && info.status === 'PENDING'
  if (showReview) {
    const current = action?.status === 'PENDING' && action.id === render.actionId &&
      action.toolName === render.actionKind && action.summary === render.summary
    const detail = current && action.changes?.find(ch => ch.field === 'Review')?.value
    if (state.loadingReview) pushBoxText('Loading details…', 'dim')
    else if (detail) {
      for (const line of detail.split(/\r?\n/)) pushBoxText(clean(line))
    } else pushBoxText('Details unavailable. Check your access or request a fresh proposal.', 'warn')
  }
  const hidePreview = showReview || render.actionKind === 'studio_script' || render.actionKind === 'studio_create_records'
  const preview = dashboard ? dashboardProposalChanges(render, action) : hidePreview ? [] : render.changes
  if (dashboard && !preview.length && info.status === 'PENDING' && !state?.busy) {
    pushBoxText(action || state?.error ? 'Details unavailable. Check access or request a fresh proposal.' : 'Loading details…', 'dim')
  }
  for (const ch of preview) {
    pushBoxSegs([
      { text: `${clean(ch.label)}: `, style: 'dim' },
      ch.value === null ? { text: '(empty)', style: 'dim' } : { text: clean(ch.value) },
    ])
  }

  if (info.isSet) {
    const expanded = Boolean(state?.expanded)
    const visible = expanded ? records : records.slice(0, NAMES_IN_VIEW)
    const countSegs: Seg[] = [{ text: `${info.total} ${info.noun} · ${showingText(visible.length, records.length, info.total)}`, style: 'bold' }]
    if (records.length > NAMES_IN_VIEW) {
      const label = expanded ? 'Show fewer' : `See all ${records.length}`
      const tid = addTarget({ kind: 'action-toggle', exchangeIndex, actionId: render.actionId, label })
      countSegs.push({ text: '  ' }, { text: `[ ${label} ]`, style: 'button', target: tid })
    }
    pushBoxSegs(countSegs)
    if (records.length > 0 && records.length !== info.total) {
      pushBoxText(`The list holds ${records.length} ${records.length === 1 ? 'name' : 'names'}, not ${info.total}.`, 'warn')
    }
    for (const rec of visible) {
      const name = rec.label || String(rec.id)
      if (rec.href) {
        const tid = addTarget({ kind: 'link', label: name, href: rec.href })
        pushBoxSegs([{ text: '• ', style: 'dim' }, { text: `${name} ↗`, style: 'link', target: tid }])
      } else {
        pushBoxText(`• ${name}`)
      }
    }
  }

  // Studio reviews can span many screens. Keep the identity of the revision at the decision.
  if (isStudio) {
    if (render.summary && (topFill === 0 || out.length > 8)) pushBoxText(clean(render.summary))
    if (out.length > 8 && info.status === 'PENDING') pushBoxText('PgUp to review the changes', 'dim')
    pushStatus()
  }

  const errMsg = info.status !== 'EXECUTED' ? state?.error || action?.message : undefined
  if (errMsg) pushBoxText(errMsg, 'err', 'error')

  const resultHref = info.status !== 'REJECTED' && info.status !== 'EXPIRED' ? (action?.href ?? render.href) : undefined
  const controls: Seg[] = []
  if (info.status === 'PENDING') {
    if (state?.busy) {
      controls.push({ text: '[ Working… ]', style: 'warn' })
    } else {
      if (isStudio) {
        const label = showReview ? 'Hide details' : 'Review details'
        const reviewId = addTarget({ kind: 'action-review', exchangeIndex, actionId: render.actionId, label })
        controls.push({ text: `[ ${label} ]`, style: 'button', target: reviewId }, { text: '  ' })
      }
      if (!dashboard || preview.length) {
        const label = dashboard ? 'Save draft' : info.confirmLabel
        const confirmId = addTarget({ kind: 'action-confirm', exchangeIndex, render, label })
        controls.push({ text: `[ ${label} ]`, style: info.deletes ? 'buttonErr' : 'buttonOk', target: confirmId }, { text: '  ' })
      }
      const cancelId = addTarget({ kind: 'action-cancel', exchangeIndex, render, label: 'Cancel' })
      controls.push({ text: '[ Cancel ]', style: 'button', target: cancelId })
    }
  }
  if (resultHref) {
    const label = `Open ${render.tableLabel || 'record'}`
    const openId = addTarget({ kind: 'link', label, href: resultHref })
    if (controls.length) controls.push({ text: '  ' })
    controls.push({ text: `${label} ↗`, style: 'link', target: openId })
  }
  if (controls.length) pushBoxSegs(controls)

  const bottomText = `${b.bl}${b.h.repeat(Math.max(0, width - 2))}${b.br}`
  out.push(clipChatLine(makeLine([{ text: bottomText, style: 'dim' }], 'card'), width))
  return out
}

function renderRecordsBlock(render: AssistantRecordsRender, width: number, addTarget: (t: ChatTarget) => number): ChatLine[] {
  const out: ChatLine[] = []
  const shown = render.rows.length
  const total = render.totalCount ?? shown
  const caption = shown === 0
    ? `${render.tableLabel}: no rows match`
    : `${render.tableLabel}: ${shown === total ? `${total} ${total === 1 ? 'row' : 'rows'}` : `${shown} of ${total} rows`}`
  const headSegs: Seg[] = [{ text: caption, style: 'bold' }]
  if (render.openHref) {
    const tid = addTarget({ kind: 'link', label: `Open ${render.tableLabel}`, href: render.openHref })
    headSegs.push({ text: '  ' }, { text: 'Open in Query screen ↗', style: 'link', target: tid })
  }
  out.push(...wrapSegs(headSegs, width, 'header'))
  if (shown > 0 && render.columns.length > 0) {
    const headers = render.columns.map((c) => c.label || c.name)
    const aligns = render.columns.map(() => 'left' as const)
    const rows = render.rows.map((row) => ({
      cells: render.columns.map((c, idx) => row.values[c.name] ?? (idx === 0 ? String(row.id) : '')),
      href: row.href || undefined,
    }))
    out.push(...renderSimpleTable(headers, aligns, rows, width, addTarget))
  }
  if (render.truncated) {
    out.push(...wrapSegs([{ text: 'More rows match; open the query screen to see them all.', style: 'dim' }], width, 'meta'))
  }
  return out
}

function renderRecordBlock(render: AssistantRecordRender, width: number, addTarget: (t: ChatTarget) => number): ChatLine[] {
  const out: ChatLine[] = []
  const headSegs: Seg[] = [{ text: `${render.tableLabel} #${String(render.id)}`, style: 'bold' }]
  if (render.href) {
    const tid = addTarget({ kind: 'link', label: `${render.tableLabel} #${String(render.id)}`, href: render.href })
    headSegs.push({ text: '  ' }, { text: 'Open ↗', style: 'link', target: tid })
  }
  out.push(...wrapSegs(headSegs, width, 'header'))
  for (const field of render.fields) {
    out.push(...wrapSegs([
      { text: `${field.label}: `, style: 'dim' },
      { text: field.value ?? '—' },
    ], width, 'text', '  ', '  '))
  }
  return out
}

function renderHistoryBlock(render: AssistantHistoryRender, width: number): ChatLine[] {
  const out: ChatLine[] = []
  out.push(...wrapSegs([{ text: `History · ${render.tableName} #${String(render.recordId)}`, style: 'bold' }], width, 'header'))
  if (!render.entries.length) {
    out.push(...wrapSegs([{ text: 'No changes recorded.', style: 'dim' }], width, 'meta'))
    return out
  }
  for (const entry of render.entries) {
    const meta = [entry.timestamp, entry.user].filter(Boolean).join(' · ')
    if (meta) out.push(...wrapSegs([{ text: meta, style: 'dim' }], width, 'meta'))
    if (entry.message) out.push(...wrapSegs([{ text: entry.message }], width, 'text'))
    for (const d of entry.details) {
      const diff = `${d.oldValue ?? '—'} → ${d.newValue ?? '—'}${d.truncated ? ' …' : ''}`
      out.push(...wrapSegs([{ text: '• ', style: 'dim' }, { text: `${d.field}: `, style: 'bold' }, { text: diff, style: 'dim' }], width, 'text', '  ', '    '))
    }
  }
  return out
}

function renderWidgetBlock(render: AssistantWidgetRender, width: number, addTarget: (t: ChatTarget) => number): ChatLine[] {
  const out: ChatLine[] = []
  const blocks = widgetToBlocks({ type: render.widgetType, label: render.label, ...render.data }, {
    meta: { label: render.label, type: render.widgetType },
  })
  const styled = blockLines(blocks, width)
  if (!styled.length) {
    out.push(...wrapSegs([{ text: `${render.label} (${render.widgetType})`, style: 'dim' }], width, 'meta'))
    return out
  }
  for (const sl of styled) {
    if (sl.href) {
      const tid = addTarget({ kind: 'link', label: sl.text.trim() || render.label, href: sl.href })
      out.push(clipChatLine(makeLine([{ text: `${sl.text} ↗`, style: 'link', target: tid }], 'link'), width))
    } else {
      out.push(clipChatLine({ text: sl.text, role: sl.bold ? 'heading' : 'text' }, width))
    }
  }
  return out
}

function renderPresentationTable(block: AssistantPresentationTable, width: number, addTarget: (t: ChatTarget) => number): ChatLine[] {
  const out: ChatLine[] = []
  if (block.title) out.push(...wrapSegs([{ text: block.title, style: 'bold' }], width, 'heading'))
  const headers = block.columns.map((c) => c.label)
  const aligns = block.columns.map((c) => c.align ?? (block.rows.some((r) => typeof r.cells[c.key] === 'number') ? 'right' : 'left'))
  const rows = block.rows.map((r) => ({
    cells: block.columns.map((c) => r.display?.[c.key] ?? (r.cells[c.key] === null || r.cells[c.key] === undefined ? '—' : String(r.cells[c.key]))),
    href: r.href,
  }))
  out.push(...renderSimpleTable(headers, aligns, rows, width, addTarget))
  return out
}

function renderPresentationChart(block: AssistantPresentationChart, width: number, addTarget: (t: ChatTarget) => number): ChatLine[] {
  const out: ChatLine[] = []
  const g = glyphs()
  if (block.title) out.push(...wrapSegs([{ text: block.title, style: 'bold' }], width, 'heading'))
  if (!block.points.length) return out
  const max = Math.max(...block.points.map((p) => Math.abs(p.value)), 1)
  if (block.chartType === 'line') {
    const min = Math.min(...block.points.map((p) => p.value), 0)
    const span = Math.max(max - min, 1)
    const spark = block.points.map((p) => g.spark[Math.max(0, Math.min(g.spark.length - 1, Math.round(((p.value - min) / span) * (g.spark.length - 1))))]).join('')
    out.push(clipChatLine({ text: spark, role: 'number' }, width))
  }
  const labelW = Math.min(Math.max(8, Math.floor(width * 0.35)), Math.max(4, ...block.points.map((p) => cellWidth(p.label))))
  const valW = Math.min(12, Math.max(1, ...block.points.map((p) => cellWidth(p.display ?? String(p.value)))))
  const barW = Math.max(0, width - labelW - valW - 5)
  for (const pt of block.points) {
    const val = pt.display ?? String(pt.value)
    const filled = barW > 0 ? Math.max(pt.value > 0 ? 1 : 0, Math.round((Math.abs(pt.value) / max) * barW)) : 0
    const bar = barW > 0 ? g.bar.repeat(Math.min(barW, filled)) : ''
    const labelText = trunc(pt.label, labelW)
    const padLabel = ' '.repeat(Math.max(0, labelW - cellWidth(labelText)))
    const segs: Seg[] = []
    if (pt.href) {
      const tid = addTarget({ kind: 'link', label: `${pt.label}: ${val}`, href: pt.href })
      segs.push({ text: `${labelText} ↗`, style: 'link', target: tid })
    } else {
      segs.push({ text: labelText })
    }
    segs.push({ text: `${padLabel}  ` })
    if (bar) segs.push({ text: `${bar} `, style: 'code' })
    segs.push({ text: val, style: 'bold' })
    out.push(clipChatLine(makeLine(segs, 'text'), width))
  }
  return out
}

/**
 * The conversation as lines and interactive targets for a width (the panel's inner width).
 */
export function chatDocument(
  exchanges: Exchange[],
  width: number,
  now = Date.now(),
  primaryKeyOf?: PrimaryKeyOf,
): ChatDocument {
  const lines: ChatLine[] = []
  const targets: ChatTarget[] = []
  let linkOffset = 0
  const addTarget = (target: ChatTarget): number => {
    targets.push(target)
    return targets.length - 1
  }
  const add = (text: string, role: LineRole, prefix = '', link?: number, target?: number) => {
    const rest = ' '.repeat(cellWidth(prefix))
    wrap(text, width - cellWidth(prefix)).forEach((l, i) => lines.push({
      text: (i === 0 ? prefix : rest) + l,
      role,
      ...(link !== undefined ? { link } : {}),
      ...(target !== undefined ? { target } : {}),
    }))
  }

  exchanges.forEach((e, n) => {
    if (n > 0) lines.push({ text: '', role: 'blank' })
    add(e.question, 'question', 'You: ')
    if (e.contextLabel) add(`on ${e.contextLabel}`, 'context', '     ')
    if (e.attachments?.length) add(`attached: ${e.attachments.join(', ')}`, 'context', '     ')

    const answer = e.answer
    const running = !e.error && (!answer || answer.status === 'RUNNING')
    const parsed = answer ? answerLinks(answer, primaryKeyOf) : { blocks: [], text: [], extra: [] }

    // Register the answer's markdown links first so their target order matches reading order.
    const mdLinkTargets: number[] = parsed.text.map((l) => addTarget({ kind: 'link', label: l.label, href: l.href }))
    if (parsed.blocks.length) lines.push(...answerLines(parsed.blocks, width, linkOffset, (i) => mdLinkTargets[i]!))

    if (running) {
      const elapsed = Math.max(0, Math.round((now - e.startedAt) / 1000))
      const stage = e.cancelling
        ? 'stopping'
        : answer?.phaseLabel ?? e.activity ?? (answer?.phase === 'writing' ? 'writing' : answer?.phase === 'tool' ? 'working' : 'thinking')
      if (!parsed.blocks.length || e.cancelling) add(`${stage}… ${elapsed} s`, 'activity')
    }

    // Structured tool renders (pending action cards, records/record/history/widget renders)
    const hasMdTable = parsed.blocks.some((b) => b.kind === 'table')
    const renderedHrefs = new Set<string>()
    const trackTarget = (target: ChatTarget): number => {
      if (target.kind === 'link') renderedHrefs.add(target.href)
      return addTarget(target)
    }
    for (const render of answer?.renders ?? []) {
      if (render.type === 'pending_action') {
        lines.push(...renderPendingActionCard(render, n, e.actionStates?.[render.actionId], width, trackTarget, running))
      } else if (render.type === 'records' && !hasMdTable) {
        lines.push(...renderRecordsBlock(render, width, trackTarget))
      } else if (render.type === 'record' && render.fields.length > 0) {
        lines.push(...renderRecordBlock(render, width, trackTarget))
      } else if (render.type === 'history') {
        lines.push(...renderHistoryBlock(render, width))
      } else if (render.type === 'widget') {
        lines.push(...renderWidgetBlock(render, width, trackTarget))
      }
    }

    // Structured presentation blocks (tables, charts, prompt action chips)
    for (const pres of answer?.presentations ?? []) {
      for (const block of pres.blocks) {
        if (block.kind === 'table' && !hasMdTable) {
          lines.push(...renderPresentationTable(block, width, trackTarget))
        } else if (block.kind === 'chart') {
          lines.push(...renderPresentationChart(block, width, trackTarget))
        } else if (block.kind === 'actions') {
          const chips: Seg[] = []
          for (const item of block.items) {
            if (chips.length) chips.push({ text: '  ' })
            if (item.prompt !== undefined) {
              const tid = addTarget({ kind: 'prompt', label: item.label, prompt: item.prompt })
              chips.push({ text: `[ ▸ ${item.label} ]`, style: 'button', target: tid })
            } else if (item.href) {
              const tid = trackTarget({ kind: 'link', label: item.label, href: item.href })
              chips.push({ text: `${item.label} ↗`, style: 'link', target: tid })
            }
          }
          if (chips.length) lines.push(...wrapSegs(chips, width, 'link'))
        }
      }
    }

    for (const num of answer?.numbers ?? []) add(`${num.label}: ${num.value}`, 'number', '# ')

    // Extra links from tool results not already shown in markdown text or structured blocks above
    parsed.extra.forEach((link, i) => {
      const linkIndex = linkOffset + parsed.text.length + i
      if (renderedHrefs.has(link.href)) return
      const tid = addTarget({ kind: 'link', label: link.label, href: link.href })
      wrapSegs([{ text: `${link.label} ↗`, style: 'link', link: linkIndex, target: tid }], width, 'link', '→ ', '  ').forEach((l) => lines.push(l))
    })
    linkOffset += parsed.text.length + parsed.extra.length

    for (const notice of answer?.notices ?? []) add(notice.text, notice.level === 'error' ? 'error' : notice.level === 'warning' ? 'warn' : 'meta', `${notice.level}: `)

    const failed = Boolean(e.error || answer?.status === 'ERROR' || answer?.error)
    if (e.error) add(e.error, 'error')
    else if (answer?.error) add(`${answer.error.message} (${answer.error.code})`, 'error')

    // Expanded tool steps (when toggled open)
    if (!running && e.toolsExpanded && answer?.tools.length) {
      for (const tool of answer.tools) {
        const ok = tool.outcome === 'OK' || tool.outcome === 'TRUNCATED'
        const outcome = tool.outcome ? (OUTCOME_LABEL[tool.outcome] ?? tool.outcome) : 'Incomplete'
        const mark = ok ? '✓' : '!'
        lines.push(...wrapSegs([
          { text: `${mark} `, style: ok ? 'ok' : 'err' },
          { text: tool.summary || tool.name },
          { text: ` (${tool.name} · ${outcome})`, style: 'dim' },
        ], width, 'meta', '  ', '    '))
      }
    }

    // Footer line: timing/tokens + secondary controls (Retry, Tools toggle, Feedback +1/-1)
    if (!running) {
      const footerSegs: Seg[] = []
      if (answer?.elapsedMs !== undefined) {
        const tokens = answer.usage?.inputTokens !== undefined ? ` · ${answer.usage.inputTokens} in / ${answer.usage.outputTokens ?? 0} out tokens` : ''
        footerSegs.push({ text: `${(answer.elapsedMs / 1000).toFixed(1)} s${tokens}${answer.status === 'CANCELLED' ? ' · stopped' : ''}`, style: 'dim' })
      } else if (answer?.status === 'CANCELLED') {
        footerSegs.push({ text: 'stopped', style: 'dim' })
      }
      if (failed) {
        const retryId = addTarget({ kind: 'retry', exchangeIndex: n, label: 'Retry' })
        if (footerSegs.length) footerSegs.push({ text: '  ' })
        footerSegs.push({ text: '[ Retry ]', style: 'button', target: retryId })
      }
      if (answer?.tools.length) {
        const label = `Tools (${answer.tools.length}) ${e.toolsExpanded ? '▾' : '▸'}`
        const toolsId = addTarget({ kind: 'tools-toggle', exchangeIndex: n, label })
        if (footerSegs.length) footerSegs.push({ text: '  ' })
        footerSegs.push({ text: `[ ${label} ]`, style: 'dim', target: toolsId })
      }
      if (answer?.status === 'COMPLETE' && typeof answer.messageId === 'number' && answer.messageId > 0) {
        if (e.feedback === 1) {
          if (footerSegs.length) footerSegs.push({ text: '  ' })
          footerSegs.push({ text: 'Helpful ✓', style: 'ok' })
        } else if (e.feedback === -1) {
          if (footerSegs.length) footerSegs.push({ text: '  ' })
          footerSegs.push({ text: 'Feedback sent', style: 'dim' })
        } else {
          const upId = addTarget({ kind: 'feedback', exchangeIndex: n, messageId: answer.messageId, rating: 1, label: 'Good response' })
          const downId = addTarget({ kind: 'feedback', exchangeIndex: n, messageId: answer.messageId, rating: -1, label: 'Bad response' })
          if (footerSegs.length) footerSegs.push({ text: '  ' })
          footerSegs.push({ text: '[ +1 ]', style: 'dim', target: upId }, { text: ' ' }, { text: '[ -1 ]', style: 'dim', target: downId })
        }
      }
      if (footerSegs.length) lines.push(...wrapSegs(footerSegs, width, 'meta'))
    }
  })

  return { lines: lines.map((l) => clipChatLine(l, width)), targets }
}

/** The conversation as lines for a width (the panel's inner width). */
export function chatLines(exchanges: Exchange[], width: number, now = Date.now(), primaryKeyOf?: PrimaryKeyOf): ChatLine[] {
  return chatDocument(exchanges, width, now, primaryKeyOf).lines
}

/** "Person #3" / "Person (filtered, 2 selected)" / "Person" for a page context and the table's label. */
export function contextLabel(context: AssistantPageContext | undefined, tableLabel?: string): string | undefined {
  if (!context?.tableName) return undefined
  const label = tableLabel ?? context.tableName
  if (context.recordId !== undefined) return `${label} #${String(context.recordId)}`
  const parts: string[] = []
  if (context.filter) parts.push('filtered')
  if (context.selectedIds?.length) parts.push(`${context.selectedIds.length} selected`)
  return parts.length ? `${label} (${parts.join(', ')})` : label
}
