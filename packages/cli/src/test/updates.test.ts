/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CLI_VERSION,
  bundledReleaseNotes,
  checkForUpdate,
  combinedReleaseNotes,
  compareSemver,
  detectInstallMethod,
  formatReleaseNotesText,
  formatUpdateNotice,
  isNewerVersion,
  parseChangelog,
  parseRemoteRelease,
  runCli,
  updateCheckEnabled,
  upgradeCommandFor,
  writeUpdateCheckEnabled,
} from '../program.js'

test('compareSemver and isNewerVersion order finals and prereleases properly', () => {
  assert.ok(compareSemver('1.3.0', '1.2.0') > 0)
  assert.ok(compareSemver('v1.2.1', '1.2.0') > 0)
  assert.ok(compareSemver('1.2.0', '1.2.0-rc.4') > 0)
  assert.ok(compareSemver('1.2.0-rc.2', '1.2.0-rc.1') > 0)
  assert.equal(compareSemver('1.2.0', 'v1.2.0'), 0)
  assert.equal(isNewerVersion('1.3.0', '1.2.0'), true)
  assert.equal(isNewerVersion('1.2.0', '1.2.0'), false)
  assert.equal(isNewerVersion('1.1.4', '1.2.0'), false)
  assert.equal(isNewerVersion('not-a-version', '1.2.0'), false)
})

test('detectInstallMethod and upgradeCommandFor match scoop, homebrew, npm and standalone binaries', () => {
  assert.equal(detectInstallMethod({ execPath: 'C:\\Users\\me\\scoop\\apps\\qqq\\current\\qqq.exe', buildTarget: 'windows-x64' }), 'scoop')
  assert.equal(upgradeCommandFor('scoop'), 'scoop update; scoop update qqq')
  assert.equal(detectInstallMethod({ execPath: '/opt/homebrew/Cellar/qqq/1.2.0/bin/qqq', buildTarget: 'darwin-arm64' }), 'homebrew')
  assert.equal(upgradeCommandFor('homebrew'), 'brew update && brew upgrade qrun-io/tap/qqq')
  assert.equal(detectInstallMethod({ execPath: '/usr/local/bin/node', buildTarget: undefined }), 'npm')
  assert.equal(upgradeCommandFor('npm'), 'npm update -g @qrun-io/qqq-cli')
  assert.equal(detectInstallMethod({ execPath: '/usr/local/bin/qqq', buildTarget: 'linux-x64' }), 'binary')
})

test('checkForUpdate fetches, caches within TTL, falls back on failure, and honours force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-update-test-'))
  try {
    let calls = 0
    const fakeFetch: typeof fetch = async (input) => {
      calls++
      const url = String(input)
      if (url.includes('fail.example')) throw new Error('network down')
      return new Response(JSON.stringify({
        tag_name: 'v9.9.0',
        published_at: '2026-12-08T12:00:00Z',
        html_url: 'https://git.kof22.com/QRun-IO/qqq-cli/releases/tag/v9.9.0',
        body: '### Added\n\n- **Update checks:** automatic check.\n',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const first = await checkForUpdate({
      current: '1.2.0',
      cacheDir: dir,
      urls: ['https://fail.example/latest', 'https://ok.example/latest'],
      fetch: fakeFetch,
      execPath: 'C:\\Users\\me\\scoop\\apps\\qqq\\current\\qqq.exe',
      buildTarget: 'windows-x64',
    })
    assert.equal(calls, 2)
    assert.equal(first.updateAvailable, true)
    assert.equal(first.latest, '9.9.0')
    assert.equal(first.fromCache, false)
    assert.equal(first.upgradeCommand, 'scoop update; scoop update qqq')
    assert.match(formatUpdateNotice(first), /1\.2\.0 → 9\.9\.0/)

    // second call inside TTL reads cache with zero network requests
    const cached = await checkForUpdate({
      current: '1.2.0',
      cacheDir: dir,
      urls: ['https://ok.example/latest'],
      fetch: fakeFetch,
    })
    assert.equal(calls, 2)
    assert.equal(cached.fromCache, true)
    assert.equal(cached.latest, '9.9.0')

    // force bypasses cache
    const forced = await checkForUpdate({
      current: '1.2.0',
      force: true,
      cacheDir: dir,
      urls: ['https://ok.example/latest'],
      fetch: fakeFetch,
    })
    assert.equal(calls, 3)
    assert.equal(forced.fromCache, false)

    // total network failure never throws and preserves stale cache with error
    const offline = await checkForUpdate({
      current: '1.2.0',
      force: true,
      cacheDir: dir,
      urls: ['https://fail.example/latest'],
      fetch: fakeFetch,
    })
    assert.ok(offline.error?.includes('network down'))
    assert.equal(offline.latest, '9.9.0')
    assert.equal(offline.fromCache, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateCheckEnabled honours env vars and config.ui.updateCheck', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-update-cfg-'))
  try {
    const env = { QQQ_CONFIG_DIR: dir } as NodeJS.ProcessEnv
    assert.equal(updateCheckEnabled(env), true)
    assert.equal(updateCheckEnabled({ ...env, QQQ_NO_UPDATE_CHECK: '1' }), false)
    assert.equal(updateCheckEnabled({ ...env, CI: 'true' }), false)
    writeUpdateCheckEnabled(false, env)
    assert.equal(updateCheckEnabled(env), false)
    writeUpdateCheckEnabled(true, env)
    assert.equal(updateCheckEnabled(env), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseChangelog, bundledReleaseNotes and combinedReleaseNotes parse and merge remote updates', () => {
  const sample = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [1.2.0] - 2026-12-07',
    '',
    'Summary line one',
    'and line two.',
    '',
    '### Added',
    '',
    '- **Feature A:** first line',
    '  continued on next line.',
    '  - nested detail',
    '',
    '### Fixed',
    '',
    '- Fixed a bug.',
  ].join('\n')
  const parsed = parseChangelog(sample)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]!.version, '1.2.0')
  assert.equal(parsed[0]!.date, '2026-12-07')
  assert.equal(parsed[0]!.summary, 'Summary line one and line two.')
  assert.equal(parsed[0]!.sections.length, 2)
  assert.equal(parsed[0]!.sections[0]!.items[0], '**Feature A:** first line continued on next line.\n  - nested detail')

  const bundled = bundledReleaseNotes()
  assert.ok(bundled.length >= 5)
  assert.ok(bundled.some((r) => r.version === CLI_VERSION), `bundled notes should contain ${CLI_VERSION}`)

  const remote = parseRemoteRelease('v9.9.0', '### Added\n\n- Shiny thing.', { date: '2026-12-08T00:00:00Z', url: 'https://example.test/v9.9.0' })
  assert.equal(remote.version, '9.9.0')
  assert.equal(remote.remote, true)
  assert.equal(remote.sections[0]!.items[0], 'Shiny thing.')

  const combined = combinedReleaseNotes({
    current: CLI_VERSION,
    latest: '9.9.0',
    updateAvailable: true,
    publishedAt: '2026-12-08T00:00:00Z',
    releaseUrl: 'https://example.test/v9.9.0',
    releaseNotes: '### Added\n\n- Shiny thing.',
    upgradeCommand: 'scoop update; scoop update qqq',
    installMethod: 'scoop',
    checkedAt: new Date().toISOString(),
    fromCache: false,
  })
  assert.equal(combined[0]!.version, '9.9.0')
  assert.equal(combined[0]!.remote, true)
  assert.equal(combined[1]!.version, bundled[0]!.version)

  const text = formatReleaseNotesText(combined, { currentVersion: CLI_VERSION, limit: 2 })
  assert.match(text, /qqq 9\.9\.0 .*\[update available\]/)
  assert.match(text, /Shiny thing\./)
})

test('CLI commands `qqq update` and `qqq changelog` run cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-update-cli-'))
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      tag_name: 'v9.5.0',
      published_at: '2026-12-09T10:00:00Z',
      html_url: 'https://git.kof22.com/QRun-IO/qqq-cli/releases/tag/v9.5.0',
      body: '### Added\n\n- Live update command test.\n',
    }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  const prevCache = process.env.QQQ_CACHE_DIR
  process.env.QQQ_CACHE_DIR = dir
  try {
    let out = ''
    let err = ''
    const code = await runCli(['update', '--json', '--url', `http://127.0.0.1:${addr.port}/latest`], {
      stdout: (t) => { out += t },
      stderr: (t) => { err += t },
    })
    assert.equal(code, 0, err)
    const json = JSON.parse(out) as { updateAvailable: boolean; latest: string; current: string }
    assert.equal(json.current, CLI_VERSION)
    assert.equal(json.latest, '9.5.0')
    assert.equal(json.updateAvailable, true)

    let notesOut = ''
    const code2 = await runCli(['changelog', '1.2.0'], {
      stdout: (t) => { notesOut += t },
      stderr: () => undefined,
    })
    assert.equal(code2, 0)
    assert.match(notesOut, /qqq 1\.2\.0/)
    assert.match(notesOut, /Edit in the grid/)
  } finally {
    if (prevCache === undefined) delete process.env.QQQ_CACHE_DIR
    else process.env.QQQ_CACHE_DIR = prevCache
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
