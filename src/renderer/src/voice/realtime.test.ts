import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_VOICE, hasCodexSubscription, normalizeVoiceSettings, type CodexVoiceEvent } from '../../../shared/types'
import { startRealtime, voiceActionMessage } from './realtime'

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const events = { ready: vi.fn(), event: vi.fn(), disconnected: vi.fn() }
  const channel = { close: vi.fn(), readyState: 'open', onclose: () => {} }
  const stop = vi.fn()
  const speakVoice = vi.fn()
  const closeVoice = vi.fn()
  let emit: (event: CodexVoiceEvent) => void = vi.fn()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('workbench', {
    speakVoice, closeVoice,
    onVoiceEvent: (_id: string, listener: typeof emit) => {
      emit = listener
      return vi.fn()
    }
  })
  vi.stubGlobal('Audio', class { pause(): void {} })
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return channel }
    createOffer() { return new Promise(() => {}) }
    close(): void {}
  })
  const stream = { getTracks: () => [{ stop }], getAudioTracks: () => [] } as unknown as MediaStream
  const session = startRealtime(stream, events)
  return { events, channel, session, stop, emit, speakVoice, closeVoice }
}

it('only enables signed-in subscriptions and never migrates API opt-ins', () => {
  expect(DEFAULT_VOICE.conversationEngine).toBe('local')
  expect(normalizeVoiceSettings({ conversationEngine: 'openai' }).conversationEngine).toBe('local')
  expect(normalizeVoiceSettings({ conversationEngine: 'codex' }).conversationEngine).toBe('codex')
  expect(hasCodexSubscription({ signedIn: false, subscription: 'plus' })).toBe(false)
  for (const subscription of [null, 'free', 'chatgpt', 'unknown']) {
    expect(hasCodexSubscription({ signedIn: true, subscription })).toBe(false)
  }
  expect(hasCodexSubscription({ signedIn: true, subscription: 'plus' })).toBe(true)
})

it('keeps captions separate from actions and reports only explicit agent results', () => {
  const { events, channel, session, emit, speakVoice, closeVoice } = setup()
  emit({ type: 'talking', role: 'user' })
  emit({ type: 'transcript', role: 'user', text: 'What color suits Ocean?' })
  emit({ type: 'transcript', role: 'assistant', text: 'Teal.' })
  expect(speakVoice).not.toHaveBeenCalled()
  const action = { type: 'action', callId: 'call', task: 'Change the heading.', context: 'The name is Ocean.' } as const
  emit(action)
  expect(events.event.mock.calls.filter(([event]) => event.type === 'action')).toEqual([[action]])
  expect(voiceActionMessage(action)).toBe('Voice request\nChange the heading.\n\nConversation context\nThe name is Ocean.')
  session.report('Heading changed.')
  expect(speakVoice).toHaveBeenCalledWith(expect.any(String), 'Heading changed.')
  session.close()
  channel.onclose()
  expect(closeVoice).toHaveBeenCalledTimes(1)
  expect(events.disconnected).not.toHaveBeenCalled()
})

it('ends once on disconnect and drops late actions and results', () => {
  const { events, channel, stop, emit, session, speakVoice } = setup()
  emit({ type: 'closed' })
  channel.onclose()
  emit({ type: 'action', callId: 'call', task: 'late', context: '' })
  session.report('late')
  expect(events.disconnected).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(1)
  expect(events.event).not.toHaveBeenCalled()
  expect(speakVoice).not.toHaveBeenCalled()
})
