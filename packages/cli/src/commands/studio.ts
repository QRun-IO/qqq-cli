/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { readFile } from 'node:fs/promises'
import type { Command } from 'commander'
import { studioEdit, studioLines, studioText, studioTypes, type StudioColumn, type StudioType, type StudioEdit, type StudioRequest, type StudioResponse } from '@qrun-io/qqq-core'
import { UsageError, type Context } from '../context.js'

function revision(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UsageError('Supply a nonnegative revision number.')
  return Number(value)
}

interface EditOptions {
  column: string[]
  key?: string
  required?: string[]
  search?: string[]
  index?: string[]
  unique?: string[]
  save?: boolean
  action?: string
}

function columns(opts: EditOptions): StudioColumn[] {
  const result: StudioColumn[] = opts.column.map(value => {
    const [label, raw = 'STRING', ...extra] = value.split(':').map(part => part.trim())
    const type = raw.toUpperCase() as StudioType
    if (!label || extra.length || !Object.hasOwn(studioTypes, type)) throw new UsageError('Use Name or Name:type. Types include ' + Object.keys(studioTypes).join(', ') + '.')
    return { label, type }
  })
  for (const flag of ['required', 'search', 'index', 'unique'] as const) {
    for (const label of opts[flag] ?? []) {
      const c = result.find(c => c.label.toLowerCase() === label.trim().toLowerCase())
      if (!c) throw new UsageError('--' + flag + ' must name a new column.')
      if (flag === 'required' || flag === 'search') c[flag] = true
      else {
        if (c.index) throw new UsageError('Choose one index per column.')
        c.index = flag
      }
    }
  }
  return result
}

function editCommand(cmd: Command): Command {
  const add = (s: string, list: string[] = []) => [...list, s]
  return cmd.requiredOption('--column <name[:type]>', 'add a column, defaults to STRING (repeatable)', add)
    .option('--required <name>', 'require a value (repeatable)', add)
    .option('--search <name>', 'include in quick search (repeatable)', add)
    .option('--index <name>', 'index a column (repeatable)', add)
    .option('--unique <name>', 'enforce uniqueness (repeatable)', add)
    .option('--save', 'save as a draft only. Without this option preview the changes.')
    .addHelpText('after', '\nColumn types: ' + Object.keys(studioTypes).join(', '))
}

export function registerStudio(noun: Command, ctx: () => Context): void {
  async function request(json: StudioRequest): Promise<StudioResponse> {
    const c = ctx()
    const extensions = await c.extensions()
    extensions.require('studio')
    return (await c.call('studioWorkspace', { json })).data as StudioResponse
  }

  async function send(json: StudioRequest): Promise<void> {
    const c = ctx()
    const data = await request(json)
    if (data.release) c.metadataChanged()
    c.print({ data, rows: studioLines(data).map(studio => ({ studio })), columns: ['studio'] })
  }

  function edit(change: StudioEdit, expected: number, opts: EditOptions): Promise<void> {
    let definition
    try { definition = studioEdit(change, columns(opts)) }
    catch (error) { throw new UsageError((error as Error).message) }
    return send({ action: opts.save ? 'save' : 'preview', definition, revision: expected })
  }

  async function extend(app: string, value: string, target: string, opts: EditOptions, label?: string): Promise<void> {
    const expected = revision(value)
    const { draft } = await request({ action: 'get', app })
    const design = draft?.definition
    if (!design || design.name !== app || draft?.revision !== expected) throw new UsageError('The draft changed. Reload the design with qqq studio erd and check the revision.')
    return edit(label === undefined ? { kind: 'column', design, target } : { kind: 'child', design, target, label, action: opts.action }, expected, opts)
  }

  async function choices(possibleValueSourceName: string, searchTerm: string): Promise<void> {
    const c = ctx()
    const extensions = await c.extensions()
    extensions.require('studio')
    const result = await c.call('searchPossibleValues', {
      path: { possibleValueSourceName }, json: { searchTerm },
    })
    const data = result.data as { options?: { id: string; label: string }[] }
    const options = data.options ?? []
    const rows = options.map(({ id, label }) => ({ id: studioText(id), label: studioText(label) }))
    c.print({ data: { ...data, options }, rows, columns: ['id', 'label'] })
  }

  noun.command('permissions [query]').description('Find direct permissions you can remove from editable Studio drafts.')
    .addHelpText('after', '\nNarrow results by app, item or recipient. Use a returned id as permission in studioRemoveAccess. Listing changes nothing.')
    .action(async (query?: string) => {
      const term = query?.trim() ?? ''
      if (term.length > 256) throw new UsageError('Use at most 256 characters to find a permission.')
      await choices('studioRevocation', term)
    })

  noun.command('recipients <query>').description('Find users, groups and roles eligible for sharing on this server.')
    .addHelpText('after', '\nUse a returned id as recipient in the studioShareByName process. Searching does not grant access.')
    .action(async (value: string) => {
      const searchTerm = value.trim()
      if (Array.from(searchTerm).length < 2 || searchTerm.length > 128) throw new UsageError('Enter a name of 2 to 128 characters.')
      await choices('studioRecipient', searchTerm)
    })

  editCommand(noun.command('new <label>').description('Create a private table.').option('--key <app>', 'choose an app key instead of generating it'))
    .addHelpText('after', '\n  qqq studio new Deliveries --column Reference --search Reference --column Due:date --save')
    .action((label: string, opts: EditOptions) => edit({ kind: 'new', label, app: opts.key ?? 'app' + crypto.randomUUID().replaceAll('-', '').slice(0, 16) }, 0, opts))
  editCommand(noun.command('add-column <app> <revision> <table>').description('Add columns to a table using its key.'))
    .action((app: string, value: string, table: string, opts: EditOptions) => extend(app, value, table, opts))
  editCommand(noun.command('add-child <app> <revision> <parent> <label>').description('Link a new child table to a parent table key.')
    .option('--action <name>', 'add a parent record action for creating linked rows'))
    .action((app: string, value: string, target: string, label: string, opts: EditOptions) => extend(app, value, target, opts, label))

  noun.command('list').description('List editable apps in this instance.').action(() => send({ action: 'list' }))
  noun.command('erd <app>').alias('show').description('Show tables, relationships, processes and grants.').action((app: string) => send({ action: 'get', app }))
  noun.command('history <app>').description('Show publications.').action((app: string) => send({ action: 'history', app }))
  for (const action of ['preview', 'save'] as const) {
    noun.command(action + ' <file> <revision>').description((action === 'preview' ? 'Check a design without saving' : 'Save a draft without publishing') + ' from a definition JSON file. Use revision 0 for new apps.')
      .action(async (file: string, value: string) => {
        const expected = revision(value)
        let definition: StudioRequest['definition']
        try { definition = JSON.parse(await readFile(file, 'utf8')) }
        catch { throw new UsageError('Supply a readable Studio definition JSON file.') }
        if (!definition || !Array.isArray(definition.tables)) throw new UsageError('Supply the definition object with tables.')
        await send({ action, definition, revision: expected })
      })
  }
  noun.command('plan <app> <revision>').description('Review a saved revision and get its release digest.').action((app: string, value: string) => send({ action: 'plan', app, revision: revision(value) }))
  noun.command('publish <app> <digest> <request-uuid>').description('Publish the reviewed plan. Reuse the same UUID for a retry.')
    .action((app: string, digest: string, request: string) => {
      if (!/^[0-9a-f]{64}$/.test(digest) || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(request)) throw new UsageError('Supply the reviewed digest and a request UUID.')
      return send({ action: 'publish', app, digest, request })
    })
}
