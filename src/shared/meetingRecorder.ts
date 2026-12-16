/**
 * The meeting recorder: a page with no window that records the audio of the notetaker's meeting view, in
 * segments that each decode on their own, for src/main/meetingRecorder.ts.
 */

export const MEETING_RECORDER_START = 'meeting-recorder:start'
export const MEETING_RECORDER_STOP = 'meeting-recorder:stop'
export const MEETING_RECORDER_STARTED = 'meeting-recorder:started'
export const MEETING_RECORDER_SEGMENT = 'meeting-recorder:segment'
export const MEETING_RECORDER_STOPPED = 'meeting-recorder:stopped'

/** One finished segment. Times are in ms from the start of the recording. */
export type MeetingRecorderSegment = { index: number; startOffsetMs: number; durationMs: number; bytes: Uint8Array }

export type MeetingRecorderApi = {
  onStart: (listener: (options: { segmentMs: number }) => void) => void
  onStop: (listener: () => void) => void
  /** `error` when the recording could not start. */
  started: (error?: string) => void
  segment: (segment: MeetingRecorderSegment) => void
  /** Every segment was sent. `note` says what did not stop cleanly, when something did not. */
  stopped: (note?: string) => void
}

/** A segment's place in the recording, from the page clock: when the recording and the segment started and ended. */
export function segmentTiming(
  recordingStart: number,
  segmentStart: number,
  segmentEnd: number
): { startOffsetMs: number; durationMs: number } {
  return {
    startOffsetMs: Math.max(0, Math.round(segmentStart - recordingStart)),
    durationMs: Math.max(0, Math.round(segmentEnd - segmentStart))
  }
}
