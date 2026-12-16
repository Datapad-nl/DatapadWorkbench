import type { MeetingRecorderApi } from '../../../shared/meetingRecorder'
import { recordSegments, type Segments } from './segments'

/**
 * The meeting recorder page: no window shows it. getDisplayMedia here is answered by the main process with the
 * meeting view's frame, so the stream carries that view's audio. One MediaRecorder per segment, the next started
 * before the last one stops: every file has its own WebM header and decodes on its own, with no gap between them.
 */

const recorder = (window as unknown as { meetingRecorder: MeetingRecorderApi }).meetingRecorder

const MIME = 'audio/webm;codecs=opus'
const BITRATE = 32_000

let segments: Segments | null = null

async function start(segmentMs: number): Promise<void> {
  if (!MediaRecorder.isTypeSupported(MIME)) throw new Error('This system cannot record Opus audio')
  // A video track is required to get the audio; it is stopped right away.
  const stream = await navigator.mediaDevices.getDisplayMedia({
    // The meeting's audio is processed already, and the processing would only take speech away.
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    video: true
  })
  for (const track of stream.getVideoTracks()) track.stop()
  const tracks = stream.getAudioTracks()
  if (tracks.length === 0) throw new Error('The meeting gave no audio to record')
  const started = recordSegments(new MediaStream(tracks), {
    segmentMs,
    mimeType: MIME,
    create: (audio) => new MediaRecorder(audio, { mimeType: MIME, audioBitsPerSecond: BITRATE }),
    send: (segment) => recorder.segment(segment)
  })
  segments = started
  // The meeting view went away: what was recorded is sent, as on a stop.
  for (const track of tracks) track.addEventListener('ended', () => void started.stop())
}

recorder.onStart(({ segmentMs }) => {
  start(segmentMs).then(
    () => recorder.started(),
    (error: unknown) => recorder.started(error instanceof Error ? `${error.name}: ${error.message}` : String(error))
  )
})

recorder.onStop(() => {
  void (segments?.stop() ?? Promise.resolve({ note: null })).then(
    ({ note }) => recorder.stopped(note ?? undefined),
    (error: unknown) => recorder.stopped(error instanceof Error ? error.message : String(error))
  )
})
