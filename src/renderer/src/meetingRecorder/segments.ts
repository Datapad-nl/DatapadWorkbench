import { segmentTiming, type MeetingRecorderSegment } from '../../../shared/meetingRecorder'

/**
 * The recording itself, apart from the page so it can be tested: one MediaRecorder per segment, the next started
 * before the last one stops. A stop never hangs on a MediaRecorder whose `stop` event does not come, as when the
 * meeting it hears is gone: after FLUSH_MS the chunks it gave so far are sent as its segment.
 */

/** Chunks keep a long segment's memory flat; together they still make one file, and are what a flush sends. */
export const TIMESLICE_MS = 1000
/** How long a stopped segment may take to give its last chunk; then what it gave is sent without it. */
export const FLUSH_MS = 5000

export type Segments = {
  /**
   * Stops the last segment and sends every segment not sent yet, then stops the tracks. `note` says which
   * segments had to be sent without their stop. The same promise for every call.
   */
  stop(): Promise<{ note: string | null }>
}

type Pending = { index: number; recorder: MediaRecorder; sent: Promise<void>; flush(): void }

export function recordSegments(
  stream: MediaStream,
  options: {
    segmentMs: number
    mimeType: string
    create: (stream: MediaStream) => MediaRecorder
    send: (segment: MeetingRecorderSegment) => void
  }
): Segments {
  const recordingStart = performance.now()
  let nextIndex = 0
  const pending = new Set<Pending>()

  /** Starts a segment; throws when its MediaRecorder cannot start, and then nothing waits for it. */
  const startSegment = (): Pending => {
    const index = nextIndex
    const recorder = options.create(stream)
    const chunks: Blob[] = []
    let startedAt = performance.now()
    let finished = false
    let resolve: () => void = () => {}
    const sent = new Promise<void>((done) => (resolve = done))
    // Once, from its stop event or from a flush, with the chunks it has then.
    const finish = (): void => {
      if (finished) return
      finished = true
      const endedAt = performance.now()
      void new Blob(chunks, { type: options.mimeType })
        .arrayBuffer()
        .then((buffer) => {
          if (buffer.byteLength > 0) {
            options.send({ index, ...segmentTiming(recordingStart, startedAt, endedAt), bytes: new Uint8Array(buffer) })
          }
        })
        .catch((error: unknown) => console.error(`Meeting recorder: segment ${index} could not be read`, error))
        .finally(() => {
          pending.delete(segment)
          resolve()
        })
    }
    recorder.onstart = () => {
      startedAt = performance.now()
    }
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = finish
    recorder.start(TIMESLICE_MS)
    nextIndex++
    const segment: Pending = { index, recorder, sent, flush: finish }
    pending.add(segment)
    return segment
  }

  const stopRecorder = (recorder: MediaRecorder): void => {
    try {
      if (recorder.state !== 'inactive') recorder.stop()
    } catch (error) {
      console.error('Meeting recorder: a segment did not take its stop', error)
    }
  }

  let stopping: Promise<{ note: string | null }> | null = null
  let current = startSegment()
  const rotate = (): void => {
    if (stopping) return
    const old = current
    try {
      current = startSegment()
    } catch (error) {
      // The old segment goes on, so nothing is lost; the next turn tries again.
      console.error('Meeting recorder: the next segment did not start', error)
      return
    }
    stopRecorder(old.recorder)
  }
  const timer = setInterval(rotate, options.segmentMs)

  return {
    stop: () => {
      stopping ??= (async () => {
        clearInterval(timer)
        stopRecorder(current.recorder)
        const all = (): Promise<unknown> => Promise.all([...pending].map((segment) => segment.sent))
        let deadline: ReturnType<typeof setTimeout> | undefined
        await Promise.race([all(), new Promise((resolve) => (deadline = setTimeout(resolve, FLUSH_MS)))])
        clearTimeout(deadline)
        const unstopped = [...pending].map((segment) => segment.index)
        for (const segment of [...pending]) segment.flush()
        await all()
        // Only now: the source stopped earlier could keep the last chunk from coming.
        for (const track of stream.getTracks()) track.stop()
        return {
          note: unstopped.length
            ? `segment ${unstopped.join(', ')} gave no stop within ${FLUSH_MS / 1000} s; sent with what it had recorded, at most its last second missing`
            : null
        }
      })()
      return stopping
    }
  }
}
