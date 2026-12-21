import { describe, expect, it } from 'vitest'
import { googleEventToMeeting, idTokenEmail, type GoogleEvent } from './googleCalendar'

const TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d'

function google(change: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id: 'evt1_20261215T090000Z',
    status: 'confirmed',
    summary: 'Design review',
    start: { dateTime: '2026-12-15T10:00:00+01:00' },
    end: { dateTime: '2026-12-15T11:00:00+01:00' },
    hangoutLink: 'https://meet.google.com/abc-defg-hij',
    attendees: [
      { email: 'me@example.com', self: true, responseStatus: 'accepted' },
      { email: 'ann@example.com', responseStatus: 'needsAction' }
    ],
    organizer: { email: 'ann@example.com' },
    ...change
  }
}

describe('googleEventToMeeting', () => {
  it('maps an accepted Meet meeting to UTC', () => {
    expect(googleEventToMeeting(google())).toEqual({
      id: 'google:evt1_20261215T090000Z',
      provider: 'google',
      platform: 'meet',
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      title: 'Design review',
      start: '2026-12-15T09:00:00.000Z',
      end: '2026-12-15T10:00:00.000Z',
      attendees: ['me@example.com', 'ann@example.com'],
      organizer: 'ann@example.com'
    })
  })

  it('skips declined, cancelled and all-day events', () => {
    const declined = google().attendees!.map((attendee) =>
      attendee.self ? { ...attendee, responseStatus: 'declined' } : attendee
    )
    expect(googleEventToMeeting(google({ attendees: declined }))).toBeNull()
    expect(googleEventToMeeting(google({ status: 'cancelled' }))).toBeNull()
    expect(googleEventToMeeting(google({ start: { date: '2026-12-15' }, end: { date: '2026-12-16' } }))).toBeNull()
  })

  it('takes the user’s own events: organized, or without attendees', () => {
    expect(googleEventToMeeting(google({ attendees: [{ email: 'me@example.com', self: true }], organizer: { self: true } }))).not.toBeNull()
    expect(googleEventToMeeting(google({ attendees: undefined, organizer: { email: 'me@example.com', self: true } }))).not.toBeNull()
  })

  it('takes the video entry point, then a Teams link in the description', () => {
    expect(
      googleEventToMeeting(
        google({
          hangoutLink: undefined,
          conferenceData: {
            entryPoints: [
              { entryPointType: 'phone', uri: 'tel:+1-555' },
              { entryPointType: 'video', uri: 'https://meet.google.com/xyz-abcd-efg' }
            ]
          }
        })
      )?.joinUrl
    ).toBe('https://meet.google.com/xyz-abcd-efg')
    expect(
      googleEventToMeeting(google({ hangoutLink: undefined, description: `Microsoft Teams meeting\nJoin: ${TEAMS}\n` }))
    ).toMatchObject({ platform: 'teams', joinUrl: TEAMS })
  })
})

describe('idTokenEmail', () => {
  it('reads the address from the token payload', () => {
    const payload = Buffer.from(JSON.stringify({ email: 'me@example.com' })).toString('base64url')
    expect(idTokenEmail(`h.${payload}.s`)).toBe('me@example.com')
    expect(idTokenEmail('nonsense')).toBeUndefined()
    expect(idTokenEmail(undefined)).toBeUndefined()
  })
})
