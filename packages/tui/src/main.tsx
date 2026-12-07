/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * qqq ui: the terminal UI. Runs in the alternate screen with mouse tracking on (SGR 1006; the Mouse
 * setting or --no-mouse turns it off); any crash restores the terminal (renderer.destroy) before the
 * stack trace is printed.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCliRenderer } from '@opentui/core'
import { createRoot } from '@opentui/react'
import { resolveWindowsPowerShell } from '@qrun-io/qqq-core'
import { CLI_VERSION } from '@qrun-io/qqq-cli/program'
import { App } from './app'
import { setTitleSink } from './brand'
import { boot, parseArgs } from './boot'
import { runDoctor } from './doctor'
import { isShutdownNoise, quietShutdownNoise } from './exit'
import { legacyProfile } from './keys/fkeys'
import { installFKeyRewrite } from './keys/stdin-rewrite'
import { theme } from './theme'
import { viewerPorts } from './viewer/ports'

const args = parseArgs(process.argv.slice(2))
if (args.check === 'full') {
  await runDoctor({ full: true })
  process.exit(0)
}
if (!process.stdout.isTTY || process.env.TERM === 'dumb') {
  process.stderr.write('qqq ui needs a terminal with an alternate screen (TERM is dumb or stdout is not a terminal); use the qqq CLI instead.\n')
  process.exit(2)
}
if (args.check === 'startup') {
  const { report } = await runDoctor({ full: false })
  // no UTF-8 locale: plain glyphs rather than boxes of question marks
  if (report.findings.some((f) => f.id === 'unicode') && !args.ascii) args.ascii = true
}

// a terminal that is already gone makes the renderer's restore fail loudly; that noise is dropped
quietShutdownNoise()

const renderer = await createCliRenderer({
  exitOnCtrlC: true,
  // tracking starts once the store has read the saved Mouse setting (below); presses, drags and the
  // wheel only (button-event tracking, SGR 1006): no motion events, so hovering does nothing
  useMouse: false,
  enableMouseMovement: false,
  screenMode: 'alternate-screen',
  openConsoleOnError: false,
  targetFps: 30,
})

// Shift+F3 (CSI 1;2R, which OpenTUI takes for a cursor report) and the legacy and rxvt Shift/Ctrl+F
// forms reach OpenTUI as the canonical CSI n;m ~ (keys/fkeys.ts)
const fkeyRewrite = installFKeyRewrite(process.stdin, legacyProfile())

let destroyed = false
let storeRef: ReturnType<typeof boot> | undefined
function restore(): void {
  if (destroyed) return
  destroyed = true
  try {
    storeRef?.dispose()
  } catch {
    // best-effort cleanup
  }
  try {
    renderer.destroy()
  } catch {
    // already gone
  }
}

process.on('uncaughtException', (error) => {
  restore()
  if (isShutdownNoise([error])) process.exit(0)
  process.stderr.write(`qqq ui crashed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
const onTerminate = () => {
  restore()
  process.exit(0)
}
process.once('SIGTERM', onTerminate)
if (process.platform === 'win32') process.once('SIGBREAK', onTerminate)
renderer.on('destroy', () => {
  destroyed = true
  try { storeRef?.dispose() } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 10)
})

// a line for the normal screen once the alternate screen is gone (the picker closed without a choice)
let exitHint: string | undefined
process.on('exit', () => {
  // a branded run (brand.ts) named the window: give the title back to the shell
  if (titled && process.stdout.isTTY) process.stdout.write('\x1b]0;\x07')
  if (exitHint) process.stderr.write(`${exitHint}\n`)
})

// a branded TUI (Makers4) names the terminal window after itself
let titled = false
setTitleSink((title) => {
  if (destroyed) return
  titled = titled || Boolean(title)
  try {
    renderer.setTerminalTitle(title)
  } catch {
    // a terminal without titles
  }
})

// QQQ_UI_NO_QUIT=1 (the soak test): quitting from a menu is ignored, so only a crash ends the program
const store = boot({ args, quit: process.env.QQQ_UI_NO_QUIT === '1' ? () => store.flash('quit is off (QQQ_UI_NO_QUIT)') : restore, build: process.env.QQQ_UI_BUILD ?? CLI_VERSION, timers: true, hint: (text) => { exitHint = text } })
storeRef = store
process.on('unhandledRejection', (reason) => {
  if (destroyed && isShutdownNoise([reason])) return
  store.error(reason)
})

// themes with their own background (black, paper, vt-green…) paint the whole screen
store.applyBackground = (color) => {
  try {
    renderer.setBackgroundColor(color ?? 'transparent')
  } catch {
    // keep the terminal's
  }
}
store.applyBackground(theme().bg)

store.applyMouse = (on) => {
  renderer.useMouse = on
}
store.applyMouse(store.settings.mouse)

// Notifications (notify.ts): the bell and OSC 9 go out through the renderer's ordered output, between
// frames (process.stdout.write is captured by the renderer in the alternate screen, and a direct fd
// write could land in the middle of a frame). The window's focus is what the terminal reports.
store.notifications.write = (text) => {
  const session = (renderer as unknown as { nativeSession?: { write?: (bytes: Uint8Array) => boolean } }).nativeSession
  session?.write?.(new TextEncoder().encode(text))
}
renderer.on('focus', () => { store.notifications.focused = true })
renderer.on('blur', () => { store.notifications.focused = false })

store.editExternal = async (text: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-edit-'))
  const file = join(dir, 'value.txt')
  const hadCrLf = text.includes('\r\n')
  writeFileSync(file, text)
  await renderer.suspend()
  try {
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi')
    const r = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${editor} "%QQQ_EDIT_FILE%""`], { stdio: 'inherit', windowsVerbatimArguments: true, env: { ...process.env, QQQ_EDIT_FILE: file } })
      : spawnSync('/bin/sh', ['-c', `${editor} "$1"`, 'qqq-editor', file], { stdio: 'inherit' })
    if (r.error) throw new Error(`Cannot start ${editor}: ${r.error.message}`)
    if (r.status !== 0) throw new Error(`${editor} exited with ${r.status ?? r.signal}`)
    const edited = readFileSync(file, 'utf8')
    return process.platform === 'win32' && !hadCrLf ? edited.replace(/\r\n/g, '\n') : edited
  } finally {
    try {
      // the resume probes the terminal again: its cursor reports are not Shift+F3
      fkeyRewrite.quiet()
      await renderer.resume()
      fkeyRewrite.quiet()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// View on an image: the same suspend and resume as the editor, but the terminal is drawn on directly
// (viewer/images.ts builds the escape sequences) and one key brings the UI back
viewerPorts.fullScreen = async (content, after) => {
  await renderer.suspend()
  try {
    await new Promise<void>((resolve) => process.stdout.write(content, () => resolve()))
    await new Promise<void>((resolve) => {
      const stdin = process.stdin
      const wasRaw = stdin.isRaw
      const onData = () => {
        stdin.off('data', onData)
        try { stdin.setRawMode?.(wasRaw) } catch { /* not a terminal */ }
        resolve()
      }
      try { stdin.setRawMode?.(true) } catch { /* not a terminal */ }
      stdin.resume()
      // keys typed while the picture was still being sent do not count
      setTimeout(() => stdin.on('data', onData), 150)
    })
    process.stdout.write(after)
  } finally {
    fkeyRewrite.quiet()
    await renderer.resume()
    fkeyRewrite.quiet()
  }
}

// the system clipboard tool when there is one, else the terminal's OSC 52 (tmux and most terminals)
store.copyText = (text: string) => {
  if (process.platform === 'win32') {
    const ps = resolveWindowsPowerShell(process.env)
    if (ps) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'))
      const script = '$utf8 = [Text.UTF8Encoding]::new($false); $s = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8).ReadToEnd(); Set-Clipboard -Value $s'
      const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { input: text, stdio: ['pipe', 'ignore', 'ignore'], env, windowsHide: true, timeout: 10000 })
      if (!r.error && r.status === 0) return 'Set-Clipboard'
    }
    const r = spawnSync('clip', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 2000 })
    if (!r.error && r.status === 0) return 'clip'
  } else {
    const tools: Array<[string, string[]]> = process.platform === 'darwin' ? [['pbcopy', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]
    for (const [tool, toolArgs] of tools) {
      if (tool === 'wl-copy' && !process.env.WAYLAND_DISPLAY) continue
      if ((tool === 'xclip' || tool === 'xsel') && !process.env.DISPLAY) continue
      const r = spawnSync(tool, toolArgs, { input: text, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2000 })
      if (!r.error && r.status === 0) return tool
    }
  }
  return renderer.isOsc52Supported() && renderer.copyToClipboardOSC52(text) ? 'OSC 52' : undefined
}

// Ctrl+P on a screen without a record or a grid prints the screen as drawn
const frameDecoder = new TextDecoder()
store.captureScreen = () => frameDecoder.decode(renderer.currentRenderBuffer.getRealCharBytes(true))

createRoot(renderer).render(<App store={store} />)
