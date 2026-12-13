/*
 * Copyright 2026 QRun.IO, Inc.
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

export { createUiApiClient, unwrap } from './client.js'
export type { UiApiClient, UiApiClientOptions } from './client.js'
export { UiApiError, codeForStatus } from './errors.js'
export type { UiApiFieldError } from './errors.js'
export { getNativeSignInConfig, auth0SignInConfig, serverSupportsTerminalLogin, terminalSignIn, discoverProvider, deviceSignIn, refreshTokens, createPkce, createState, authorizationUrl, readAuthorizationCallback, exchangeAuthorizationCode, revokeToken, endSessionUrl, keepIdToken, isExpiring, decodeJwtClaims, getAuthenticationMetaData, createSession } from './auth.js'
export type { TokenSet, NativeSignInConfig, TerminalLoginPrompt, TerminalLoginResult, TerminalSignInOptions, ProviderEndpoints, DevicePrompt, Pkce, AuthenticationMetaData, ManageSessionRequest, ServerSession } from './auth.js'
export { CSRF_HEADER, CSRF_HEADER_VALUE, applyCsrfHeader, isMutatingMethod, withCsrfHeader } from './csrf.js'
export { REDACTED, SENSITIVE_URL_PARAMS, redactSecrets, redactUrl, redactedErrorText } from './redact.js'
export { LogoutResponseError, parseLogoutResponse } from './logout.js'
export type { LogoutRequest, LogoutResponse, NativeLogoutData } from './logout.js'
export { openRealtimeStream, parseEventBlock } from './realtime.js'
export type { RealtimeMessage, RealtimeStreamOptions } from './realtime.js'
export type { paths, components, operations } from './schema.js'

/** The UI API version this client was generated from (info.version of the merged document). */
export const UI_API_VERSION = '1.8.0'
