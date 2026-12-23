import type { CodexVoiceEvent } from '../../../shared/types'

export { voiceActionMessage } from '../../../shared/voiceAction'

type Events = {
  ready: () => void
  event: (event: Exclude<CodexVoiceEvent, { type: 'closed' }>) => void
  disconnected: () => void
}

// OpenAI's remote audio track carries both conversation and spoken task results.
export function startRealtime(stream: MediaStream, events: Events, chatId = '') {
  const peer = new RTCPeerConnection()
  const audio = new Audio()
  const channel = peer.createDataChannel('oai-events')
  let closed = false
  let reconnect: number | undefined
  const id = crypto.randomUUID()
  const unsubscribe = window.workbench.onVoiceEvent(id, (event) => {
    if (closed) return
    if (event.type === 'closed') return fail()
    events.event(event)
  })
  const timeout = window.setTimeout(fail, 20000)

  function close(): void {
    if (closed) return
    closed = true
    window.clearTimeout(timeout)
    window.clearTimeout(reconnect)
    unsubscribe()
    window.workbench.closeVoice(id)
    channel.close()
    peer.close()
    audio.pause()
    audio.srcObject = null
    stream.getTracks().forEach((track) => track.stop())
  }

  function fail(): void {
    if (closed) return
    close()
    events.disconnected()
  }

  function report(text: string): void {
    if (!closed) window.workbench.speakVoice(id, text.slice(0, 12000))
  }

  peer.ontrack = ({ track }) => {
    if (closed) return
    audio.srcObject = new MediaStream([track])
    void audio.play().catch(fail)
  }
  peer.onconnectionstatechange = () => {
    window.clearTimeout(reconnect)
    if (peer.connectionState === 'disconnected') reconnect = window.setTimeout(fail, 8000)
    if (['failed', 'closed'].includes(peer.connectionState)) fail()
  }
  channel.onerror = channel.onclose = fail
  channel.onopen = () => {
    if (closed) return
    window.clearTimeout(timeout)
    events.ready()
  }
  async function connect(): Promise<void> {
    for (const track of stream.getAudioTracks()) peer.addTrack(track, stream)
    const offer = await peer.createOffer()
    if (closed) return
    await peer.setLocalDescription(offer)
    if (closed || !offer.sdp) return
    const sdp = await window.workbench.connectVoice(id, offer.sdp, chatId)
    if (!closed) await peer.setRemoteDescription({ type: 'answer', sdp })
  }
  void connect().catch(fail)
  function acknowledge(callId: string, accepted: boolean): void {
    if (!closed) window.workbench.acknowledgeVoice(id, callId, accepted)
  }

  function forward(generation: number): void {
    if (!closed) window.workbench.forwardVoice(id, generation)
  }
  return { close, report, acknowledge, forward }
}
