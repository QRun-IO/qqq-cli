/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * What a file value is, so the View action can pick a way to show it: an image the terminal may
 * draw, text the TUI shows itself, or anything else (handed to the operating system). The bytes
 * decide first (a server's content type or a file name can be wrong or missing), then the content
 * type, then the extension.
 */

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp'
export type TextFormat = 'json' | 'csv' | 'tsv' | 'xml' | 'markdown' | 'yaml' | 'log' | 'plain'

export type FileKind =
  | { kind: 'image'; format: ImageFormat }
  | { kind: 'text'; format: TextFormat }
  | { kind: 'other'; reason: string }

export interface FileSample {
  name?: string
  contentType?: string
  bytes: Uint8Array
}

/** Larger text is not worth reading in a terminal; it goes to the default app. */
export const MAX_TEXT_BYTES = 5 * 1024 * 1024
/** A file with no known type is read as text only when it is small. */
export const MAX_GUESSED_TEXT_BYTES = 256 * 1024

const IMAGE_TYPES: Record<string, ImageFormat> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/pjpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' }
const IMAGE_EXTENSIONS: Record<string, ImageFormat> = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', jpe: 'jpeg', gif: 'gif', webp: 'webp' }

const TEXT_TYPES: Record<string, TextFormat> = {
  'application/json': 'json', 'text/json': 'json', 'application/ld+json': 'json',
  'text/csv': 'csv', 'application/csv': 'csv', 'text/tab-separated-values': 'tsv',
  'application/xml': 'xml', 'text/xml': 'xml', 'application/xhtml+xml': 'xml',
  'text/markdown': 'markdown', 'text/x-markdown': 'markdown',
  'application/yaml': 'yaml', 'application/x-yaml': 'yaml', 'text/yaml': 'yaml', 'text/x-yaml': 'yaml',
  'text/plain': 'plain', 'text/html': 'plain', 'text/x-log': 'log',
}
const TEXT_EXTENSIONS: Record<string, TextFormat> = {
  json: 'json', jsonl: 'plain', ndjson: 'plain', csv: 'csv', tsv: 'tsv', xml: 'xml', md: 'markdown', markdown: 'markdown', yaml: 'yaml', yml: 'yaml',
  log: 'log', txt: 'plain', text: 'plain', ini: 'plain', conf: 'plain', cfg: 'plain', properties: 'plain', sql: 'plain', html: 'plain', htm: 'plain', toml: 'plain',
}

/** The extension of a file name, lower case, without the dot. */
export function extensionOf(name: string | undefined): string {
  const base = (name ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((b, i) => bytes[offset + i] === b)
}

/** The format the first bytes announce: an image, or `binary` for another known binary signature. */
export function sniff(bytes: Uint8Array): ImageFormat | 'binary' | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'webp'
  // PDF, ZIP (and Office files, jars), gzip, 7z, RAR, Windows executables, ELF, Mach-O, SQLite, BMP, TIFF, ICO, legacy Office
  const binary: number[][] = [[0x25, 0x50, 0x44, 0x46], [0x50, 0x4b, 0x03, 0x04], [0x1f, 0x8b], [0x37, 0x7a, 0xbc, 0xaf], [0x52, 0x61, 0x72, 0x21], [0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0xcf, 0xfa, 0xed, 0xfe], [0x53, 0x51, 0x4c, 0x69], [0x42, 0x4d], [0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a], [0x00, 0x00, 0x01, 0x00], [0xd0, 0xcf, 0x11, 0xe0]]
  if (binary.some((s) => startsWith(bytes, s))) return 'binary'
  // MP4 / MOV / HEIC boxes
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return 'binary'
  return undefined
}

/** True when the bytes read as text: no NUL and (outside tab, newline, return, form feed, escape) no other control characters. */
export function looksLikeText(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192)
  for (let i = 0; i < n; i++) {
    const b = bytes[i]!
    if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) || b === 0x7f) return false
  }
  return true
}

function decodesAsUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/** Decides how a file is shown: by magic bytes, then content type, then extension, then (small, unknown) by looking at the content. */
export function detectFile(file: FileSample): FileKind {
  const sniffed = sniff(file.bytes)
  if (sniffed === 'binary') return { kind: 'other', reason: 'binary file' }
  if (sniffed) return { kind: 'image', format: sniffed }
  const type = (file.contentType ?? '').split(';')[0]!.trim().toLowerCase()
  const ext = extensionOf(file.name)
  // an image name or type over bytes that are not that image (a placeholder, a corrupt upload): the default app decides
  if (IMAGE_TYPES[type] || IMAGE_EXTENSIONS[ext]) return { kind: 'other', reason: 'not a readable image' }
  const structured = /\+(json|xml)$/.exec(type)
  const declared: TextFormat | undefined = TEXT_TYPES[type] ?? (type.startsWith('text/') ? 'plain' : undefined) ?? (structured ? (structured[1] === 'json' ? 'json' : 'xml') : undefined)
  const format = declared ?? TEXT_EXTENSIONS[ext]
  if (format) {
    if (file.bytes.length <= MAX_TEXT_BYTES && looksLikeText(file.bytes)) return { kind: 'text', format }
    return { kind: 'other', reason: file.bytes.length > MAX_TEXT_BYTES ? 'too large to read here' : 'not readable text' }
  }
  if (file.bytes.length > 0 && file.bytes.length <= MAX_GUESSED_TEXT_BYTES && looksLikeText(file.bytes) && decodesAsUtf8(file.bytes)) {
    const head = new TextDecoder().decode(file.bytes.subarray(0, 8)).trimStart()
    return { kind: 'text', format: head.startsWith('{') || head.startsWith('[') ? 'json' : 'plain' }
  }
  return { kind: 'other', reason: 'unknown file type' }
}

/** Pixel size read from an image header (PNG, GIF, JPEG, WebP), or undefined when it cannot be read. */
export function imageSize(bytes: Uint8Array, format: ImageFormat): { width: number; height: number } | undefined {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  try {
    if (format === 'png') return bytes.length >= 24 ? { width: v.getUint32(16), height: v.getUint32(20) } : undefined
    if (format === 'gif') return bytes.length >= 10 ? { width: v.getUint16(6, true), height: v.getUint16(8, true) } : undefined
    if (format === 'jpeg') {
      let i = 2
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue }
        const marker = bytes[i + 1]!
        if (marker === 0xff) { i++; continue }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
        // SOF0..SOF15 except DHT (c4), JPG (c8), DAC (cc)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: v.getUint16(i + 7), height: v.getUint16(i + 5) }
        i += 2 + v.getUint16(i + 2)
      }
      return undefined
    }
    // webp: VP8 (lossy), VP8L (lossless), VP8X (extended)
    const chunk = String.fromCharCode(...bytes.subarray(12, 16))
    if (chunk === 'VP8 ') return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff }
    if (chunk === 'VP8L') {
      const bits = v.getUint32(21, true)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8X') return { width: (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1, height: (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1 }
  } catch {
    return undefined
  }
  return undefined
}
