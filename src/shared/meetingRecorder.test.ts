import { describe, expect, it } from 'vitest'
import { segmentTiming } from './meetingRecorder'

describe('segmentTiming', () => {
  it('gives a segment its place from the start of the recording, in whole milliseconds', () => {
    expect(segmentTiming(1000.4, 1000.4, 61_000.9)).toEqual({ startOffsetMs: 0, durationMs: 60_001 })
    expect(segmentTiming(1000, 121_000.6, 150_000)).toEqual({ startOffsetMs: 120_001, durationMs: 28_999 })
  })

  it('never goes below zero when the clocks disagree a little', () => {
    expect(segmentTiming(1000, 999.2, 998)).toEqual({ startOffsetMs: 0, durationMs: 0 })
  })
})
