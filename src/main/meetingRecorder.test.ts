import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MEETING_RECORDER_SEGMENT,
  MEETING_RECORDER_START,
  MEETING_RECORDER_STARTED,
  MEETING_RECORDER_STOP,
  MEETING_RECORDER_STOPPED
} from '../shared/meetingRecorder'

type Listener = (...args: unknown[]) => void

/** The recorder page: what main sends it, and a way to answer as the page would. */
const page = vi.hoisted(() => ({
  sent: [] as string[],
  closed: false,
  ipc: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  events: new Map<string, Listener>(),
  contents: null as unknown,
  /** A message from the page to main. */
  answer(channel: string, ...args: unknown[]): void {
    page.ipc.get(channel)?.({ sender: page.contents }, ...args)
  }
}))

vi.mock('./appUrl', () => ({ devServerUrl: () => null }))
vi.mock('electron', () => {
  const contents = {
    ipc: { on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => page.ipc.set(channel, listener) },
    on: (event: string, listener: Listener) => page.events.set(event, listener),
    send: (channel: string) => {
      page.sent.push(channel)
      if (channel === MEETING_RECORDER_START) queueMicrotask(() => page.answer(MEETING_RECORDER_STARTED, null))
    },
    setWindowOpenHandler: () => {},
    loadFile: async () => {},
    loadURL: async () => {},
    isDestroyed: () => page.closed,
    close: () => {
      page.closed = true
      page.events.get('destroyed')?.()
    }
  }
  page.contents = contents
  return {
    WebContentsView: class {
      webContents = contents
    },
    session: {
      fromPartition: () => ({
        setPermissionCheckHandler: () => {},
        setPermissionRequestHandler: () => {},
        setDisplayMediaRequestHandler: () => {}
      })
    }
  }
})

const { startRecording } = await import('./meetingRecorder')

function segment(index: number, startOffsetMs: number, text: string) {
  return { index, startOffsetMs, durationMs: 60_000, bytes: new TextEncoder().encode(text) }
}

async function start() {
  const got: string[] = []
  const recording = await startRecording({ isDestroyed: () => false } as never, {
    segmentMs: 60_000,
    onSegment: (bytes, index) => got.push(`${index} ${bytes.toString()}`)
  })
  return { got, recording }
}

describe('startRecording', () => {
  let errors: string[]
  let warnings: string[]
  beforeEach(() => {
    page.sent = []
    page.closed = false
    page.ipc.clear()
    page.events.clear()
    errors = []
    warnings = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args.join(' ')))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('closes the page once it sent its last segment, with nothing logged', async () => {
    const { got, recording } = await start()
    page.answer(MEETING_RECORDER_SEGMENT, segment(0, 0, 'a'))
    const stopping = recording.stop()
    expect(page.sent).toEqual([MEETING_RECORDER_START, MEETING_RECORDER_STOP])
    expect(page.closed).toBe(false)
    page.answer(MEETING_RECORDER_SEGMENT, segment(1, 60_000, 'b'))
    page.answer(MEETING_RECORDER_STOPPED, null)
    await stopping
    expect(got).toEqual(['0 a', '1 b'])
    expect(page.closed).toBe(true)
    expect([...errors, ...warnings]).toEqual([])
  })

  it('logs once what the page could not stop cleanly, when it says so', async () => {
    const { recording } = await start()
    const stopping = recording.stop()
    page.answer(MEETING_RECORDER_STOPPED, 'segment 3 gave no stop within 5 s')
    await stopping
    await recording.stop()
    expect(warnings).toEqual(['Meeting recorder: segment 3 gave no stop within 5 s'])
    expect(errors).toEqual([])
  })

  it('keeps the segments that came when the page never answers the stop, and logs once what is lost', async () => {
    const { got, recording } = await start()
    vi.useFakeTimers()
    page.answer(MEETING_RECORDER_SEGMENT, segment(0, 0, 'a'))
    page.answer(MEETING_RECORDER_SEGMENT, segment(1, 60_000, 'b'))
    const stopping = recording.stop()
    // Asked again, as on a quit while the run stops it: still one stop and one line.
    const again = recording.stop()
    await vi.advanceTimersByTimeAsync(15_000)
    await Promise.all([stopping, again])
    expect(got).toEqual(['0 a', '1 b'])
    expect(page.sent).toEqual([MEETING_RECORDER_START, MEETING_RECORDER_STOP])
    expect(page.closed).toBe(true)
    expect(errors).toEqual([
      'Meeting recorder: the recorder page did not stop within 15 s; 2 segments kept, up to 120 s, the audio after that is lost'
    ])
  })

  it('does not wait for a page that is gone', async () => {
    const { recording } = await start()
    page.events.get('render-process-gone')?.()
    await recording.stop()
    expect(errors).toEqual(['Meeting recorder: the recorder page stopped; 0 segments kept, up to 0 s, the audio after that is lost'])
  })
})
