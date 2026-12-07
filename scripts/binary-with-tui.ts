/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Entry point of a qqq binary that carries the terminal UI (scripts/build-binaries.mjs --with-tui).
 * Only Bun builds it: the CLI stays a Node program, and `qqq ui` hands over to the bundled TUI in the
 * same process instead of spawning `bun run packages/tui/src/main.tsx` from a checkout.
 */

import { readConfig } from '@qrun-io/qqq-core'
import { launchedBrand } from '../packages/tui/src/brand'

// a branded launcher (the binary copied or linked as `makers4`): with no arguments it opens the UI,
// on the profile of the same name when there is one (packages/tui/src/brand.ts)
const launched = launchedBrand(process.argv0)
if (launched && process.argv.length <= 2) {
  let profile: string | undefined
  try {
    if (!process.env.QQQ_PROFILE && !process.env.QQQ_SERVER) profile = Object.keys(readConfig().profiles).find((p) => p.toLowerCase() === launched.toLowerCase())
  } catch {
    profile = undefined
  }
  process.argv.push(...(profile ? ['--profile', profile] : []), 'ui')
}

globalThis.__qqqRunTui = async (args: string[]) => {
  process.argv = [process.argv[0]!, 'qqq-ui', ...args]
  await import('../packages/tui/src/main.tsx')
}

// the built CLI, the same module the TUI imports as @qrun-io/qqq-cli/program, so it is bundled once
await import('../packages/cli/dist/main.js')
