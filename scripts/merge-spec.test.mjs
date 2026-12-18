/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('adding Studio to a merged server document preserves existing extension discovery', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-spec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function extension(name, version = '1.0.0') {
    return {
      info: { title: 'QQQ Middleware API extension: ' + name, version },
      paths: { ['/qqq/v1/qbit/' + name + '/workspace']: { post: { operationId: name + 'Workspace' } } },
    }
  }
  function merge(base, addition, error, flags = []) {
    const inputs = [base, addition].map((doc, i) => {
      const file = join(dir, i + '.json')
      writeFileSync(file, JSON.stringify(doc))
      return file
    })
    const out = join(dir, 'result.json')
    const run = spawnSync(process.execPath, ['scripts/merge-spec.mjs', '--out', out, ...flags, ...inputs], { encoding: 'utf8' })
    if (error) {
      assert.notEqual(run.status, 0)
      assert.match(run.stderr, error)
      return
    }
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(readFileSync(out, 'utf8'))
  }

  const dashboards = extension('dashboards', '1.1.0')
  const original = merge({ info: { title: 'QQQ' } }, dashboards)
  const combined = merge(original, extension('studio'))
  const entries = combined.info['x-qqq-extensions']
  assert.equal(entries.length, 2)
  assert.deepEqual(entries[0], original.info['x-qqq-extensions'][0])
  assert.deepEqual(entries[1].operations, ['studioWorkspace'])
  assert.deepEqual(merge(combined, dashboards), combined)
  merge(combined, extension('dashboards', '2.0.0'), /conflicting extension dashboards/)
  merge(combined, { ...dashboards, info: extension('other').info }, /already belongs to dashboards/)

  const legacy = extension('legacy')
  const path = '/qqq/v1/qbit/legacy/workspace'
  legacy.paths[path] = { summary: 'Workspace', parameters: [], post: {} }
  const derive = ['--derive-missing-ids']
  const linked = merge(original, legacy, null, derive)
  assert.deepEqual(linked.info['x-qqq-extensions'][1].operations, ['postQbitLegacyWorkspace'])
  assert.deepEqual(linked.paths[path].parameters, [])
  assert.deepEqual(merge(linked, legacy, null, derive), linked)
  legacy.paths[path].post.operationId = 'legacyWorkspace'
  const explicit = merge(original, legacy)
  assert.deepEqual(explicit.paths[path], legacy.paths[path])
})
