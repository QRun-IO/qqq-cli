/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

/**
 * Sign-in for native clients (CLI, TUI, desktop), as documented in the QQQ docs
 * UI-API-CLIENTS.md section 7: read GET /qqq/v1/metaData/authentication, use the app's public
 * native client (values.nativeClientId) at its issuer with the OAuth2 device-authorization grant
 * (RFC 8628) or the authorization-code grant with PKCE on a loopback redirect (RFC 7636, RFC 8252),
 * then send the access token as `Authorization: Bearer`; refresh it at the provider; on sign-out,
 * revoke the refresh token (RFC 7009) and end the provider session.
 */

/** Tokens from the provider, with an absolute expiry. */
export interface TokenSet {
  accessToken: string
  refreshToken?: string
  idToken?: string
  /** Epoch milliseconds when the access token expires. */
  expiresAt: number
  scope?: string
}

/** What a native client needs to sign in to one QQQ server. */
export interface NativeSignInConfig {
  /** The issuer (OIDC discovery base URL) of the native client. */
  issuer: string
  clientId: string
  scope: string
  /** The API audience the access token is for (Auth0 issues a JWT for the API only when it is asked for one). */
  audience?: string
}

/** The parts of an OIDC discovery document a native client uses. */
export interface ProviderEndpoints {
  issuer: string
  tokenEndpoint: string
  deviceAuthorizationEndpoint?: string
  authorizationEndpoint?: string
  endSessionEndpoint?: string
  revocationEndpoint?: string
}

/** What to show the user while a device sign-in waits for approval. */
export interface DevicePrompt {
  verificationUri: string
  verificationUriComplete?: string
  userCode: string
  expiresIn: number
}

/**
 * Reads the server's authentication metadata and returns the native client sign-in settings.
 *
 * @param baseUrl - The server origin, e.g. https://admin.example.com.
 * @param fetchImpl - Optional fetch.
 * @returns The native client config, or throws when the server has none.
 */
export async function getNativeSignInConfig(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<NativeSignInConfig> {
  const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/qqq/v1/metaData/authentication`)
  if (!response.ok) throw new Error(`GET /qqq/v1/metaData/authentication answered ${response.status}`)
  const body = await response.json() as { type?: string; values?: Record<string, unknown> }
  const values = body.values ?? {}
  if (body.type === 'AUTH_0') return auth0SignInConfig(values)
  if (body.type !== 'OAUTH2') throw new Error(`The server uses ${body.type ?? 'unknown'} authentication; this client supports OAUTH2 and AUTH_0.`)
  const clientId = typeof values.nativeClientId === 'string' ? values.nativeClientId : undefined
  if (!clientId) throw new Error('The server publishes no native client (values.nativeClientId); it cannot be used from a CLI yet.')
  const issuer = typeof values.nativeClientBaseUrl === 'string' && values.nativeClientBaseUrl
    ? values.nativeClientBaseUrl
    : typeof values.baseUrl === 'string' && values.baseUrl ? values.baseUrl : undefined
  if (!issuer) throw new Error('The OAUTH2 server publishes no issuer URL (values.nativeClientBaseUrl or values.baseUrl).')
  const scopes = new Set(String(values.scopes ?? 'openid profile email').split(/\s+/).filter(Boolean))
  scopes.add('offline_access')
  return { issuer, clientId, scope: [...scopes].join(' ') }
}

/**
 * The native sign-in of an AUTH_0 server (`values`: `baseUrl`, `clientId`, `audience`, and the
 * optional `nativeClientId` of an Auth0 Native application with the device code grant): the tenant
 * is the issuer, the audience is sent so the access token is a JWT the server can verify.
 */
export function auth0SignInConfig(values: Record<string, unknown>): NativeSignInConfig {
  const clientId = typeof values.nativeClientId === 'string' && values.nativeClientId ? values.nativeClientId : typeof values.clientId === 'string' ? values.clientId : undefined
  if (!clientId) throw new Error('The AUTH_0 server publishes no client id (values.clientId or values.nativeClientId).')
  if (typeof values.baseUrl !== 'string' || !values.baseUrl) throw new Error('The AUTH_0 server publishes no tenant (values.baseUrl).')
  const scopes = new Set(String(values.scopes ?? 'openid profile email').split(/\s+/).filter(Boolean))
  scopes.add('offline_access')
  return { issuer: values.baseUrl, clientId, scope: [...scopes].join(' '), ...(typeof values.audience === 'string' && values.audience ? { audience: values.audience } : {}) }
}

/**
 * Reads the provider's OIDC discovery document.
 *
 * @param issuer - The issuer URL.
 * @param fetchImpl - Optional fetch.
 */
export async function discoverProvider(issuer: string, fetchImpl: typeof fetch = fetch): Promise<ProviderEndpoints> {
  const base = issuer.endsWith('/') ? issuer : `${issuer}/`
  const response = await fetchImpl(new URL('.well-known/openid-configuration', base))
  if (!response.ok) throw new Error(`OIDC discovery at ${base} answered ${response.status}`)
  const doc = await response.json() as Record<string, string | undefined>
  if (!doc.token_endpoint) throw new Error('The provider discovery document has no token_endpoint')
  return {
    issuer: doc.issuer ?? issuer,
    tokenEndpoint: doc.token_endpoint,
    deviceAuthorizationEndpoint: doc.device_authorization_endpoint,
    authorizationEndpoint: doc.authorization_endpoint,
    endSessionEndpoint: doc.end_session_endpoint,
    revocationEndpoint: doc.revocation_endpoint,
  }
}

/**
 * Signs in with the device-authorization grant (RFC 8628): asks the provider for a code, shows it
 * through `onPrompt`, then polls the token endpoint until the user approves (or denies, or the code
 * expires).
 *
 * @param config - Native client settings (see {@link getNativeSignInConfig}).
 * @param onPrompt - Shows the verification URI and code to the user.
 * @param options - Optional fetch, abort signal and sleep (for tests).
 */
export async function deviceSignIn(
  config: NativeSignInConfig,
  onPrompt: (prompt: DevicePrompt) => void | Promise<void>,
  options: { fetch?: typeof fetch; signal?: AbortSignal; sleep?: (ms: number) => Promise<void> } = {},
): Promise<TokenSet> {
  const fetchImpl = options.fetch ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    if (options.signal?.aborted) { resolve(); return }
    const done = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    options.signal?.addEventListener('abort', done, { once: true })
  }))
  const endpoints = await discoverProvider(config.issuer, fetchImpl)
  if (!endpoints.deviceAuthorizationEndpoint) throw new Error('The provider does not offer the device-authorization grant')

  const start = await postForm(fetchImpl, endpoints.deviceAuthorizationEndpoint, { client_id: config.clientId, scope: config.scope, ...(config.audience ? { audience: config.audience } : {}) }, options.signal)
  if (!start.ok) throw new Error(`Device authorization failed: ${start.body.error_description ?? start.body.error ?? start.status}`)
  if (typeof start.body.device_code !== 'string' || !start.body.device_code) throw new Error('Device authorization response has no device_code')
  if (typeof start.body.verification_uri !== 'string' || !start.body.verification_uri) throw new Error('Device authorization response has no verification_uri')
  if (typeof start.body.user_code !== 'string' || !start.body.user_code) throw new Error('Device authorization response has no user_code')
  const deviceCode = start.body.device_code
  let interval = Number(start.body.interval ?? 5)
  const expiresIn = Number(start.body.expires_in ?? 600)
  const deadline = Date.now() + expiresIn * 1000

  await onPrompt({
    verificationUri: start.body.verification_uri,
    verificationUriComplete: start.body.verification_uri_complete ? String(start.body.verification_uri_complete) : undefined,
    userCode: start.body.user_code,
    expiresIn,
  })

  while (Date.now() < deadline) {
    await sleep(interval * 1000)
    if (options.signal?.aborted) throw new Error('Sign-in cancelled')
    const poll = await postForm(fetchImpl, endpoints.tokenEndpoint, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: config.clientId,
      device_code: deviceCode,
    }, options.signal)
    if (poll.ok) return toTokenSet(poll.body)
    const error = String(poll.body.error ?? '')
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      interval += 5
      continue
    }
    throw new Error(error === 'access_denied' ? 'Sign-in was denied' : error === 'expired_token' ? 'The code expired; sign in again' : `Sign-in failed: ${poll.body.error_description ?? error ?? poll.status}`)
  }
  throw new Error('The code expired; sign in again')
}

/** A PKCE pair (RFC 7636, S256). */
export interface Pkce {
  verifier: string
  challenge: string
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Creates a random code verifier (43 characters) and its S256 challenge. */
export async function createPkce(): Promise<Pkce> {
  const verifier = base64url(globalThis.crypto.getRandomValues(new Uint8Array(32)))
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return { verifier, challenge: base64url(digest) }
}

/** A random `state` value for an authorization request. */
export function createState(): string {
  return base64url(globalThis.crypto.getRandomValues(new Uint8Array(16)))
}

/**
 * The authorization URL to open in the browser (code + PKCE). No `nonce` is sent: some providers
 * copy it into the access token, which the server then refuses (UI-API-CLIENTS.md section 7).
 */
export function authorizationUrl(endpoints: ProviderEndpoints, config: NativeSignInConfig, request: { redirectUri: string; state: string; challenge: string }): string {
  if (!endpoints.authorizationEndpoint) throw new Error('The provider has no authorization_endpoint')
  const url = new URL(endpoints.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', request.redirectUri)
  url.searchParams.set('scope', config.scope)
  if (config.audience) url.searchParams.set('audience', config.audience)
  url.searchParams.set('state', request.state)
  url.searchParams.set('code_challenge', request.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/** What the loopback redirect brought back, checked: the code, or why sign-in failed. */
export function readAuthorizationCallback(callback: URL, expectedState: string): { code: string } {
  const params = callback.searchParams
  const error = params.get('error')
  if (error) throw new Error(error === 'access_denied' ? `Sign-in was denied${params.get('error_description') ? `: ${params.get('error_description')}` : ''}` : `Sign-in failed at the provider: ${params.get('error_description') ?? error}`)
  if (params.get('state') !== expectedState) throw new Error('Sign-in failed: the state in the provider redirect does not match this request (possible forgery); nothing was saved')
  const code = params.get('code')
  if (!code) throw new Error('Sign-in failed: the provider redirect carries no code')
  return { code }
}

/** Exchanges an authorization code at the token endpoint with the PKCE verifier (public client). */
export async function exchangeAuthorizationCode(config: NativeSignInConfig, request: { code: string; verifier: string; redirectUri: string }, fetchImpl: typeof fetch = fetch, endpoints?: ProviderEndpoints): Promise<TokenSet> {
  const ep = endpoints ?? await discoverProvider(config.issuer, fetchImpl)
  const result = await postForm(fetchImpl, ep.tokenEndpoint, {
    grant_type: 'authorization_code',
    client_id: config.clientId,
    code: request.code,
    code_verifier: request.verifier,
    redirect_uri: request.redirectUri,
  })
  if (!result.ok) throw new Error(`Exchanging the code failed: ${result.body.error_description ?? result.body.error ?? result.status}`)
  return toTokenSet(result.body)
}

/** Revokes a token at the provider (RFC 7009); false when the provider has no revocation endpoint. */
export async function revokeToken(config: NativeSignInConfig, token: string, tokenTypeHint: 'refresh_token' | 'access_token' = 'refresh_token', fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const ep = await discoverProvider(config.issuer, fetchImpl)
  if (!ep.revocationEndpoint) return false
  const result = await postForm(fetchImpl, ep.revocationEndpoint, { token, token_type_hint: tokenTypeHint, client_id: config.clientId })
  if (!result.ok) throw new Error(`Revoking the token failed: ${result.body.error_description ?? result.body.error ?? result.status}`)
  return true
}

/**
 * The provider's end-session URL (OIDC RP-initiated logout) with `client_id`, or undefined when it
 * has none. Native clients leave out `idToken`: an `id_token_hint` in a URL that is printed, logged
 * or handed to a browser opener exposes the ID token, and providers accept `client_id` (with an
 * optional `post_logout_redirect_uri`) instead. Pass it only where the URL is never shown, and
 * always show a URL through `redactUrl`.
 */
export async function endSessionUrl(config: NativeSignInConfig, options: { idToken?: string; postLogoutRedirectUri?: string } = {}, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const ep = await discoverProvider(config.issuer, fetchImpl)
  if (!ep.endSessionEndpoint) return undefined
  const url = new URL(ep.endSessionEndpoint)
  url.searchParams.set('client_id', config.clientId)
  if (options.idToken) url.searchParams.set('id_token_hint', options.idToken)
  if (options.postLogoutRedirectUri) url.searchParams.set('post_logout_redirect_uri', options.postLogoutRedirectUri)
  return url.toString()
}

/**
 * Refreshes the access token at the provider (refresh_token grant, public client).
 *
 * @param config - Native client settings.
 * @param refreshToken - The current refresh token.
 * @param fetchImpl - Optional fetch.
 * @returns The new tokens (keep the new refresh token: providers may rotate it).
 */
export async function refreshTokens(config: NativeSignInConfig, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<TokenSet> {
  const endpoints = await discoverProvider(config.issuer, fetchImpl)
  const result = await postForm(fetchImpl, endpoints.tokenEndpoint, {
    grant_type: 'refresh_token',
    client_id: config.clientId,
    refresh_token: refreshToken,
  })
  if (!result.ok) throw new Error(`Refreshing the token failed: ${result.body.error_description ?? result.body.error ?? result.status}`)
  const tokens = toTokenSet(result.body)
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken }
}

/** Keeps the ID token of a sign-in across refreshes that do not return one (for id_token_hint at sign-out). */
export function keepIdToken(next: TokenSet, previous: TokenSet): TokenSet {
  return next.idToken ? next : { ...next, idToken: previous.idToken }
}

/** True when the access token expires within `skewSeconds`. */
export function isExpiring(tokens: TokenSet, skewSeconds = 60): boolean {
  return Date.now() + skewSeconds * 1000 >= tokens.expiresAt
}

/** The (unverified) claims of a JWT, for display only - the server is what verifies tokens. */
export function decodeJwtClaims(jwt: string): Record<string, unknown> {
  const payload = jwt.split('.')[1]
  if (!payload) return {}
  return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
}

async function postForm(fetchImpl: typeof fetch, url: string, form: Record<string, string>, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal,
  })
  let body: Record<string, unknown> = {}
  try {
    body = await response.json() as Record<string, unknown>
  } catch {
    body = {}
  }
  return { ok: response.ok, status: response.status, body }
}

function toTokenSet(body: Record<string, unknown>): TokenSet {
  if (typeof body.access_token !== 'string') throw new Error('The token response has no access_token')
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
    idToken: typeof body.id_token === 'string' ? body.id_token : undefined,
    expiresAt: Date.now() + Number(body.expires_in ?? 300) * 1000,
    scope: typeof body.scope === 'string' ? body.scope : undefined,
  }
}

/** The authentication metadata a server publishes before sign-in (GET /qqq/v1/metaData/authentication). */
export interface AuthenticationMetaData {
  /** OAUTH2, AUTH_0, TABLE_BASED, MOCK, FULLY_ANONYMOUS, or a type this client does not know. */
  type: string
  name?: string
  branding?: { appName?: string; companyName?: string }
  values?: Record<string, unknown>
  [key: string]: unknown
}

/**
 * Reads the server's authentication metadata.
 *
 * @param baseUrl - Server origin.
 */
export async function getAuthenticationMetaData(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<AuthenticationMetaData> {
  const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/qqq/v1/metaData/authentication`, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`GET /qqq/v1/metaData/authentication failed: HTTP ${response.status}`)
  return await response.json() as AuthenticationMetaData
}

/** What `manageSession` accepts: nothing (MOCK, FULLY_ANONYMOUS), a provider access token, or a PKCE code. */
export interface ManageSessionRequest {
  accessToken?: string
  code?: string
  codeVerifier?: string
  redirectUri?: string
  sessionUUID?: string
}

/** A session created by `manageSession`. */
export interface ServerSession {
  /** The session UUID, from the response body or the `sessionUUID` cookie the server set. */
  sessionUUID: string
  /** Application-defined values, including `user` (name, email or username, displayName, avatarUrl). */
  values: Record<string, unknown>
}

/**
 * Creates (or resumes) a server session with POST /qqq/v1/manageSession. The UUID is taken from the
 * body when the server returns it, else from the `Set-Cookie` header (HttpOnly cookies are not in the body).
 *
 * @param baseUrl - Server origin.
 * @param request - Credentials; `{}` for MOCK and FULLY_ANONYMOUS servers.
 * @param clientChannel - X-QQQ-Client value.
 */
export async function createSession(baseUrl: string, request: ManageSessionRequest = {}, clientChannel?: string, fetchImpl: typeof fetch = fetch): Promise<ServerSession> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (clientChannel) headers['X-QQQ-Client'] = clientChannel
  const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/qqq/v1/manageSession`, { method: 'POST', headers, body: JSON.stringify(request) })
  const text = await response.text()
  let body: { uuid?: string; values?: Record<string, unknown>; message?: string } = {}
  try {
    body = text ? JSON.parse(text) as typeof body : {}
  } catch {
    // not JSON
  }
  if (!response.ok) throw new Error(`manageSession failed: HTTP ${response.status}${body.message ? ` ${body.message}` : ''}`)
  const cookies: string[] = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ?? '').split(/,(?=\s*[^=;\s]+=)/)
  const fromCookie = cookies.map((c) => /(?:^|;\s*)sessionUUID=([^;]+)/.exec(c.trim())?.[1]).find(Boolean)
  const sessionUUID = body.uuid ?? fromCookie
  if (!sessionUUID) throw new Error('manageSession returned neither a uuid nor a sessionUUID cookie')
  return { sessionUUID, values: body.values ?? {} }
}

/*
 * Server-Mediated Terminal Login: the server runs the provider sign-in in the user's browser and
 * hands a terminal client a server session. The client needs no provider settings (no
 * nativeClientId): it starts a login with a PKCE challenge, shows the verification URL and code,
 * and polls with the verifier until the user approves in the browser. Advertised by the
 * `terminalLogin` feature in GET /qqq/v1/version.
 */

/** What to show the user while a terminal login waits for approval in the browser. */
export interface TerminalLoginPrompt {
  /** The address to open, on the server origin the client connected to. */
  verificationUrl: string
  /** The code to confirm in the browser (XXXX-XXXX). */
  userCode: string
  /** Seconds until the login expires. */
  expiresIn: number
}

/** The server session a terminal login produced. */
export interface TerminalLoginResult {
  /** The server's authentication type (OAUTH2, AUTH_0, ...). */
  authType: string
  sessionUUID: string
  user?: Record<string, unknown>
}

/** Options for {@link terminalSignIn}. */
export interface TerminalSignInOptions {
  fetch?: typeof fetch
  /** Aborting cancels the wait (Esc, Ctrl+C). */
  signal?: AbortSignal
  /** For tests: waits between polls. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Which client asks: qqq-cli or qqq-tui (shown on the approval page). */
  clientName?: string
  /** The machine the client runs on (shown on the approval page); defaults to the host name. */
  clientHost?: string
  /** The X-QQQ-Client header value; defaults to the client name. */
  clientChannel?: string
}

/**
 * True when the server offers Server-Mediated Terminal Login (`terminalLogin` in the features of
 * GET /qqq/v1/version). An unreachable or older server answers false.
 */
export async function serverSupportsTerminalLogin(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(new URL('/qqq/v1/version', baseUrl), { headers: { Accept: 'application/json' } })
    if (!response.ok) return false
    const body = await response.json() as { features?: unknown }
    return Array.isArray(body.features) && body.features.includes('terminalLogin')
  } catch {
    return false
  }
}

function cancelled(): Error {
  return new Error('Sign-in cancelled')
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(cancelled())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function postJson(fetchImpl: typeof fetch, url: URL, body: unknown, channel: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-QQQ-Client': channel },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw cancelled()
    throw error
  }
  let parsed: Record<string, unknown> = {}
  try {
    parsed = await response.json() as Record<string, unknown>
  } catch {
    parsed = {}
  }
  return { ok: response.ok, status: response.status, body: parsed }
}

function httpFailure(what: string, result: { status: number; body: Record<string, unknown> }): Error {
  const message = result.body.message ?? result.body.error
  return new Error(`${what} failed: HTTP ${result.status}${message ? ` ${String(message)}` : ''}`)
}

/**
 * Signs in with Server-Mediated Terminal Login: POST /qqq/v1/terminalLogin with a PKCE (S256)
 * challenge, show the verification URL and code through `onPrompt`, then POST
 * /qqq/v1/terminalLogin/poll with the verifier until the user approves (or denies, or the login
 * expires, or `signal` aborts).
 *
 * @param baseUrl - The server origin the user connected to; the verification path is resolved against it.
 * @param onPrompt - Shows the verification URL and code to the user (and may open the browser).
 * @param options - Fetch, abort signal, client name, host and channel, sleep (tests).
 * @returns The server session.
 */
export async function terminalSignIn(
  baseUrl: string,
  onPrompt: (prompt: TerminalLoginPrompt) => void | Promise<void>,
  options: TerminalSignInOptions = {},
): Promise<TerminalLoginResult> {
  const fetchImpl = options.fetch ?? fetch
  const sleep = options.sleep ?? abortableSleep
  const clientName = options.clientName ?? 'qqq-cli'
  const channel = options.clientChannel ?? clientName
  let clientHost = options.clientHost
  if (clientHost === undefined) {
    try {
      clientHost = (await import('node:os')).hostname()
    } catch {
      clientHost = ''
    }
  }
  if (options.signal?.aborted) throw cancelled()
  const pkce = await createPkce()

  const start = await postJson(fetchImpl, new URL('/qqq/v1/terminalLogin', baseUrl), { codeChallenge: pkce.challenge, codeChallengeMethod: 'S256', clientName, clientHost }, channel, options.signal)
  if (!start.ok) throw httpFailure('Starting the terminal sign-in', start)
  const pollToken = typeof start.body.pollToken === 'string' ? start.body.pollToken : undefined
  if (!pollToken) throw new Error('The server started no terminal sign-in (no pollToken)')
  const path = typeof start.body.verificationPath === 'string' && start.body.verificationPath ? start.body.verificationPath : undefined
  const verificationUrl = path ? new URL(path, baseUrl).toString() : typeof start.body.verificationUrl === 'string' ? start.body.verificationUrl : undefined
  if (!verificationUrl) throw new Error('The server gave no verification URL for the terminal sign-in')
  const expiresIn = Number(start.body.expiresIn ?? 600)
  let interval = Math.max(1, Number(start.body.interval ?? 5))
  const deadline = Date.now() + expiresIn * 1000

  await onPrompt({ verificationUrl, userCode: String(start.body.userCode ?? ''), expiresIn })

  while (Date.now() < deadline) {
    await sleep(interval * 1000, options.signal)
    if (options.signal?.aborted) throw cancelled()
    const poll = await postJson(fetchImpl, new URL('/qqq/v1/terminalLogin/poll', baseUrl), { pollToken, codeVerifier: pkce.verifier }, channel, options.signal)
    if (!poll.ok) throw httpFailure('Terminal sign-in', poll)
    const status = String(poll.body.status ?? '').toUpperCase()
    if (status === 'PENDING') {
      if (Number(poll.body.interval) > 0) interval = Number(poll.body.interval)
      continue
    }
    if (status === 'APPROVED') {
      const sessionUUID = typeof poll.body.sessionUUID === 'string' ? poll.body.sessionUUID : undefined
      if (!sessionUUID) throw new Error('The terminal sign-in was approved but the server returned no sessionUUID')
      const user = poll.body.user && typeof poll.body.user === 'object' ? poll.body.user as Record<string, unknown> : undefined
      return { authType: String(poll.body.authType ?? ''), sessionUUID, user }
    }
    if (status === 'DENIED') throw new Error('Sign-in was denied in the browser')
    if (status === 'EXPIRED') throw new Error('The sign-in code expired; sign in again')
    throw new Error(`Terminal sign-in failed: unexpected status "${String(poll.body.status)}"`)
  }
  throw new Error('The sign-in code expired; sign in again')
}
