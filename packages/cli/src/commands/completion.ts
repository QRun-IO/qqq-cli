/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Shell completion. The shell scripts are static and small; they call the hidden `qqq __complete`
 * with the words typed so far, which answers from the command tree and the cached metadata
 * (tables, processes, widgets, fields, operation ids) without touching the network.
 */

import type { Command } from 'commander'
import { OPERATIONS, clearMetaDataCache, editableFieldNames, resolveProfile, terminalMetaDataScope, readCachedMetaData, readCachedTableMeta, tablePermits, type TableAction } from '@qrun-io/qqq-core'
import { type Context, UsageError } from '../context.js'

const SCRIPTS: Record<string, string> = {
  bash: `# qqq bash completion: eval "$(qqq completion bash)"
_qqq_complete() {
  local IFS=$'\\n'
  COMPREPLY=( $(qqq __complete -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null) )
}
complete -o default -F _qqq_complete qqq
`,
  zsh: `# qqq zsh completion: eval "$(qqq completion zsh)"
_qqq() {
  local -a candidates
  candidates=("\${(@f)$(qqq __complete -- "\${words[@]:1:$CURRENT-1}" 2>/dev/null)}")
  compadd -- "\${candidates[@]}"
}
compdef _qqq qqq
`,
  fish: `# qqq fish completion: qqq completion fish | source
complete -c qqq -f -a '(qqq __complete -- (commandline -opc)[2..-1] (commandline -ct))'
`,
  pwsh: `# qqq PowerShell completion: qqq completion pwsh | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName 'qqq', 'qqq.exe' -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @($commandAst.CommandElements | Select-Object -Skip 1 | Where-Object { $_.Extent.StartOffset -lt $cursorPosition } | ForEach-Object {
    if ($_ -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $_.Value } else { $_.ToString() }
  })
  if ($wordToComplete -eq '') { $words += '__QQQ_EMPTY__' }
  & qqq __complete -- @words 2>$null | ForEach-Object {
    $text = if ($_ -match '[\\s''"\`$&|;<>()]') { "'" + ($_ -replace "'", "''") + "'" } else { $_ }
    [System.Management.Automation.CompletionResult]::new($text, $_, 'ParameterValue', $_)
  }
}
`,
}

/** The `qqq table` commands that write, and the write each one makes: a table that does not take it is not offered. */
const TABLE_WRITES: Record<string, TableAction> = { create: 'insert', copy: 'insert', 'bulk-insert': 'insert', update: 'edit', 'widget-form': 'edit', 'bulk-edit': 'edit', delete: 'delete', 'bulk-delete': 'delete' }
/**
 * Flags whose value starts with a field that gets a value. On a command that changes records only the
 * fields a person may change are offered; on one that makes a new record (create, copy) every field,
 * since a new record may be given a value for a field that is not editable.
 */
const SET_FLAGS = ['--set', '-s']
/** The same, on the `qqq table` commands that have them (elsewhere the short forms mean other things). */
const WRITE_FIELD_FLAGS: Record<string, string[]> = { create: ['--upload', '-u'], update: ['--upload', '-u', '--editor', '-e'], 'bulk-edit': ['--clear'] }

/** Shell scripts pass the original global options as words after __complete --. */
function completionTarget(context: Context, command: Command, before: string[]) {
  let { profile, server } = context.options
  for (let i = 0; i < before.length; i++) {
    const word = before[i]!
    if (word === '--server') server = before[++i]
    else if (word.startsWith('--server=')) server = word.slice('--server='.length)
    else if (word === '--profile' || (word === '-p' && !command.options.some(o => o.short === '-p'))) profile = before[++i]
    else if (word.startsWith('--profile=')) profile = word.slice('--profile='.length)
  }
  return resolveProfile({ profile, server })
}

/** The subcommand a word list points at, and the words after it. */
function locate(root: Command, words: string[]): { command: Command; rest: string[] } {
  let command = root
  let i = 0
  while (i < words.length) {
    const w = words[i]!
    if (w.startsWith('-')) {
      if (w.startsWith('--') && w.includes('=')) { i++; continue }
      const option = command.options.find((o) => o.long === w || o.short === w) ?? root.options.find((o) => o.long === w || o.short === w)
      i += option && option.required ? 2 : 1
      continue
    }
    const next = command.commands.find((c) => c.name() === w || c.aliases().includes(w))
    if (!next) break
    command = next
    i++
  }
  return { command, rest: words.slice(i) }
}

export function registerCompletion(program: Command, ctx: () => Context): void {
  program.command('completion <shell>')
    .description('Print a completion script for bash, zsh, fish or pwsh (PowerShell).')
    .action((shell: string) => {
      const script = SCRIPTS[shell]
      if (!script) throw new UsageError(`Unknown shell "${shell}"; use bash, zsh, fish or pwsh.`)
      process.stdout.write(script)
    })

  const cache = program.command('cache').description('The local metadata cache (what completion and listings read).')
  cache.command('show').description('Where the cache is and how old it is.').action(() => {
    const c = ctx()
    const entry = readCachedMetaData(c.server, { scope: terminalMetaDataScope(c.target.name) })
    c.print({ data: entry ? { server: c.server, fetchedAt: entry.fetchedAt, apiVersion: entry.apiVersion, metaDataGeneration: entry.metaDataGeneration, tables: Object.keys(entry.metaData.tables ?? {}).length, processes: Object.keys(entry.metaData.processes ?? {}).length } : { server: c.server, cached: false } })
  })
  cache.command('clear').description('Forget the cached metadata (of this server, or --all).').option('--all', 'every server').action((options: { all?: boolean }) => {
    const c = ctx()
    clearMetaDataCache(options.all ? undefined : c.server)
    c.note(options.all ? 'Cleared the metadata cache.' : `Cleared the metadata cache of ${c.server}.`)
  })
  cache.command('refresh').description('Fetch the metadata again now.').action(async () => {
    const c = ctx()
    const m = await c.metaData({ refresh: true })
    c.note(`Cached ${Object.keys(m.tables ?? {}).length} tables, ${Object.keys(m.processes ?? {}).length} processes, ${Object.keys(m.widgets ?? {}).length} widgets for ${c.server}.`)
  })

  program.command('__complete', { hidden: true })
    .description('Completion candidates for the words typed so far.')
    .allowUnknownOption()
    .allowExcessArguments()
    .argument('[words...]')
    .action(async (wordsIn: string[]) => {
      const words = wordsIn.filter((w) => w !== '--').map((w) => (w === '__QQQ_EMPTY__' ? '' : w))
      const current = words.length ? words[words.length - 1]! : ''
      const before = words.slice(0, -1)
      const { command, rest } = locate(program, before)
      const target = () => completionTarget(ctx(), command, before)
      const out = new Set<string>()
      const add = (items: Iterable<string>) => { for (const item of items) if (item.startsWith(current)) out.add(item) }
      const previous = before[before.length - 1] ?? ''
      const meta = () => {
        try {
          const t = target()
          return readCachedMetaData(t.server, { scope: terminalMetaDataScope(t.name) })?.metaData
        } catch {
          return undefined
        }
      }
      const TABLE_VERBS = new Set(['query', 'get', 'create', 'copy', 'update', 'count', 'stats', 'describe', 'delete', 'export', 'children', 'download', 'variants', 'columns', 'actions', 'bulk-insert', 'bulk-edit', 'bulk-delete', 'apis', 'api-doc', 'api-call', 'developer', 'widget-form'])
      const tableInWords = () => rest.find((w) => !w.startsWith('-')) ?? before.find((w, i) => i > 0 && !w.startsWith('-') && (TABLE_VERBS.has(before[i - 1]!) || before[i - 1] === 'audit' || before[i - 1] === 'saved-view'))
      const writesField = command.parent?.name() === 'table' && (WRITE_FIELD_FLAGS[command.name()] ?? []).includes(previous)
      const isShortFieldsFlag = previous === '-f' && (command.name() === 'query' || command.name() === 'export' || command.name() === 'children')
      if (current.startsWith('-')) {
        add(command.options.filter((o) => !o.hidden).flatMap((o) => [o.long, o.short].filter(Boolean) as string[]))
        add(program.options.flatMap((o) => [o.long].filter(Boolean) as string[]))
      } else if (['--where', '-w', '--order', '--fields', ...SET_FLAGS, '--values', '-v'].includes(previous) || isShortFieldsFlag || writesField) {
        const table = tableInWords()
        let fields: string[] = []
        try {
          const t = target()
          const tables = meta()?.tables
          const readable = table && (!tables || (Object.hasOwn(tables, table) && tables[table]?.readPermission !== false))
          const all = (readable ? readCachedTableMeta<{ fields?: Record<string, { isEditable?: boolean | null; isHidden?: boolean }> }>(t.server, table, { scope: terminalMetaDataScope(t.name) })?.fields : undefined) ?? {}
          // a flag that changes a record's field offers the editable fields only: the server sets the others
          const creates = command.parent?.name() === 'table' && TABLE_WRITES[command.name()] === 'insert'
          fields = (SET_FLAGS.includes(previous) || writesField) && !creates ? editableFieldNames(all) : Object.keys(all)
        } catch {
          fields = []
        }
        add(previous === '--order' ? fields.flatMap((f) => [f, `-${f}`]) : fields)
      } else if (previous === '--output' || previous === '-O') {
        add(['json', 'table', 'text', 'csv', 'yaml'])
      } else if (command.name() === 'api' && rest.length === 0) {
        add(OPERATIONS.map((o) => o.id))
      } else if (command.commands.length && rest.length === 0) {
        add(command.commands.filter((c) => !(c as unknown as { _hidden?: boolean })._hidden).map((c) => c.name()))
      } else {
        const m = meta()
        const parent = command.parent?.name()
        const verb = command.name()
        const positionalCount = rest.filter((w) => !w.startsWith('-')).length
        if (((parent === 'table' && verb !== 'list') || ['query', 'get'].includes(verb)) && positionalCount === 0) {
          // a command that writes offers the tables that take that write from this user (permission and capability)
          const write = parent === 'table' ? TABLE_WRITES[verb] : undefined
          add(Object.entries((m?.tables ?? {}) as Record<string, Record<string, unknown>>).filter(([, t]) => !write || tablePermits(t, write)).map(([name]) => name))
        }
        else if (((parent === 'process' && verb !== 'list') || verb === 'run') && positionalCount === 0) add(Object.keys(m?.processes ?? {}))
        else if (parent === 'widget' && verb !== 'list' && positionalCount === 0) add(Object.keys(m?.widgets ?? {}))
        else if (parent === 'report' && verb !== 'list' && positionalCount === 0) add(Object.keys(m?.reports ?? {}))
        else if (parent === 'apps' && verb !== 'list' && positionalCount === 0) add(Object.keys(m?.apps ?? {}))
        else if (parent === 'help' && verb === 'show') add(rest.length === 0 ? ['table', 'process', 'app', 'widget', 'instance'] : Object.keys((rest[0] === 'table' ? m?.tables : rest[0] === 'process' ? m?.processes : rest[0] === 'app' ? m?.apps : rest[0] === 'widget' ? m?.widgets : {}) ?? {}))
        else if (verb === 'tables' && previous === '--app') add(Object.keys(m?.apps ?? {}))
        else if (verb === 'completion' && positionalCount === 0) add(['bash', 'zsh', 'fish', 'pwsh'])
      }
      process.stdout.write([...out].sort().join('\n') + (out.size ? '\n' : ''))
    })
}
