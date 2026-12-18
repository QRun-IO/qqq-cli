/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli, sandbox } from './harness.js'
import { startStub } from './stub.js'

test('Assistant decisions report failed, stale and mismatched responses without repeating the POST', async () => {
  const box = sandbox()
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.14.0', extensions: [{ name: 'assistant', version: '1.11.0' }] })],
    [/^POST \/assistant\/actions\/1\/confirm$/, () => ({ id: 1, status: 'FAILED', toolName: 'run_process', resultSummary: 'The published process changed.' })],
    [/^POST \/assistant\/actions\/2\/reject$/, () => ({ id: 2, status: 'EXPIRED', toolName: 'run_process' })],
    [/^POST \/assistant\/actions\/3\/(confirm|reject)$/, () => ({ id: 4, status: 'EXECUTED', summary: 'Unrelated proposal' })],
  ])
  try {
    const decide = (verb: string, id: string) => runCli(['--server', stub.url, '-O', 'json', 'assistant', verb, id], { ...box.env, QQQ_TOKEN: 'alice' })
    const failed = await decide('confirm', '1')
    assert.equal(failed.code, 1)
    assert.equal(JSON.parse(failed.stdout).resultSummary, 'The published process changed.')
    const expired = await decide('reject', '2')
    assert.equal(expired.code, 1)
    assert.equal(JSON.parse(expired.stdout).status, 'EXPIRED')
    for (const verb of ['confirm', 'reject']) {
      const mismatch = await decide(verb, '3')
      assert.notEqual(mismatch.code, 0)
      assert.doesNotMatch(mismatch.stdout, /Unrelated proposal/)
      assert.match(mismatch.stderr, /different proposal/)
    }
    assert.equal(stub.requests.filter(r => r.method === 'POST').length, 4)
  } finally {
    await stub.close()
    box.dispose()
  }
})

test('Studio invalidates terminal metadata only on an executed release and isolates the signed-in user', async () => {
  const box = sandbox()
  let visible = false
  let reads = 0
  const stub = await startStub([
    [/^GET \/version$/, () => ({ apiVersion: '1.14.0', extensions: [{ name: 'assistant', version: '1.11.0' }, { name: 'studio', version: '1.0.0' }] })],
    [/^GET \/metaData$/, () => {
      reads++
      return { tables: visible ? { pallet: { name: 'pallet', label: 'Private pallets' } } : {} }
    }],
    [/^GET \/metaData\/table\/pallet$/, () => ({ name: 'pallet', fields: { receivingCode: { name: 'receivingCode', type: 'STRING' } } })],
    [/^POST \/assistant\/actions\/1\/confirm$/, () => ({ id: 1, status: 'FAILED', toolName: 'studio_publish' })],
    [/^POST \/assistant\/actions\/2\/confirm$/, () => ({ id: 2, status: 'EXECUTED', toolName: 'studio_save_draft' })],
    [/^POST \/assistant\/actions\/3\/confirm$/, () => {
      visible = true
      return { id: 3, status: 'EXECUTED', toolName: 'studio_publish' }
    }],
    [/^POST \/assistant\/actions\/4\/confirm$/, () => ({ id: 4, status: 'EXECUTED', toolName: 'studio_archive' })],
    [/^POST \/assistant\/actions\/5\/confirm$/, () => ({ id: 5, status: 'EXECUTED', toolName: 'studio_save_publish' })],
    [/^POST \/assistant\/actions\/6\/confirm$/, () => ({ id: 6, status: 'EXECUTED', toolName: 'studio_create_records' })],
    [/^POST \/qbit\/studio\/workspace$/, () => {
      visible = true
      return { release: { app: 'shop', revision: 2 } }
    }],
  ])
  try {
    const run = async (user: string, ...args: string[]) => {
      const r = await runCli(['--server', stub.url, '-O', 'json', ...args], { ...box.env, QQQ_TOKEN: user })
      assert.equal(r.code, 0, r.stderr)
      return r.stdout
    }
    const list = (user = 'alice') => run(user, 'table', 'list')
    const decide = (id: string) => run('alice', 'assistant', 'confirm', id)
    assert.doesNotMatch(await list(), /Private pallets/)
    const failure = await runCli(['--server', stub.url, '-O', 'json', 'assistant', 'confirm', '1'], { ...box.env, QQQ_TOKEN: 'alice' })
    assert.equal(failure.code, 1)
    assert.equal(JSON.parse(failure.stdout).status, 'FAILED')
    await decide('2')
    const cache = async (user = 'alice') => JSON.parse(await run(user, 'cache', 'show'))
    assert.equal((await cache()).tables, 0)
    assert.equal(reads, 1)
    await decide('3')
    assert.equal((await cache()).cached, false)
    assert.match(await list(), /Private pallets/)
    visible = false
    assert.equal((await cache('bob')).cached, false)
    assert.doesNotMatch(await list('bob'), /Private pallets/)
    assert.equal((await cache()).tables, 1)
    await decide('4')
    assert.equal((await cache()).cached, false)
    assert.doesNotMatch(await list(), /Private pallets/)
    await run('alice', 'studio', 'publish', 'shop', 'a'.repeat(64), '093e68ab-b98e-4b3f-914b-285d9dd59f61')
    assert.equal((await cache()).cached, false)
    assert.match(await list(), /Private pallets/)
    const fields = (user: string) => run(user, '__complete', '--', 'table', 'query', 'pallet', '--fields', 'receiv')
    await run('alice', 'table', 'describe', 'pallet')
    const count = stub.requests.length
    assert.match(await fields('alice'), /receivingCode/)
    const complete = async (...words: string[]) => {
      const r = await runCli(['__complete', '--', ...words, 'table', 'get', 'pall'], { ...box.env, QQQ_TOKEN: 'alice' })
      assert.equal(r.code, 0, r.stderr)
      return r.stdout
    }
    assert.match(await complete('--server', stub.url), /pallet/)
    assert.match(await complete('--server=' + stub.url), /pallet/)
    assert.doesNotMatch(await complete('--server', stub.url, '-p', 'other'), /pallet/)
    assert.doesNotMatch(await fields('bob'), /receivingCode/)
    assert.equal(stub.requests.length, count)
    // Another client revokes the grant while this CLI has no realtime connection.
    visible = false
    assert.doesNotMatch(await list(), /Private pallets/)
    assert.doesNotMatch(await fields('alice'), /receivingCode/)
    await decide('6')
    assert.equal((await cache()).tables, 0)
    await decide('5')
    assert.equal((await cache()).cached, false)
    assert.equal(stub.requests.filter(r => r.method === 'POST').length, 7)
  } finally {
    await stub.close()
    box.dispose()
  }
})
