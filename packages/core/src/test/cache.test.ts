/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { UiApiError } from '@qrun-io/qqq-ui-api-client'
import {
  clearMetaDataCache, getMetaData, getServerVersion, getTableMetaData, readCachedMetaData,
  readCachedTableMeta, writeCachedMetaData, writeCachedTableMeta,
} from '../metadata/cache.js'

test('metadata is fetched once, served from the cache while fresh, and offline uses a stale copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-cache-'))
  let fetches = 0
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/version')) return new Response(JSON.stringify({ apiVersion: '1.8.0' }), { status: 200, headers: { 'content-type': 'application/json' } })
    fetches++
    return new Response(JSON.stringify({ metaDataGeneration: fetches, tables: { person: { name: 'person', label: 'Person' } } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const first = await getMetaData('http://h', fetchImpl, { dir })
    assert.equal(first.tables?.person?.label, 'Person')
    await getMetaData('http://h', fetchImpl, { dir })
    assert.equal(fetches, 1)
    assert.equal(readCachedMetaData('http://h', { dir })?.apiVersion, '1.8.0')
    await getMetaData('http://h', fetchImpl, { dir, ttlSeconds: 0 })
    assert.equal(fetches, 2)
    const offline = await getMetaData('http://h', async () => { throw new Error('no network') }, { dir, offline: true })
    assert.equal(offline.metaDataGeneration, 2)
    clearMetaDataCache('http://h', { dir })
    assert.equal(readCachedMetaData('http://h', { dir }), undefined)
    await assert.rejects(getMetaData('http://h', fetchImpl, { dir, offline: true }), /No cached metadata/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the default cache honors QQQ_CACHE_DIR and separates profiles on one server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-cache-profiles-'))
  const previous = process.env.QQQ_CACHE_DIR
  const server = 'http://fake.test'
  try {
    process.env.QQQ_CACHE_DIR = dir
    writeCachedMetaData(server, { metaDataGeneration: 42 }, undefined, { scope: 'pat' })
    assert.equal(readCachedMetaData(server, { scope: 'pat' })?.metaDataGeneration, 42)
    assert.equal(readCachedMetaData(server, { scope: 'lee' }), undefined)
    assert.equal(readCachedMetaData(server), undefined)
  } finally {
    if (previous === undefined) delete process.env.QQQ_CACHE_DIR
    else process.env.QQQ_CACHE_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('explicit refresh never reuses a fresh cache and corrupt or cleared entries cannot satisfy offline reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqq-cache-refresh-'))
  const server = 'http://fake.test'
  const options = { dir, scope: 'pat' }
  const offline = { ...options, offline: true }
  const denied: typeof fetch = async () => Response.json({}, { status: 401 })
  const unavailable: typeof fetch = async () => { throw new Error('offline') }
  const version = { apiVersion: '1.8.0' }
  const table = { name: 'person' }
  try {
    await getServerVersion(server, async () => Response.json(version), options)
    await getTableMetaData(server, 'person', async () => Response.json(table), options)
    writeCachedMetaData(server, { metaDataGeneration: 1 }, version.apiVersion, options)
    assert.deepEqual(await getServerVersion(server, unavailable, { ...options, ttlSeconds: 0 }), version)
    assert.deepEqual(await getServerVersion(server, unavailable, offline), version)
    assert.deepEqual(await getTableMetaData(server, 'person', unavailable, offline), table)
    assert.deepEqual(readCachedTableMeta(server, 'person', options), table)
    const refresh = { ...options, refresh: true }
    await assert.rejects(getMetaData(server, denied, refresh), { status: 401 })
    await assert.rejects(getTableMetaData(server, 'person', denied, refresh), { status: 401 })
    await assert.rejects(getServerVersion(server, denied, refresh), { status: 401 })

    for (const name of readdirSync(dir)) writeFileSync(join(dir, name), '{')
    assert.equal(readCachedMetaData(server, options), undefined)
    assert.equal(readCachedTableMeta(server, 'person', options), undefined)
    await assert.rejects(getTableMetaData(server, 'person', unavailable, offline), /No cached metadata/)
    await assert.rejects(getServerVersion(server, unavailable, offline), /No cached version/)
    clearMetaDataCache(server, { dir })
    assert.deepEqual(readdirSync(dir), [])
    assert.equal(readCachedTableMeta(server, 'person', options), undefined)
  } finally {
    clearMetaDataCache(undefined, { dir })
  }
})

for (const status of [401, 403, 503]) {
  test(`cached metadata and table definitions handle HTTP ${status} on revalidation`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqq-cache-auth-'))
    const server = 'http://fake.test'
    const options = { dir, ttlSeconds: 0, scope: 'pat' }
    const doc = { metaDataGeneration: 1 }
    const table = { name: 'person', label: 'Person' }
    const fetchImpl: typeof fetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.endsWith('/version')) return Response.json({ apiVersion: '1.8.0' })
      return Response.json({ message: 'unavailable' }, { status })
    }
    try {
      writeCachedMetaData(server, doc, '1.8.0', options)
      writeCachedTableMeta(server, 'person', table, options)
      const metadata = () => getMetaData(server, fetchImpl, options)
      const definition = () => getTableMetaData(server, 'person', fetchImpl, options)
      if (status === 503) {
        assert.deepEqual(await metadata(), doc)
        assert.deepEqual(await definition(), table)
      } else {
        const rejected = (e: unknown) => e instanceof UiApiError && e.status === status
        await assert.rejects(metadata, rejected)
        await assert.rejects(definition, rejected)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
