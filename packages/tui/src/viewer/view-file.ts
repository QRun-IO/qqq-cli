/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatSize, resolveWindowsPowerShell, safeFileName } from '@qrun-io/qqq-core'
import { ViewerScreen } from '../screens/viewer'
import type { AppStore } from '../store'
import { detectFile, extensionOf, imageSize, type ImageFormat } from './detect'
import { chooseProtocol, detectImageSupport, imageScreen, imageScreenEnd } from './images'
import { viewerPorts } from './ports'
import { readImageSetting } from './settings'

/** Files over this size ask before they are downloaded to be viewed. */
export const VIEW_SIZE_LIMIT = 20 * 1024 * 1024

export interface ViewInput {
  /** The file name as the server gave it (not trusted). */
  name: string
  bytes: Uint8Array
  contentType?: string
  /** Offers Save from the text viewer (s). */
  save?: () => void
}

/** Extensions whose default app runs them: never opened from here, only saved to the temp folder. */
const RUNNABLE = new Set(['exe', 'com', 'bat', 'cmd', 'scr', 'msi', 'msp', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'lnk', 'hta', 'jar', 'reg', 'cpl', 'dll', 'sh', 'command', 'app', 'desktop', 'url', 'appref-ms', 'pif', 'gadget', 'inf', 'scf', 'chm', 'py', 'pl', 'rb'])

/**
 * A file name that is safe to hand to an opener on any platform: the kernel's safeFileName (no
 * folders, no reserved names), then only letters, digits, dot, dash, underscore and space, so
 * nothing in it means anything to cmd.exe (`& % ^ ( )`), a shell or an option parser; at most 100 characters.
 */
export function viewFileName(name: string): string {
  let base: string
  try {
    base = safeFileName(name)
  } catch {
    base = 'file'
  }
  let clean = base.replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^[-. ]+/, '_')
  if (clean.length > 100) {
    const ext = extensionOf(clean)
    clean = clean.slice(0, ext ? 100 - ext.length - 1 : 100) + (ext ? `.${ext}` : '')
  }
  return clean || 'file'
}

/** The file is data, never part of a command string. */
export function openerCommand(platform: NodeJS.Platform, file: string, env: Record<string, string | undefined> = {}): { command: string; args: string[]; windowsFile?: string } {
  if (platform === 'win32') return {
    command: resolveWindowsPowerShell(env) ?? 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:QQQ_VIEW_FILE -ErrorAction Stop'],
    windowsFile: file,
  }
  if (platform === 'darwin') return { command: 'open', args: [file] }
  return { command: 'xdg-open', args: [file] }
}

export interface OpenResult {
  path: string
  opened: boolean
  message: string
}

/** Each view has a private directory so repeated names cannot overwrite another open document. */
export async function openWithDefaultApp(input: Pick<ViewInput, 'name' | 'bytes'>, reason?: string): Promise<OpenResult> {
  const name = viewFileName(input.name)
  const dir = mkdtempSync(join(viewerPorts.tempRoot(), 'qqq-view-'))
  const path = join(dir, name)
  writeFileSync(path, input.bytes, { flag: 'wx', mode: 0o600 })
  const platform = viewerPorts.platform()
  const env = viewerPorts.env()
  const why = reason ? ` (${reason})` : ''
  if (RUNNABLE.has(extensionOf(name))) return { path, opened: false, message: `${name} is a program or script, so it is not opened from here; it was saved to ${path}` }
  if (platform !== 'win32' && platform !== 'darwin' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return { path, opened: false, message: `no desktop to open ${name} with; it was saved to ${path}` }
  const { command, args, windowsFile } = openerCommand(platform, path, env)
  const r = await viewerPorts.launch(command, args, windowsFile)
  return r.ok
    ? { path, opened: true, message: `opened ${name} with the default app${why}` }
    : { path, opened: false, message: `could not open ${name} (${r.error ?? 'no opener'}); it was saved to ${path}` }
}

/** Draws an image full screen when the terminal can; resolves false (nothing drawn) when it cannot. */
export async function drawImage(input: ViewInput, format: ImageFormat): Promise<{ drawn: true } | { drawn: false; why: string }> {
  const support = detectImageSupport(viewerPorts.env(), readImageSetting())
  const protocol = chooseProtocol(support, format)
  if (protocol === 'none') {
    const why = support.kitty && !support.iterm && format !== 'png' ? `this terminal draws only PNG (${format.toUpperCase()} would need converting)` : support.note
    return { drawn: false, why }
  }
  const size = viewerPorts.terminalSize()
  const dims = imageSize(input.bytes, format)
  const caption = `${viewFileName(input.name)} · ${formatSize(input.bytes.length)}${dims ? ` · ${dims.width}x${dims.height}` : ''} · any key returns`
  const content = imageScreen({ protocol, format, name: viewFileName(input.name), bytes: input.bytes, size, tmux: support.tmux, caption })
  await viewerPorts.fullScreen(content, imageScreenEnd(protocol, support.tmux))
  return { drawn: true }
}

/**
 * View a file value: images are drawn in terminals that can, text opens the read-only viewer, and
 * everything else (and images a terminal cannot draw) goes to the default app.
 */
export async function viewFile(store: AppStore, input: ViewInput): Promise<void> {
  const kind = detectFile({ name: input.name, contentType: input.contentType, bytes: input.bytes })
  const name = viewFileName(input.name)
  if (kind.kind === 'text') {
    const text = new TextDecoder().decode(input.bytes)
    store.push(new ViewerScreen(store, name, text, kind.format, input.bytes.length, input.save))
    return
  }
  let reason: string | undefined
  if (kind.kind === 'image') {
    try {
      const r = await drawImage(input, kind.format)
      if (r.drawn) return
      reason = r.why
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e)
    }
  }
  const r = await openWithDefaultApp(input, reason)
  if (r.opened) store.flash(r.message)
  else store.message(r.message, 'info', 'View')
}

/**
 * Asks before a large file is downloaded just to be viewed (the size is known before the download
 * for attachments and stored blobs); smaller or unknown sizes go straight on.
 */
export function guardSize(store: AppStore, name: string, size: number | undefined, go: () => void): void {
  if (size !== undefined && size > VIEW_SIZE_LIMIT) store.confirm(`${name} is ${formatSize(size)}. Download it to view it?`, go)
  else go()
}
