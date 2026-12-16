import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stub = vi.hoisted(() => ({ dir: '', encryption: true }))

vi.mock('electron', () => ({
  app: { getPath: () => stub.dir },
  safeStorage: {
    isEncryptionAvailable: () => stub.encryption,
    encryptString: (value: string) => Buffer.from(`sealed:${Buffer.from(value).toString('hex')}`),
    decryptString: (sealed: Buffer) => {
      const text = sealed.toString()
      if (!text.startsWith('sealed:')) throw new Error('Not ours')
      return Buffer.from(text.slice('sealed:'.length), 'hex').toString()
    }
  }
}))

let store: typeof import('./notetakerStore')
const NOW = Date.parse('2026-12-15T08:00:00.000Z')
const DAY = 24 * 60 * 60_000

beforeEach(async () => {
  stub.dir = await mkdtemp(join(tmpdir(), 'notetaker-store-'))
  stub.encryption = true
  vi.resetModules()
  store = await import('./notetakerStore')
})

afterEach(async () => {
  await rm(stub.dir, { recursive: true, force: true })
})

function meeting(id: string, end: number) {
  const iso = new Date(end).toISOString()
  return { id, provider: 'google' as const, platform: 'meet' as const, joinUrl: 'u', title: id, start: iso, end: iso, attendees: [], state: 'done' as const, skip: false }
}

describe('notetaker store', () => {
  it('seals secrets on disk and reads them back after a restart', async () => {
    await store.updateNotetaker((file) => {
      file.google = { clientId: 'g', clientSecret: store.seal('g-secret'), refreshToken: store.seal('rt') }
    }, NOW)
    const disk = await readFile(join(stub.dir, 'workbench', 'notetaker.json'), 'utf8')
    expect(disk).not.toContain('g-secret')
    vi.resetModules()
    store = await import('./notetakerStore')
    const file = await store.readNotetaker()
    expect(file).toMatchObject({ enabled: false, displayName: '', meetings: {} })
    expect(store.unseal(file.google?.clientSecret)).toBe('g-secret')
    expect(store.unseal(file.google?.refreshToken)).toBe('rt')
  })

  it('reads a secret sealed under another keychain as missing, and refuses to seal without one', () => {
    expect(store.unseal(Buffer.from('something else').toString('base64'))).toBeNull()
    expect(store.unseal(null)).toBeNull()
    stub.encryption = false
    expect(() => store.seal('x')).toThrow('keychain')
  })

  it('defaults the call words to Notetaker and keeps the ones saved across a restart', async () => {
    expect((await store.readNotetaker()).callWords).toEqual(['Notetaker'])
    await store.updateNotetaker((file) => {
      file.callWords = ['Assistent']
    }, NOW)
    vi.resetModules()
    store = await import('./notetakerStore')
    expect((await store.readNotetaker()).callWords).toEqual(['Assistent'])
  })

  it('keeps whether a picture is set across a restart', async () => {
    await store.updateNotetaker((file) => {
      file.pictureAt = NOW
    }, NOW)
    vi.resetModules()
    store = await import('./notetakerStore')
    expect((await store.readNotetaker()).pictureAt).toBe(NOW)
    await store.updateNotetaker((file) => {
      delete file.pictureAt
    }, NOW)
    vi.resetModules()
    store = await import('./notetakerStore')
    expect((await store.readNotetaker()).pictureAt).toBeUndefined()
  })

  it('drops meetings that ended more than a week ago', async () => {
    const file = await store.updateNotetaker((next) => {
      next.meetings.old = meeting('old', NOW - 8 * DAY)
      next.meetings.recent = meeting('recent', NOW - 6 * DAY)
    }, NOW)
    expect(Object.keys(file.meetings)).toEqual(['recent'])
  })
})
