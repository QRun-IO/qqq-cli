/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Command } from 'commander'
import { UsageError, detachBrokenPipeExit, type Context } from '../context.js'

/**
 * A qqq binary built with the terminal UI (scripts/build-binaries.mjs --with-tui) sets this before the
 * CLI starts: it runs the bundled TUI in this process with the given arguments.
 */
declare global {
  var __qqqRunTui: ((args: string[]) => Promise<void>) | undefined
}

/** What qqq ui says when neither a bundled TUI nor a source checkout is there. */
export const NO_TUI_MESSAGE = [
  'The terminal UI (qqq ui) is not part of this installation: the npm package and the plain qqq binaries carry the CLI only.',
  'To get it:',
  '  - a qqq binary built with the UI (its qqq --version says "with ui"): https://github.com/QRun-IO/qqq-cli/releases',
  '  - or from source, with Node 20+ and Bun 1.4+ (https://bun.sh):',
  '      git clone https://github.com/QRun-IO/qqq-cli && cd qqq-cli && npm ci && npm run build',
  '      node packages/cli/dist/main.js ui',
].join('\n')

/** The TUI entry in a source checkout, next to this package (dev). */
export function tuiEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(join(here, '..', '..', '..', 'tui', 'src', 'main.tsx'))
}

export function registerUi(program: Command, _ctx: () => Context): void {
  program.command('ui [route...]')
    .description('Open the terminal UI (OpenTUI on Bun). A route opens a screen directly, in the CLI grammar: `qqq ui table query person -w "lastName STARTS_WITH S"`, `qqq ui table get person 3`, `qqq ui process run sleepInteractive`.')
    .option('--theme <name>', 'high-contrast (default), classic, light; or with their own background: black, paper, vt-green, vt-amber, vt-white, retro-blue, solarized-dark, solarized-light. Saved for next time')
    .option('--ascii', 'ASCII glyphs instead of box drawing and block characters')
    .option('--linear', 'one region at a time, no side pane (as QQQ_UI_LINEAR=1)')
    .option('--screen-reader', 'screen-reader mode for this run (as QQQ_SCREEN_READER=1): linear layout, ASCII glyphs, no animation, the terminal cursor on the focused row, mouse off')
    .option('--no-screen-reader', 'screen-reader mode off for this run, whatever the saved setting says')
    .option('--mouse', 'mouse on for this run (the saved Mouse setting is on by default)')
    .option('--no-mouse', 'mouse off for this run: plain terminal text selection')
    .option('--brand <name>', 'the name the UI shows for itself (splash, window title, About), e.g. Makers4; also QQQ_BRAND, a profile\'s --brand, or the name the binary is started as')
    .option('--fresh', 'do not reopen the last session on this run (tabs and screens); see also the Reopen last session setting and :restore')
    .option('--check', 'check the terminal and tmux setup, offer fixes, and exit')
    .option('--no-check', 'skip the quick terminal check at startup')
    .allowUnknownOption(true)
    .action(async (route: string[], options: { theme?: string; brand?: string; ascii?: boolean; linear?: boolean; screenReader?: boolean; mouse?: boolean; fresh?: boolean; check?: boolean }) => {
      const globals = program.opts<{ profile?: string; server?: string }>()
      const args: string[] = []
      if (globals.profile) args.push('--profile', globals.profile)
      if (globals.server) args.push('--server', globals.server)
      if (options.theme) args.push('--theme', options.theme)
      if (options.brand) args.push('--brand', options.brand)
      if (options.ascii) args.push('--ascii')
      if (options.linear) args.push('--linear')
      if (options.screenReader === true) args.push('--screen-reader')
      if (options.screenReader === false) args.push('--no-screen-reader')
      if (options.mouse === true) args.push('--mouse')
      if (options.mouse === false) args.push('--no-mouse')
      if (options.fresh) args.push('--fresh')
      if (options.check === true) args.push('--check')
      if (options.check === false) args.push('--no-check')
      if (route.length) args.push('--', ...route)
      if (globalThis.__qqqRunTui) {
        detachBrokenPipeExit()
        return globalThis.__qqqRunTui(args)
      }
      const entry = tuiEntry()
      if (!existsSync(entry)) throw new UsageError(NO_TUI_MESSAGE)
      const bun = process.env.QQQ_BUN ?? 'bun'
      const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bun)
      const ignoreSigint = () => {}
      process.on('SIGINT', ignoreSigint)
      let result: ReturnType<typeof spawnSync>
      try {
        result = spawnSync(bun, ['run', entry, ...args], { stdio: 'inherit', shell: useShell })
      } finally {
        process.off('SIGINT', ignoreSigint)
      }
      if (result.error) throw new UsageError(`Cannot start Bun (${result.error.message}); install it (https://bun.sh) or set QQQ_BUN.`)
      process.exitCode = result.status ?? (result.signal === 'SIGINT' ? 130 : 1)
    })
}
