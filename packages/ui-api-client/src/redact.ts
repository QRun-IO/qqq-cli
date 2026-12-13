/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Redaction for anything a person or a log sees: URLs (provider end-session addresses, server
 * answers) and error text. Sensitive query and fragment parameters keep their name and lose their
 * value, so `id_token_hint=eyJ…` reads `id_token_hint=[REDACTED]`; bearer tokens and session
 * cookies in free text are masked the same way.
 */

/** Query/fragment parameters whose values never appear in output (compared case-insensitively). */
export const SENSITIVE_URL_PARAMS: readonly string[] = [
  'id_token_hint', 'id_token', 'access_token', 'refresh_token', 'token', 'code', 'code_verifier',
  'client_secret', 'sessionuuid', 'sessionid', 'session_state', 'password', 'assertion', 'logout_token',
]

export const REDACTED = '[REDACTED]'

const SENSITIVE = new Set(SENSITIVE_URL_PARAMS.map((p) => p.toLowerCase()))

function redactParams(params: string): string {
  return params.split('&').map((pair) => {
    const eq = pair.indexOf('=')
    const rawName = eq < 0 ? pair : pair.slice(0, eq)
    let name = rawName
    try {
      name = decodeURIComponent(rawName.replace(/\+/g, ' '))
    } catch {
      // keep the raw name
    }
    return eq >= 0 && SENSITIVE.has(name.toLowerCase()) ? `${rawName}=${REDACTED}` : pair
  }).join('&')
}

/** The URL with the values of sensitive query and fragment parameters replaced by [REDACTED]. */
export function redactUrl(url: string): string {
  const hashAt = url.indexOf('#')
  const beforeHash = hashAt < 0 ? url : url.slice(0, hashAt)
  const hash = hashAt < 0 ? undefined : url.slice(hashAt + 1)
  const queryAt = beforeHash.indexOf('?')
  const base = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt)
  const query = queryAt < 0 ? undefined : beforeHash.slice(queryAt + 1)
  return base + (query !== undefined ? `?${redactParams(query)}` : '') + (hash !== undefined ? `#${redactParams(hash)}` : '')
}

/**
 * Free text (an error message, a status line) with every URL passed through {@link redactUrl},
 * and bearer tokens, session cookies and `name=value` pairs of sensitive parameters masked.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bhttps?:\/\/[^\s"'<>`]+/gi, (url) => redactUrl(url))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(/\b(sessionUUID|sessionId)=(?!\[REDACTED\])[^;\s&"']+/gi, (_m, name: string) => `${name}=${REDACTED}`)
    .replace(/\b(id_token_hint|id_token|access_token|refresh_token|client_secret|code_verifier|logout_token)(["']?\s*[:=]\s*["']?)(?!\[REDACTED\])[^\s"'&,;}]+/gi, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
}

/** The message of an error (or the string of anything else), redacted. */
export function redactedErrorText(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error))
}
