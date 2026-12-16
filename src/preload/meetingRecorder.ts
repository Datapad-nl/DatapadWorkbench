import { contextBridge, ipcRenderer } from 'electron'
import {
  MEETING_RECORDER_SEGMENT,
  MEETING_RECORDER_START,
  MEETING_RECORDER_STARTED,
  MEETING_RECORDER_STOP,
  MEETING_RECORDER_STOPPED,
  type MeetingRecorderApi
} from '../shared/meetingRecorder'

// The meeting recorder page gets these channels and nothing of the app's API.
const api: MeetingRecorderApi = {
  onStart: (listener) => {
    ipcRenderer.on(MEETING_RECORDER_START, (_event, options) => listener(options))
  },
  onStop: (listener) => {
    ipcRenderer.on(MEETING_RECORDER_STOP, () => listener())
  },
  started: (error) => ipcRenderer.send(MEETING_RECORDER_STARTED, error ?? null),
  segment: (segment) => ipcRenderer.send(MEETING_RECORDER_SEGMENT, segment),
  stopped: (note) => ipcRenderer.send(MEETING_RECORDER_STOPPED, note ?? null)
}

contextBridge.exposeInMainWorld('meetingRecorder', api)
