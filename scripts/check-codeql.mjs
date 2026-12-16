/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function checkCodeQL(report) {
   if (!Array.isArray(report.runs) || !report.runs.length) throw new Error('Missing CodeQL run')
   const blockers = []
   for (const run of report.runs) {
      const rules = new Map()
      for (const component of [run.tool.driver, ...(run.tool.extensions ?? [])]) {
         for (const rule of component.rules ?? []) rules.set(rule.id, rule)
      }
      if (!rules.size || !Array.isArray(run.results) || run.invocations?.some(i => !i.executionSuccessful)) {
         throw new Error('Incomplete CodeQL analysis')
      }
      for (const result of run.results) {
         const rule = rules.get(result.ruleId)
         if (!rule) throw new Error('Unknown CodeQL rule ' + result.ruleId)
         const score = rule.properties?.['security-severity']
         const level = result.level ?? rule.defaultConfiguration?.level
         if (level === 'error' || (score != null && !(Number(score) < 7))) {
            const location = result.locations?.[0]?.physicalLocation
            const file = location?.artifactLocation?.uri ?? 'unknown file'
            const line = location?.region?.startLine ?? '?'
            blockers.push(JSON.stringify({ rule: rule.id, severity: score ?? level, file, line }))
         }
      }
   }
   if (blockers.length) throw new Error('Blocking CodeQL findings:\n' + blockers.join('\n'))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
   checkCodeQL(JSON.parse(readFileSync(process.argv[2], 'utf8')))
}
