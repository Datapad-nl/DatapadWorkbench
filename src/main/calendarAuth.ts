import { createHash, randomBytes } from 'crypto'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import type { CalendarProvider } from '../shared/notetaker'
import { readNotetaker, seal, unseal, updateNotetaker, type NotetakerFile } from './notetakerStore'

/**
 * Signs in to a calendar with OAuth 2.0: the authorization code flow with PKCE, redirected back to a one-shot
 * server on this computer. Refresh tokens are kept sealed in the notetaker's file; access tokens only in memory.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export type OAuthConfig = {
  provider: CalendarProvider
  clientId: string
  /** Google only: its desktop clients still send their secret. */
  clientSecret?: string
  authorizeUrl: string
  tokenUrl: string
  scopes: string
  /** Entra matches `localhost` on any port; Google wants the loopback address. */
  redirectHost: 'localhost' | '127.0.0.1'
  extraParams?: Record<string, string>
}

export type Tokens = { accessToken: string; expiresAt: number; refreshToken?: string; idToken?: string }

/** What the token endpoint answered when it refused, such as `invalid_grant`. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export type AuthDeps = { fetch: Fetch; openExternal: (url: string) => Promise<void>; now: () => number }

const SIGN_IN_MS = 5 * 60_000
/** An access token this close to its end is refreshed first. */
const EXPIRY_MARGIN_MS = 60_000

export function oauthConfig(
  provider: CalendarProvider,
  client: { clientId: string; tenantId?: string; clientSecret?: string }
): OAuthConfig {
  if (provider === 'microsoft') {
    const base = `https://login.microsoftonline.com/${encodeURIComponent(client.tenantId ?? '')}/oauth2/v2.0`
    return {
      provider,
      clientId: client.clientId,
      authorizeUrl: `${base}/authorize`,
      tokenUrl: `${base}/token`,
      scopes: 'offline_access User.Read Calendars.Read',
      redirectHost: 'localhost'
    }
  }
  return {
    provider,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: 'openid email https://www.googleapis.com/auth/calendar.events.readonly',
    redirectHost: '127.0.0.1',
    extraParams: { access_type: 'offline', prompt: 'consent' }
  }
}

/** The saved app details for a provider, the secret unsealed. Null when they are not saved. */
export function savedConfig(file: NotetakerFile, provider: CalendarProvider): OAuthConfig | null {
  if (provider === 'microsoft') return file.microsoft ? oauthConfig(provider, file.microsoft) : null
  if (!file.google) return null
  const clientSecret = unseal(file.google.clientSecret)
  return clientSecret ? oauthConfig(provider, { clientId: file.google.clientId, clientSecret }) : null
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url')
}

export function codeChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest())
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32))
  return { verifier, challenge: codeChallenge(verifier) }
}

export function authorizeUrl(config: OAuthConfig, redirectUri: string, challenge: string, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: config.scopes,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...config.extraParams
  })
  return `${config.authorizeUrl}?${params}`
}

/** Posts to the token endpoint. Rejects with an `OAuthError` when it refuses. */
export async function requestToken(
  config: OAuthConfig,
  params: Record<string, string>,
  fetch: Fetch,
  now: number
): Promise<Tokens> {
  const body = new URLSearchParams({ client_id: config.clientId, ...params })
  if (config.clientSecret) body.set('client_secret', config.clientSecret)
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString()
  })
  const json = (await response.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    refresh_token?: string
    id_token?: string
    error?: string
    error_description?: string
  }
  if (!response.ok || !json.access_token) {
    const code = json.error ?? `http_${response.status}`
    // Entra adds trace ids and timestamps on further lines.
    throw new OAuthError(code, (json.error_description ?? code).split(/\r?\n/)[0])
  }
  return {
    accessToken: json.access_token,
    expiresAt: now + (json.expires_in ?? 3600) * 1000,
    refreshToken: json.refresh_token,
    idToken: json.id_token
  }
}

export function exchangeCode(
  config: OAuthConfig,
  code: string,
  verifier: string,
  redirectUri: string,
  fetch: Fetch,
  now: number
): Promise<Tokens> {
  return requestToken(
    config,
    { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
    fetch,
    now
  )
}

export function refreshTokens(config: OAuthConfig, refreshToken: string, fetch: Fetch, now: number): Promise<Tokens> {
  return requestToken(
    config,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      // Entra asks which scopes; Google keeps the ones granted.
      ...(config.provider === 'microsoft' ? { scope: config.scopes } : {})
    },
    fetch,
    now
  )
}

let attempt: { cancel: () => void } | null = null

/** Stops a sign-in that is still waiting for the browser. */
export function cancelAuthorize(): void {
  attempt?.cancel()
}

function page(text: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Datapad Workbench</title><body style="font:15px system-ui;margin:3em">${text}</body>`
}

/**
 * Opens the provider's sign-in in the browser and waits for it to come back to this computer, then trades the code
 * for tokens. A new sign-in ends the one before; one left waiting ends after 5 minutes.
 */
export function authorize(config: OAuthConfig, deps: AuthDeps): Promise<Tokens> {
  attempt?.cancel()
  return new Promise<Tokens>((resolve, reject) => {
    const { verifier, challenge } = pkce()
    const state = base64url(randomBytes(16))
    const server = createServer()
    let redirectUri = ''
    let done = false
    const mine = { cancel: () => finish(new Error('Sign-in was cancelled.')) }
    attempt = mine
    const timer = setTimeout(() => finish(new Error('Sign-in took too long. Try again.')), SIGN_IN_MS)
    timer.unref?.()

    function finish(error: Error | null, code?: string): void {
      if (done) return
      done = true
      clearTimeout(timer)
      if (attempt === mine) attempt = null
      server.close()
      server.closeAllConnections()
      if (error) reject(error)
      else exchangeCode(config, code!, verifier, redirectUri, deps.fetch, deps.now()).then(resolve, reject)
    }

    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      // The browser also asks for /favicon.ico.
      if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
        response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found')
        return
      }
      const error = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      response
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
        .end(page(error || !code ? 'Sign-in did not finish. Go back to Datapad Workbench and try again.' : 'Signed in. You can close this tab.'), () =>
          finish(
            error || !code ? new Error(url.searchParams.get('error_description') ?? error ?? 'Sign-in did not finish.') : null,
            code ?? undefined
          )
        )
    })
    server.on('error', (error) => finish(error))
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://${config.redirectHost}:${(server.address() as AddressInfo).port}`
      deps.openExternal(authorizeUrl(config, redirectUri, challenge, state)).catch((error: unknown) =>
        finish(error instanceof Error ? error : new Error(String(error)))
      )
    })
  })
}

const cached = new Map<CalendarProvider, { accessToken: string; expiresAt: number }>()

export function rememberAccessToken(provider: CalendarProvider, tokens: Tokens): void {
  cached.set(provider, { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt })
}

export function forgetAccessToken(provider: CalendarProvider): void {
  cached.delete(provider)
}

/**
 * A valid access token for the provider, refreshed with the saved refresh token when it ran out. When the
 * provider refuses the refresh token (`invalid_grant`) it is dropped and the `OAuthError` is passed on.
 */
export async function accessToken(provider: CalendarProvider, deps: Pick<AuthDeps, 'fetch' | 'now'>): Promise<string> {
  const now = deps.now()
  const known = cached.get(provider)
  if (known && known.expiresAt - EXPIRY_MARGIN_MS > now) return known.accessToken
  const file = await readNotetaker()
  const config = savedConfig(file, provider)
  const refreshToken = unseal(file[provider]?.refreshToken)
  if (!config || !refreshToken) throw new OAuthError('invalid_grant', 'Not connected.')
  let tokens: Tokens
  try {
    tokens = await refreshTokens(config, refreshToken, deps.fetch, now)
  } catch (error) {
    if (error instanceof OAuthError && error.code === 'invalid_grant') {
      cached.delete(provider)
      await updateNotetaker((next) => {
        const account = next[provider]
        if (account) account.refreshToken = null
      }, now)
    }
    throw error
  }
  rememberAccessToken(provider, tokens)
  if (tokens.refreshToken && tokens.refreshToken !== refreshToken) {
    const sealed = seal(tokens.refreshToken)
    await updateNotetaker((next) => {
      const account = next[provider]
      if (account) account.refreshToken = sealed
    }, now)
  }
  return tokens.accessToken
}
