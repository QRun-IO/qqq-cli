/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { Command } from 'commander'
import { DashboardSession, dashboardLines, dashboardRecord, dashboardText, type DashboardScreen } from '@qrun-io/qqq-core'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import { UsageError, type Context } from '../context.js'
import { showRecord } from './related.js'
import { ask } from '../prompt.js'

/** Start at the library even for direct commands. Never manufacture revision state from an id. */
async function start(c: Context, id?: string): Promise<DashboardSession> {
  const extensions = await c.extensions()
  extensions.require('dashboards')
  const session = new DashboardSession(async json => (await c.call('dashboardsWorkspace', { json })).data as DashboardScreen)
  await session.step('list')
  if (id) {
    await findPage(session, 'next', () => session.actions().some(a => a.id === 'open:' + id))
    await session.step('open:' + id)
  }
  return session
}

/** Navigate only through advertised continuations, including direct commands for later pages. */
async function findPage(session: DashboardSession, next: string, found: () => boolean): Promise<void> {
  const seen = new Set<string>()
  while (!found() && session.actions().some(a => a.id === next)) {
    const state = session.screen?.state ?? ''
    if (seen.has(state) || seen.size >= 2000) throw new UsageError('The dashboard page did not resolve. Narrow the search.')
    seen.add(state)
    await session.step(next)
  }
}

type PageOptions = { search?: string; page?: string }
async function page(session: DashboardSession, options: PageOptions, gallery = false): Promise<DashboardScreen> {
  const target = Number(options.page ?? '1')
  if (!Number.isSafeInteger(target) || target < 1 || target > 1000) throw new UsageError('Choose a page between 1 and 1000.')
  if (options.search !== undefined) await session.step(gallery ? 'gallerySearch' : 'search', { query: options.search })
  for (let i = 1; i < target; i++) await session.step(gallery ? 'galleryNext' : 'next')
  return session.screen!
}

function filters(screen: DashboardScreen) {
  return screen.fields?.filter(field => /^scope\d*$/.test(field.key ?? '')) ?? []
}

const repeatFilter = (value: string, previous: string[] = []) => [...previous, value]
const filterHelp = 'Repeat for multiple filters, e.g. --filter Region=West --filter Service=Express. See dashboards controls.'

async function applyFilters(session: DashboardSession, requested?: string[]): Promise<DashboardScreen> {
  if (!requested) return session.screen!
  const fields = filters(session.screen!)
  const selected: Record<string, string> = {}
  for (const item of requested) {
    const separator = item.indexOf('=')
    const name = separator < 0 ? 'scope' : item.slice(0, separator)
    const matches = fields.filter(field => field.key === name || field.label?.toLowerCase() === name.toLowerCase())
    const key = matches[0]?.key
    if (!key || matches.length !== 1 || Object.hasOwn(selected, key)) {
      throw new UsageError('Specify each filter once using a key from dashboards controls.')
    }
    selected[key] = item.slice(separator + 1)
  }
  return session.step('filter', selected)
}

function lines(screen: DashboardScreen): string[] {
  const applied = screen.view === 'board' ? filters(screen).filter(f => f.value) : []
  return [screen.title, screen.subtitle, screen.message, screen.asOf && 'Updated ' + screen.asOf,
    ...applied.map(f => dashboardText(f.label) + ' · ' + dashboardText(f.options?.find(o => o.value === f.value)?.label ?? f.value))].filter(Boolean).map(dashboardText).concat(
    (screen.cards ?? []).flatMap(card => {
      const id = card.actions?.find(a => /^(open|edit|detail|remove):/.test(a.id ?? ''))?.id
      return ['', ...dashboardLines(card), ...(applied.length && card.controlApplied === false ? ['Filter does not apply'] : []), ...(id ? ['ID ' + dashboardText(id.slice(id.indexOf(':') + 1))] : [])]
    }))
}

function show(c: Context, screen: DashboardScreen): void {
  c.print({ data: screen, rows: lines(screen).map(line => ({ dashboard: line })), columns: ['dashboard'] })
}

/** Human operation of all current and future server-advertised forms. */
async function interactive(c: Context, id?: string): Promise<void> {
  if (!process.stdin.isTTY) throw new UsageError('Use dashboards list or show without a terminal.')
  const session = await start(c, id)
  for (;;) {
    const screen = session.screen!
    const menu: Array<{ label: string; run(): Promise<void> }> = []
    for (const field of screen.fields ?? []) {
      const key = field.key!
      const value = session.values[key] ?? ''
      const label = field.options?.find(o => o.value === value)?.label ?? value
      menu.push({ label: dashboardText(field.label) + ' = ' + dashboardText(label), async run() {
        if (field.type === 'choice') {
          const choices = field.options ?? []
          const answer = await ask(choices.map((o, i) => (i + 1) + '. ' + dashboardText(o.label)).join('\n') + '\nChoose a value (Enter cancels) > ')
          const option = choices[Number(answer) - 1]
          if (option) session.values[key] = option.value ?? ''
        } else {
          session.values[key] = await ask(dashboardText(field.label) + ' > ')
        }
      } })
    }
    if (session.canToggleEdit) menu.push({ label: session.editing ? 'Preview' : 'Edit dashboard', async run() { session.editing = !session.editing } })
    for (const section of [screen, ...(screen.cards ?? [])]) {
      for (const action of session.visibleActions(section.actions)) {
        menu.push({ label: (section === screen ? '' : dashboardText(section.title) + ' / ') + dashboardText(action.label), async run() {
          if (action.confirm && !await c.confirm(dashboardText(action.confirm))) return
          await session.step(action.id!)
        } })
      }
    }
    for (const card of screen.cards ?? []) {
      const choices = (card.rows ?? []).flatMap((row, index) => {
        const target = dashboardRecord(card, index)
        return target ? [{ ...target, label: row.map(dashboardText).join('  |  ') }] : []
      })
      if (choices.length) menu.push({ label: dashboardText(card.title) + ' / Open record', async run() {
        const answer = await ask(choices.map((row, i) => (i + 1) + '. ' + row.label).join('\n') + '\nOpen record (Enter cancels) > ')
        const target = choices[Number(answer) - 1]
        if (!target) return
        await showRecord(c, target.tableName, target.primaryKey, {})
        await ask('Press Enter to return > ')
      } })
    }
    const answer = await ask(['', ...lines(screen), '', ...menu.map((entry, i) => (i + 1) + '. ' + entry.label), 'Choose a number or q to quit > '].join('\n'))
    if (answer.trim().toLowerCase() === 'q') return
    const selection = menu[Number(answer) - 1]
    if (!selection) continue
    try {
      await selection.run()
    } catch (error) {
      if (!(error instanceof UiApiError) || error.status !== 400) throw error
      c.note(dashboardText(error.message))
    }
  }
}

export function registerDashboards(noun: Command, ctx: () => Context): void {
  noun.command('browse [id]').description('Open the interactive library, editor, gallery, sharing and history.').action(async (id?: string) => interactive(ctx(), id))
  noun.command('list').description('List owned and shared dashboards.')
    .option('--search <name>').option('--page <number>').action(async (options: PageOptions) => {
    const c = ctx()
    show(c, await page(await start(c), options))
  })
  noun.command('controls <id>').description('List available filters and authorized values for show --filter.').action(async (id: string) => {
    const c = ctx()
    const session = await start(c, id)
    const fields = filters(session.screen!)
    const rows = fields.flatMap(field => (field.options?.length ? field.options : [{ label: field.fieldType ?? field.type, value: '' }]).map(option => ({
      key: dashboardText(field.key), filter: dashboardText(field.label), label: dashboardText(option.label), value: dashboardText(option.value),
    })))
    c.print({ data: fields, rows, columns: ['key', 'filter', 'label', 'value'] })
  })
  noun.command('show <id>').description('Render cards at your current revision.').option('--filter <value>', filterHelp, repeatFilter).action(async (id: string, opts: { filter?: string[] }) => {
    const c = ctx()
    const session = await start(c, id)
    show(c, await applyFilters(session, opts.filter))
  })
  noun.command('create <name>').description('Create a private draft.').option('--description <text>').action(async (name: string, opts: { description?: string }) => {
    const c = ctx()
    const session = await start(c)
    await session.step('new')
    show(c, await session.step('create', opts.description === undefined ? { name } : { name, description: opts.description }))
  })
  noun.command('gallery <id>').description('List eligible sources and their keys.')
    .option('--search <name>').option('--page <number>').action(async (id: string, options: PageOptions) => {
    const c = ctx()
    const session = await start(c, id)
    await session.step('add')
    const gallery = await page(session, options, true)
    c.print({ data: gallery, rows: gallery.fields?.[0]?.options?.map(o => ({ source: dashboardText(o.value), label: dashboardText(o.label) })) ?? [], footer: gallery.subtitle })
  })
  noun.command('rename <id> <name>').description('Rename the draft.').option('--description <text>').action(async (id: string, name: string, opts: { description?: string }) => {
    const c = ctx()
    const session = await start(c, id)
    await session.step('rename')
    show(c, await session.step('renameSave', opts.description === undefined ? { name } : { name, description: opts.description }))
  })
  for (const verb of ['add', 'edit']) noun.command(verb + ' <id> ' + (verb === 'add' ? '<source>' : '<widget>'))
    .description('Configure a widget on the draft. Use --preview to check the display first.')
    .option('--set <key=value...>', 'title, display, category, series, measure, operation, filter, match, binding, binding2, binding3, section, width, unit, baseline, target, dateField, period, grain, zone, text or destination')
    .option('--preview').action(async (id: string, source: string, opts: { set?: string[]; preview?: boolean }) => {
      const c = ctx()
      const session = await start(c, id)
      if (verb === 'edit') await session.step('edit:' + source)
      else if (source === 'layout') {
        await session.step('add')
        await session.step('layout')
      } else {
        await session.step('add')
        await findPage(session, 'galleryNext', () => !!session.screen?.fields?.find(f => f.key === 'source')?.options?.some(o => o.value === source))
        await session.step('choose', { source })
      }
      const values = Object.fromEntries((opts.set ?? []).map(pair => {
        const at = pair.indexOf('=')
        if (at < 1) throw new UsageError('Expected --set key=value')
        return [pair.slice(0, at), pair.slice(at + 1)]
      }))
      // Ask the registered process for dependent choices before submitting a new binding.
      for (const key of Object.keys(values).filter(k => /^binding\d+$/.test(k)).sort((a, b) => a.length - b.length || a.localeCompare(b))) {
        if (Object.hasOwn(session.values, key)) continue
        const known = Object.fromEntries(Object.entries(values).filter(([k]) => k.startsWith('binding') && Object.hasOwn(session.values, k)))
        await session.step('configure', known)
        if (!Object.hasOwn(session.values, key)) throw new UsageError('Connect the preceding dashboard filters first.')
      }
      show(c, await session.step(opts.preview ? 'preview' : 'save', values))
    })
  noun.command('detail <id> <widget>').description('Show matching rows.').option('--page <number>').option('--filter <value>', filterHelp, repeatFilter)
    .option('--record <number>', 'Open the linked record at this one-based position on the selected page.')
    .option('--row <label>', 'Limit to a displayed row group.').option('--column <label>', 'Limit to a displayed column group.')
    .action(async (id: string, widget: string, opts: { page?: string; filter?: string[]; row?: string; column?: string; record?: string }) => {
      const target = Number(opts.page ?? '1')
      if (!Number.isSafeInteger(target) || target < 1) throw new UsageError('Choose a positive page number.')
      const c = ctx()
      const session = await start(c, id)
      await applyFilters(session, opts.filter)
      const detail = await session.step('detail:' + widget)
      const selected: Record<string, string> = {}
      for (const [key, label] of [['rowGroup', opts.row], ['columnGroup', opts.column]] as const) {
        if (label === undefined) continue
        const matches = detail.fields?.find(f => f.key === key)?.options?.filter(o => o.value && o.label === label)
        if (matches?.length !== 1) throw new UsageError('Choose one available row or column label.')
        selected[key] = matches[0]!.value!
      }
      if (Object.keys(selected).length) await session.step('drill', selected)
      if (target > 1 && session.actions().some(a => a.id === 'jump')) {
        await session.step('jump', { recordPage: String(target) })
      } else {
        for (let i = 1; i < target; i++) await session.step('records:' + i)
      }
      if (opts.record !== undefined) {
        const index = Number(opts.record) - 1
        const [card] = session.screen!.cards ?? []
        const row = card && Number.isSafeInteger(index) && index >= 0 && dashboardRecord(card, index)
        if (!row) throw new UsageError('Choose a row with a linked record on this page.')
        return showRecord(c, row.tableName, row.primaryKey, {})
      }
      show(c, session.screen!)
    })
  for (const [verb, description] of Object.entries({
    duplicate: 'Duplicate a widget.', up: 'Move a widget up.',
    down: 'Move a widget down.', remove: 'Remove a widget from the draft.', history: 'List revisions.',
    restore: 'Restore a revision to a new draft.', delete: 'Delete the dashboard, shares and history.',
  })) {
    const arg = ['history', 'delete'].includes(verb) ? '' : verb === 'restore' ? ' <revision>' : ' <widget>'
    noun.command(verb + ' <id>' + arg).description(description).action(async (id: string, key: string) => {
      const c = ctx()
      const session = await start(c, id)
      if (verb === 'restore') await session.step('history')
      const action = session.actions().find(a => a.id === (arg ? verb + ':' + key : verb))
      if (!action?.id) throw new UsageError('Action unavailable for this dashboard or widget.')
      if (!action.confirm || await c.confirm(dashboardText(action.confirm))) show(c, await session.step(action.id))
    })
  }
  noun.command('copy <id> <name>').description('Create a private draft from the accessible widgets.').action(async (id: string, name: string) => {
    const c = ctx()
    const session = await start(c, id)
    const review = await session.step('copy')
    const save = review.actions?.find(a => a.id?.startsWith('copySave:'))
    if (save?.id && await c.confirm(dashboardText(review.subtitle) + ' Create copy?')) show(c, await session.step(save.id, { name }))
  })
  noun.command('share <id> <user-or-role> <recipient> <access>').description('Grant viewer or editor access to a user or role.').action(async (id: string, kind: string, audience: string, access: string) => {
    if (!['role', 'user'].includes(kind) || !['viewer', 'editor'].includes(access)) throw new UsageError('Expected user|role and viewer|editor.')
    const c = ctx()
    const session = await start(c, id)
    await session.step('sharing')
    await session.step('audience:' + kind)
    await findPage(session, 'recipientNext:' + kind, () =>
      !!session.screen?.fields?.find(f => f.key === 'audience')?.options?.some(o => o.value === audience))
    show(c, await session.step('grant:' + kind, { audience, scope: access === 'editor' ? 'READ_WRITE' : 'READ_ONLY' }))
  })
  noun.command('revoke <id> <user-or-role> <recipient>').description('Remove a direct user or role grant.').action(async (id: string, kind: string, audience: string) => {
    const c = ctx()
    const session = await start(c, id)
    await session.step('sharing')
    const action = session.actions().find(a => a.id === 'revoke:' + kind + ':' + audience)
    if (!action?.id) throw new UsageError('No matching grant.')
    if (await c.confirm(dashboardText(action.confirm))) show(c, await session.step(action.id))
  })
  noun.command('publish <id>').description('Review the latest saved draft and publish it for viewers.')
    .option('--if-state <state>', 'Require the state returned by dashboards show --json. Required with --yes.')
    .action(async (id: string, options: { ifState?: string }) => {
    const c = ctx()
    if (c.options.yes && !options.ifState) throw new UsageError('Pass --if-state with the state from the draft you reviewed.')
    const session = await start(c, id)
    if (options.ifState !== undefined && options.ifState !== session.screen?.state) {
      throw new UsageError('The dashboard changed. Review the new draft before publishing.')
    }
    const review = await session.step('review')
    if (await c.confirm(lines(review).join('\n') + '\nPublish this revision?')) show(c, await session.step('publish'))
  })
}
