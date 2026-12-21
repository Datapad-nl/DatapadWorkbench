import { mkdtemp, readFile, rm } from 'fs/promises'
import { get } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotetakerStatus } from '../shared/notetaker'
import type { GoogleEvent } from './googleCalendar'
import type { GraphEvent } from './msCalendar'
import type { MeetingDeps } from './notetakerRun'

const stub = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => stub.dir },
  net: { fetch: () => Promise.reject(new Error('No network in tests')) },
  shell: { openExternal: () => Promise.reject(new Error('No browser in tests')) },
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

const NOW = Date.parse('2026-12-15T08:00:00.000Z')
const TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d'

let notetaker: typeof import('./notetaker')
let store: typeof import('./notetakerStore')
let now = NOW
let graphEvents: GraphEvent[] = []
let googleEvents: GoogleEvent[] = []
let statuses: NotetakerStatus[] = []
let openExternal: (url: string) => Promise<void>
const requests: string[] = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/** The token endpoints, Graph and the Calendar API, as far as the notetaker uses them. */
async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  requests.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
  if (init?.method === 'POST') {
    const form = new URLSearchParams(String(init.body))
    if (form.get('refresh_token') === 'revoked') return json({ error: 'invalid_grant', error_description: 'Revoked' }, 400)
    return json({ access_token: `at-${form.get('client_id')}`, expires_in: 3600, refresh_token: 'rt-new' })
  }
  if (url.startsWith('https://graph.microsoft.com/v1.0/me/calendarView')) return json({ value: graphEvents })
  if (url === 'https://graph.microsoft.com/v1.0/me') return json({ displayName: 'Ann Smith', mail: 'ann@contoso.com' })
  if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events')) return json({ items: googleEvents })
  return json({}, 404)
}

function graphEvent(id: string, start: string, end: string, joinUrl = TEAMS): GraphEvent {
  return {
    id,
    subject: `Meeting ${id}`,
    start: { dateTime: start.replace('Z', ''), timeZone: 'UTC' },
    end: { dateTime: end.replace('Z', ''), timeZone: 'UTC' },
    onlineMeeting: { joinUrl },
    responseStatus: { response: 'accepted' }
  }
}

function googleEvent(id: string, start: string, end: string, hangoutLink: string): GoogleEvent {
  return { id, summary: `Event ${id}`, start: { dateTime: start }, end: { dateTime: end }, hangoutLink, organizer: { self: true } }
}

async function connect(...providers: Array<'microsoft' | 'google'>): Promise<void> {
  await store.updateNotetaker((file) => {
    if (providers.includes('microsoft')) file.microsoft = { clientId: 'ms', tenantId: 't', refreshToken: store.seal('rt-ms'), name: 'Ann Smith' }
    if (providers.includes('google')) {
      file.google = { clientId: 'g', clientSecret: store.seal('g-secret'), refreshToken: store.seal('rt-g'), email: 'ann@gmail.com' }
    }
  }, NOW)
}

beforeEach(async () => {
  stub.dir = await mkdtemp(join(tmpdir(), 'notetaker-'))
  now = NOW
  graphEvents = []
  googleEvents = []
  statuses = []
  requests.length = 0
  openExternal = async () => {}
  vi.resetModules()
  notetaker = await import('./notetaker')
  store = await import('./notetakerStore')
  notetaker.registerNotetaker({
    onStatus: (status) => statuses.push(status),
    fetch: fakeFetch,
    openExternal: (url) => openExternal(url),
    now: () => now
  })
})

afterEach(async () => {
  notetaker.stopNotetaker()
  await rm(stub.dir, { recursive: true, force: true })
})

describe('syncNotetakerCalendars', () => {
  it('merges both calendars and keeps state and skip across syncs', async () => {
    await connect('microsoft', 'google')
    graphEvents = [
      graphEvent('m1', '2026-12-15T09:00:00Z', '2026-12-15T09:30:00Z'),
      graphEvent('m2', '2026-12-15T13:00:00Z', '2026-12-15T14:00:00Z', 'https://teams.live.com/meet/123')
    ]
    googleEvents = [
      // The Teams meeting is on the Google calendar too.
      { ...googleEvent('g0', '2026-12-15T09:00:00Z', '2026-12-15T09:30:00Z', ''), description: `Join: ${TEAMS}` },
      googleEvent('g1', '2026-12-15T11:00:00+01:00', '2026-12-15T11:30:00+01:00', 'https://meet.google.com/abc-defg-hij')
    ]
    let status = await notetaker.syncNotetakerCalendars()
    expect(status.meetings.map((meeting) => [meeting.id, meeting.platform, meeting.state, meeting.skip])).toEqual([
      ['microsoft:m1', 'teams', 'planned', false],
      ['google:g1', 'meet', 'unsupported', false],
      ['microsoft:m2', 'teams', 'planned', false]
    ])
    expect(status.lastSync).toBe(new Date(NOW).toISOString())
    expect(status.syncError).toBeUndefined()
    expect(statuses.at(-1)).toEqual(status)

    await notetaker.setMeetingSkip('google:g1', true)
    await notetaker.setMeetingState('microsoft:m1', 'recording')
    graphEvents[1] = { ...graphEvents[1], subject: 'Renamed' }
    now = NOW + 5 * 60_000
    status = await notetaker.syncNotetakerCalendars()
    expect(status.meetings.map((meeting) => [meeting.id, meeting.title, meeting.state, meeting.skip])).toEqual([
      ['microsoft:m1', 'Meeting m1', 'recording', false],
      ['google:g1', 'Event g1', 'unsupported', true],
      ['microsoft:m2', 'Renamed', 'planned', false]
    ])
    // Tokens were refreshed once each, then kept in memory.
    expect(requests.filter((request) => request.startsWith('POST'))).toHaveLength(2)
  })

  it('joins a Teams meeting from a Google event that also has a Meet link, and not a Meet meeting', async () => {
    await connect('google')
    googleEvents = [
      { ...googleEvent('teams', '2026-12-15T08:01:00Z', '2026-12-15T09:00:00Z', 'https://meet.google.com/abc-defg-hij'), description: `Join: ${TEAMS}` },
      googleEvent('meet', '2026-12-15T08:01:00Z', '2026-12-15T09:00:00Z', 'https://meet.google.com/xyz-defg-hij')
    ]
    const status = await notetaker.syncNotetakerCalendars()
    expect(status.meetings.map((meeting) => [meeting.id, meeting.platform, meeting.joinUrl, meeting.state])).toEqual([
      ['google:teams', 'teams', TEAMS, 'planned'],
      ['google:meet', 'meet', 'https://meet.google.com/xyz-defg-hij', 'unsupported']
    ])
    await notetaker.setNotetakerEnabled(true)
    // Turning it on starts a sync in the background; join it so it cannot write into a later test's folder.
    await notetaker.syncNotetakerCalendars()
    expect((await notetaker.dueMeetings(2 * 60_000)).map((meeting) => meeting.id)).toEqual(['google:teams'])
    // Not planned again on the next sync, and gone once it left the calendar.
    expect((await notetaker.syncNotetakerCalendars()).meetings.map((meeting) => meeting.state)).toEqual(['planned', 'unsupported'])
    googleEvents = []
    expect((await notetaker.syncNotetakerCalendars()).meetings).toEqual([])
  })

  it('stores the project per meeting, gives it to the series by its join link, and keeps it after the notes started', async () => {
    await connect('microsoft')
    const other = 'https://teams.microsoft.com/l/meetup-join/other'
    graphEvents = [
      graphEvent('m1', '2026-12-15T09:00:00Z', '2026-12-15T09:30:00Z'),
      graphEvent('m2', '2026-12-15T12:00:00Z', '2026-12-15T12:30:00Z'),
      graphEvent('o1', '2026-12-15T10:00:00Z', '2026-12-15T10:30:00Z', other)
    ]
    await notetaker.syncNotetakerCalendars()
    const projects = async (): Promise<Record<string, string | undefined>> =>
      Object.fromEntries((await notetaker.getNotetakerStatus()).meetings.map((meeting) => [meeting.id, meeting.projectId]))
    await notetaker.setMeetingProject('microsoft:m1', 'p1')
    expect(await projects()).toEqual({ 'microsoft:m1': 'p1', 'microsoft:o1': undefined, 'microsoft:m2': 'p1' })
    expect((await store.readNotetaker()).seriesProjects).toEqual({ [TEAMS]: 'p1' })

    // The next occurrence of the series comes with the project.
    graphEvents.push(graphEvent('m3', '2026-12-16T07:00:00Z', '2026-12-16T07:30:00Z'))
    await notetaker.syncNotetakerCalendars()
    expect((await projects())['microsoft:m3']).toBe('p1')

    // Changed until the notes run starts; after that the meeting keeps where its notes went.
    await notetaker.setMeetingState('microsoft:m1', 'noting')
    await notetaker.setMeetingProject('microsoft:m2', 'p2')
    expect(await projects()).toMatchObject({ 'microsoft:m1': 'p1', 'microsoft:m2': 'p2', 'microsoft:m3': 'p2' })
    await expect(notetaker.setMeetingProject('microsoft:m1', null)).rejects.toThrow('written already')

    await notetaker.setMeetingProject('microsoft:m2', null)
    expect(await projects()).toMatchObject({ 'microsoft:m1': 'p1', 'microsoft:m2': undefined, 'microsoft:m3': undefined })
    expect((await store.readNotetaker()).seriesProjects).toEqual({})
  })

  it('leaves transcripts out of git until that is turned on', async () => {
    expect((await notetaker.getNotetakerStatus()).transcriptsInGit).toBe(false)
    expect((await notetaker.setNotetakerTranscriptsInGit(true)).transcriptsInGit).toBe(true)
    expect((await store.readNotetaker()).transcriptsInGit).toBe(true)
  })

  it('drops planned meetings that left the calendar, not ones under way', async () => {
    await connect('microsoft')
    graphEvents = [graphEvent('m1', '2026-12-15T09:00:00Z', '2026-12-15T10:00:00Z'), graphEvent('m2', '2026-12-15T12:00:00Z', '2026-12-15T13:00:00Z')]
    await notetaker.syncNotetakerCalendars()
    await notetaker.setMeetingState('microsoft:m1', 'recording')
    graphEvents = []
    const status = await notetaker.syncNotetakerCalendars()
    expect(status.meetings.map((meeting) => meeting.id)).toEqual(['microsoft:m1'])
  })

  it('plans a done meeting again when it is moved to after the occurrence, with its project, and not otherwise', async () => {
    await connect('microsoft')
    graphEvents = [graphEvent('m1', '2026-12-15T08:00:00Z', '2026-12-15T08:30:00Z')]
    await notetaker.syncNotetakerCalendars()
    await notetaker.setMeetingProject('microsoft:m1', 'p1')
    await notetaker.setMeetingState('microsoft:m1', 'failed', 'Boom')
    await notetaker.setMeetingState('microsoft:m1', 'done')
    await notetaker.setNotetakerEnabled(true)
    await notetaker.syncNotetakerCalendars()
    const state = async (): Promise<NotetakerStatus['meetings'][number]> => (await notetaker.getNotetakerStatus()).meetings[0]

    // The same times: still done.
    expect(await state()).toMatchObject({ state: 'done' })
    // Moved, but not to after the end: as before.
    graphEvents = [graphEvent('m1', '2026-12-15T08:10:00Z', '2026-12-15T09:00:00Z')]
    await notetaker.syncNotetakerCalendars()
    expect(await state()).toMatchObject({ state: 'done', start: '2026-12-15T08:10:00.000Z' })

    now = Date.parse('2026-12-15T09:30:00Z')
    graphEvents = [graphEvent('m1', '2026-12-15T11:00:00Z', '2026-12-15T11:30:00Z')]
    await notetaker.syncNotetakerCalendars()
    expect(await state()).toMatchObject({ state: 'planned', projectId: 'p1', skip: false, error: undefined })
    expect(await notetaker.dueMeetings(2 * 60_000)).toEqual([])
    now = Date.parse('2026-12-15T10:59:00Z')
    expect((await notetaker.dueMeetings(2 * 60_000)).map((meeting) => [meeting.id, meeting.projectId])).toEqual([['microsoft:m1', 'p1']])
  })

  it('does not reset a meeting that is under way when its time changes', async () => {
    await connect('microsoft')
    graphEvents = [graphEvent('m1', '2026-12-15T08:00:00Z', '2026-12-15T08:30:00Z')]
    await notetaker.syncNotetakerCalendars()
    await notetaker.setMeetingState('microsoft:m1', 'recording')
    graphEvents = [graphEvent('m1', '2026-12-15T11:00:00Z', '2026-12-15T11:30:00Z')]
    await notetaker.syncNotetakerCalendars()
    expect((await notetaker.getNotetakerStatus()).meetings[0]).toMatchObject({ state: 'recording', start: '2026-12-15T11:00:00.000Z' })
  })

  it('keeps the meetings of a calendar that could not be read, and says why', async () => {
    await connect('microsoft', 'google')
    googleEvents = [googleEvent('g1', '2026-12-15T10:00:00Z', '2026-12-15T11:00:00Z', 'https://meet.google.com/abc-defg-hij')]
    await notetaker.syncNotetakerCalendars()
    await store.updateNotetaker((file) => {
      file.google!.refreshToken = store.seal('revoked')
    }, NOW)
    vi.resetModules()
    notetaker = await import('./notetaker')
    store = await import('./notetakerStore')
    notetaker.registerNotetaker({ onStatus: () => {}, fetch: fakeFetch, now: () => now })
    const status = await notetaker.syncNotetakerCalendars()
    expect(status.meetings.map((meeting) => meeting.id)).toEqual(['google:g1'])
    const google = status.accounts.find((account) => account.provider === 'google')
    expect(google).toMatchObject({ connected: false, configured: true, error: expect.stringContaining('Connect again') })
  })
})

describe('accounts', () => {
  it('saves the client details without ever showing the secret', async () => {
    const status = await notetaker.saveNotetakerAccount('google', { clientId: ' g-app ', clientSecret: 'g-secret' })
    expect(status.accounts.find((account) => account.provider === 'google')).toEqual({
      provider: 'google',
      configured: true,
      connected: false,
      clientId: 'g-app'
    })
    expect(JSON.stringify(status)).not.toContain('g-secret')
    expect(await readFile(join(stub.dir, 'workbench', 'notetaker.json'), 'utf8')).not.toContain('g-secret')
    // Saved again without a secret, the old one stays.
    await notetaker.saveNotetakerAccount('google', { clientId: 'g-app', clientSecret: '' })
    expect(store.unseal((await store.readNotetaker()).google?.clientSecret)).toBe('g-secret')
    await expect(notetaker.saveNotetakerAccount('microsoft', { clientId: 'x' })).rejects.toThrow('tenant ID')
  })

  it('connects Microsoft in the browser and names the notetaker after the account', async () => {
    await notetaker.saveNotetakerAccount('microsoft', { clientId: 'ms', tenantId: 'contoso' })
    openExternal = async (url) => {
      const params = new URL(url).searchParams
      const port = new URL(params.get('redirect_uri')!).port
      get(`http://127.0.0.1:${port}/?code=c&state=${params.get('state')}`).on('error', () => {})
    }
    const status = await notetaker.connectNotetakerAccount('microsoft')
    expect(status.accounts[0]).toMatchObject({ connected: true, name: 'Ann Smith', email: 'ann@contoso.com', tenantId: 'contoso' })
    expect(status.displayName).toBe("Ann Smith's Notetaker")
    expect(store.unseal((await store.readNotetaker()).microsoft?.refreshToken)).toBe('rt-new')

    const after = await notetaker.disconnectNotetakerAccount('microsoft')
    expect(after.accounts[0]).toMatchObject({ connected: false, configured: true, clientId: 'ms' })
    expect(after.displayName).toBe('Notetaker')
  })

  it('shows why a sign-in failed on the account', async () => {
    await notetaker.saveNotetakerAccount('microsoft', { clientId: 'ms', tenantId: 'contoso' })
    openExternal = async () => {
      throw new Error('No browser')
    }
    const status = await notetaker.connectNotetakerAccount('microsoft')
    expect(status.accounts[0]).toMatchObject({ connected: false, error: 'No browser' })
  })
})

describe('dueMeetings', () => {
  it('gives planned meetings that are about to start, only when on and not skipped', async () => {
    await connect('microsoft')
    graphEvents = [
      graphEvent('soon', '2026-12-15T08:01:00Z', '2026-12-15T09:00:00Z'),
      graphEvent('later', '2026-12-15T10:00:00Z', '2026-12-15T11:00:00Z'),
      graphEvent('skipped', '2026-12-15T07:55:00Z', '2026-12-15T09:00:00Z')
    ]
    await notetaker.syncNotetakerCalendars()
    await notetaker.setMeetingSkip('microsoft:skipped', true)
    expect(await notetaker.dueMeetings(2 * 60_000)).toEqual([])
    await notetaker.setNotetakerEnabled(true)
    // Turning it on starts a sync in the background; join it so it cannot write into a later test's folder.
    await notetaker.syncNotetakerCalendars()
    expect((await notetaker.dueMeetings(2 * 60_000)).map((meeting) => meeting.id)).toEqual(['microsoft:soon'])
  })
})

describe('joinMeetingNow', () => {
  async function turnOn(): Promise<void> {
    await notetaker.setNotetakerEnabled(true)
    // Turning it on starts a sync in the background; join it so it cannot write into a later test's folder.
    await notetaker.syncNotetakerCalendars()
  }

  it('takes a Teams link only and makes a meeting that is due at once', async () => {
    await turnOn()
    await expect(notetaker.joinMeetingNow({ link: 'https://meet.google.com/abc-defg-hij' })).rejects.toThrow('Only Teams meetings')
    await expect(notetaker.joinMeetingNow({ link: 'https://example.com/meetup-join/x' })).rejects.toThrow('not a Teams meeting link')
    await expect(notetaker.joinMeetingNow({ link: 'join my meeting please' })).rejects.toThrow('not a Teams meeting link')
    await expect(notetaker.joinMeetingNow({ link: undefined })).rejects.toThrow('not a Teams meeting link')
    expect((await store.readNotetaker()).meetings).toEqual({})

    const status = await notetaker.joinMeetingNow({ link: ` Join here: ${TEAMS} `, projectId: 'p1' })
    expect(status.meetings).toEqual([
      {
        id: expect.stringMatching(/^manual:[0-9a-f]{16}$/),
        provider: 'manual',
        platform: 'teams',
        joinUrl: TEAMS,
        title: 'Meeting',
        start: '2026-12-15T08:00:00.000Z',
        end: '2026-12-15T11:00:00.000Z',
        attendees: [],
        state: 'planned',
        skip: false,
        projectId: 'p1'
      }
    ])
    expect((await notetaker.dueMeetings(0)).map((meeting) => meeting.id)).toEqual([status.meetings[0].id])
  })

  it('is refused while the Notetaker is off', async () => {
    await expect(notetaker.joinMeetingNow({ link: TEAMS })).rejects.toThrow('The Notetaker is off')
    expect((await store.readNotetaker()).meetings).toEqual({})
  })

  it('is refused while the bot is joining or in a meeting', async () => {
    await connect('microsoft')
    graphEvents = [graphEvent('m1', '2026-12-15T07:30:00Z', '2026-12-15T08:30:00Z')]
    await turnOn()
    await notetaker.setMeetingState('microsoft:m1', 'recording')
    await expect(notetaker.joinMeetingNow({ link: 'https://teams.live.com/meet/999' })).rejects.toThrow('already in a meeting (Meeting m1)')
    await notetaker.setMeetingState('microsoft:m1', 'done')

    // A link given just now is not joined yet, but counts.
    await notetaker.joinMeetingNow({ link: 'https://teams.live.com/meet/999' })
    await expect(notetaker.joinMeetingNow({ link: 'https://teams.live.com/meet/999' })).rejects.toThrow('already in a meeting')
  })

  it('survives a calendar sync, and is not planned again once done', async () => {
    await connect('microsoft')
    await turnOn()
    const id = (await notetaker.joinMeetingNow({ link: TEAMS })).meetings[0].id
    // The calendar has nothing, then a meeting with the same link later on.
    expect((await notetaker.syncNotetakerCalendars()).meetings.map((meeting) => [meeting.id, meeting.state])).toEqual([[id, 'planned']])
    await notetaker.setMeetingState(id, 'recording')
    await notetaker.setMeetingState(id, 'done')
    now = NOW + 4 * 60 * 60_000
    graphEvents = [graphEvent('m1', '2026-12-15T12:30:00Z', '2026-12-15T13:00:00Z')]
    await notetaker.syncNotetakerCalendars()
    expect((await store.readNotetaker()).meetings[id]).toMatchObject({ state: 'done', provider: 'manual' })
    expect((await notetaker.dueMeetings(60 * 60_000)).map((meeting) => meeting.id)).toEqual(['microsoft:m1'])

    // Dropped with the other old meetings, a week after its end.
    now = NOW + 8 * 24 * 60 * 60_000
    graphEvents = []
    await notetaker.syncNotetakerCalendars()
    expect((await store.readNotetaker()).meetings).toEqual({})
  })

  it('starts the meeting at once, without waiting for the next check', async () => {
    const told: string[] = []
    // The run asks for the bot first, to place the transcript; failing there ends it before any page is opened.
    const meetings = {
      bot: async () => {
        throw new Error('no bot here')
      },
      tell: async (text: string) => void told.push(text)
    } as unknown as MeetingDeps
    notetaker.registerNotetaker({ onStatus: () => {}, meetings, now: () => now })
    await turnOn()
    const id = (await notetaker.joinMeetingNow({ link: TEAMS })).meetings[0].id
    // The failed state on disk is the last thing the run writes.
    const saved = async (): Promise<string | undefined> =>
      JSON.parse(await readFile(join(stub.dir, 'workbench', 'notetaker.json'), 'utf8')).meetings[id]?.state
    await vi.waitFor(async () => expect(await saved()).toBe('failed'))
    expect(told).toEqual(['I could not join Meeting: no bot here.'])
  })

  it('makes a new meeting from the same link once the last one is over', async () => {
    await turnOn()
    const first = (await notetaker.joinMeetingNow({ link: TEAMS })).meetings[0]
    await notetaker.setMeetingState(first.id, 'done')
    now = NOW + 20 * 60_000
    const status = await notetaker.joinMeetingNow({ link: TEAMS })
    const second = status.meetings.find((meeting) => meeting.id !== first.id)!
    expect(second).toMatchObject({ state: 'planned', joinUrl: TEAMS, start: '2026-12-15T08:20:00.000Z' })
    expect(second.start).not.toBe(first.start)
    expect(status.meetings.find((meeting) => meeting.id === first.id)).toMatchObject({ state: 'done' })
    expect((await notetaker.dueMeetings(0)).map((meeting) => meeting.id)).toEqual([second.id])
  })
})
