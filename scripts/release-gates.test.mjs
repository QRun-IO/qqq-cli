/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { checkCodeQL } from './check-codeql.mjs'
import { readGeneratedFile, writeGeneratedFile } from './generated-file.mjs'
import { draftAssets, manifest } from './release-assets.mjs'
import { reviewDependencies, reviewOpenTuiNative } from './review-dependencies.mjs'

test('binary builds reject OpenTUI with bundled FFmpeg or an unreviewed license', t => {
   const dir = mkdtempSync(join(tmpdir(), 'opentui-'))
   t.after(() => rmSync(dir, { recursive: true, force: true }))
   const manifest = license => writeFileSync(join(dir, 'package.json'), JSON.stringify({ license }))
   manifest('MIT')
   reviewOpenTuiNative(dir)
   manifest('MIT AND LGPL-2.1-or-later')
   assert.throws(() => reviewOpenTuiNative(dir), /LGPL/)
   manifest(undefined)
   assert.throws(() => reviewOpenTuiNative(dir), /license/)
   manifest('MIT')
   writeFileSync(join(dir, 'LICENSE-FFMPEG'), '')
   assert.throws(() => reviewOpenTuiNative(dir), /FFmpeg/)
})

test('dependency review compares versions and scopes and requires all three license reports', () => {
   const item = { package: { name: 'sample', purl: 'pkg:npm/sample@1' }, licenses: ['MIT'] }
   const report = extra => ({ results: ['package-lock.json', 'packages/tui/bun.lock', 'packages/tui-spike/bun.lock']
      .map(path => ({ source: { path: '/scan/' + path }, packages: [item, ...extra] })) })
   const added = { ...item, package: { name: 'sample', purl: 'pkg:npm/sample@2' } }
   const denied = { ...added, licenses: ['UNKNOWN'], license_violations: ['UNKNOWN'] }
   reviewDependencies(report([]), report([added]))
   reviewDependencies(report([denied]), report([denied]))
   assert.throws(() => reviewDependencies(report([]), report([denied])), /UNKNOWN/)
   const workspace = { ...denied, package: { name: '@qrun-io/cli', purl: 'pkg:npm/%40qrun-io/cli@1?source=LOCAL' } }
   reviewDependencies(report([]), report([workspace]))
   assert.throws(() => reviewDependencies(report([]), report([{ ...workspace, license_violations: ['GPL-3.0'] }])), /GPL/)
   assert.throws(() => reviewDependencies(report([{ ...denied, dependency_groups: ['dev'] }]), report([denied])), /UNKNOWN/)
   assert.throws(() => reviewDependencies(report([]), report([{ ...added, vulnerabilities: [{ id: 'TEST-1' }] }])), /TEST-1/)
   assert.throws(() => reviewDependencies(report([]), { results: report([]).results.slice(1) }), /Incomplete/)
   assert.throws(() => reviewDependencies(report([]), report([{ ...added, licenses: [] }])), /Missing/)
})

test('replacing a generated file leaves other links to the original untouched', t => {
   const dir = mkdtempSync(join(tmpdir(), 'qqq-generated-test-'))
   t.after(() => rmSync(dir, { recursive: true, force: true }))
   const target = join(dir, 'output')
   const original = join(dir, 'original')
   assert.equal(readGeneratedFile(target), undefined)
   writeGeneratedFile(target, 'first')
   linkSync(target, original)
   writeGeneratedFile(target, 'second')
   assert.equal(readGeneratedFile(target), 'second')
   assert.equal(readGeneratedFile(original), 'first')
})

test('the security gate reads scores from both built-in and extension rules', () => {
   for (const extension of [false, true]) {
      const rule = { id: 'fixture', properties: { 'security-severity': '6.9' } }
      const tool = extension ? { driver: {}, extensions: [{ rules: [rule] }] } : { driver: { rules: [rule] } }
      const report = { runs: [{ tool, results: [{ ruleId: rule.id, level: 'warning' }] }] }
      checkCodeQL(report)
      for (const score of ['7.0', '9.8', 'invalid']) {
         rule.properties['security-severity'] = score
         assert.throws(() => checkCodeQL(report), /Blocking/)
      }
   }
})

test('all blocking CodeQL locations are reported without source snippets or messages', () => {
   const tool = { driver: { rules: [{ id: 'fixture', defaultConfiguration: { level: 'error' } }] } }
   const results = [3, 8].map(startLine => ({
      ruleId: 'fixture',
      message: { text: 'private' },
      locations: [{ physicalLocation: { artifactLocation: { uri: 'example.ts' }, region: { startLine } } }],
   }))
   assert.throws(() => checkCodeQL({ runs: [{ tool, results }] }), error => {
      assert.deepEqual(error.message.split('\n').slice(1).map(row => JSON.parse(row)), [
         { rule: 'fixture', severity: 'error', file: 'example.ts', line: 3 },
         { rule: 'fixture', severity: 'error', file: 'example.ts', line: 8 },
      ])
      assert.doesNotMatch(error.message, /private/)
      return true
   })
})

test('an empty, failed or unresolved analysis cannot pass', () => {
   assert.throws(() => checkCodeQL({ runs: [] }))
   const run = { tool: { driver: { rules: [{ id: 'known' }] } }, results: [] }
   checkCodeQL({ runs: [run] })
   assert.throws(() => checkCodeQL({ runs: [{ ...run, invocations: [{ executionSuccessful: false }] }] }))
   for (const result of [{ ruleId: 'unknown' }, { ruleId: 'known', level: 'error' }]) {
      assert.throws(() => checkCodeQL({ runs: [{ ...run, results: [result] }] }))
   }
})

test('a published release, wrong tag or ambiguous draft cannot be modified', () => {
   const asset = { name: 'SHA256SUMS', id: 1 }
   const draft = { draft: true, id: 42, tag_name: 'v1.3.1', assets: [asset] }
   assert.equal(draftAssets(draft, draft.tag_name).get(asset.name), asset)
   for (const change of [{ draft: false }, { tag_name: 'v1.3.0' }, { assets: [] }, { assets: [asset, asset] }]) {
      assert.throws(() => draftAssets({ ...draft, ...change }, draft.tag_name))
   }
})

const hash = text => createHash('sha256').update(text).digest('hex')
const tarballs = ['ui-api-client', 'core', 'cli'].map(name => 'qrun-io-qqq-' + name + '-1.3.1.tgz')
const rollup = 'qqq-cli-1.3.1.cdx.json'
const names = ['qqq-linux-x64', 'qqq-linux-arm64', rollup, 'qqq-cli-1.3.1-native.cdx.json',
   ...tarballs.flatMap(file => [file, file + '.cdx.json'])]
const mac = ['qqq-darwin-arm64', 'qqq-darwin-x64']
const win = ['qqq-windows-x64.exe']
const hashes = files => JSON.stringify(Object.fromEntries(files.map(file => [file, hash(file)])))

test('the final manifest binds exactly the build and platform outputs', () => {
   const shared = names.map(name => hash(name) + '  ' + name + '\n').join('')
   const parse = (s, m, w) => manifest('1.3.1', s, hash(s), m, w, tarballs)
   assert.equal(parse(shared, hashes(mac), hashes(win)).size, names.length + 3)
   for (const bad of [shared.slice(1), shared + shared, shared.replace('1.3.1', '1.3.0'), shared + hash('other') + '  ../other\n']) {
      assert.throws(() => parse(bad, hashes(mac), hashes(win)))
   }
   assert.throws(() => parse(shared, hashes(win), hashes(mac)))
   assert.throws(() => parse(shared, hashes(mac), ''))
   assert.throws(() => manifest('1.3.1', shared, hash('changed'), hashes(mac), hashes(win), tarballs), /Builder manifest changed/)
})

test('native jobs and the draft handoff verify every byte before exposing publish outputs', async t => {
   const dir = mkdtempSync(join(tmpdir(), 'qqq-draft-test-'))
   t.after(() => rmSync(dir, { recursive: true, force: true }))
   for (const pkg of ['ui-api-client', 'core', 'cli']) {
      mkdirSync(join(dir, 'packages', pkg), { recursive: true })
      writeFileSync(join(dir, 'packages', pkg, 'package.json'), JSON.stringify({ name: '@qrun-io/qqq-' + pkg, version: '1.3.1' }))
   }
   for (const file of ['docs/packaging/qqq.json', 'docs/packaging/homebrew-tap/Formula/qqq.rb']) {
      mkdirSync(join(dir, file, '..'), { recursive: true })
      writeFileSync(join(dir, file), readFileSync(join(import.meta.dirname, '..', file)))
   }
   mkdirSync(join(dir, 'dist'))
   const base = '/api/v1/repos/QRun-IO/qqq-cli/releases'
   const files = new Map()
   let nextId = 1
   const put = (name, content) => files.set(name, { id: nextId++, content })
   for (const name of names) put(name, name)
   const shared = names.map(name => hash(name) + '  ' + name + '\n').join('')
   put('SHA256SUMS', shared)
   const server = createServer(async (req, res) => {
      const url = new URL(req.url, origin)
      if (req.headers.authorization !== 'token fixture') return res.writeHead(403).end()
      if (url.pathname === base + '/tags/v1.3.1') {
         const assets = [...files].map(([name, { id }]) => ({ name, id, browser_download_url: origin + '/' + name }))
         return res.end(JSON.stringify({ draft: true, id: 42, tag_name: 'v1.3.1', assets }))
      }
      if (req.method === 'POST' && url.pathname === base + '/42/assets') {
         const data = await new Request(url, { method: 'POST', headers: req.headers, body: req, duplex: 'half' }).formData()
         const attachment = data.get('attachment')
         if (attachment.name !== url.searchParams.get('name')) return res.writeHead(400).end()
         put(attachment.name, await attachment.text())
         return res.writeHead(201).end()
      }
      if (req.method === 'DELETE') {
         for (const [name, { id }] of files) {
            if (url.pathname === base + '/42/assets/' + id) {
               files.delete(name)
               return res.writeHead(204).end()
            }
         }
      }
      const asset = files.get(url.pathname.slice(1))
      if (asset) return res.end(asset.content)
      res.writeHead(404).end()
   })
   await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
   t.after(() => server.close())
   const origin = 'http://127.0.0.1:' + server.address().port
   const env = { ...process.env, TEMP: dir, TMPDIR: dir, TMP: dir, TOKEN: 'fixture', BUILDER_SHA256: hash(shared),
      GITHUB_SERVER_URL: origin, GITHUB_REPOSITORY: 'QRun-IO/qqq-cli', GITHUB_REF_NAME: 'v1.3.1' }
   const run = operation => promisify(execFile)(process.execPath,
      [join(import.meta.dirname, 'release-assets.mjs'), operation], { env, cwd: dir, timeout: 15000 })
   for (const [platform, filesForPlatform] of [['macos', mac], ['windows', win]]) {
      env.GITHUB_OUTPUT = join(dir, platform)
      for (const file of filesForPlatform) writeFileSync(join(dir, 'dist', file), file)
      await run(platform)
      assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim(), 'hashes=' + hashes(filesForPlatform))
      const signed = {}
      for (const file of filesForPlatform) {
         assert.equal(files.get(file + '.unsigned').content, file)
         files.delete(file + '.unsigned')
         put(file, file + '-signed')
         signed[file] = hash(file + '-signed')
      }
      env[platform.toUpperCase() + '_HASHES'] = JSON.stringify(signed)
   }
   env.GITHUB_OUTPUT = join(dir, 'result')
   put(names[0], 'corrupted')
   await assert.rejects(run('finalize'), /Draft checksum mismatch/)
   assert.equal(files.get('SHA256SUMS').content, shared)
   put(names[0], names[0])
   put('SHA256SUMS', shared.replace(hash(names[0]), hash('forged')))
   await assert.rejects(run('finalize'), /Builder manifest changed/)
   put('SHA256SUMS', shared)
   await run('finalize')
   const sums = files.get('SHA256SUMS').content
   assert(!files.has(rollup))
   assert.equal(files.size, names.length - 1 + mac.length + win.length + 3)
   for (const [name, { content }] of files) {
      if (name !== 'SHA256SUMS') assert(sums.includes(hash(content) + '  ' + name + '\n'))
   }
   assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8').trim(), 'manifest-sha256=' + hash(sums))
})
