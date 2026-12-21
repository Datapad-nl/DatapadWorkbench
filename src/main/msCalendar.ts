import { joinLink, type Meeting } from '../shared/notetaker'
import type { Fetch } from './calendarAuth'

/** The online meetings on a Microsoft 365 calendar, through Microsoft Graph. */

type GraphDate = { dateTime?: string; timeZone?: string }
type GraphEmail = { emailAddress?: { name?: string; address?: string } }

export type GraphEvent = {
  id: string
  subject?: string | null
  start?: GraphDate
  end?: GraphDate
  isCancelled?: boolean
  isOnlineMeeting?: boolean
  onlineMeeting?: { joinUrl?: string | null } | null
  onlineMeetingUrl?: string | null
  location?: { displayName?: string | null } | null
  bodyPreview?: string | null
  body?: { content?: string | null } | null
  attendees?: GraphEmail[]
  organizer?: GraphEmail
  responseStatus?: { response?: string }
  isOrganizer?: boolean
}

const SELECT =
  'id,subject,start,end,isCancelled,isOnlineMeeting,onlineMeeting,onlineMeetingUrl,location,bodyPreview,body,attendees,organizer,responseStatus,isOrganizer'

/** Asked with `Prefer: outlook.timezone="UTC"`, Graph gives UTC times without a zone. */
function utc(date: GraphDate | undefined): string | null {
  if (!date?.dateTime) return null
  // Graph gives seven digits of seconds.
  const trimmed = date.dateTime.replace(/(\.\d{3})\d+/, '$1')
  const text = /(Z|[+-]\d\d:\d\d)$/.test(trimmed) ? trimmed : `${trimmed}Z`
  const ms = Date.parse(text)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** A Teams or Meet meeting the user organizes or accepted, else null. */
export function graphEventToMeeting(event: GraphEvent): Meeting | null {
  if (event.isCancelled) return null
  const response = event.responseStatus?.response
  if (!event.isOrganizer && response !== 'accepted' && response !== 'organizer') return null
  const link = joinLink(
    event.onlineMeeting?.joinUrl,
    event.onlineMeetingUrl,
    event.location?.displayName,
    event.body?.content,
    event.bodyPreview
  )
  const start = utc(event.start)
  const end = utc(event.end)
  if (!link || !start || !end) return null
  return {
    id: `microsoft:${event.id}`,
    provider: 'microsoft',
    platform: link.platform,
    joinUrl: link.joinUrl,
    title: event.subject || 'Untitled meeting',
    start,
    end,
    attendees: (event.attendees ?? []).flatMap((attendee) => attendee.emailAddress?.address ?? []),
    organizer: event.organizer?.emailAddress?.address
  }
}

async function graph<T>(path: string, accessToken: string, fetch: Fetch): Promise<T> {
  const response = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Prefer: 'outlook.timezone="UTC"', Accept: 'application/json' }
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } }
    throw new Error(body.error?.message ?? `Microsoft Graph answered ${response.status}`)
  }
  return (await response.json()) as T
}

export async function fetchMeetings(accessToken: string, from: Date, to: Date, fetch: Fetch): Promise<Meeting[]> {
  const params = new URLSearchParams({
    startDateTime: from.toISOString(),
    endDateTime: to.toISOString(),
    $select: SELECT,
    $top: '100'
  })
  const body = await graph<{ value?: GraphEvent[] }>(`/me/calendarView?${params}`, accessToken, fetch)
  return (body.value ?? []).flatMap((event) => graphEventToMeeting(event) ?? [])
}

/** Who signed in. */
export async function fetchProfile(accessToken: string, fetch: Fetch): Promise<{ name?: string; email?: string }> {
  const me = await graph<{ displayName?: string | null; mail?: string | null; userPrincipalName?: string | null }>(
    '/me',
    accessToken,
    fetch
  )
  return { name: me.displayName ?? undefined, email: me.mail || me.userPrincipalName || undefined }
}
