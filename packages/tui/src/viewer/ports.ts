/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'

/**
 * The parts of viewing a file that touch the world: the terminal (a full-screen picture), the
 * environment, the temp folder and starting another program. They live in one object so tests
 * replace them (capture the escape sequences, record the command) and main.tsx supplies the real
 * terminal, which it owns.
 */
export interface ViewerPorts {
  env: () => Record<string, string | undefined>
  platform: () => NodeJS.Platform
  tempRoot: () => string
  /** Terminal size in cells. */
  terminalSize: () => { cols: number; rows: number }
  /**
   * Suspends the UI, writes `content` to the bare terminal, waits for a key, writes `after`, and
   * resumes the UI. main.tsx sets it (the renderer is there); the default refuses.
   */
  fullScreen: (content: string, after: string) => Promise<void>
  /** Starts a program detached and reports whether it could be started. */
  launch: (command: string, args: string[], windowsFile?: string) => Promise<{ ok: boolean; error?: string }>
}

/** Starts a program detached with no shell; ok unless it cannot start (not found) or fails at once. */
export function launchDetached(command: string, args: string[], windowsFile?: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const done = (r: { ok: boolean; error?: string }) => {
      if (settled) return
      settled = true
      resolve(r)
    }
    try {
      const env = windowsFile === undefined ? process.env : {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['PSMODULEPATH', 'QQQ_VIEW_FILE'].includes(key.toUpperCase()))),
        QQQ_VIEW_FILE: windowsFile,
      }
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, env, shell: false })
      child.once('error', (e) => done({ ok: false, error: e.message }))
      // an opener that finds nothing to open with (xdg-open without a desktop) exits non-zero at once
      child.once('exit', (code) => done(code ? { ok: false, error: `${command} exited with ${code}` } : { ok: true }))
      setTimeout(() => {
        child.unref()
        done({ ok: true })
      }, 1500).unref()
    } catch (e) {
      done({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  })
}

export const viewerPorts: ViewerPorts = {
  env: () => process.env,
  platform: () => process.platform,
  tempRoot: () => tmpdir(),
  terminalSize: () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
  fullScreen: async () => {
    throw new Error('this session cannot draw full-screen images')
  },
  launch: launchDetached,
}
