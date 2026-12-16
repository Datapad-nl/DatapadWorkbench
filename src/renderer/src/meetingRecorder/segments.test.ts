import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetingRecorderSegment } from '../../../shared/meetingRecorder'
import { FLUSH_MS, recordSegments } from './segments'

/** A MediaRecorder that gives chunks when told; `answers` false is one whose stop event never comes. */
class FakeRecorder {
  state: RecordingState = 'inactive'
  onstart: (() => void) | null = null
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  answers = true
  start(): void {
    this.state = 'recording'
    this.onstart?.()
  }
  stop(): void {
    this.state = 'inactive'
    if (!this.answers) return
    // As a real one does: the last chunk, then the stop event, later.
    setTimeout(() => {
      this.give('last')
      this.onstop?.()
    }, 10)
  }
  give(text: string): void {
    this.ondataavailable?.({ data: new Blob([text]) })
  }
}

function setup(options: { failAfter?: number } = {}) {
  const log: string[] = []
  const recorders: FakeRecorder[] = []
  const sent: Array<{ index: number; text: string }> = []
  const stream = {
    getTracks: () => [{ stop: () => log.push('track stopped') }]
  } as unknown as MediaStream
  const segments = recordSegments(stream, {
    segmentMs: 60_000,
    mimeType: 'audio/webm',
    create: () => {
      if (options.failAfter !== undefined && recorders.length >= options.failAfter) throw new Error('NotSupportedError')
      const recorder = new FakeRecorder()
      recorders.push(recorder)
      return recorder as unknown as MediaRecorder
    },
    send: (segment: MeetingRecorderSegment) => {
      const text = new TextDecoder().decode(segment.bytes)
      log.push(`sent ${segment.index} ${text}`)
      sent.push({ index: segment.index, text })
    }
  })
  return { log, recorders, sent, segments }
}

describe('recordSegments', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sends each segment as the next one starts, and the last one on a stop, before the tracks stop', async () => {
    const { log, recorders, segments } = setup()
    recorders[0].give('a')
    await vi.advanceTimersByTimeAsync(60_000)
    recorders[1].give('b')
    const stopping = segments.stop()
    await vi.advanceTimersByTimeAsync(100)
    expect(await stopping).toEqual({ note: null })
    expect(log).toEqual(['sent 0 alast', 'sent 1 blast', 'track stopped'])
  })

  it('sends what the last segment had when its stop event never comes, as when the meeting is gone', async () => {
    const { log, recorders, segments } = setup()
    recorders[0].give('a')
    await vi.advanceTimersByTimeAsync(60_000)
    recorders[1].give('b1')
    recorders[1].give('b2')
    // The source went away: the recorder takes the stop but never says so.
    recorders[1].answers = false
    let done = false
    const stopping = segments.stop().then((end) => {
      done = true
      return end
    })
    await vi.advanceTimersByTimeAsync(FLUSH_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const end = await stopping
    expect(end.note).toMatch(/^segment 1 gave no stop within 5 s; sent with what it had recorded/)
    expect(log).toEqual(['sent 0 alast', 'sent 1 b1b2', 'track stopped'])
  })

  it('keeps the old segment going when the next one cannot start, and still stops', async () => {
    const { log, recorders, segments } = setup({ failAfter: 1 })
    recorders[0].give('a')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(recorders[0].state).toBe('recording')
    recorders[0].give('b')
    const stopping = segments.stop()
    await vi.advanceTimersByTimeAsync(100)
    expect(await stopping).toEqual({ note: null })
    expect(log).toEqual(['sent 0 ablast', 'track stopped'])
  })

  it('stops once, however often it is asked: the source going away and the stop from the app', async () => {
    const { log, recorders, segments } = setup()
    recorders[0].give('a')
    const first = segments.stop()
    const second = segments.stop()
    expect(second).toBe(first)
    await vi.advanceTimersByTimeAsync(100)
    await first
    expect(log).toEqual(['sent 0 alast', 'track stopped'])
  })
})
