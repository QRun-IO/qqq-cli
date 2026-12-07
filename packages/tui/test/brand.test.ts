/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { afterEach, beforeAll, expect, test } from 'bun:test'
import { writeConfig, type Config } from '@qrun-io/qqq-core'
import { DEFAULT_BRAND, brand, launchedBrand, productName, resolveBrand, setBrand, setTitleSink } from '../src/brand'
import { parseArgs } from '../src/boot'
import { splashLayout, splashText, type SplashLayoutInput } from '../src/screens/splash'
import { isolate } from './helpers'

beforeAll(() => isolate())
afterEach(() => {
  setTitleSink(undefined)
  setBrand(DEFAULT_BRAND)
})

test('the launch name is a brand unless it is qqq itself or a runtime', () => {
  expect(launchedBrand('/usr/local/bin/makers4')).toBe('makers4')
  expect(launchedBrand('C:\\Tools\\Makers4.exe')).toBe('Makers4')
  expect(launchedBrand('C:\\Users\\me\\scoop\\apps\\qqq\\current\\qqq.exe')).toBeUndefined()
  expect(launchedBrand('/opt/homebrew/bin/qqq')).toBeUndefined()
  expect(launchedBrand('qqq-ui')).toBeUndefined()
  expect(launchedBrand('qqq-linux-x64')).toBeUndefined()
  expect(launchedBrand('bun')).toBeUndefined()
  expect(launchedBrand('/usr/bin/node')).toBeUndefined()
  expect(launchedBrand('')).toBeUndefined()
})

test('the brand: --brand, then QQQ_BRAND, then the profile, then the launch name, then qqq', () => {
  writeConfig({ profiles: { makers4: { server: 'https://m4.example', brand: 'Makers4' }, plain: { server: 'https://p.example' } } } as Config)
  const env = { ...process.env, QQQ_BRAND: undefined }
  expect(resolveBrand({ env, argv0: 'qqq' })).toBe('qqq')
  expect(resolveBrand({ env, argv0: 'm4' })).toBe('m4')
  expect(resolveBrand({ env, profile: 'makers4', argv0: 'm4' })).toBe('Makers4')
  expect(resolveBrand({ env, profile: 'plain', argv0: 'qqq' })).toBe('qqq')
  expect(resolveBrand({ env: { ...env, QQQ_BRAND: 'Acme' }, profile: 'makers4', argv0: 'qqq' })).toBe('Acme')
  expect(resolveBrand({ flag: 'Shop', env: { ...env, QQQ_BRAND: 'Acme' }, profile: 'makers4', argv0: 'qqq' })).toBe('Shop')
  // blank and control characters are no brand
  expect(resolveBrand({ flag: '  ', env: { ...env, QQQ_BRAND: '\x1b]0;x\x07' }, argv0: 'qqq' })).toBe(']0;x')
  expect(resolveBrand({ flag: '', env, profile: 'missing', argv0: 'qqq' })).toBe('qqq')
})

test('--brand is a TUI option, in both spellings', () => {
  expect(parseArgs(['--brand', 'Makers4', '--profile', 'm4']).brand).toBe('Makers4')
  expect(parseArgs(['--brand=Makers4']).brand).toBe('Makers4')
  expect(parseArgs(['table', 'query', 'person']).brand).toBeUndefined()
})

test('a brand names the window; going back to qqq clears the title', () => {
  const titles: string[] = []
  setTitleSink((t) => titles.push(t))
  expect(titles).toEqual([])
  setBrand('Makers4')
  expect(brand()).toBe('Makers4')
  expect(productName()).toBe('Makers4 (qqq ui)')
  setBrand('')
  expect(brand()).toBe('qqq')
  expect(productName()).toBe('qqq ui')
  expect(titles).toEqual(['Makers4', ''])
})

const input = (brandName?: string): SplashLayoutInput => ({ ascii: false, pose: { blink: false, wag: false }, status: { text: 'connecting…', tone: 'fg' }, extra: [], keys: '', anchor: 'center', ...(brandName ? { brand: brandName } : {}) })

test('the splash wordmark is the brand: block letters when they fit, else the name as text', () => {
  const plain = splashText(splashLayout(120, 40, input()))
  const branded = splashText(splashLayout(120, 40, input('Makers4')))
  expect(branded).not.toEqual(plain)
  // M A K E R S 4 in the 5-row block font: the 4 glyph's top row (`#..#`) ends the first line of the mark
  expect(branded.split('\n').some((l) => l.includes('█   █') && l.trimEnd().endsWith('█  █'))).toBe(true)
  // a name the font cannot draw (or too wide) is written out
  const odd = splashText(splashLayout(120, 40, input('Makers4 Studio ✦')))
  expect(odd).toContain('Makers4 Studio ✦')
  const narrow = splashText(splashLayout(40, 40, input('Makers4 Production Floor')))
  expect(narrow).toContain('Makers4 Production Floor')
})
