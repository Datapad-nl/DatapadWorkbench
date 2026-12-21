import { joinLink, type Meeting } from '../shared/notetaker'
import type { Fetch } from './calendarAuth'

/** The online meetings on a Google calendar, through the Calendar API. */

type GoogleAttendee = { email?: string; self?: boolean; responseStatus?: string }

export type GoogleEvent = {
  id: string
  status?: string
  summary?: string
  start?: { dateTime?: string; date?: string }
  end?: { dateTime?: string; date?: string }
  hangoutLink?: string
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] }
  location?: string
  description?: string
  attendees?: GoogleAttendee[]
  organizer?: { email?: string; self?: boolean }
}

function iso(dateTime: string | undefined): string | null {
  const ms = dateTime ? Date.parse(dateTime) : NaN
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** A Meet or Teams meeting the user organizes, accepted, or has to themselves, else null. All-day events are not meetings. */
export function googleEventToMeeting(event: GoogleEvent): Meeting | null {
  if (event.status === 'cancelled') return null
  const start = iso(event.start?.dateTime)
  const end = iso(event.end?.dateTime)
  if (!start || !end) return null
  const attendees = event.attendees ?? []
  const own = event.organizer?.self || attendees.length === 0
  if (!own && attendees.find((attendee) => attendee.self)?.responseStatus !== 'accepted') return null
  const video = event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri
  const link = joinLink(event.hangoutLink, video, event.location, event.description)
  if (!link) return null
  return {
    id: `google:${event.id}`,
    provider: 'google',
    platform: link.platform,
    joinUrl: link.joinUrl,
    title: event.summary || 'Untitled meeting',
    start,
    end,
    attendees: attendees.flatMap((attendee) => attendee.email ?? []),
    organizer: event.organizer?.email
  }
}

export async function fetchMeetings(accessToken: string, from: Date, to: Date, fetch: Fetch): Promise<Meeting[]> {
  const params = new URLSearchParams({
    timeMin: from.toISOString(),
    timeMax: to.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100'
  })
  const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } }
    throw new Error(body.error?.message ?? `Google Calendar answered ${response.status}`)
  }
  const body = (await response.json()) as { items?: GoogleEvent[] }
  return (body.items ?? []).flatMap((event) => googleEventToMeeting(event) ?? [])
}

/** The signed-in address, from the ID token Google returns with the tokens. Not verified: it came straight from Google. */
export function idTokenEmail(idToken: string | undefined): string | undefined {
  const payload = idToken?.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown }
    return typeof claims.email === 'string' ? claims.email : undefined
  } catch {
    return undefined
  }
}
