import { describe, expect, it } from 'vitest'
import { graphEventToMeeting, type GraphEvent } from './msCalendar'

const TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d'

function graph(change: Partial<GraphEvent> = {}): GraphEvent {
  return {
    id: 'AAMk1',
    subject: 'Weekly sync',
    start: { dateTime: '2026-12-15T09:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-12-15T09:30:00.0000000', timeZone: 'UTC' },
    isCancelled: false,
    isOnlineMeeting: true,
    onlineMeeting: { joinUrl: TEAMS },
    attendees: [{ emailAddress: { address: 'ann@example.com' } }, { emailAddress: { name: 'Room' } }],
    organizer: { emailAddress: { address: 'bob@example.com' } },
    responseStatus: { response: 'accepted' },
    isOrganizer: false,
    ...change
  }
}

describe('graphEventToMeeting', () => {
  it('maps an accepted Teams meeting, reading the times as UTC', () => {
    expect(graphEventToMeeting(graph())).toEqual({
      id: 'microsoft:AAMk1',
      provider: 'microsoft',
      platform: 'teams',
      joinUrl: TEAMS,
      title: 'Weekly sync',
      start: '2026-12-15T09:00:00.000Z',
      end: '2026-12-15T09:30:00.000Z',
      attendees: ['ann@example.com'],
      organizer: 'bob@example.com'
    })
  })

  it('takes a meeting the user organizes', () => {
    expect(graphEventToMeeting(graph({ isOrganizer: true, responseStatus: { response: 'none' } }))).not.toBeNull()
    expect(graphEventToMeeting(graph({ responseStatus: { response: 'organizer' } }))).not.toBeNull()
  })

  it('skips declined, unanswered and cancelled meetings', () => {
    expect(graphEventToMeeting(graph({ responseStatus: { response: 'declined' } }))).toBeNull()
    expect(graphEventToMeeting(graph({ responseStatus: { response: 'notResponded' } }))).toBeNull()
    expect(graphEventToMeeting(graph({ isCancelled: true }))).toBeNull()
  })

  it('finds the link in the body, a Meet link too', () => {
    const meeting = graphEventToMeeting(
      graph({
        onlineMeeting: null,
        isOnlineMeeting: false,
        body: { content: '<p>Join: <a href="https://meet.google.com/abc-defg-hij">meet</a></p>' }
      })
    )
    expect(meeting).toMatchObject({ platform: 'meet', joinUrl: 'https://meet.google.com/abc-defg-hij' })
  })

  it('skips an event with no meeting link', () => {
    expect(graphEventToMeeting(graph({ onlineMeeting: null, body: { content: 'Lunch' } }))).toBeNull()
  })
})
