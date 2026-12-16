/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { expect, test } from 'bun:test'
import { detectFile, imageSize, sniff } from '../src/viewer/detect'
import { chooseProtocol, detectImageSupport, fitCells, imageScreen, itermSequence, kittySequence, tmuxWrap } from '../src/viewer/images'
import { openerCommand, viewFileName } from '../src/viewer/view-file'
import { parseDelimited, viewerLines } from '../src/viewer/text'
import { TINY_PNG } from './fake-server'

const text = (s: string) => new TextEncoder().encode(s)

test('type detection: magic bytes first, then content type, then extension, then small readable content', () => {
  expect(detectFile({ name: 'x.bin', bytes: TINY_PNG })).toEqual({ kind: 'image', format: 'png' })
  // the bytes win over a wrong name and type
  expect(detectFile({ name: 'photo.txt', contentType: 'text/plain', bytes: TINY_PNG })).toEqual({ kind: 'image', format: 'png' })
  expect(detectFile({ name: 'a', bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]) })).toEqual({ kind: 'image', format: 'jpeg' })
  expect(detectFile({ name: 'a', bytes: text('GIF89a....') })).toEqual({ kind: 'image', format: 'gif' })
  expect(detectFile({ name: 'a', bytes: text('RIFF....WEBPVP8 ') })).toEqual({ kind: 'image', format: 'webp' })
  expect(detectFile({ name: 'report.pdf', contentType: 'application/pdf', bytes: text('%PDF-1.7') }).kind).toBe('other')
  expect(detectFile({ name: 'notes.txt', bytes: text('%PDF-1.7 pretending') }).kind).toBe('other')
  // content type, no name
  expect(detectFile({ contentType: 'application/json; charset=utf-8', bytes: text('{"a":1}') })).toEqual({ kind: 'text', format: 'json' })
  expect(detectFile({ contentType: 'application/vnd.api+json', bytes: text('{}') })).toEqual({ kind: 'text', format: 'json' })
  expect(detectFile({ contentType: 'text/csv', bytes: text('a,b') })).toEqual({ kind: 'text', format: 'csv' })
  // extension, no type
  for (const [name, format] of [['a.json', 'json'], ['a.csv', 'csv'], ['a.xml', 'xml'], ['a.md', 'markdown'], ['a.LOG', 'log'], ['a.yaml', 'yaml'], ['a.yml', 'yaml'], ['a.txt', 'plain']] as const) {
    expect(detectFile({ name, bytes: text('x') })).toEqual({ kind: 'text', format })
  }
  // no type, no extension: small and readable is text, a control character is not
  expect(detectFile({ name: 'doc-5-content', bytes: text('file body') })).toEqual({ kind: 'text', format: 'plain' })
  expect(detectFile({ bytes: text('[1,2]') })).toEqual({ kind: 'text', format: 'json' })
  expect(detectFile({ name: 'blob', bytes: Uint8Array.from([0x61, 0x00, 0x62]) }).kind).toBe('other')
  expect(detectFile({ name: 'blob', bytes: new Uint8Array(0) }).kind).toBe('other')
  expect(detectFile({ name: 'blob', bytes: new Uint8Array(300 * 1024).fill(0x61) }).kind).toBe('other')
  // an image name over bytes that are not an image
  expect(detectFile({ name: 'x.png', bytes: text('not really') }).kind).toBe('other')
  expect(sniff(text('PK\u0003\u0004'))).toBe('binary')
})

test('image headers give the pixel size', () => {
  expect(imageSize(TINY_PNG, 'png')).toEqual({ width: 1, height: 1 })
  const gif = new Uint8Array(10)
  gif.set(text('GIF89a'))
  new DataView(gif.buffer).setUint16(6, 300, true)
  new DataView(gif.buffer).setUint16(8, 200, true)
  expect(imageSize(gif, 'gif')).toEqual({ width: 300, height: 200 })
  // SOI, APP0 (length 4), SOF0: height 480, width 640
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00])
  expect(imageSize(jpeg, 'jpeg')).toEqual({ width: 640, height: 480 })
})

test('which terminals draw images: from the environment, with the setting overriding', () => {
  const p = (env: Record<string, string>, setting: 'auto' | 'kitty' | 'iterm' | 'off' = 'auto') => {
    const s = detectImageSupport(env, setting)
    return { png: chooseProtocol(s, 'png'), jpeg: chooseProtocol(s, 'jpeg'), tmux: s.tmux }
  }
  expect(p({ TERM: 'xterm-kitty' })).toEqual({ png: 'kitty', jpeg: 'none', tmux: false })
  expect(p({ KITTY_WINDOW_ID: '3' }).png).toBe('kitty')
  expect(p({ TERM_PROGRAM: 'ghostty' })).toEqual({ png: 'kitty', jpeg: 'none', tmux: false })
  expect(p({ TERM_PROGRAM: 'WezTerm' })).toEqual({ png: 'kitty', jpeg: 'iterm', tmux: false })
  expect(p({ TERM_PROGRAM: 'iTerm.app' })).toEqual({ png: 'iterm', jpeg: 'iterm', tmux: false })
  expect(p({ LC_TERMINAL: 'iTerm2' }).png).toBe('iterm')
  // Windows Terminal speaks Sixel only; a plain xterm speaks nothing
  expect(p({ WT_SESSION: 'abc' })).toEqual({ png: 'none', jpeg: 'none', tmux: false })
  expect(detectImageSupport({ WT_SESSION: 'abc' }).note).toContain('Sixel')
  expect(p({ TERM: 'xterm-256color' }).png).toBe('none')
  // tmux hides the outer terminal's name but not its inherited variables; the setting forces passthrough
  expect(p({ TMUX: '/tmp/tmux-1/default,1,0', TERM_PROGRAM: 'tmux' }).png).toBe('none')
  expect(p({ TMUX: '/tmp/tmux-1/default,1,0', KITTY_WINDOW_ID: '1' })).toEqual({ png: 'kitty', jpeg: 'none', tmux: true })
  expect(p({ TMUX: 'x', TERM_PROGRAM: 'tmux' }, 'iterm')).toEqual({ png: 'iterm', jpeg: 'iterm', tmux: true })
  // overrides
  expect(p({ TERM: 'xterm-kitty' }, 'off').png).toBe('none')
  expect(p({ WT_SESSION: 'abc' }, 'kitty').png).toBe('kitty')
  expect(p({ TERM: 'xterm-kitty' }, 'iterm').jpeg).toBe('iterm')
})

test('fitting an image into the screen keeps its shape (a cell is twice as tall as wide)', () => {
  expect(fitCells({ width: 800, height: 400 }, { cols: 100, rows: 40 })).toEqual({ cols: 100, rows: 25 })
  expect(fitCells({ width: 400, height: 800 }, { cols: 100, rows: 20 })).toEqual({ cols: 20, rows: 20 })
  expect(fitCells(undefined, { cols: 80, rows: 24 })).toEqual({ cols: 80, rows: 24 })
})

test('kitty sequence: PNG in 4096-character base64 chunks, a=T,f=100 on the first, m=1 on all but the last', () => {
  const png = new Uint8Array(7000).map((_, i) => i % 251)
  const seq = kittySequence(png, { cols: 10, rows: 5 })
  const parts = seq.split('\x1b\\').filter(Boolean)
  const b64 = Buffer.from(png).toString('base64')
  expect(parts.length).toBe(Math.ceil(b64.length / 4096))
  expect(parts.length).toBeGreaterThan(2)
  parts.forEach((part, i) => {
    expect(part.startsWith('\x1b_G')).toBe(true)
    const [keys, data] = [part.slice(3, part.indexOf(';')), part.slice(part.indexOf(';') + 1)]
    if (i === 0) expect(keys).toContain('a=T,f=100')
    else expect(keys).not.toContain('a=T')
    expect(keys).toContain(`m=${i < parts.length - 1 ? 1 : 0}`)
    expect(data.length).toBe(i < parts.length - 1 ? 4096 : b64.length - 4096 * i)
  })
  expect(parts.map((p) => p.slice(p.indexOf(';') + 1)).join('')).toBe(b64)
  expect(parts[0]).toContain('c=10,r=5')
  expect(parts[0]).toContain('q=2')
  // one chunk: m=0
  expect(kittySequence(TINY_PNG, { cols: 1, rows: 1 })).toMatch(/^\x1b_Ga=T,f=100,q=2,C=1,c=1,r=1,m=0;[A-Za-z0-9+/=]+\x1b\\$/)
})

test('iTerm2 sequence: name and size, inline, base64 data, bell-terminated', () => {
  const bytes = text('hello')
  const seq = itermSequence(bytes, 'pic.jpg', { cols: 30, rows: 10 })
  expect(seq).toBe(`\x1b]1337;File=name=${Buffer.from('pic.jpg').toString('base64')};size=5;inline=1;width=30;height=10;preserveAspectRatio=1:${Buffer.from('hello').toString('base64')}\x07`)
})

test('tmux passthrough doubles every ESC inside DCS tmux; ... ST, per kitty chunk', () => {
  expect(tmuxWrap('\x1b]1337;File=x\x07')).toBe('\x1bPtmux;\x1b\x1b]1337;File=x\x07\x1b\\')
  const png = new Uint8Array(5000).fill(7)
  const wrapped = kittySequence(png, { cols: 4, rows: 2 }, true)
  const plain = kittySequence(png, { cols: 4, rows: 2 }, false)
  expect(wrapped).toBe(plain.split('\x1b\\').filter(Boolean).map((c) => tmuxWrap(`${c}\x1b\\`)).join(''))
  expect(wrapped.startsWith('\x1bPtmux;\x1b\x1b_Ga=T')).toBe(true)
  expect(itermSequence(text('x'), 'a.png', { cols: 1, rows: 1 }, true).startsWith('\x1bPtmux;\x1b\x1b]1337;')).toBe(true)
})

test('the full-screen image: cleared, picture, caption on the last line', () => {
  const out = imageScreen({ protocol: 'kitty', format: 'png', name: 'p.png', bytes: TINY_PNG, size: { cols: 40, rows: 10 }, tmux: false, caption: 'p.png · 70 B · any key returns' })
  expect(out.startsWith('\x1b[?25l\x1b[2J\x1b[H\x1b_Ga=T,f=100')).toBe(true)
  expect(out).toContain('\x1b[10;1H\x1b[7mp.png · 70 B · any key returns')
  expect(out.endsWith('\x1b[0m')).toBe(true)
})

test('opener commands keep paths outside command text and sanitize file names', () => {
  const path = 'C:\\with spaces & brackets[1]\\qqq-view\\a.pdf'
  const win = openerCommand('win32', path, { QQQ_POWERSHELL: 'pwsh.exe' })
  expect(win.command).toBe('pwsh.exe')
  expect(win.windowsFile).toBe(path)
  expect(win.args.join(' ')).not.toContain(path)
  expect(win.args.at(-1)).toContain('Invoke-Item -LiteralPath $env:QQQ_VIEW_FILE')
  expect(openerCommand('darwin', '/tmp/a.pdf')).toEqual({ command: 'open', args: ['/tmp/a.pdf'] })
  expect(openerCommand('linux', '/tmp/a.pdf')).toEqual({ command: 'xdg-open', args: ['/tmp/a.pdf'] })
  expect(viewFileName('report & del *.*.pdf')).toBe('report _ del _._.pdf')
  expect(viewFileName('%TEMP%\\..\\evil^name(1).pdf')).toBe('evil_name_1_.pdf')
  expect(viewFileName('../../etc/passwd')).toBe('passwd')
  expect(viewFileName('')).toBe('file')
  expect(viewFileName('-rf.txt')).toBe('_rf.txt')
  expect(viewFileName('x'.repeat(300) + '.pdf').length).toBeLessThanOrEqual(100)
})

test('JSON is pretty-printed, CSV is aligned with quoted fields read right', () => {
  expect(viewerLines('{"a":1,"b":[1,2]}', 'json').join('\n')).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}')
  expect(viewerLines('{not json', 'json')).toEqual(['{not json'])
  expect(parseDelimited('a,"b,c"\n"x ""q""",2\r\n', ',')).toEqual([['a', 'b,c'], ['x "q"', '2']])
  expect(viewerLines('name,qty\nbolt,4\nwasher nut,10\n', 'csv')).toEqual(['name        qty', '──────────  ───', 'bolt        4', 'washer nut  10'])
  expect(viewerLines('a\tb\n1\t2', 'tsv')[0]).toBe('a  b')
  expect(viewerLines('one\ttwo\nthree\n', 'plain')).toEqual(['one    two', 'three'])
})
