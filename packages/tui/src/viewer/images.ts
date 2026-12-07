/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Drawing an image in the terminal: which graphics protocol the terminal speaks (from the
 * environment, or the Image display setting), the escape sequences for it, and the sizing that
 * fits the picture to the screen. Pure: nothing is written here, so tests read the sequences.
 *
 *   kitty    the kitty graphics protocol (kitty, WezTerm, Ghostty): PNG is sent as it is (f=100) in
 *            base64 chunks of 4096; other formats need decoding, which this program does not do
 *   iterm    iTerm2 inline images (iTerm2, WezTerm): any format, the terminal decodes it
 *   none     Windows Terminal (Sixel only, no encoder here), a plain console, a multiplexer that hides
 *            the outer terminal: the file goes to the operating system's default app instead
 */

import { imageSize, type ImageFormat } from './detect'

export type ImageSetting = 'auto' | 'kitty' | 'iterm' | 'off'
export const IMAGE_SETTINGS: ImageSetting[] = ['auto', 'kitty', 'iterm', 'off']
export type ImageProtocol = 'kitty' | 'iterm' | 'none'

export interface ImageSupport {
  /** What the terminal can draw, before the image format is considered. */
  kitty: boolean
  iterm: boolean
  /** Inside tmux: the sequences are wrapped for passthrough (the tmux option allow-passthrough must be on). */
  tmux: boolean
  /** Why, in a few words (the Image display help and the fallback message). */
  note: string
}

export function parseImageSetting(value: unknown): ImageSetting {
  return IMAGE_SETTINGS.includes(value as ImageSetting) ? (value as ImageSetting) : 'auto'
}

/** The terminals' graphics protocols, from the environment variables they set (and tmux and Windows Terminal, which need a note). */
export function detectImageSupport(env: Record<string, string | undefined>, setting: ImageSetting = 'auto'): ImageSupport {
  const tmux = Boolean(env.TMUX)
  if (setting === 'off') return { kitty: false, iterm: false, tmux, note: 'Image display is off' }
  if (setting === 'kitty') return { kitty: true, iterm: false, tmux, note: 'Image display is set to kitty' + (tmux ? ' (tmux passthrough)' : '') }
  if (setting === 'iterm') return { kitty: false, iterm: true, tmux, note: 'Image display is set to iterm' + (tmux ? ' (tmux passthrough)' : '') }
  const term = env.TERM ?? ''
  const program = env.TERM_PROGRAM ?? ''
  const isKitty = term === 'xterm-kitty' || Boolean(env.KITTY_WINDOW_ID)
  const isGhostty = program === 'ghostty' || term === 'xterm-ghostty' || Boolean(env.GHOSTTY_RESOURCES_DIR)
  const isWez = program === 'WezTerm' || Boolean(env.WEZTERM_EXECUTABLE)
  const isIterm = program === 'iTerm.app' || env.LC_TERMINAL === 'iTerm2' || Boolean(env.ITERM_SESSION_ID)
  const kitty = isKitty || isGhostty || isWez
  const iterm = isIterm || isWez
  if (!kitty && !iterm) {
    if (env.WT_SESSION) return { kitty: false, iterm: false, tmux, note: 'Windows Terminal draws images only as Sixel, which is not supported here' }
    return { kitty: false, iterm: false, tmux, note: tmux ? 'tmux hides the outer terminal; set Image display (kitty or iterm) to draw through tmux' : 'this terminal has no known graphics protocol (set Image display to force one)' }
  }
  return { kitty, iterm, tmux, note: `${isKitty ? 'kitty' : isGhostty ? 'Ghostty' : isWez ? 'WezTerm' : 'iTerm2'} graphics${tmux ? ' via tmux passthrough' : ''}` }
}

/**
 * The protocol for one image: kitty for PNG only (the protocol takes PNG or raw pixels), iTerm2 for
 * any format; a terminal that speaks both (WezTerm) uses kitty for PNG and iTerm2 for the rest.
 */
export function chooseProtocol(support: ImageSupport, format: ImageFormat): ImageProtocol {
  if (support.kitty && format === 'png') return 'kitty'
  if (support.iterm) return 'iterm'
  return 'none'
}

const ESC = '\x1b'
const ST = `${ESC}\\`

/** Wraps one escape sequence for tmux passthrough: `ESC P tmux ; <sequence with every ESC doubled> ESC \`. */
export function tmuxWrap(sequence: string): string {
  return `${ESC}Ptmux;${sequence.replaceAll(ESC, ESC + ESC)}${ST}`
}

export interface Cells {
  cols: number
  rows: number
}

/**
 * The cells an image takes when fitted into a box, keeping its shape. A cell is about twice as tall
 * as it is wide, so a picture of w by h pixels needs about (h / w) / 2 rows per column.
 */
export function fitCells(pixels: { width: number; height: number } | undefined, box: Cells): Cells {
  const cols = Math.max(1, box.cols)
  const rows = Math.max(1, box.rows)
  if (!pixels || pixels.width <= 0 || pixels.height <= 0) return { cols, rows }
  const rowsAtFullWidth = (cols * pixels.height) / (pixels.width * 2)
  if (rowsAtFullWidth <= rows) return { cols, rows: Math.max(1, Math.round(rowsAtFullWidth)) }
  return { cols: Math.max(1, Math.min(cols, Math.round((rows * 2 * pixels.width) / pixels.height))), rows }
}

/**
 * The kitty graphics sequence for PNG bytes: a=T (transmit and display), f=100 (PNG), the first
 * chunk carries the keys, m=1 on every chunk but the last, 4096 base64 characters each. q=2 keeps
 * the terminal from answering (the answer would arrive as keystrokes); C=1 leaves the cursor where it is.
 */
export function kittySequence(png: Uint8Array, cells: Cells, tmux = false): string {
  const data = Buffer.from(png).toString('base64')
  const chunks: string[] = []
  for (let i = 0; i < data.length; i += 4096) chunks.push(data.slice(i, i + 4096))
  if (!chunks.length) chunks.push('')
  return chunks.map((chunk, i) => {
    const more = i < chunks.length - 1 ? 1 : 0
    const keys = i === 0 ? `a=T,f=100,q=2,C=1,c=${cells.cols},r=${cells.rows},m=${more}` : `q=2,m=${more}`
    const sequence = `${ESC}_G${keys};${chunk}${ST}`
    return tmux ? tmuxWrap(sequence) : sequence
  }).join('')
}

/** The iTerm2 inline image sequence (OSC 1337 File=): size in bytes, name in base64, drawn inside a box of cells with the aspect ratio kept. */
export function itermSequence(bytes: Uint8Array, name: string, cells: Cells, tmux = false): string {
  const sequence = `${ESC}]1337;File=name=${Buffer.from(name).toString('base64')};size=${bytes.length};inline=1;width=${cells.cols};height=${cells.rows};preserveAspectRatio=1:${Buffer.from(bytes).toString('base64')}\x07`
  return tmux ? tmuxWrap(sequence) : sequence
}

export interface ImageScreenInput {
  protocol: Exclude<ImageProtocol, 'none'>
  format: ImageFormat
  name: string
  bytes: Uint8Array
  size: Cells
  tmux: boolean
  /** The caption for the last line: name, size, how to leave. */
  caption: string
}

/** Everything written for the full-screen view: clear, the image, the caption on the last line, cursor hidden. */
export function imageScreen(input: ImageScreenInput): string {
  const box: Cells = { cols: input.size.cols, rows: Math.max(1, input.size.rows - 1) }
  const cells = fitCells(imageSize(input.bytes, input.format), box)
  const picture = input.protocol === 'kitty' ? kittySequence(input.bytes, cells, input.tmux) : itermSequence(input.bytes, input.name, cells, input.tmux)
  const caption = input.caption.length > input.size.cols ? input.caption.slice(0, Math.max(0, input.size.cols - 1)) + '…' : input.caption
  return `${ESC}[?25l${ESC}[2J${ESC}[H${picture}${ESC}[${input.size.rows};1H${ESC}[7m${caption.padEnd(input.size.cols)}${ESC}[0m`
}

/** What is written after the key: the cursor back, the screen cleared (images drawn by kitty are deleted too). */
export function imageScreenEnd(protocol: Exclude<ImageProtocol, 'none'>, tmux: boolean): string {
  const deleteImages = protocol === 'kitty' ? (tmux ? tmuxWrap(`${ESC}_Ga=d,q=2${ST}`) : `${ESC}_Ga=d,q=2${ST}`) : ''
  return `${deleteImages}${ESC}[2J${ESC}[H${ESC}[?25h`
}
