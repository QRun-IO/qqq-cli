/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Load progress of a screen built from many requests (a record: its definition, the record, child
 * tables, each widget section, tags, collaboration). The screen names each part as it starts and
 * closes the set once it has started everything; the app shows the progress as a dialog in the
 * middle of the screen, as a bar on the status line, or not at all (Settings > Loading progress),
 * and optionally only once the load has taken longer than the "slow" threshold.
 */

import { readConfig, writeConfig } from '@qrun-io/qqq-core'

export type LoadMode = 'modal' | 'bar' | 'off'
export const LOAD_MODES: LoadMode[] = ['modal', 'bar', 'off']

export interface LoadSettings {
  /** A dialog in the middle of the screen, a bar on the status line, or nothing. */
  mode: LoadMode
  /** Show it only when the load takes longer than `slowMs` (otherwise from the first request). */
  onlyWhenSlow: boolean
  /** What "slow" means, in milliseconds. */
  slowMs: number
}

export const DEFAULT_LOAD_SETTINGS: LoadSettings = { mode: 'modal', onlyWhenSlow: true, slowMs: 750 }

/** The longest "slow" threshold accepted (a minute). */
export const MAX_SLOW_MS = 60_000

export function describeLoadMode(mode: LoadMode): string {
  return mode === 'modal' ? 'a dialog in the middle of the screen' : mode === 'bar' ? 'a progress bar on the status line' : 'not shown'
}

export function describeLoadSettings(s: LoadSettings): string {
  if (s.mode === 'off') return 'off'
  return `${s.mode === 'modal' ? 'dialog' : 'bar'}, ${s.onlyWhenSlow ? `when slower than ${formatMs(s.slowMs)}` : 'always'}`
}

/** Settings from config's `ui.loading`, each value checked; anything missing or odd takes the default. */
export function parseLoadSettings(raw: unknown): LoadSettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const mode = LOAD_MODES.includes(o.mode as LoadMode) ? (o.mode as LoadMode) : DEFAULT_LOAD_SETTINGS.mode
  const onlyWhenSlow = typeof o.onlyWhenSlow === 'boolean' ? o.onlyWhenSlow : DEFAULT_LOAD_SETTINGS.onlyWhenSlow
  const slowMs = parseSlowMs(o.slowMs) ?? DEFAULT_LOAD_SETTINGS.slowMs
  return { mode, onlyWhenSlow, slowMs }
}

/** A threshold: a number of ms, or text like `750`, `750ms`, `1.5s`; undefined when it is not one. */
export function parseSlowMs(v: unknown): number | undefined {
  let n: number
  if (typeof v === 'number') n = v
  else if (typeof v === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s)?\s*$/i.exec(v)
    if (!m) return undefined
    n = Number(m[1]) * (m[2]?.toLowerCase() === 's' ? 1000 : 1)
  } else return undefined
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.min(MAX_SLOW_MS, Math.round(n))
}

/** The saved setting, then QQQ_UI_LOADING (`off`, `bar`, `dialog slow 2s`…) over it for this run. */
export function readLoadSettings(env: NodeJS.ProcessEnv = process.env): LoadSettings {
  let saved: LoadSettings
  try {
    saved = parseLoadSettings((readConfig(env).ui as { loading?: unknown } | undefined)?.loading)
  } catch {
    saved = { ...DEFAULT_LOAD_SETTINGS }
  }
  const override = env.QQQ_UI_LOADING?.trim()
  if (!override) return saved
  const next = applyLoadingArgs(saved, override.split(/[\s,]+/))
  return typeof next === 'string' ? saved : next
}

export function writeLoadSettings(settings: LoadSettings, env: NodeJS.ProcessEnv = process.env): void {
  const config = readConfig(env)
  config.ui = { ...config.ui, loading: { ...settings } } as never
  writeConfig(config, env)
}

export function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
}

export type PartState = 'loading' | 'done' | 'failed'

export interface LoadPart {
  label: string
  state: PartState
  startedAt: number
  /** How long it took, once settled. */
  ms?: number
  error?: string
  /** Set while the request is being sent again after connection trouble: `2/3`. */
  retry?: string
}

/** The parts of one load of one screen. A new load (another record, a refresh) is a new LoadProgress. */
export class LoadProgress {
  readonly parts: LoadPart[] = []
  readonly startedAt: number
  /** Set once the screen has started every part and all of them have settled. */
  finishedAt?: number
  /** Esc hid the dialog for this load (the status line keeps the progress). */
  dismissed = false
  private closed = false
  private ticker?: ReturnType<typeof setInterval>

  constructor(public title: string, private onChange: () => void, private readonly now: () => number = Date.now, options: { tick?: number } = {}) {
    this.startedAt = now()
    // repaint while loading: the "slow" moment and the elapsed time are seen without any other event
    if (options.tick) {
      this.ticker = setInterval(() => (this.finishedAt === undefined ? this.onChange() : this.stop()), options.tick)
      ;(this.ticker as { unref?: () => void }).unref?.()
    }
  }

  /** Starts a part; the returned function settles it (with the error when it failed). */
  begin(label: string): (error?: unknown) => void {
    const part: LoadPart = { label, state: 'loading', startedAt: this.now() }
    this.parts.push(part)
    let settled = false
    return (error?: unknown) => {
      if (settled) return
      settled = true
      part.ms = this.now() - part.startedAt
      part.state = error === undefined ? 'done' : 'failed'
      part.retry = undefined
      if (error !== undefined) part.error = error instanceof Error ? error.message : String(error)
      this.check()
      this.onChange()
    }
  }

  /** Follows a promise as one part; resolves and rejects as the promise does. */
  track<T>(label: string, work: Promise<T>): Promise<T> {
    const end = this.begin(label)
    return work.then((v) => { end(); return v }, (e: unknown) => { end(e ?? 'failed'); throw e })
  }

  /**
   * A read is being retried (client.onRetry). The client does not say which part it belongs to, so
   * every part still loading shows the retry; it goes away when the part settles.
   */
  retrying(attempt: number, max: number): void {
    if (this.finishedAt !== undefined) return
    for (const p of this.parts) if (p.state === 'loading') p.retry = `${attempt}/${max}`
    this.onChange()
  }

  /** The screen has started every part: the load finishes when they have all settled. */
  close(): void {
    this.closed = true
    this.check()
  }

  /** Abandons the load (the screen moved on): nothing more is shown for it. */
  cancel(): void {
    this.closed = true
    this.finishedAt ??= this.now()
    this.stop()
  }

  get finished(): boolean {
    return this.finishedAt !== undefined
  }

  counts(): { done: number; failed: number; loading: number; total: number } {
    let done = 0
    let failed = 0
    for (const p of this.parts) if (p.state === 'done') done++
    else if (p.state === 'failed') failed++
    return { done, failed, loading: this.parts.length - done - failed, total: this.parts.length }
  }

  elapsed(): number {
    return (this.finishedAt ?? this.now()) - this.startedAt
  }

  private check(): void {
    if (this.closed && this.finishedAt === undefined && this.parts.every((p) => p.state !== 'loading')) {
      this.finishedAt = this.now()
      this.stop()
    }
  }

  private stop(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = undefined
  }
}

/** How a load shows now: the dialog, the status-line bar, or nothing (off, finished, or not slow yet). */
export function loadDisplay(progress: LoadProgress | undefined, settings: LoadSettings, now: number = Date.now()): 'modal' | 'bar' | undefined {
  if (!progress || progress.finished || settings.mode === 'off') return undefined
  if (settings.onlyWhenSlow && now - progress.startedAt < settings.slowMs) return undefined
  // Esc on the dialog hides it for this load; the status line keeps the progress
  if (settings.mode === 'modal' && progress.dismissed) return 'bar'
  return settings.mode
}

/** A text progress bar `width` cells wide (the fraction of parts settled). */
export function progressBar(done: number, total: number, width: number, ascii = false): string {
  const w = Math.max(1, width)
  const filled = total ? Math.min(w, Math.round((done / total) * w)) : 0
  return (ascii ? '#' : '█').repeat(filled) + (ascii ? '.' : '░').repeat(w - filled)
}

/**
 * `:loading` arguments applied to settings: `modal`/`dialog`, `bar`, `off`, `always`, `slow`,
 * `slow 1.5s`, or a bare threshold (`750`, `2s`). Returns the new settings, or an error text.
 */
export function applyLoadingArgs(current: LoadSettings, args: string[]): LoadSettings | string {
  const next = { ...current }
  const usage = 'loading dialog|bar|off · loading always|slow [ms] · e.g. :loading slow 1.5s'
  if (!args.length) return usage
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.toLowerCase()
    if (a === 'modal' || a === 'dialog') next.mode = 'modal'
    else if (a === 'bar' || a === 'off') next.mode = a
    else if (a === 'on') next.mode = next.mode === 'off' ? 'modal' : next.mode
    else if (a === 'always') next.onlyWhenSlow = false
    else if (a === 'slow') {
      next.onlyWhenSlow = true
      const ms = args[i + 1] !== undefined ? parseSlowMs(args[i + 1]) : undefined
      if (ms !== undefined) {
        next.slowMs = ms
        i++
      }
    } else {
      const ms = parseSlowMs(a)
      if (ms === undefined) return usage
      next.slowMs = ms
      next.onlyWhenSlow = true
    }
  }
  return next
}
