/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

import type { Command } from 'commander'
import { UiApiError, createSession, decodeJwtClaims, deviceSignIn, endSessionUrl, getAuthenticationMetaData, redactUrl, redactedErrorText, revokeToken, serverSupportsTerminalLogin, terminalSignIn } from '@qrun-io/qqq-ui-api-client'
import { browserSignIn, openInBrowser } from '../browser-login.js'
import type { Context } from '../context.js'
import { EXIT, UsageError } from '../context.js'
import { ask, askHidden } from '../prompt.js'
import { PasswordRefusedError, PasswordSignInError, describeLocalFailure, endStoredSession, passwordSession, signInWithPasswordCookie, type RemoteLogoutResult, type StoredLogin } from '@qrun-io/qqq-core'
import { CLIENT_CHANNEL, credentialSource, currentToken, getLogin, nativeConfig, removeLogin, saveLogin, secretStoreKind } from '../session.js'
import { positiveInt, type Json } from './shared.js'

export function registerAuth(program: Command, ctx: () => Context): void {
  program.command('login')
    .description('Sign in. OAUTH2 and AUTH_0 servers: approve the sign-in in your browser - the CLI shows a URL and a code, opens the browser, and keeps the server session it is given (no client setup; works over SSH). Servers without terminal login, or --device / --browser, use the provider directly (device-authorization grant, or authorization code with PKCE on a loopback redirect). MOCK and FULLY_ANONYMOUS servers get a server session; TABLE_BASED servers ask for a username and password.')
    .option('--device', 'OAUTH2/AUTH_0: use the provider device-authorization grant directly (needs the server native client)')
    .option('--browser', 'OAUTH2/AUTH_0: use the provider in the browser directly: authorization code + PKCE, redirect to http://127.0.0.1:{port}/callback')
    .option('--no-open', 'print the sign-in URL instead of opening the browser (browser approval and --browser)')
    .option('--port <n>', 'with --browser, the loopback port (default: any free port)')
    .option('--redirect-host <host>', 'with --browser, 127.0.0.1 (default) or localhost, as the provider registered it')
    .option('-u, --username <name>', 'TABLE_BASED servers: the username (the password is asked for, or read from QQQ_PASSWORD)')
    .action(async (options: { device?: boolean; browser?: boolean; open: boolean; port?: string; redirectHost?: string; username?: string }) => {
      const c = ctx()
      const t = c.target
      const origin = t.server
      if (t.movedFrom) {
        // QQQ_PROFILE (or --profile) names an existing profile and --server another server: that moves the profile
        const where = t.source === 'env' ? `QQQ_PROFILE=${t.name}` : `--profile ${t.name}`
        c.note(`warning: profile "${t.name}" (${where}) points at ${t.movedFrom}; signing in to ${origin} would point it there instead. To keep it and add a profile for ${origin}, pass --profile <new-name>.`)
        let move: boolean
        try {
          move = await c.confirm(`Point profile "${t.name}" at ${origin}?`)
        } catch (error) {
          if (error instanceof UsageError) throw new UsageError(`Profile "${t.name}" points at ${t.movedFrom}, not ${origin}; nothing was changed. Pass --yes to point it at ${origin}, or --profile <new-name> to add a profile.`)
          throw error
        }
        if (!move) {
          c.note(`Nothing changed; profile "${t.name}" still points at ${t.movedFrom}.`)
          return
        }
      }
      const auth = await getAuthenticationMetaData(origin)
      const type = String(auth.type ?? '').toUpperCase()
      if (options.device && options.browser) throw new UsageError('--device and --browser exclude each other.')
      if (options.redirectHost && options.redirectHost !== '127.0.0.1' && options.redirectHost !== 'localhost') throw new UsageError('--redirect-host is 127.0.0.1 or localhost.')
      if (!options.device && !options.browser && (type === 'MOCK' || type === 'FULLY_ANONYMOUS')) {
        const session = await createSession(origin, {}, CLIENT_CHANNEL)
        const user = (session.values.user ?? {}) as Record<string, unknown>
        await saveLogin(t, { kind: 'session', authType: type, sessionUUID: session.sessionUUID, user, createdAt: new Date().toISOString() }, { moveProfile: true })
        c.note(`Signed in to ${origin} (${type.toLowerCase()} authentication${user.name || user.email ? ` as ${user.name ?? user.email}` : ''}) as profile "${t.name}"; sign-in kept in the ${secretStoreKind()}.`)
        return
      }
      if (options.browser && type !== 'OAUTH2' && type !== 'AUTH_0') throw new UsageError(`--browser needs an OAUTH2 or AUTH_0 server; this one uses ${type}.`)
      if (!options.device && type === 'TABLE_BASED') {
        // username and password over HTTP Basic once; the server answers with a sessionId cookie, kept as the sign-in (never the password)
        let username = options.username?.trim()
        if (!username) {
          if (!process.stdin.isTTY) throw new UsageError('This server signs in with a username and password: --username <name> (password from QQQ_PASSWORD without a terminal).')
          username = (await ask(`Username for ${origin}: `)).trim()
          if (!username) throw new UsageError('Username cannot be empty.')
        }
        const password = process.env.QQQ_PASSWORD ?? (process.stdin.isTTY ? await askHidden('Password: ') : undefined)
        if (!password) throw new UsageError('No password: run on a terminal to be asked, or set QQQ_PASSWORD.')
        // manageSession with HTTP Basic (UI-API-CLIENTS.md section 7, as the TUI); a server without it (404/405) gets the legacy sessionId cookie
        let login: StoredLogin & { kind: 'session' }
        try {
          login = await passwordSession(origin, username, password, CLIENT_CHANNEL)
        } catch (error) {
          // one message for a wrong password or an unknown user; nothing is stored
          if (error instanceof PasswordRefusedError) throw new UiApiError(401, { code: 'UNAUTHENTICATED', message: error.message })
          if (!(error instanceof Error && /HTTP 40[45]\b/.test(error.message))) throw error
          let sessionId: string
          try {
            ({ sessionId } = await signInWithPasswordCookie(origin, username, password, CLIENT_CHANNEL))
          } catch (cookieError) {
            if (cookieError instanceof PasswordSignInError) throw new UiApiError(401, { code: 'UNAUTHENTICATED', message: cookieError.message })
            throw cookieError
          }
          login = { kind: 'session', authType: type, sessionUUID: sessionId, cookieName: 'sessionId', user: {}, createdAt: new Date().toISOString() }
        }
        await saveLogin(t, { ...login, authType: type, user: { username, ...login.user } }, { moveProfile: true })
        c.note(`Signed in to ${origin} as ${username} (table-based authentication) as profile "${t.name}"; the session is kept in the ${secretStoreKind()}, the password is not.`)
        return
      }
      if (!options.device && type !== 'OAUTH2' && type !== 'AUTH_0') throw new UsageError(`Unknown authentication type "${auth.type}"; this CLI knows OAUTH2, AUTH_0, TABLE_BASED, MOCK and FULLY_ANONYMOUS.`)
      if (!options.device && !options.browser && await serverSupportsTerminalLogin(origin)) {
        // Server-Mediated Terminal Login: the server runs the provider sign-in in the browser and hands back a session
        const abort = new AbortController()
        const onSigint = () => abort.abort()
        process.once('SIGINT', onSigint)
        let result: Awaited<ReturnType<typeof terminalSignIn>>
        try {
          result = await terminalSignIn(origin, (prompt) => {
            c.note(`To sign in to ${origin}${options.open ? ' (opening your browser)' : ''}, open:\n\n  ${prompt.verificationUrl}\n`)
            c.note(`and confirm the code ${prompt.userCode} (it expires in ${Math.max(1, Math.round(prompt.expiresIn / 60))} minutes).`)
            c.note('Waiting for approval... (Ctrl+C cancels)')
            if (options.open) openInBrowser(prompt.verificationUrl)
          }, { clientName: 'qqq-cli', clientChannel: CLIENT_CHANNEL, signal: abort.signal })
        } catch (error) {
          // a denied, expired or cancelled sign-in is an authentication failure (exit 3); nothing was saved
          throw new UiApiError(401, { code: 'UNAUTHENTICATED', message: error instanceof Error ? error.message : String(error) })
        } finally {
          process.removeListener('SIGINT', onSigint)
        }
        // the server must accept the new session before the sign-in counts
        const check = await fetch(new URL('/qqq/v1/metaData', origin), { headers: { Cookie: `sessionUUID=${result.sessionUUID}`, 'X-QQQ-Client': CLIENT_CHANNEL, Accept: 'application/json' } })
        if (check.status === 401 || check.status === 403) throw new UiApiError(check.status, await check.json().catch(() => ({ message: `the server refused the new session (HTTP ${check.status})` })))
        const user = result.user ?? {}
        await saveLogin(t, { kind: 'session', authType: result.authType || type, sessionUUID: result.sessionUUID, user, createdAt: new Date().toISOString() }, { moveProfile: true })
        const who = user.email ?? user.username ?? user.name ?? user.displayName
        c.note(`Signed in to ${origin}${who ? ` as ${String(who)}` : ''} (profile "${t.name}", browser approval; the server session is kept in the ${secretStoreKind()}).`)
        return
      }
      const config = await nativeConfig(origin)
      const port = options.port !== undefined ? positiveInt(options.port, '--port') : undefined
      if (port !== undefined && port > 65535) throw new UsageError('--port must be between 1 and 65535.')
      const abort = new AbortController()
      const onSigint = () => abort.abort()
      process.once('SIGINT', onSigint)
      let tokens: Awaited<ReturnType<typeof browserSignIn>>
      try {
        tokens = await (options.browser
          ? browserSignIn(config, { port, host: options.redirectHost as '127.0.0.1' | 'localhost' | undefined, open: options.open, note: (text) => c.note(text), signal: abort.signal })
          : deviceSignIn(config, (prompt) => {
            c.note(`To sign in to ${origin}, open:\n\n  ${prompt.verificationUriComplete ?? prompt.verificationUri}\n`)
            c.note(`and confirm the code ${prompt.userCode} (it expires in ${Math.round(prompt.expiresIn / 60)} minutes).`)
            c.note('Waiting for approval...')
          }, { signal: abort.signal })).catch((error: unknown) => {
            if (abort.signal.aborted) {
              process.exitCode = 130
              throw new UsageError('Sign-in cancelled.')
            }
            // a denied, forged or failed sign-in is an authentication failure (exit 3); nothing was saved
            throw new UiApiError(401, { code: 'UNAUTHENTICATED', message: error instanceof Error ? error.message : String(error) })
          })
      } finally {
        process.off('SIGINT', onSigint)
      }
      const claims = decodeJwtClaims(tokens.accessToken)
      // the server must accept the token before the sign-in counts (audience, issuer, bearer tokens enabled)
      const check = await fetch(`${origin.replace(/\/$/, '')}/qqq/v1/metaData`, { headers: { Authorization: `Bearer ${tokens.accessToken}`, 'X-QQQ-Client': CLIENT_CHANNEL } })
      if (!check.ok) throw new UiApiError(check.status, await check.json().catch(() => ({ message: `the server refused the new token (HTTP ${check.status})` })))
      await saveLogin(t, { kind: 'oauth', config, tokens }, { moveProfile: true })
      c.note(`Signed in to ${origin} as ${claims.email ?? claims.preferred_username ?? claims.sub} (profile "${t.name}", ${options.browser ? 'browser' : 'device'} sign-in kept in the ${secretStoreKind()}).`)
    })

  program.command('logout')
    .description("Forget this server's sign-in and end its server session. The server session is ended with the stored session itself (never QQQ_TOKEN); the local sign-in is removed from the keyring and any fallback secrets file, and checked. Exit 0 when both are done, 7 when the local sign-in was removed but the server session could not be ended, 1 when the local sign-in could not be removed. QQQ_TOKEN is an environment override that logout cannot remove. -O json prints both outcomes. --provider-logout also revokes the refresh token at the provider and ends the provider session.")
    .option('--provider-logout', 'OAuth2 sign-ins: revoke the refresh token (RFC 7009) and open the provider end-session URL')
    .option('--no-open', 'with --provider-logout, print the end-session URL instead of opening the browser')
    .action(async (options: { providerLogout?: boolean; open: boolean }) => {
      const c = ctx()
      const t = c.target
      const origin = t.server
      const structured = c.options.output === 'json' || c.options.output === 'yaml' || Boolean(c.options.json)
      const envOverride = credentialSource() === 'env'
      // an unreadable stored sign-in is still removed (that is how it gets replaced)
      const login = await getLogin(t).catch(() => undefined)
      // remote: exactly the stored server session (its own cookie), never QQQ_TOKEN or another credential
      let remote: RemoteLogoutResult = { outcome: 'skipped' }
      if (login?.kind === 'session') {
        remote = await endStoredSession(origin, login, CLIENT_CHANNEL)
        if (remote.outcome === 'already-expired') c.note('The server session had already expired.')
        else if (remote.outcome === 'failed') c.note(`warning: server logout failed (${remote.error ?? 'unknown error'}); local credentials will still be removed.`)
      }
      const provider: { outcome: 'not-requested' | 'opened' | 'printed' | 'none' | 'skipped' | 'failed'; revoked?: boolean; endSessionUrl?: string; error?: string } = { outcome: 'not-requested' }
      const showEndSession = (url: string | undefined) => {
        if (!url) {
          provider.outcome = 'none'
          c.note('The provider publishes no end_session_endpoint; sign out there yourself to end its session.')
          return
        }
        // printed and recorded redacted; never an id_token_hint (none is added) nor any other token
        provider.endSessionUrl = redactUrl(url)
        provider.outcome = options.open ? 'opened' : 'printed'
        c.note(`End the provider session${options.open ? ' (opening your browser)' : ''}:\n\n  ${provider.endSessionUrl}\n`)
        if (options.open) openInBrowser(url)
      }
      if (options.providerLogout && login && login.kind !== 'session') {
        try {
          const revoked = login.tokens.refreshToken ? await revokeToken(login.config, login.tokens.refreshToken) : false
          provider.revoked = revoked
          c.note(revoked ? 'Revoked the refresh token at the provider.' : 'The provider has no revocation endpoint (or there was no refresh token).')
        } catch (error) {
          provider.revoked = false
          c.note(`Revoking at the provider failed: ${redactedErrorText(error)}`)
        }
        try {
          // client_id only: an id_token_hint would put the ID token in the printed URL and the browser opener
          showEndSession(await endSessionUrl(login.config))
        } catch (error) {
          provider.outcome = 'failed'
          provider.error = redactedErrorText(error)
          c.note(`Could not read the provider end-session URL: ${provider.error}`)
        }
      } else if (options.providerLogout && login?.kind === 'session') {
        const authType = String(login.authType ?? '').toUpperCase()
        if (authType !== 'OAUTH2' && authType !== 'AUTH_0') {
          provider.outcome = 'none'
          c.note(`This sign-in (${authType.toLowerCase() || 'session'}) has no external provider session to end.`)
        } else if (remote.outcome === 'failed') {
          // the provider session is ended only after the server session is: a browser sign-out must not hide a live server session
          provider.outcome = 'skipped'
          c.note('Not ending the provider session: the server session could not be ended (see the warning above).')
        } else {
          try {
            let url = remote.response?.endSessionUrl
            if (!url) {
              const auth = await getAuthenticationMetaData(origin)
              const values = (auth.values ?? {}) as Record<string, unknown>
              if (authType === 'AUTH_0') {
                const baseUrl = typeof values.baseUrl === 'string' ? values.baseUrl.replace(/\/+$/, '') : ''
                const clientId = typeof values.nativeClientId === 'string' ? values.nativeClientId : typeof values.clientId === 'string' ? values.clientId : ''
                if (baseUrl && clientId) url = `${baseUrl}/v2/logout?client_id=${encodeURIComponent(clientId)}`
              } else {
                const nativeSession = (values.nativeSessionLogin ?? {}) as Record<string, unknown>
                const issuer = [nativeSession.issuer, values.issuer, values.baseUrl].find((v): v is string => typeof v === 'string' && v.trim().length > 0)
                const clientId = [values.clientId, values.nativeClientId].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? ''
                if (issuer) url = await endSessionUrl({ issuer, clientId, scope: '' })
              }
            }
            showEndSession(url)
          } catch (error) {
            provider.outcome = 'failed'
            provider.error = redactedErrorText(error)
            c.note(`Could not read the provider end-session URL: ${provider.error}`)
          }
        }
      }
      // local: every store, checked; a failure is reported and is never "signed out"
      const local = await removeLogin(t)
      if (local.outcome === 'failed') {
        c.note(`Error: the stored sign-in for ${origin} (profile "${t.name}") could not be removed: ${describeLocalFailure(local)}. It is still on this device; fix the keyring and run \`qqq logout\` again.`)
      } else if (local.outcome === 'absent') {
        c.note(`Not signed in to ${origin}.`)
      } else if (remote.outcome === 'failed') {
        c.note(`Removed local sign-in for ${origin} (profile "${t.name}"), but server session invalidation failed (see warning above); the server session may still be valid until it expires.`)
      } else {
        c.note(`Signed out of ${origin} (profile "${t.name}").`)
      }
      if (envOverride) c.note('Note: QQQ_TOKEN is set; that environment override stays active for every command until you unset it (logout neither revokes nor removes it).')
      const exitCode = local.outcome === 'failed' ? EXIT.error : remote.outcome === 'failed' ? EXIT.partial : EXIT.ok
      if (structured) {
        c.print({
          data: {
            server: origin,
            profile: t.name,
            credentialSource: envOverride ? 'env' : 'stored',
            envOverrideActive: envOverride,
            local,
            remote: { outcome: remote.outcome, ...(remote.status !== undefined ? { status: remote.status } : {}), ...(remote.error ? { error: remote.error } : {}), ...(remote.response?.status ? { serverStatus: remote.response.status } : {}) },
            provider,
            exitCode,
          },
        })
      }
      if (exitCode !== EXIT.ok) process.exitCode = exitCode
    })

  program.command('whoami')
    .description('Show the signed-in user, the server version and its extensions.')
    .action(async () => {
      const c = ctx()
      const t = c.target
      const origin = t.server
      const version = await c.unwrap(c.client.GET('/qqq/v1/version')) as Json
      const token = await currentToken(t)
      const claims = token && token.includes('.') ? decodeJwtClaims(token) : {}
      const metaData = await c.metaData() as unknown as Json
      const login = await getLogin(t)
      const sessionUser = login?.kind === 'session' ? login.user ?? {} : {}
      const result = {
        profile: `${t.name} (${t.source})`,
        server: origin,
        auth: login?.kind === 'session' ? `${login.authType.toLowerCase()} session` : login ? 'oauth2 bearer' : process.env.QQQ_TOKEN ? 'QQQ_TOKEN' : 'none',
        user: claims.email ?? claims.preferred_username ?? claims.sub ?? sessionUser.email ?? sessionUser.username ?? sessionUser.name ?? '',
        name: claims.name ?? sessionUser.displayName ?? sessionUser.name ?? '',
        tokenExpires: login && login.kind !== 'session' ? new Date(login.tokens.expiresAt).toISOString() : '',
        apiVersion: version.apiVersion,
        features: ((version.features ?? []) as string[]).join(', '),
        extensions: (await c.extensions({ refresh: true })).describe(),
        apps: Object.keys((metaData.apps ?? {}) as Json).length,
        tables: Object.keys((metaData.tables ?? {}) as Json).length,
        processes: Object.keys((metaData.processes ?? {}) as Json).length,
      }
      c.print({ data: result, rows: Object.entries(result).map(([key, value]) => ({ key, value })), columns: ['key', 'value'] })
    })
}
