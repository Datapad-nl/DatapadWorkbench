import { contextBridge, ipcRenderer } from 'electron'
import { MEETING_PICTURE_GET, MEETING_PICTURE_SET } from '../shared/meetingPicture'

/**
 * The preload of the notetaker's meeting view, in every frame, with or without a picture. Before any page script
 * runs it replaces getUserMedia and enumerateDevices in the page's main world: the camera is a canvas showing the
 * picture (blank without one), the microphone a silent track. The page never reaches a real device or a screen
 * (a legacy getUserMedia for the desktop included), and gets nothing else from here.
 */

/**
 * Runs in the page's main world, so it must not use anything from outside itself. Returns the function that sets
 * the image; it stays in this isolated world and the page cannot reach it.
 */
function installCamera(): (dataUrl: string) => void {
  const WIDTH = 1280
  const HEIGHT = 720
  const BACKGROUND = '#16181d'
  const media = navigator.mediaDevices
  if (!media || typeof MediaDevices === 'undefined') return () => {}

  let canvas: HTMLCanvasElement | null = null
  let context: CanvasRenderingContext2D | null = null
  let image: ImageBitmap | null = null
  let audio: AudioContext | null = null
  let frame = 0

  // The image whole and centred on the background, never cropped.
  const draw = (): void => {
    if (!context) return
    context.fillStyle = BACKGROUND
    context.fillRect(0, 0, WIDTH, HEIGHT)
    if (image) {
      const scale = Math.min(WIDTH / image.width, HEIGHT / image.height)
      const width = Math.round(image.width * scale)
      const height = Math.round(image.height * scale)
      context.drawImage(image, Math.round((WIDTH - width) / 2), Math.round((HEIGHT - height) / 2), width, height)
    }
    // A canvas that does not change sends no frames: one corner pixel changes every time.
    frame++
    context.fillStyle = frame % 2 ? BACKGROUND : '#17181d'
    context.fillRect(0, 0, 1, 1)
  }

  const DEVICES = [
    { deviceId: 'notetaker-camera', groupId: 'notetaker', kind: 'videoinput', label: 'Notetaker picture' },
    { deviceId: 'notetaker-microphone', groupId: 'notetaker', kind: 'audioinput', label: 'Notetaker silence' },
    // The speaker stays, so the meeting still plays.
    { deviceId: 'default', groupId: 'notetaker-speaker', kind: 'audiooutput', label: 'Default' }
  ] as const

  // The track as the page expects a device's track: its label and device id.
  const dress = (track: MediaStreamTrack, kind: 'videoinput' | 'audioinput'): MediaStreamTrack => {
    const device = DEVICES.find((item) => item.kind === kind)!
    const settings = track.getSettings.bind(track)
    Object.defineProperty(track, 'label', { get: () => device.label, configurable: true })
    Object.defineProperty(track, 'getSettings', {
      value: () => ({ ...settings(), deviceId: device.deviceId, groupId: device.groupId }),
      configurable: true,
      writable: true
    })
    return track
  }

  const camera = (): MediaStreamTrack => {
    if (!canvas) {
      canvas = document.createElement('canvas')
      canvas.width = WIDTH
      canvas.height = HEIGHT
      context = canvas.getContext('2d')
      draw()
      setInterval(draw, 200)
    }
    return dress(canvas.captureStream(5).getVideoTracks()[0], 'videoinput')
  }

  const silence = (): MediaStreamTrack => {
    audio ??= new AudioContext()
    if (audio.state !== 'running') audio.resume().catch(() => {})
    const destination = audio.createMediaStreamDestination()
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    gain.gain.value = 0
    tone.connect(gain).connect(destination)
    tone.start()
    return dress(destination.stream.getAudioTracks()[0], 'audioinput')
  }

  // Never the real getUserMedia, for any constraint.
  const getUserMedia = async (constraints?: MediaStreamConstraints): Promise<MediaStream> => {
    const tracks: MediaStreamTrack[] = []
    if (constraints?.video) tracks.push(camera())
    if (constraints?.audio) tracks.push(silence())
    if (!tracks.length) throw new TypeError('At least one of audio and video must be requested')
    return new MediaStream(tracks)
  }
  const enumerateDevices = async (): Promise<MediaDeviceInfo[]> =>
    DEVICES.map((device) => ({ ...device, toJSON: () => ({ ...device }), getCapabilities: () => ({}) }) as unknown as MediaDeviceInfo)

  const define = (target: object, name: string, value: unknown): void => {
    Object.defineProperty(target, name, { value, writable: true, configurable: true })
  }
  for (const target of [MediaDevices.prototype, media]) {
    define(target, 'getUserMedia', getUserMedia)
    define(target, 'enumerateDevices', enumerateDevices)
  }
  // The old callback form: the same fake.
  const legacy = (
    constraints: MediaStreamConstraints,
    onStream: (stream: MediaStream) => void,
    onError: (error: unknown) => void
  ): void => {
    getUserMedia(constraints).then(onStream, onError)
  }
  for (const name of ['getUserMedia', 'webkitGetUserMedia']) define(Navigator.prototype, name, legacy)

  // From the bytes, so the page's content security policy for images does not apply.
  return (dataUrl) => {
    const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl)
    if (!match) return
    const text = atob(match[2])
    const bytes = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
    createImageBitmap(new Blob([bytes], { type: match[1] })).then(
      (next) => {
        image?.close()
        image = next
        draw()
      },
      () => {
        // Not an image: the camera keeps what it showed.
      }
    )
  }
}

const setImage = contextBridge.executeInMainWorld({ func: installCamera }) as (dataUrl: string) => void

const set = (dataUrl: unknown): void => {
  if (typeof dataUrl === 'string') setImage(dataUrl)
}
ipcRenderer.on(MEETING_PICTURE_SET, (_event, dataUrl: unknown) => set(dataUrl))
void ipcRenderer.invoke(MEETING_PICTURE_GET).then(set, () => {})
