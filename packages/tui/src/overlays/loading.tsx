/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/** The loading dialog (Settings > Loading progress: dialog) and the status-line bar (bar). */

import { formatMs, progressBar, type LoadPart, type LoadProgress } from '../loading'
import { readerMode } from '../reader'
import { isAscii, theme } from '../theme'
import { pad, trunc } from '../util/text'
import { Frame, Line } from './frame'

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_ASCII = ['|', '/', '-', '\\']

/** The mark of a part still loading: a spinner frame, or in screen-reader mode a static ellipsis (no repaint to announce). */
export function spinner(now: number): string {
  if (readerMode()) return isAscii() ? '...' : '…'
  const frames = isAscii() ? SPINNER_ASCII : SPINNER
  return frames[Math.floor(now / 100) % frames.length]!
}

function mark(p: LoadPart, now: number): string {
  if (p.state === 'loading') return spinner(now)
  if (p.state === 'failed') return isAscii() ? 'x' : '✗'
  return isAscii() ? '+' : '✓'
}

/**
 * The parts listed in at most `max` lines: in the order they started, and when they do not all
 * fit, the settled ones (done first) give way to the ones still loading and those that failed.
 */
export function visibleParts(parts: LoadPart[], max: number): { shown: LoadPart[]; hidden: number } {
  if (parts.length <= max) return { shown: parts, hidden: 0 }
  const room = Math.max(0, max - 1)
  const rank = (p: LoadPart) => (p.state === 'loading' ? 0 : p.state === 'failed' ? 1 : 2)
  const keep = new Set([...parts].map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || b.i - a.i).slice(0, room).map((x) => x.p))
  return { shown: parts.filter((p) => keep.has(p)), hidden: parts.length - keep.size }
}

/** The dialog's lines (text and color), for the view and for tests. */
export function loadingLines(progress: LoadProgress, inner: number, maxParts: number, now: number): Array<{ text: string; fg: string }> {
  const t = theme()
  const c = progress.counts()
  const settled = c.done + c.failed
  const summary = ` ${settled} of ${c.total} · ${formatMs(now - progress.startedAt)}`
  const bar = progressBar(settled, c.total, Math.max(4, inner - summary.length - 2), isAscii())
  const out: Array<{ text: string; fg: string }> = [{ text: ` ${bar}${summary}`, fg: t.acc }, { text: '', fg: t.fg }]
  const { shown, hidden } = visibleParts(progress.parts, maxParts)
  for (const p of shown) {
    const time = p.state === 'loading' ? formatMs(now - p.startedAt) : p.state === 'failed' ? `failed${p.error ? `: ${p.error}` : ''}` : formatMs(p.ms ?? 0)
    const right = trunc(time, Math.max(8, Math.floor(inner / 2)))
    const left = ` ${mark(p, now)} ${p.label}${p.retry ? ` (retry ${p.retry})` : ''}`
    out.push({ text: pad(left, Math.max(0, inner - right.length - 1)) + right, fg: p.state === 'failed' ? t.err : p.state === 'loading' ? t.fg : t.dim })
  }
  if (hidden) out.push({ text: `   … ${hidden} more done`, fg: t.dim })
  out.push({ text: '', fg: t.fg })
  out.push({ text: ' Esc hides this · the page fills in as each part arrives', fg: t.dim })
  return out
}

export function LoadingDialog(props: { progress: LoadProgress; width: number; height: number; now: number }) {
  const t = theme()
  const width = Math.min(72, Math.max(30, props.width - 8))
  const inner = width - 2
  const maxParts = Math.max(3, Math.min(14, props.height - 10))
  const lines = loadingLines(props.progress, inner, maxParts, props.now)
  return (
    <Frame title={`Loading ${props.progress.title}`} width={width} height={lines.length + 2} screenWidth={props.width} screenHeight={props.height}>
      {lines.map((l, i) => <Line key={i} text={l.text} fg={l.fg} bg={t.overlayBg} />)}
    </Frame>
  )
}

/** The status-line form: `Loading <title> ███░░░ 7 of 12 · Members, Tags · 1.4 s`. */
export function loadingStatusText(progress: LoadProgress, width: number, now: number): string {
  const c = progress.counts()
  const settled = c.done + c.failed
  const waiting = progress.parts.filter((p) => p.state === 'loading').map((p) => p.label)
  const head = ` ${readerMode() ? '' : `${spinner(now)} `}Loading ${trunc(progress.title, 30)} `
  const tail = ` ${settled} of ${c.total}${c.failed ? ` (${c.failed} failed)` : ''} · ${formatMs(now - progress.startedAt)}${waiting.length ? ` · waiting for ${waiting.join(', ')}` : ''}`
  const barWidth = Math.max(4, Math.min(24, width - head.length - 40))
  return pad(head + progressBar(settled, c.total, barWidth, isAscii()) + tail, width)
}
