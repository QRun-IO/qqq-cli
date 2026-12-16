/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

// Finish the shared release-node draft with the binaries built by the two native runners.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, openAsBlob, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const native = ['qqq-darwin-arm64', 'qqq-windows-x64.exe']
const checksum = 'SHA256SUMS'
async function sha(stream) {
   const hash = createHash('sha256')
   for await (const chunk of stream) hash.update(chunk)
   return hash.digest('hex')
}

export function draftAssets(release, tag) {
   assert.equal(release.tag_name, tag)
   assert.equal(release.draft, true, 'Only a draft can be updated')
   assert(Number.isSafeInteger(release.id) && release.id > 0)
   const assets = new Map()
   for (const asset of release.assets) {
      assert(Number.isSafeInteger(asset.id) && asset.id > 0)
      assert(!assets.has(asset.name), 'Duplicate asset ' + asset.name)
      assets.set(asset.name, asset)
   }
   assert(assets.has(checksum), 'Missing shared checksums')
   return assets
}

export function manifest(version, shared, macos, windows) {
   const expected = ['qqq-linux-x64', 'qqq-linux-arm64', 'qqq-darwin-x64', 'qqq-cli-' + version + '.cdx.json']
   const hashes = new Map()
   for (const [text, names] of [[shared, expected], [macos, [native[0]]], [windows, [native[1]]]]) {
      for (const line of text.trimEnd().split(/\r?\n/)) {
         const match = /^([0-9a-f]{64})  ([\w.+-]+)$/.exec(line)
         assert(match && names.includes(match[2]) && !hashes.has(match[2]), 'Invalid or duplicate checksum')
         hashes.set(match[2], match[1])
      }
      for (const name of names) assert(hashes.has(name), 'Missing checksum for ' + name)
   }
   return hashes
}

async function main(operation) {
   const env = process.env
   const { version } = JSON.parse(readFileSync('packages/cli/package.json', 'utf8'))
   const tag = 'v' + version
   assert.equal(tag, env.GITHUB_REF_NAME)
   assert(/^v\d+\.\d+\.\d+(-[\w.-]+)?$/.test(tag) && env.TOKEN)
   const server = new URL(env.GITHUB_SERVER_URL)
   const api = server.origin + '/api/v1/repos/' + env.GITHUB_REPOSITORY + '/releases'
   async function request(url, options = {}) {
      assert.equal(new URL(url).origin, server.origin)
      const response = await fetch(url, { headers: { Authorization: 'token ' + env.TOKEN }, ...options })
      assert(response.ok, 'Gitea request failed with status ' + response.status)
      return response
   }
   const lookup = async () => (await request(api + '/tags/' + tag)).json()
   const release = await lookup()
   const assets = draftAssets(release, tag)
   const endpoint = api + '/' + release.id + '/assets'
   async function replace(name, blob) {
      // A retry can replace its own asset, but never a published release or another draft.
      const current = await lookup()
      const latest = draftAssets(current, tag)
      assert.equal(current.id, release.id)
      assert.equal(latest.get(name)?.id, assets.get(name)?.id)
      if (latest.has(name)) await request(endpoint + '/' + latest.get(name).id, { method: 'DELETE' })
      const body = new FormData()
      body.append('attachment', blob, name)
      await request(endpoint + '?name=' + name, { method: 'POST', body })
   }

   if (native.includes(operation)) {
      const file = await openAsBlob('dist/' + operation)
      const digest = await sha(file.stream())
      await replace(operation, file)
      appendFileSync(env.GITHUB_OUTPUT, 'sums=' + digest + '  ' + operation + '\n')
      return
   }
   assert.equal(operation, 'finalize')
   assert.equal(env.HAS_PUBLISHER, 'true', 'Missing npm publisher token')
   const download = name => request(assets.get(name).browser_download_url)
   const hashes = manifest(version, await (await download(checksum)).text(), env.MACOS_SUMS, env.WINDOWS_SUMS)
   assert.deepEqual(new Set(assets.keys()), new Set([...hashes.keys(), checksum]))
   let sums = ''
   for (const [name, digest] of hashes) {
      const asset = await download(name)
      assert.equal(await sha(asset.body), digest, 'Draft checksum mismatch for ' + name)
      sums += digest + '  ' + name + '\n'
   }
   const sumsPath = join(mkdtempSync(join(tmpdir(), 'qqq-assets-')), checksum)
   writeFileSync(sumsPath, sums)
   await replace(checksum, new Blob([sums]))
   const final = await lookup()
   const verified = draftAssets(final, tag)
   assert.equal(final.id, release.id)
   assert.equal(verified.size, assets.size)
   for (const name of hashes.keys()) assert.equal(verified.get(name)?.id, assets.get(name).id)
   assert.equal(await (await request(verified.get(checksum).browser_download_url)).text(), sums)
   appendFileSync(env.GITHUB_ENV, 'VERSION=' + version + '\nRELEASE_ID=' + release.id + '\nSUMS_FILE=' + sumsPath + '\n')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main(process.argv[2])
