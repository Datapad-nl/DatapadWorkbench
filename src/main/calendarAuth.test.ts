import { mkdtemp, readFile, rm } from 'fs/promises'
import { get } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stub = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => stub.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`sealed:${Buffer.from(value).toString('hex')}`),
    decryptString: (sealed: Buffer) => {
      const text = sealed.toString()
      if (!text.startsWith('sealed:')) throw new Error('Not ours')
      return Buffer.from(text.slice('sealed:'.length), 'hex').toString()
    }
  }
}))

type Auth = typeof import('./calendarAuth')
type Store = typeof import('./notetakerStore')
let auth: Auth
let store: Store

const NOW = Date.parse('2026-12-15T08:00:00.000Z')

/** A fake token endpoint: answers each POST with the next reply, and keeps the form it was sent. */
function tokenEndpoint(...replies: Array<{ status?: number; body: Record<string, unknown> }>) {
  const sent: Array<{ url: string; form: URLSearchParams }> = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    sent.push({ url, form: new URLSearchParams(String(init?.body)) })
    const reply = replies.shift() ?? { status: 500, body: {} }
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 })
  })
  return { fetch, sent }
}

beforeEach(async () => {
  stub.dir = await mkdtemp(join(tmpdir(), 'calendar-auth-'))
  vi.resetModules()
  auth = await import('./calendarAuth')
  store = await import('./notetakerStore')
})

afterEach(async () => {
  auth.cancelAuthorize()
  await rm(stub.dir, { recursive: true, force: true })
})

describe('PKCE and the authorize URL', () => {
  it('makes the S256 challenge of RFC 7636', () => {
    expect(auth.codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
    const { verifier, challenge } = auth.pkce()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(challenge).toBe(auth.codeChallenge(verifier))
  })

  it('asks Microsoft for the calendar and a refresh token, in the tenant', () => {
    const config = auth.oauthConfig('microsoft', { clientId: 'ms-app', tenantId: 'contoso-tenant' })
    const url = new URL(auth.authorizeUrl(config, 'http://localhost:5123', 'chal', 'st'))
    expect(`${url.origin}${url.pathname}`).toBe('https://login.microsoftonline.com/contoso-tenant/oauth2/v2.0/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'ms-app',
      response_type: 'code',
      redirect_uri: 'http://localhost:5123',
      scope: 'offline_access User.Read Calendars.Read',
      state: 'st',
      code_challenge: 'chal',
      code_challenge_method: 'S256'
    })
    expect(config.clientSecret).toBeUndefined()
    expect(config.tokenUrl).toBe('https://login.microsoftonline.com/contoso-tenant/oauth2/v2.0/token')
  })

  it('asks Google for offline access and consent', () => {
    const config = auth.oauthConfig('google', { clientId: 'g-app', clientSecret: 'g-secret' })
    const url = new URL(auth.authorizeUrl(config, 'http://127.0.0.1:5123', 'chal', 'st'))
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/calendar.events.readonly')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('client_secret')).toBeNull()
  })
})

describe('the token endpoint', () => {
  it('trades the code with the verifier; Google also gets its secret', async () => {
    const { fetch, sent } = tokenEndpoint({ body: { access_token: 'at', expires_in: 3599, refresh_token: 'rt', id_token: 'id' } })
    const config = auth.oauthConfig('google', { clientId: 'g-app', clientSecret: 'g-secret' })
    const tokens = await auth.exchangeCode(config, 'the-code', 'the-verifier', 'http://127.0.0.1:1', fetch, NOW)
    expect(tokens).toEqual({ accessToken: 'at', expiresAt: NOW + 3_599_000, refreshToken: 'rt', idToken: 'id' })
    expect(sent[0].url).toBe('https://oauth2.googleapis.com/token')
    expect(Object.fromEntries(sent[0].form)).toEqual({
      client_id: 'g-app',
      client_secret: 'g-secret',
      grant_type: 'authorization_code',
      code: 'the-code',
      code_verifier: 'the-verifier',
      redirect_uri: 'http://127.0.0.1:1'
    })
  })

  it('refreshes Microsoft without a secret and with the scopes', async () => {
    const { fetch, sent } = tokenEndpoint({ body: { access_token: 'at2', expires_in: 60, refresh_token: 'rt2' } })
    const config = auth.oauthConfig('microsoft', { clientId: 'ms-app', tenantId: 't' })
    expect(await auth.refreshTokens(config, 'rt1', fetch, NOW)).toMatchObject({ accessToken: 'at2', refreshToken: 'rt2' })
    expect(Object.fromEntries(sent[0].form)).toEqual({
      client_id: 'ms-app',
      grant_type: 'refresh_token',
      refresh_token: 'rt1',
      scope: 'offline_access User.Read Calendars.Read'
    })
  })

  it('passes a refusal on as an OAuthError with its code', async () => {
    const { fetch } = tokenEndpoint({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'AADSTS70000: The refresh token has expired.\r\nTrace ID: 1' }
    })
    const config = auth.oauthConfig('microsoft', { clientId: 'ms-app', tenantId: 't' })
    const refused = auth.refreshTokens(config, 'rt1', fetch, NOW)
    await expect(refused).rejects.toBeInstanceOf(auth.OAuthError)
    await expect(refused).rejects.toMatchObject({ code: 'invalid_grant', message: 'AADSTS70000: The refresh token has expired.' })
  })
})

function browse(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      let body = ''
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    }).on('error', reject)
  })
}

describe('authorize', () => {
  it('opens the sign-in, takes the code on the loopback redirect, and trades it', async () => {
    const { fetch, sent } = tokenEndpoint({ body: { access_token: 'at', expires_in: 3600, refresh_token: 'rt' } })
    let browsed: Promise<Array<{ status: number; body: string }>> = Promise.resolve([])
    const config = auth.oauthConfig('google', { clientId: 'g-app', clientSecret: 'g-secret' })
    const tokens = await auth.authorize(config, {
      fetch,
      now: () => NOW,
      openExternal: async (url) => {
        const params = new URL(url).searchParams
        const redirect = params.get('redirect_uri')!
        expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        // Another tab, or a stale one, does not end the sign-in.
        browsed = (async () => [
          await browse(`${redirect}/?code=evil&state=wrong`),
          await browse(`${redirect}/?code=the-code&state=${params.get('state')}`)
        ])()
      }
    })
    const pages = await browsed
    expect(tokens.refreshToken).toBe('rt')
    expect(pages.map((page) => page.status)).toEqual([404, 200])
    expect(pages[1].body).toContain('You can close this tab')
    expect(sent[0].form.get('code')).toBe('the-code')
    expect(sent[0].form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('reports a sign-in the user turned down', async () => {
    const config = auth.oauthConfig('microsoft', { clientId: 'ms-app', tenantId: 't' })
    const signIn = auth.authorize(config, {
      fetch: vi.fn(),
      now: () => NOW,
      openExternal: async (url) => {
        const params = new URL(url).searchParams
        const port = new URL(params.get('redirect_uri')!).port
        await browse(`http://127.0.0.1:${port}/?error=access_denied&error_description=The+user+declined&state=${params.get('state')}`)
      }
    })
    await expect(signIn).rejects.toThrow('The user declined')
  })

  it('ends a waiting sign-in when cancelled or replaced', async () => {
    const config = auth.oauthConfig('microsoft', { clientId: 'ms-app', tenantId: 't' })
    const deps = { fetch: vi.fn(), now: () => NOW, openExternal: async () => {} }
    const first = auth.authorize(config, deps)
    const second = auth.authorize(config, deps)
    await expect(first).rejects.toThrow('cancelled')
    auth.cancelAuthorize()
    await expect(second).rejects.toThrow('cancelled')
  })
})

describe('accessToken', () => {
  async function connectMicrosoft(refreshToken: string): Promise<void> {
    await store.updateNotetaker((file) => {
      file.microsoft = { clientId: 'ms-app', tenantId: 't', refreshToken: store.seal(refreshToken) }
    }, NOW)
  }

  it('refreshes once, keeps the access token in memory and a new refresh token sealed', async () => {
    await connectMicrosoft('rt1')
    const { fetch } = tokenEndpoint({ body: { access_token: 'at', expires_in: 3600, refresh_token: 'rt2' } })
    expect(await auth.accessToken('microsoft', { fetch, now: () => NOW })).toBe('at')
    expect(await auth.accessToken('microsoft', { fetch, now: () => NOW + 30 * 60_000 })).toBe('at')
    expect(fetch).toHaveBeenCalledTimes(1)
    const file = await readFile(join(stub.dir, 'workbench', 'notetaker.json'), 'utf8')
    expect(file).not.toContain('rt2')
    expect(store.unseal((await store.readNotetaker()).microsoft?.refreshToken)).toBe('rt2')
  })

  it('refreshes again when the access token runs out', async () => {
    await connectMicrosoft('rt1')
    const { fetch } = tokenEndpoint(
      { body: { access_token: 'at1', expires_in: 3600 } },
      { body: { access_token: 'at2', expires_in: 3600 } }
    )
    await auth.accessToken('microsoft', { fetch, now: () => NOW })
    expect(await auth.accessToken('microsoft', { fetch, now: () => NOW + 3600_000 })).toBe('at2')
    expect(store.unseal((await store.readNotetaker()).microsoft?.refreshToken)).toBe('rt1')
  })

  it('drops a refresh token the provider refuses', async () => {
    await connectMicrosoft('rt1')
    const { fetch } = tokenEndpoint({ status: 400, body: { error: 'invalid_grant', error_description: 'Expired' } })
    await expect(auth.accessToken('microsoft', { fetch, now: () => NOW })).rejects.toMatchObject({ code: 'invalid_grant' })
    expect((await store.readNotetaker()).microsoft).toMatchObject({ clientId: 'ms-app', refreshToken: null })
  })
})
