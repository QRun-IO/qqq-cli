/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

// Exercise the same document loader as "npm run mock" without opening a server port.
const prism = createRequire(import.meta.resolve('@stoplight/prism-cli/package.json'))
const { getHttpOperationsFromSpec } = prism('@stoplight/prism-http/dist/utils/operations')

test('the Prism mock still serves the QQQ OpenAPI operations', async () => {
   const operations = await getHttpOperationsFromSpec('packages/ui-api-client/openapi/qqq-v1.json')
   for (const path of ['/qqq/v1/version', '/qqq/v1/metaData', '/qqq/v1/manageSession']) {
      assert.ok(operations.some(operation => operation.path === path), path)
   }
})

test('the mock refuses Postman collections instead of loading the legacy SDK', async () => {
   const collection = { info: { name: 'fixture' }, item: [] }
   await assert.rejects(getHttpOperationsFromSpec(collection), /Postman collections are disabled/)
})

test('the lockfile contains no Faker version affected by GHSA-qxc2-j82w-r537', () => {
   const { packages } = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
   for (const [path, pkg] of Object.entries(packages)) {
      if (pkg.name !== '@faker-js/faker' && !path.endsWith('node_modules/@faker-js/faker')) continue
      assert.match(pkg.version, /^\d+\.\d+\.\d+$/, path)
      const [major, minor] = pkg.version.split('.').map(Number)
      assert.ok(major > 10 || (major === 10 && minor >= 5), path + '@' + pkg.version)
   }
})
