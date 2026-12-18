/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * `qqq assistant ask` and `qqq assistant config`: the first-class assistant commands, next to the
 * generated operation subcommands (`get-config`, `post-conversations-turns`, ...).
 *
 * `ask` streams the answer as the model writes it (table and text output), then prints the numbers
 * and the records and tables the answer refers to; `--json` prints the whole folded answer.
 */

import type { Command } from 'commander'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import { answerDocument, dashboardProposalChanges, dashboardText, assistantContextFor, describeAssistantConfig, linkTargetKey, markdownText, parseAppHref, parseMarkdown, studioMetadataChanged, studioText, type AssistantAnswer, type MdInline } from '@qrun-io/qqq-core'
import { EXIT, io, type Context, UsageError } from '../context.js'
import { positiveInt, type Json } from './shared.js'

/** Never display, cache or attribute a server response for a different action. */
function checkActionId(actual: number, expected: number): void {
  if (actual !== expected) throw new UiApiError(502, { code: 'INTERNAL', message: 'The server returned a different proposal.' })
}

/** The answer's markdown as plain terminal text (bold and code markers dropped). */
export function plainAnswer(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^#{1,6}\s+/gm, '')
}

/** The qqq command that opens a link's target (`qqq table get t 4`, `qqq table query t --filter-json '…'`), or '' for other pages. */
export function linkCommand(href: string): string {
  const target = parseAppHref(href)
  if (!target?.tableName) return ''
  const key = linkTargetKey(href)
  const record = /^record:[^:]+:(.*)$/.exec(key)
  if (record) return `qqq table get ${target.tableName} ${shellQuote(record[1]!)}`
  if (key === `table:${target.tableName}:` || !target.filter) return `qqq table query ${target.tableName}`
  return `qqq table query ${target.tableName} --filter-json ${shellQuote(JSON.stringify(target.filter))}`
}

function shellQuote(text: string): string {
  return /^[A-Za-z0-9_.:@%+=,/-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * Renders an answer's markdown for the terminal, block by block (so it can print while the model
 * writes): entities decoded, tables as sub-tables, each link as `label (qqq table get …)` when that
 * is short, else `label [n]` with the command listed under Links (numbered once per target).
 */
export class AnswerRenderer {
  readonly footnotes: Array<{ n: number; label: string; open: string }> = []
  private readonly noted = new Map<string, number>()
  private printed = 0

  constructor(private readonly width = 100) {}

  private note(label: string, href: string): number {
    const key = linkTargetKey(href)
    let n = this.noted.get(key)
    if (n === undefined) {
      n = this.noted.size + 1
      this.noted.set(key, n)
      this.footnotes.push({ n, label, open: linkCommand(href) || href })
    }
    return n
  }

  /** Text for the blocks completed since the last call (all of them when `done`), '' when none. */
  next(text: string, done: boolean): string {
    // A partial marker ("-", "2.", or a table divider) can look like a new paragraph
    // and then merge back into the last block. Only commit blocks from complete lines.
    const lines = done ? text : text.slice(0, text.lastIndexOf('\n') + 1)
    const doc = parseMarkdown(lines)
    const complete = done || /\n[ \t\r]*\n$/.test(lines) ? doc.blocks.length : Math.max(0, doc.blocks.length - 1)
    const out: string[] = []
    for (; this.printed < complete; this.printed++) {
      const block = doc.blocks[this.printed]!
      const inTable = block.kind === 'table'
      out.push(markdownText({ blocks: [block], links: doc.links }, this.width, (part: MdInline) => {
        const open = linkCommand(part.href ?? '')
        if (!inTable && open && !open.includes('--filter-json') && open.length <= 48) return `${part.text} (${open})`
        return `${part.text} [${this.note(part.text, part.href ?? '')}]`
      }))
    }
    return out.join('\n\n')
  }

  /** Numbers the answer's other links (tool results) the text did not show, once per target. */
  extra(answer: { text: string; links: Array<{ label: string; href: string }> }): void {
    for (const link of answerDocument(answer).extraLinks) this.note(link.label, link.href)
  }
}

/** The whole answer rendered at once (tests, and output that is not streamed). */
export function renderAnswer(answer: { text: string; links: Array<{ label: string; href: string }> }, width = 100): { text: string; links: Array<{ n: number; label: string; open: string }> } {
  const renderer = new AnswerRenderer(width)
  const text = renderer.next(answer.text, true)
  renderer.extra(answer)
  return { text, links: renderer.footnotes }
}

export function registerAssistant(noun: Command, ctx: () => Context): void {
  noun.command('config')
    .description('Whether the assistant answers on this server, with which model, or why not (reason and what to configure).')
    .action(async () => {
      const c = ctx()
      const view = await (await c.assistant()).config()
      const { raw: _raw, ...data } = view
      const rows: Json[] = [
        { setting: 'status', value: describeAssistantConfig(view) },
        ...(view.model ? [{ setting: 'model', value: view.model }] : []),
        ...(view.displayName ? [{ setting: 'name', value: view.displayName }] : []),
        ...(view.shortcut ? [{ setting: 'web shortcut', value: view.shortcut }] : []),
        ...(view.limits ? Object.entries(view.limits).map(([k, v]) => ({ setting: k, value: Array.isArray(v) ? v.join(', ') : String(v) })) : []),
        ...view.starterPrompts.map((p, i) => ({ setting: i === 0 ? 'try asking' : '', value: p })),
      ]
      c.print({ data, rows, columns: ['setting', 'value'] })
    })

  noun.command('ask <question...>')
    .description('Ask the assistant using your permissions and the conversation’s current mode.')
    .option('--write', 'request write proposals for this conversation, each requiring separate confirmation')
    .option('--read-only', 'disable write proposals for this conversation')
    .option('-t, --table <table>', 'ask about a table: sent as the page context, as the web UI does')
    .option('-r, --record <id>', 'with --table: ask about this record')
    .option('-c, --conversation <id>', 'continue a conversation (the id is printed after each answer)')
    .addHelpText('after', '\nExamples:\n  qqq assistant ask "how many customers are there"\n  qqq assistant ask --table order --record 42 "what changed on this order?"\n  qqq assistant ask -c 3 "and how many orders?"\n  qqq assistant ask --json "top 5 customers by orders"')
    .action(async (words: string[], options: { table?: string; record?: string; conversation?: string; write?: boolean; readOnly?: boolean }) => {
      const c = ctx()
      const question = words.join(' ').trim()
      if (!question) throw new UsageError('give a question')
      if (options.record && !options.table) throw new UsageError('--record needs --table')
      if (options.write && options.readOnly) throw new UsageError('Choose either --write or --read-only.')
      let conversationId = options.conversation ? positiveInt(options.conversation, '--conversation') : undefined
      const assistant = await c.assistant()
      if (options.write || options.readOnly) {
        const config = await assistant.config()
        if (!config.enabled) throw new UsageError('The Assistant is unavailable.')
        if (config.features?.autoConfirm) throw new UsageError('This server may confirm actions automatically. The requested mode requires separate confirmation.')
        if (config.features?.writeMode) {
          const writeMode = Boolean(options.write)
          conversationId ??= (await assistant.createConversation({ context: assistantContextFor({ tableName: options.table, recordId: options.record }) })).id
          const updated = await assistant.updateConversation(conversationId, { writeMode })
          if (updated.writeMode !== writeMode) throw new UsageError('The requested mode was not confirmed by the server.')
        } else if (options.readOnly) {
          throw new UsageError('This server cannot enforce a read-only conversation. No question was sent.')
        } else if (!config.features?.pendingActions) {
          throw new UsageError('This server does not advertise confirmation of proposed actions.')
        }
        // Assistant 0.1 grants proposal tools per user. Its "writes" flag covers only ordinary record edits.
      }
      const human = c.format === 'table' || c.format === 'text'
      const renderer = new AnswerRenderer(Math.max(40, io.width() ?? 100))
      let printedAny = false
      const emit = (text: string) => {
        if (!text) return
        io.out(`${printedAny ? '\n\n' : ''}${text}`)
        printedAny = true
      }
      const answer = await assistant.ask(question, {
        conversationId,
        context: assistantContextFor({ tableName: options.table, recordId: options.record }),
        onEvent: (event, partial) => {
          if (!human) return
          // whole blocks as the model completes them, rendered (a table prints once it is complete)
          if (event.type === 'text.delta') emit(renderer.next(partial.text, false))
          else if (event.type === 'tool.start' && typeof event.summary === 'string' && event.summary) c.note(`… ${event.summary}`)
        },
      })
      if (answer.status === 'ERROR') {
        if (printedAny) io.out('\n')
        throw new UiApiError(502, { code: answer.error?.code ?? 'INTERNAL', message: answer.error?.message ?? 'The assistant could not answer.' })
      }
      if (!human) {
        c.print({ data: answer })
        return
      }
      emit(renderer.next(answer.text, true))
      io.out('\n')
      for (const notice of answer.notices) c.note(`${notice.level}: ${notice.text}`)
      if (answer.numbers.length) {
        io.out('\n')
        c.print({ data: answer.numbers, rows: answer.numbers.map((n) => ({ number: n.label, value: n.value })), columns: ['number', 'value'] })
      }
      if (answer.pendingActions?.length) {
        io.out('\nPending actions\n')
        const unavailable = new Set<number>()
        for (const proposal of answer.pendingActions) {
          if (proposal.actionKind !== 'save_dashboard') continue
          const current = await assistant.getAction(proposal.actionId)
          const changes = dashboardProposalChanges(proposal, current)
          io.out('Dashboard draft #' + proposal.actionId + '\n')
          if (!changes.length) {
            unavailable.add(proposal.actionId)
            io.out('Details unavailable. Check your access or request a fresh proposal.\n')
          }
          for (const change of changes) {
            io.out('  ' + dashboardText(change.label) + ' · ' + dashboardText(change.value ?? '') + '\n')
          }
        }
        for (const action of answer.pendingActions) {
          if (!action.actionKind?.startsWith('studio_')) continue
          io.out('Studio review #' + action.actionId + ' · qqq assistant review ' + action.actionId + '\n')
          // A table cell can clip the warning about replacing unpublished changes.
          io.out('  ' + studioText(action.summary) + '\n')
          for (const change of action.changes) {
            io.out(studioText('  ' + change.label + ' · ' + (change.value ?? '')) + '\n')
          }
        }
        c.print({
          data: answer.pendingActions,
          rows: answer.pendingActions.map((p) => ({
            id: p.actionId,
            action: p.actionKind?.startsWith('studio_') ? 'Studio review #' + p.actionId : p.summary,
            confirm: unavailable.has(p.actionId) ? '' : `qqq assistant confirm ${p.actionId}`,
            reject: `qqq assistant reject ${p.actionId}`,
          })),
          columns: ['id', 'action', 'confirm', 'reject'],
        })
      }
      renderer.extra(answer)
      if (renderer.footnotes.length) {
        io.out('\nLinks\n')
        c.print({ data: renderer.footnotes, rows: renderer.footnotes.map((f) => ({ n: `[${f.n}]`, label: f.label, open: f.open })), columns: ['n', 'label', 'open'] })
      }
      const seconds = answer.elapsedMs === undefined ? '' : `${(answer.elapsedMs / 1000).toFixed(1)} s, `
      c.note(`(${seconds}conversation ${answer.conversationId}; continue with: qqq assistant ask -c ${answer.conversationId} "...")`)
    })

  noun.command('review <actionId>')
    .description('Read a proposed change using your current access. This does not confirm it.')
    .action(async (rawId: string) => {
      const c = ctx()
      const id = positiveInt(rawId, '<actionId>')
      const action = await (await c.assistant()).getAction(id)
      checkActionId(action.id, id)
      if (c.format !== 'table' && c.format !== 'text') {
        c.print({ data: action })
        return
      }
      io.out(studioText('#' + id + ' · ' + action.status + ' · ' + action.summary) + '\n')
      if (action.status !== 'PENDING') return
      if (!action.changes?.length) {
        io.out('Details unavailable. Check your access or request a fresh proposal.\n')
        return
      }
      for (const change of action.changes) {
        io.out(studioText(change.label) + '\n')
        for (const line of (change.value ?? '').split(/\r?\n/)) io.out(studioText(line) + '\n')
      }
    })

  noun.command('confirm <actionId>')
    .description('Confirm a pending write proposed by the assistant (runs once with your session).')
    .action(async (rawId: string) => {
      const c = ctx()
      const id = positiveInt(rawId, '<actionId>')
      const action = await (await c.assistant()).confirmAction(id)
      checkActionId(action.id, id)
      if (action.status !== 'EXECUTED') process.exitCode = EXIT.error
      if (studioMetadataChanged(action)) c.metadataChanged()
      c.print({
        data: action,
        rows: [{ id: action.id, status: action.status, summary: action.resultSummary ?? action.summary, ...(action.href ? { open: linkCommand(action.href) || action.href } : {}) }],
        columns: ['id', 'status', 'summary', ...(action.href ? ['open'] : [])],
      })
    })

  noun.command('reject <actionId>')
    .description('Cancel a pending write proposed by the assistant; nothing changes.')
    .action(async (rawId: string) => {
      const c = ctx()
      const id = positiveInt(rawId, '<actionId>')
      const action = await (await c.assistant()).rejectAction(id)
      checkActionId(action.id, id)
      if (action.status !== 'REJECTED') process.exitCode = EXIT.error
      c.print({
        data: action,
        rows: [{ id: action.id, status: action.status, summary: action.resultSummary ?? action.summary }],
        columns: ['id', 'status', 'summary'],
      })
    })

  noun.command('conversations')
    .description('List your assistant conversations.')
    .option('--archived', 'list archived conversations instead of active ones')
    .action(async (options: { archived?: boolean }) => {
      const c = ctx()
      const list = await (await c.assistant()).listConversations(options.archived ? 'ARCHIVED' : 'ACTIVE')
      c.print({
        data: list,
        rows: list.map((conv) => ({
          id: conv.id,
          title: conv.title ?? '(untitled)',
          mode: conv.writeMode ? 'write' : 'read-only',
          unread: conv.unreadCount,
          pinned: conv.pinned ? 'yes' : '',
          running: conv.running ? 'yes' : '',
        })),
        columns: ['id', 'title', 'mode', 'unread', 'pinned', 'running'],
      })
    })

  noun.command('access')
    .description('Explain which UI API operations the assistant can call for you, and why.')
    .option('-t, --table <table>', 'explain access for one table')
    .option('-p, --prompt <text>', 'explain access for a prompt')
    .action(async (options: { table?: string; prompt?: string }) => {
      const c = ctx()
      const report = await (await c.assistant()).explainAccess({ table: options.table, prompt: options.prompt })
      c.print({
        data: report,
        rows: report.tables.map((t) => ({
          table: t.label || t.table,
          access: t.dataAccess,
          source: t.dataAccessSource,
          allowed: t.operations.filter((o) => o.allowed).map((o) => o.tool).join(', '),
          denied: t.operations.filter((o) => !o.allowed).map((o) => o.tool).join(', '),
        })),
        columns: ['table', 'access', 'source', 'allowed', 'denied'],
      })
    })
}
