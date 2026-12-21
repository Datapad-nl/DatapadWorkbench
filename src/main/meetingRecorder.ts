import { WebContentsView, session, type WebContents } from 'electron'
import { join } from 'path'
import {
  MEETING_RECORDER_SEGMENT,
  MEETING_RECORDER_START,
  MEETING_RECORDER_STARTED,
  MEETING_RECORDER_STOP,
  MEETING_RECORDER_STOPPED,
  type MeetingRecorderSegment
} from '../shared/meetingRecorder'
import { devServerUrl } from './appUrl'

/**
 * Records the audio of the notetaker's meeting view. The recorder is a page of our own, a WebContentsView that is
 * never put in a window, like the voice helper. Its session answers its getDisplayMedia with the meeting view's
 * frame and nothing else, so it hears only the meeting, never the screen, the microphone or the app.
 */

const PARTITION = 'notetaker-recorder'
const START_MS = 20_000
/** The last segment is read and sent within this; a stuck page is closed anyway. */
const STOP_MS = 15_000

export type Recording = { stop(): Promise<void> }

let busy = false

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )
  })
}

function isSegment(value: unknown): value is MeetingRecorderSegment {
  const segment = value as MeetingRecorderSegment | null
  return (
    typeof segment === 'object' &&
    segment !== null &&
    Number.isInteger(segment.index) &&
    Number.isFinite(segment.startOffsetMs) &&
    Number.isFinite(segment.durationMs) &&
    segment.bytes instanceof Uint8Array
  )
}

/**
 * Starts recording the meeting view's audio in segments of `segmentMs`. `onSegment` gets each finished segment, a
 * WebM/Opus file that decodes on its own (with no duration in its header). `stop` sends the last, partial segment
 * before it resolves. One recording at a time.
 */
export async function startRecording(
  meetingContents: WebContents,
  options: {
    segmentMs?: number
    onSegment: (bytes: Buffer, index: number, startOffsetMs: number, durationMs: number) => void
  }
): Promise<Recording> {
  if (busy) throw new Error('Another meeting is being recorded')
  busy = true
  const ses = session.fromPartition(PARTITION)
  const view = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      preload: join(__dirname, '../preload/meetingRecorder.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Never shown, so Chromium would otherwise slow its timers down.
      backgroundThrottling: false
    }
  })
  const contents = view.webContents
  // The recorder may capture the meeting frame and do nothing else.
  const capture = (permission: string): boolean => permission === 'media' || permission === 'display-capture'
  ses.setPermissionCheckHandler((from, permission) => from === contents && capture(permission))
  ses.setPermissionRequestHandler((from, permission, callback) => callback(from === contents && capture(permission)))
  ses.setDisplayMediaRequestHandler((_request, callback) => {
    if (meetingContents.isDestroyed()) {
      // Null denies; an empty answer throws when video was asked for.
      callback(null)
      return
    }
    const frame = meetingContents.mainFrame
    callback({ video: frame, audio: frame })
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())

  let started: (error: string | null) => void = () => {}
  /** `note`, what the page could not stop cleanly though it sent it; `lost`, why the rest never came. */
  let stopped: (end: { note?: string; lost?: string }) => void = () => {}
  const startedSignal = new Promise<string | null>((resolve) => (started = resolve))
  const stoppedSignal = new Promise<{ note?: string; lost?: string }>((resolve) => (stopped = resolve))
  // What came in, so a stop that goes wrong can say what was lost.
  let received = 0
  let receivedUntilMs = 0
  // Scoped to this page: the app's guarded ipcMain never takes its messages, and these only take its own.
  contents.ipc.on(MEETING_RECORDER_STARTED, (event, error: unknown) => {
    if (event.sender === contents) started(typeof error === 'string' ? error : null)
  })
  contents.ipc.on(MEETING_RECORDER_SEGMENT, (event, segment: unknown) => {
    if (event.sender !== contents || !isSegment(segment)) return
    received++
    receivedUntilMs = Math.max(receivedUntilMs, segment.startOffsetMs + segment.durationMs)
    const bytes = Buffer.from(segment.bytes.buffer, segment.bytes.byteOffset, segment.bytes.byteLength)
    options.onSegment(bytes, segment.index, segment.startOffsetMs, segment.durationMs)
  })
  contents.ipc.on(MEETING_RECORDER_STOPPED, (event, note: unknown) => {
    if (event.sender === contents) stopped(typeof note === 'string' ? { note } : {})
  })
  contents.on('render-process-gone', () => {
    started('The recorder page stopped')
    stopped({ lost: 'the recorder page stopped' })
  })
  contents.on('destroyed', () => stopped({ lost: 'the recorder page was closed' }))

  const close = (): void => {
    ses.setDisplayMediaRequestHandler(null)
    if (!contents.isDestroyed()) contents.close()
    busy = false
  }
  try {
    const dev = devServerUrl()
    await (dev ? contents.loadURL(`${dev}/meetingRecorder.html`) : contents.loadFile(join(__dirname, '../renderer/meetingRecorder.html')))
    contents.send(MEETING_RECORDER_START, { segmentMs: options.segmentMs ?? 120_000 })
    const error = await withTimeout(startedSignal, START_MS, 'The recorder did not start')
    if (error) throw new Error(`Could not record the meeting audio (${error})`)
  } catch (error) {
    close()
    throw error
  }

  let stopping: Promise<void> | null = null
  return {
    stop: () => {
      stopping ??= (async () => {
        if (!contents.isDestroyed()) contents.send(MEETING_RECORDER_STOP)
        const end = await withTimeout(stoppedSignal, STOP_MS, 'timeout').catch(() => ({
          note: undefined,
          lost: `the recorder page did not stop within ${STOP_MS / 1000} s`
        }))
        // Once per recording. The segments that came in are with onSegment already and stay.
        if (end.lost) {
          const kept = `${received} segment${received === 1 ? '' : 's'} kept, up to ${Math.round(receivedUntilMs / 1000)} s`
          console.error(`Meeting recorder: ${end.lost}; ${kept}, the audio after that is lost`)
        } else if (end.note) {
          console.warn(`Meeting recorder: ${end.note}`)
        }
        close()
      })()
      return stopping
    }
  }
}
