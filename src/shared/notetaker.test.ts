import { describe, expect, it } from 'vitest'
import { joinLink, mergeMeetings, type Meeting } from './notetaker'

const TEAMS =
  'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%7d'

describe('joinLink', () => {
  it('finds a Teams link in an HTML body', () => {
    expect(joinLink(`<a href="${TEAMS.replace('?', '?x=1&amp;')}">Join the meeting now</a>`)).toEqual({
      platform: 'teams',
      joinUrl: TEAMS.replace('?', '?x=1&')
    })
  })

  it('finds Teams for personal accounts and the short Teams links', () => {
    expect(joinLink('Join: https://teams.live.com/meet/9876543210?p=abc')).toEqual({
      platform: 'teams',
      joinUrl: 'https://teams.live.com/meet/9876543210?p=abc'
    })
    expect(joinLink('Join: https://teams.microsoft.com/meet/395827228972877?p=XXXXXXXX\nMeeting ID: 395')).toEqual({
      platform: 'teams',
      joinUrl: 'https://teams.microsoft.com/meet/395827228972877?p=XXXXXXXX'
    })
  })

  it('finds a Meet link and leaves its query off', () => {
    expect(joinLink('Room 4', 'Join at https://meet.google.com/abc-defg-hij?hs=122.')).toEqual({
      platform: 'meet',
      joinUrl: 'https://meet.google.com/abc-defg-hij'
    })
  })

  it('takes a Teams link before a Meet link, else the first text that has a link', () => {
    expect(joinLink(null, undefined, 'https://meet.google.com/abc-defg-hij', TEAMS)).toEqual({ platform: 'teams', joinUrl: TEAMS })
    expect(joinLink('https://teams.live.com/meet/1', TEAMS)?.joinUrl).toBe('https://teams.live.com/meet/1')
    expect(joinLink('https://meet.google.com/abc-defg-hij', 'https://meet.google.com/xyz-abcd-efg')?.joinUrl).toBe(
      'https://meet.google.com/abc-defg-hij'
    )
  })

  it('is null without a meeting link', () => {
    expect(joinLink('https://zoom.us/j/123', 'https://meet.google.com/new', '')).toBeNull()
  })
})

function meeting(id: string, joinUrl: string, start: string): Meeting {
  const [provider] = id.split(':') as [Meeting['provider']]
  return { id, provider, platform: 'teams', joinUrl, title: id, start, end: start, attendees: [] }
}

describe('mergeMeetings', () => {
  it('keeps a meeting on both calendars once, and sorts by start', () => {
    const merged = mergeMeetings(
      [meeting('microsoft:a', TEAMS, '2026-12-15T10:00:00.000Z'), meeting('microsoft:b', 'https://x/b', '2026-12-15T08:00:00.000Z')],
      [meeting('google:a', TEAMS, '2026-12-15T10:00:00.000Z'), meeting('google:c', 'https://x/c', '2026-12-15T09:00:00.000Z')]
    )
    expect(merged.map((item) => item.id)).toEqual(['microsoft:b', 'google:c', 'microsoft:a'])
  })

  it('keeps each occurrence of a recurring meeting, which share a link', () => {
    const merged = mergeMeetings([
      meeting('microsoft:2', TEAMS, '2026-12-16T09:00:00.000Z'),
      meeting('microsoft:1', TEAMS, '2026-12-15T09:00:00.000Z')
    ])
    expect(merged.map((item) => item.id)).toEqual(['microsoft:1', 'microsoft:2'])
  })
})
