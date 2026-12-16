/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function readGeneratedFile(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

// Publish the complete replacement in one rename, without following an existing output link.
export function writeGeneratedFile(path, text) {
  const dir = mkdtempSync(join(dirname(path), '.qqq-generate-'))
  try {
    const part = join(dir, 'output')
    writeFileSync(part, text, { flag: 'wx' })
    renameSync(part, path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
