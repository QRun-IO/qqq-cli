/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

// Combine trusted build outputs with the two protected native signing outputs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, openAsBlob, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { updatePackaging } from './update-packaging.mjs'

const native = { macos: ['qqq-darwin-arm64', 'qqq-darwin-x64'], windows: ['qqq-windows-x64.exe'] }
const checksum = 'SHA256SUMS'
const hash = data => createHash('sha256').update(data).digest('hex')

async function sha(stream) {
   const digest = createHash('sha256')
   for await (const chunk of stream) digest.update(chunk)
   return digest.digest('hex')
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

export function manifest(version, shared, trustedHash, macos, windows, packages) {
   assert.equal(hash(shared), trustedHash, 'Builder manifest changed')
   const expected = new Set(['qqq-linux-x64', 'qqq-linux-arm64', 'qqq-cli-' + version + '.cdx.json',
      'qqq-cli-' + version + '-native.cdx.json', ...packages.flatMap(file => [file, file + '.cdx.json'])])
   const hashes = new Map()
   for (const line of shared.trimEnd().split(/\r?\n/)) {
      const match = /^([0-9a-f]{64})  ([\w.+-]+)$/.exec(line)
      assert(match && expected.delete(match[2]), 'Invalid or duplicate checksum')
      hashes.set(match[2], match[1])
   }
   assert.equal(expected.size, 0, 'Incomplete builder manifest')
   for (const [text, names] of [[macos, native.macos], [windows, native.windows]]) {
      const signed = JSON.parse(text)
      assert.deepEqual(Object.keys(signed).sort(), [...names].sort())
      for (const name of names) {
         assert.match(signed[name], /^[0-9a-f]{64}$/)
         hashes.set(name, signed[name])
      }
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
      const response = await fetch(url, { headers: { Authorization: 'token ' + env.TOKEN }, redirect: 'error', ...options })
      assert(response.ok, 'Gitea request failed with status ' + response.status)
      return response
   }
   const lookup = async () => (await request(api + '/tags/' + tag)).json()
   const release = await lookup()
   const assets = draftAssets(release, tag)
   const endpoint = api + '/' + release.id + '/assets'
   async function remove(name) {
      const current = await lookup()
      assert.equal(current.id, release.id)
      assert.equal(draftAssets(current, tag).get(name)?.id, assets.get(name).id)
      await request(endpoint + '/' + assets.get(name).id, { method: 'DELETE' })
   }
   async function upload(name, blob) {
      const body = new FormData()
      body.append('attachment', blob, name)
      await request(endpoint + '?name=' + name, { method: 'POST', body })
   }

   if (Object.hasOwn(native, operation)) {
      const digests = {}
      for (const name of native[operation]) {
         assert(!assets.has(name) && !assets.has(name + '.unsigned'), 'Native attachment already exists')
         const file = await openAsBlob('dist/' + name)
         digests[name] = await sha(file.stream())
         await upload(name + '.unsigned', file)
      }
      appendFileSync(env.GITHUB_OUTPUT, 'hashes=' + JSON.stringify(digests) + '\n')
      return
   }
   assert.equal(operation, 'finalize')
   const packages = ['ui-api-client', 'core', 'cli'].map(dir => {
      const pkg = JSON.parse(readFileSync('packages/' + dir + '/package.json', 'utf8'))
      return pkg.name.slice(1).replace('/', '-') + '-' + pkg.version + '.tgz'
   })
   const download = name => request(assets.get(name).browser_download_url)
   const shared = await (await download(checksum)).text()
   const hashes = manifest(version, shared, env.BUILDER_SHA256, env.MACOS_HASHES, env.WINDOWS_HASHES, packages)
   assert.deepEqual(new Set(assets.keys()), new Set([...hashes.keys(), checksum]))
   // Each tarball has its own inventory. The combined native inventory includes
   // Bun and OpenTUI. The shared npm-only rollup is an intermediate build file.
   const rollup = 'qqq-cli-' + version + '.cdx.json'
   let sums = ''
   for (const [name, digest] of hashes) {
      const asset = await download(name)
      assert.equal(await sha(asset.body), digest, 'Draft checksum mismatch for ' + name)
      if (name !== rollup) sums += digest + '  ' + name + '\n'
   }
   const packaging = updatePackaging({
      version,
      sums: hashes,
      formula: readFileSync('docs/packaging/homebrew-tap/Formula/qqq.rb', 'utf8'),
      manifest: readFileSync('docs/packaging/qqq.json', 'utf8'),
   })
   const additions = new Map([['qqq.rb', packaging.formula], ['qqq.json', packaging.manifest]])
   for (const [name, content] of additions) {
      await upload(name, new Blob([content]))
      sums += hash(content) + '  ' + name + '\n'
   }
   await remove(rollup)
   assets.delete(rollup)
   hashes.delete(rollup)
   await remove(checksum)
   await upload(checksum, new Blob([sums]))
   const final = await lookup()
   const verified = draftAssets(final, tag)
   assert.equal(final.id, release.id)
   assert.equal(verified.size, assets.size + additions.size)
   for (const [name, content] of additions) assert.equal(await (await request(verified.get(name).browser_download_url)).text(), content)
   for (const name of hashes.keys()) assert.equal(verified.get(name)?.id, assets.get(name).id)
   assert.equal(await (await request(verified.get(checksum).browser_download_url)).text(), sums)
   appendFileSync(env.GITHUB_OUTPUT, 'manifest-sha256=' + hash(sums) + '\n')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main(process.argv[2])
