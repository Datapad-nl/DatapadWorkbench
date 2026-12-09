import { describe, expect, it } from 'vitest'
import { descendantPids, sessionsToClose } from './sessionLimits'

const MIN = 60_000
const limits = { idleMs: 15 * MIN, max: 8 }
const now = 100 * MIN

/** Sessions `s0`.. with their last activity this many minutes ago. */
function live(...minutesAgo: number[]): Array<{ id: string; lastActive: number }> {
  return minutesAgo.map((ago, index) => ({ id: `s${index}`, lastActive: now - ago * MIN }))
}

describe('sessionsToClose', () => {
  it('closes a session idle for the threshold, and keeps one just under it', () => {
    expect(sessionsToClose(live(15, 14.9, 60), new Set(), now, limits)).toEqual(['s2', 's0'])
    expect(sessionsToClose(live(14.9), new Set(), now, limits)).toEqual([])
  })

  it('never closes a busy session, however long idle', () => {
    expect(sessionsToClose(live(60, 30, 1), new Set(['s0']), now, limits)).toEqual(['s1'])
  })

  it('closes the least recently used sessions to make room under the cap', () => {
    const sessions = live(1, 9, 2, 8, 3, 7, 4, 6)
    expect(sessionsToClose(sessions, new Set(), now, limits)).toEqual([])
    expect(sessionsToClose(sessions, new Set(), now, { ...limits, incoming: 1 })).toEqual(['s1'])
    expect(sessionsToClose(sessions, new Set(), now, { ...limits, incoming: 3 })).toEqual(['s1', 's3', 's5'])
  })

  it('skips busy sessions when making room, taking the next least recently used', () => {
    const sessions = live(1, 9, 2, 8, 3, 7, 4, 6)
    expect(sessionsToClose(sessions, new Set(['s1', 's3']), now, { ...limits, incoming: 1 })).toEqual(['s5'])
  })

  it('counts idle closes toward the room', () => {
    const sessions = live(1, 20, 2, 3, 4, 5, 6, 7)
    expect(sessionsToClose(sessions, new Set(), now, { ...limits, incoming: 1 })).toEqual(['s1'])
  })

  it('brings a session count already over the cap back down without one incoming', () => {
    expect(sessionsToClose(live(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), new Set(), now, limits)).toEqual(['s9', 's8'])
  })

  it('exceeds the cap when every session is busy', () => {
    const sessions = live(1, 2, 3, 4, 5, 6, 7, 8)
    const busy = new Set(sessions.map((session) => session.id))
    expect(sessionsToClose(sessions, busy, now, { ...limits, incoming: 1 })).toEqual([])
  })
})

describe('descendantPids', () => {
  const ps = ['  1     0', ' 10     1', ' 20    10', ' 21    10', ' 30    20', ' 40     1', ' 50    40', 'junk'].join('\n')

  it('finds the whole tree below the roots and nothing else', () => {
    expect(descendantPids(ps, [10])).toEqual([20, 21, 30])
    expect(descendantPids(ps, [10, 40])).toEqual([20, 21, 50, 30])
    expect(descendantPids(ps, [99])).toEqual([])
  })
})
