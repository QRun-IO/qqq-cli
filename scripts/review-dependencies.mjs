/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const locks = ['package-lock.json', 'packages/tui/bun.lock', 'packages/tui-spike/bun.lock']

function inventory(report) {
   const entries = new Map()
   for (const lock of locks) {
      const matches = report.results.filter(r => r.source.path.replaceAll('\\', '/').endsWith('/' + lock))
      if (matches.length !== 1 || !matches[0].packages?.length) throw new Error('Incomplete OSV inventory for ' + lock)
      for (const item of matches[0].packages) {
         const { purl } = item.package
         if (!purl || !item.licenses?.length) throw new Error('Missing package or license data in ' + lock)
         // A dev dependency promoted to runtime or moved into the TUI needs a fresh review.
         const scope = item.dependency_groups?.includes('dev') ? 'dev' : 'runtime'
         entries.set([lock, scope, purl].join(' '), item)
      }
   }
   return entries
}

export function reviewDependencies(base, head) {
   const existing = inventory(base)
   const blockers = []
   for (const [key, item] of inventory(head)) {
      if (existing.has(key)) continue
      const issues = (item.vulnerabilities ?? []).map(v => v.id)
      // The CLI's local workspaces have no public license record in deps.dev.
      const workspace = item.package.purl.endsWith('?source=LOCAL') && item.package.name.startsWith('@qrun-io/')
      issues.push(...(item.license_violations ?? []).filter(license => !(workspace && license === 'UNKNOWN')))
      if (issues.length) blockers.push(key + ' ' + issues.join(', '))
   }
   if (blockers.length) throw new Error('Dependency review failed\n' + blockers.join('\n'))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
   const [base, head] = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, 'utf8')))
   reviewDependencies(base, head)
}
