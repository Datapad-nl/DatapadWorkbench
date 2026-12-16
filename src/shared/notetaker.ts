/** The meeting notetaker: online meetings from the user's calendars, which it joins to take notes. */

export type CalendarProvider = 'microsoft' | 'google'
/** Where a meeting came from: a calendar, or a link the user gave the bot to join now. */
export type MeetingSource = CalendarProvider | 'manual'
export type MeetingPlatform = 'teams' | 'meet'
export type MeetingState =
  | 'planned'
  | 'joining'
  | 'lobby'
  | 'recording'
  | 'transcribing'
  | 'noting'
  | 'done'
  | 'skipped'
  | 'failed'
  /** A Google Meet meeting: shown, never joined. */
  | 'unsupported'

/**
 * An online meeting on one of the calendars, or one the user sent the bot into by its link. Times are ISO strings in
 * UTC. A meeting joined by its link starts when it was given and ends 3 hours later at the latest.
 */
export type Meeting = {
  /** `${provider}:${eventId}`, the same on every sync; `manual:<hash of link and start>` for one joined by its link. */
  id: string
  provider: MeetingSource
  platform: MeetingPlatform
  joinUrl: string
  title: string
  start: string
  end: string
  attendees: string[]
  organizer?: string
}

export type NotetakerMeeting = Meeting & {
  state: MeetingState
  skip: boolean
  error?: string
  /** The project its notes are saved with, in the project's knowledge vault; absent for the Notetaker's own vault. */
  projectId?: string
}

/** A calendar account as Settings shows it. The client secret and the tokens never leave the main process. */
export type NotetakerAccount = {
  provider: CalendarProvider
  /** The OAuth app's details are saved. */
  configured: boolean
  connected: boolean
  email?: string
  name?: string
  error?: string
  clientId?: string
  /** Microsoft only. */
  tenantId?: string
}

/** The words the user says to address the Notetaker during a meeting, until they pick their own. */
export const DEFAULT_CALL_WORDS = ['Notetaker']

export type NotetakerStatus = {
  enabled: boolean
  /** The Notetaker bot, once the notetaker was turned on. */
  botId?: string
  /** The name the notetaker joins under. */
  displayName: string
  /** It acts on what the user tells it during a meeting, and answers in the meeting chat. */
  actOnInstructions: boolean
  /** The words that address the bot in a meeting, besides its display name. */
  callWords: string[]
  /** The transcripts in a project's Meetings/Transcripts/ are left to git rather than ignored. */
  transcriptsInGit: boolean
  /** A small preview of the picture its camera shows, as a data URL; absent without one. */
  picture?: string
  accounts: NotetakerAccount[]
  /** The meetings of the next 24 hours, by start. */
  meetings: NotetakerMeeting[]
  lastSync?: string
  syncError?: string
}

const LINKS: { platform: MeetingPlatform; pattern: RegExp }[] = [
  { platform: 'teams', pattern: /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s"'<>]+/i },
  { platform: 'teams', pattern: /https:\/\/teams\.microsoft\.com\/meet\/[^\s"'<>]+/i },
  { platform: 'teams', pattern: /https:\/\/teams\.live\.com\/meet\/[^\s"'<>]+/i },
  { platform: 'meet', pattern: /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i }
]

/**
 * The first Teams link in any of the texts, as in an invite's location or body, else the first Meet link. Teams
 * comes first because only Teams is joined: a Google Calendar event may have a Meet link of its own beside it.
 */
export function joinLink(
  ...texts: (string | null | undefined)[]
): { platform: MeetingPlatform; joinUrl: string } | null {
  // Links in an HTML body have their ampersands escaped.
  const plain = texts.flatMap((text) => (text ? [text.replace(/&amp;/g, '&')] : []))
  for (const wanted of ['teams', 'meet'] as const) {
    for (const text of plain) {
      for (const { platform, pattern } of LINKS) {
        if (platform !== wanted) continue
        const match = text.match(pattern)
        if (match) return { platform, joinUrl: match[0] }
      }
    }
  }
  return null
}

/**
 * One list from every calendar's meetings, by start. A meeting on both calendars, with the same link at the same
 * time, is kept once: the first list wins. A recurring meeting keeps one link for every occurrence, so the time
 * counts too.
 */
export function mergeMeetings(...lists: Meeting[][]): Meeting[] {
  const seen = new Set<string>()
  const merged: Meeting[] = []
  for (const meeting of lists.flat()) {
    const key = `${meeting.joinUrl}|${Date.parse(meeting.start)}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(meeting)
  }
  return merged.sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
}
