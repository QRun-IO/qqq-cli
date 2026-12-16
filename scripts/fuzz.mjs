/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { parseEventBlock, redactUrl } from '@qrun-io/qqq-ui-api-client'

const { values } = parseArgs({ options: {
   seed: { type: 'string', default: '20261216' },
   iterations: { type: 'string', default: '1000' },
} })
const seed = Number(values.seed)
const iterations = Number(values.iterations)
assert(Number.isSafeInteger(seed) && seed > 0 && seed <= 0xffffffff, 'seed must be a nonzero uint32')
assert(Number.isSafeInteger(iterations) && iterations > 0 && iterations <= 100000, 'iterations must be 1..100000')

// xorshift32. Keep the seed and iteration count in the log for exact replay.
let state = seed
function pick(items) {
   state ^= state << 13
   state ^= state >>> 17
   state ^= state << 5
   return items[(state >>> 0) % items.length]
}

const alphabet = [...'aZ09?=&%#:+{}[] ",\t\0λ雪🧭', '%zz', '%20', '\\']
function fragment() {
   return Array.from({ length: pick([0, 1, 3, 12, 64, 256]) }, () => pick(alphabet)).join('')
}

function checkEvent(id) {
   const event = pick(['jobs', 'message', 'presence', 'event:' + fragment()])
   const payload = pick([{ id, text: fragment() }, [null, fragment()], false, 'plain:' + fragment()])
   const body = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
   const lines = [': ' + fragment(), 'unknown:' + fragment(), 'id: ' + id, 'event: ' + event,
      ...body.split('\n').map(line => 'data: ' + line)]
   assert.deepEqual(parseEventBlock(lines.join(pick(['\r\n', '\n']))), { id, event, data: payload })
   assert.equal(parseEventBlock(': ' + fragment()), undefined)
   // Arbitrary incomplete blocks must also parse without throwing.
   parseEventBlock(fragment() + '\ndata:' + fragment() + '\r\nevent:' + fragment())
}

function checkUrl() {
   const name = pick(['access_token', 'code', 'sessionUUID', 'id_token_hint', 'refresh_token', 'password'])
   const key = [...name].map(c => pick([c, c.toUpperCase(), '%' + c.charCodeAt(0).toString(16)])).join('')
   const other = 'view=' + encodeURIComponent(fragment()) + '&raw=%zz'
   const url = value => 'https://fixture.invalid/?' + key + '=' + value + '&' + other + '#' + other + '&' + key + '=' + value
   const result = redactUrl(url('synthetic-' + encodeURIComponent(fragment())))
   assert.equal(result, url('[REDACTED]'))
   assert.equal(redactUrl(result), result)
}

console.log('Fuzz seed %d, iterations %d', seed, iterations)
for (let i = 1; i <= iterations; i++) {
   try {
      checkEvent(String(i))
      checkUrl()
   } catch (cause) {
      throw new Error('Replay with node scripts/fuzz.mjs --seed=' + seed + ' --iterations=' + i, { cause })
   }
}
console.log('Passed %d event and URL cases', iterations)
