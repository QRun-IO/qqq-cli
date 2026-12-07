/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * The name the terminal UI shows for itself: the splash wordmark, the terminal window title, About
 * and print footers. `qqq` unless branded, first match wins:
 *
 *   1. `qqq ui --brand Makers4`, or `QQQ_BRAND=Makers4` (both work from a shell alias or function)
 *   2. the brand of the server profile in use (`qqq profile edit makers4 --brand Makers4`, or App name
 *      in the Servers dialog's profile form)
 *   3. the name the binary was started as, when it is not `qqq` (a copy or link: `makers4`, `Makers4.exe`)
 *
 * CLI equivalents the TUI shows or copies keep `qqq`: that is the command.
 */

import { basename } from 'node:path'
import { readConfig } from '@qrun-io/qqq-core'

export const DEFAULT_BRAND = 'qqq'

/** Launch names that are the program itself, never a brand (and runtimes that host it in development). */
const PLAIN_NAMES = new Set(['qqq', 'qqq-ui', 'bun', 'bunx', 'node', 'nodejs', 'deno'])

/** The brand the binary was started as (`/usr/local/bin/makers4` → `makers4`, `Makers4.exe` → `Makers4`), or undefined. */
export function launchedBrand(argv0: string | undefined = process.argv0): string | undefined {
  if (!argv0) return undefined
  const name = basename(argv0.replace(/\\/g, '/')).replace(/\.(exe|cmd|bat|ps1)$/i, '').trim()
  if (!name || PLAIN_NAMES.has(name.toLowerCase()) || /^qqq[-_.]/i.test(name)) return undefined
  return name
}

export interface BrandSources {
  /** --brand */
  flag?: string
  /** The environment (QQQ_BRAND). */
  env?: NodeJS.ProcessEnv
  /** The profile in use (its `brand`), when one is known. */
  profile?: string
  /** How the process was started (process.argv0). */
  argv0?: string
}

/** The brand from its sources (see the module comment for the order). */
export function resolveBrand(sources: BrandSources = {}): string {
  const env = sources.env ?? process.env
  const clean = (s?: string) => s?.replace(/[\x00-\x1f\x7f]/g, '').trim() || undefined
  let fromProfile: string | undefined
  if (sources.profile) {
    try {
      fromProfile = readConfig(env).profiles[sources.profile]?.brand
    } catch {
      fromProfile = undefined
    }
  }
  return clean(sources.flag) ?? clean(env.QQQ_BRAND) ?? clean(fromProfile) ?? launchedBrand(sources.argv0 ?? process.argv0) ?? DEFAULT_BRAND
}

let current = DEFAULT_BRAND
let titleSink: ((title: string) => void) | undefined

/** The brand in effect. */
export function brand(): string {
  return current
}

/** Whether the TUI is branded (not plain qqq). */
export function isBranded(): boolean {
  return current !== DEFAULT_BRAND
}

/** `Makers4 (qqq ui)` when branded, else `qqq ui`: where the product and the program are named together. */
export function productName(): string {
  return isBranded() ? `${current} (qqq ui)` : 'qqq ui'
}

/** Sets the brand; a branded TUI also names the terminal window after it. */
export function setBrand(name: string): void {
  const next = name.trim() || DEFAULT_BRAND
  const changed = next !== current
  current = next
  if (titleSink && (changed || next !== DEFAULT_BRAND)) titleSink(next === DEFAULT_BRAND ? '' : next)
}

/** Where the window title goes (the renderer's setTerminalTitle); set once the terminal is ours. */
export function setTitleSink(sink: ((title: string) => void) | undefined): void {
  titleSink = sink
  if (sink && isBranded()) sink(current)
}
