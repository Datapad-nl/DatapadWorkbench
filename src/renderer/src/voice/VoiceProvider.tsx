import { startRealtime } from './realtime'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { hasCodexSubscription, DEFAULT_VOICE, type VoiceTask, type VoiceModelStatus, type VoiceSettings } from '../../../shared/types'
import { shouldAnnounceProgress, STILL_ON_IT_SPEECH, useChatProgress } from '../progress'
import { useStreams, useWorkspace } from '../workspace'
import {
  dropSpokenUserEcho,
  echoesUserRequest,
  isAsideSpeaking,
  isSpeaking,
  openLiveMicStream,
  primeTtsOutput,
  releaseAudio,
  resetSpokenLog,
  resetVoiceMotion,
  speakableText,
  speakAside,
  speakText,
  speechLanguage,
  stopAside,
  warmAsideVoice,
  warmAudioOutput,
  textLanguage,
  startRecorder,
  stopSpeaking,
  takeSpeakableDelta,
  transcribePcm,
  isJunkTranscript,
  leftoverSpeak,
  type PcmClip,
  type Recorder
} from './engine'

export type VoiceUiStatus = 'idle' | 'loading' | 'listening' | 'transcribing' | 'waiting' | 'speaking' | 'error'

type ListenOptions = { preserveSpeech?: boolean; context?: AudioContext; stream?: MediaStream }

type VoiceContextValue = {
  enabled: boolean
  conversation: boolean
  codexVoice: boolean
  codexStream: MediaStream | null
  live: boolean
  userTalking: boolean
  status: VoiceUiStatus
  error: string | null
  model: VoiceModelStatus
  pendingTranscript: string | null
  fallback: { task: string; forward: () => void } | null
  voiceTask: VoiceTask | null
  caption: string
  consumeTranscript: () => void
  toggleListen: () => void
  toggleConversation: () => void
  stopAll: () => void
  speaks: boolean
  replyMuted: boolean
  muteReply: () => void
}

const VoiceContext = createContext<VoiceContextValue | null>(null)

const emptyModel: VoiceModelStatus = {
  state: 'idle',
  error: null,
  file: null,
  filesDone: 0,
  filesTotal: 0
}

export function VoiceProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const { settings, activeChatId, chatsById, sendMessage } = useWorkspace()
  const streams = useStreams()
  const activeStreaming = Boolean(activeChatId && streams[activeChatId]?.status === 'streaming')
  const progress = useChatProgress(activeChatId, activeStreaming)
  const voice: VoiceSettings = settings?.voice ?? DEFAULT_VOICE
  const [status, setStatusState] = useState<VoiceUiStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [model, setModel] = useState<VoiceModelStatus>(emptyModel)
  const [pendingTranscript, setPendingTranscript] = useState<string | null>(null)
  const [caption, setCaption] = useState('')
  const [live, setLive] = useState(false)
  const [userTalking, setUserTalking] = useState(false)
  const [replyMuted, setReplyMuted] = useState(false)
  const realtime = useRef<ReturnType<typeof startRealtime> | null>(null)
  const [codexStream, setCodexStream] = useState<MediaStream | null>(null)
  const [fallback, setFallback] = useState<VoiceContextValue['fallback']>(null)
  const fallbackTimer = useRef<number | undefined>(undefined)
  const clearFallback = useCallback(() => {
    window.clearTimeout(fallbackTimer.current)
    setFallback(null)
  }, [])
  const [voiceTask, setVoiceTask] = useState<VoiceTask | null>(null)
  const recorder = useRef<Recorder | null>(null)
  const liveRef = useRef(false)
  /** The running conversation, so main can drop what was said in it once it ends. */
  const conversationId = useRef<string | null>(null)
  const levelFrame = useRef(0)
  const pendingLevel = useRef({ heard: false, silentFor: 0 })
  const primedChats = useRef(new Set<string>())
  const clipBusy = useRef<object | null>(null)
  /** Settles when the last clip in line has been handled. */
  const clipLine = useRef<Promise<void>>(Promise.resolve())
  const listenLock = useRef<object | null>(null)
  /** Bumped by stopAll. Work that started under an older session drops its result. */
  const micSession = useRef(0)
  const startListenRef = useRef<(opts?: ListenOptions) => Promise<void>>(async () => undefined)
  const awaitingReply = useRef(false)
  const speakEpoch = useRef(0)
  const statusRef = useRef<VoiceUiStatus>('idle')
  const voiceRef = useRef(voice)
  const activeChatIdRef = useRef(activeChatId)
  const streamsRef = useRef(streams)
  const chatsByIdRef = useRef(chatsById)
  const progressRef = useRef(progress)
  const userTalkingRef = useRef(false)
  const replyAt = useRef(0)
  const announcedAt = useRef(0)
  const announcedKey = useRef('')
  const speakableLen = useRef(0)
  const turnChat = useRef<string | null>(null)

  voiceRef.current = voice
  activeChatIdRef.current = activeChatId
  streamsRef.current = streams
  chatsByIdRef.current = chatsById
  progressRef.current = progress
  userTalkingRef.current = userTalking

  // The ref changes with the state, so code that reads it before the next render sees the new status.
  const setStatus = useCallback((next: VoiceUiStatus) => {
    statusRef.current = next
    setStatusState(next)
  }, [])

  // Main pushes every status change, so pushes are the one writer. The first read only fills in until one arrives.
  useEffect(() => {
    let pushed = false
    const off = window.workbench.onVoiceModelStatus((next) => {
      pushed = true
      setModel(next)
    })
    void window.workbench.getVoiceModelStatus().then((next) => {
      if (!pushed) setModel(next)
    })
    return off
  }, [])

  useEffect(() => {
    setReplyMuted(activeChatId ? speechState(activeChatId).silenced : false)
  }, [activeChatId])

  const muteReply = useCallback(() => {
    const chatId = activeChatIdRef.current
    if (!chatId) return
    const spoken = speechState(chatId)
    spoken.silenced = !spoken.silenced
    setReplyMuted(spoken.silenced)
    if (!spoken.silenced) return
    speakEpoch.current += 1
    stopAside()
    stopSpeaking()
    if (statusRef.current === 'speaking') {
      // Muting a finished reply ends the turn; its own settle is cancelled with the speech.
      if (streamsRef.current[chatId]?.status === 'streaming') {
        setStatus('waiting')
      } else {
        awaitingReply.current = false
        setStatus(recorder.current ? 'listening' : 'idle')
      }
    }
  }, [setStatus])

  useEffect(() => {
    if (!activeChatId) return
    if (primedChats.current.has(activeChatId)) return
    primedChats.current.add(activeChatId)
    const last = chatsById[activeChatId]?.messages.at(-1)
    if (last?.role === 'assistant' && !last.fromBot?.pending) speechState(activeChatId).ids.add(last.id)
  }, [activeChatId, chatsById])

  // A deleted chat leaves chatsById, and its speech state goes with it.
  useEffect(() => {
    for (const chatId of speechByChat.keys()) {
      if (!chatsById[chatId]) speechByChat.delete(chatId)
    }
    for (const chatId of primedChats.current) {
      if (!chatsById[chatId]) primedChats.current.delete(chatId)
    }
  }, [chatsById])

  const stopAll = useCallback(() => {
    realtime.current?.close()
    realtime.current = null
    setCodexStream(null)
    clearFallback()
    setVoiceTask(null)
    micSession.current += 1
    // A correction said during the conversation would otherwise go out once the running turn ends.
    if (conversationId.current) void window.workbench.endConversation(conversationId.current)
    conversationId.current = null
    liveRef.current = false
    awaitingReply.current = false
    clipBusy.current = null
    // Clips still in line belong to the old session and drop themselves. New ones need not wait for them.
    clipLine.current = Promise.resolve()
    listenLock.current = null
    cancelAnimationFrame(levelFrame.current)
    levelFrame.current = 0
    setCaption('')
    setLive(false)
    setUserTalking(false)
    resetVoiceMotion()
    speakEpoch.current += 1
    stopAside()
    stopSpeaking()
    releaseAudio()
    // Spoken replies would pick the stream up again at its next words. The next turn speaks as usual.
    const chatId = activeChatIdRef.current
    if (
      chatId &&
      streamsRef.current[chatId]?.status === 'streaming' &&
      voiceRef.current.enabled &&
      voiceRef.current.speakReplies
    ) {
      speechState(chatId).silenced = true
      setReplyMuted(true)
    }
    const current = recorder.current
    recorder.current = null
    if (current) void current.stop()
    setStatus('idle')
  }, [clearFallback, setStatus])

  const handleClip = useCallback(async (clip: PcmClip, session: number, source?: Recorder) => {
    if (source && recorder.current === source) recorder.current = null
    // A clip that ends while an earlier one is still being handled waits its turn.
    const earlier = clipLine.current
    let done = (): void => undefined
    clipLine.current = new Promise<void>((resolve) => {
      done = resolve
    })
    await earlier
    if (session !== micSession.current) {
      done()
      return
    }
    const busy = {}
    clipBusy.current = busy
    const stale = (): boolean => session !== micSession.current
    cancelAnimationFrame(levelFrame.current)
    levelFrame.current = 0
    setUserTalking(false)
    const looping = liveRef.current
    const talking = isSpeaking() || statusRef.current === 'speaking' || awaitingReply.current
    try {
      if (clip.samples.length < SAMPLE_FLOOR) {
        if (looping) {
          if (!talking) setStatus('idle')
          return
        }
        setError("Didn't catch that")
        setStatus('idle')
        return
      }
      if (!talking) setStatus('transcribing')
      const text = await transcribePcm(clip.samples, clip.sampleRate, clip.heardSpeech)
      if (stale()) return
      const spoken = activeChatIdRef.current ? heardText(activeChatIdRef.current) : progressSpokenText
      const bargeIn = looping && talking
      const leftover = text.replace(/\s+/g, ' ').trim()
      setCaption('')
      if (!leftover && !text) {
        if (!looping) setError("Didn't catch that")
        if (!talking) setStatus('idle')
        return
      }
      if (!leftover || isJunkTranscript(leftover)) {
        if (!talking) setStatus('idle')
        return
      }
      if (bargeIn && isLikelyEcho(leftover, spoken)) {
        return
      }
      setError(null)
      const currentVoice = voiceRef.current
      const chatId = activeChatIdRef.current
      const shouldSend = (looping || currentVoice.autoSend || currentVoice.conversation) && chatId
      if (shouldSend) {
        if (looping) {
          awaitingReply.current = true
          stopAside()
          stopSpeaking()
          speakEpoch.current += 1
        }
        const conversation = looping ? (conversationId.current ?? undefined) : undefined
        const sent = await sendMessage(chatId, leftover, undefined, undefined, conversation)
        if (stale()) return
        if (!looping) {
          setStatus('idle')
        } else if (!sent) {
          // The chat shows the error. The turn is over, so the loop listens again.
          awaitingReply.current = false
          setStatus('idle')
        } else if (awaitingReply.current && statusRef.current !== 'speaking') {
          // A quick reply can already be speaking or done by the time the send resolves.
          setStatus('waiting')
        }
        return
      }
      setPendingTranscript(leftover)
      setStatus('idle')
    } catch (err) {
      if (stale()) return
      const message = err instanceof Error ? err.message : 'Could not transcribe'
      setError(/bad_alloc|session/i.test(message) ? 'Speech engine ran out of memory. Pause, then try again.' : message)
      setStatus('error')
    } finally {
      if (clipBusy.current === busy) clipBusy.current = null
      done()
      if (liveRef.current && !stale()) {
        // An open mic with nothing else going on shows as listening, as it did when the mic reopened.
        // With no mic, startListen would skip a listening or transcribing status.
        const current = statusRef.current
        if (current === 'idle' || current === 'listening' || current === 'transcribing' || current === 'error') {
          setStatus(recorder.current ? 'listening' : 'idle')
        }
        if (!recorder.current) void startListenRef.current({ preserveSpeech: true })
      }
    }
  }, [sendMessage, setStatus])

  const startListen = useCallback(async (opts?: ListenOptions) => {
    if (liveRef.current && voiceRef.current.conversationEngine === 'codex') return
    if (opts?.stream) {
      if (recorder.current) {
        const previous = recorder.current
        recorder.current = null
        void previous.stop()
      }
    } else if (recorder.current || listenLock.current) {
      return
    } else if (statusRef.current === 'listening' || statusRef.current === 'transcribing') {
      return
    }
    if (!opts?.preserveSpeech) {
      speakEpoch.current += 1
      stopAside()
      stopSpeaking()
    }
    const session = micSession.current
    const lock = {}
    listenLock.current = lock
    setError(null)
    // A mic that reopens during a reply keeps the reply's status.
    if (statusRef.current !== 'speaking' && statusRef.current !== 'waiting') setStatus('loading')
    // A conversation keeps one mic open from clip to clip, so nothing said between two clips is lost.
    const continuous = liveRef.current
    try {
      const rec: Recorder = await startRecorder({
        context: opts?.context,
        stream: opts?.stream,
        deviceId: voiceRef.current.micDeviceId || undefined,
        onLevel: (_rms, silentFor, heard) => {
          pendingLevel.current = { heard, silentFor }
          if (levelFrame.current) return
          levelFrame.current = requestAnimationFrame(() => {
            levelFrame.current = 0
            const next = pendingLevel.current
            setUserTalking(next.heard && next.silentFor < 320)
          })
        },
        idleStop: true,
        continuous,
        onAutoStop: (clip) => {
          // A continuous recorder is still open after a clip, so it stays the current one.
          void handleClip(clip, session, continuous ? undefined : rec)
        }
      })
      if (session !== micSession.current) {
        void rec.stop()
        return
      }
      // Another start can finish while this one awaited, and its recorder must not stay open.
      // The cast undoes narrowing from before the await.
      const previous = recorder.current as Recorder | null
      recorder.current = rec
      if (previous) void previous.stop()
      if (statusRef.current !== 'speaking' && statusRef.current !== 'waiting') setStatus('listening')
      // The status push updates the model state; this only starts the download.
      void window.workbench.ensureVoiceModel().catch(() => undefined)
    } catch (err) {
      if (session !== micSession.current) return
      liveRef.current = false
      setLive(false)
      setError(err instanceof Error ? err.message : 'Could not start the microphone')
      setStatus('error')
    } finally {
      if (listenLock.current === lock) listenLock.current = null
    }
  }, [handleClip, setStatus])
  startListenRef.current = startListen

  const toggleConversation = useCallback(() => {
    if (liveRef.current) {
      // Ending the conversation drops the clip in progress, any reply still playing, and corrections not yet sent.
      stopAll()
      return
    }
    if (recorder.current || listenLock.current || clipBusy.current) stopAll()
    liveRef.current = true
    conversationId.current = crypto.randomUUID()
    setCaption('')
    setLive(true)
    setError(null)
    setStatus('loading')
    const current = voiceRef.current
    if (current.conversationEngine === 'codex') {
      stopAside()
      stopSpeaking()
      speakEpoch.current += 1
    } else primeTtsOutput()
    const session = micSession.current
    // Live mode speaks and sends on its own, so saved settings stay as the user left them and a reload
    // does not keep speaking or sending after the conversation ended.
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('This window cannot access the microphone')
        }
        const stream = await openLiveMicStream(current.micDeviceId || undefined)
        if (!liveRef.current || session !== micSession.current) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        if (current.conversationEngine === 'codex') {
          const chatId = activeChatIdRef.current
          if (!chatId) {
            stream.getTracks().forEach(track => track.stop())
            throw new Error('Open a chat before starting voice.')
          }
          const id = conversationId.current
          if (!hasCodexSubscription(settings?.codex) || !id) {
            stream.getTracks().forEach((track) => track.stop())
            throw new Error('Sign in to Codex with a ChatGPT subscription to use voice.')
          }
          realtime.current = startRealtime(stream, {
            ready: () => {
              setCodexStream(stream)
              setStatus('listening')
            },
            event: (event) => {
              if (session !== micSession.current || chatId !== activeChatIdRef.current) return
              if (event.type === 'routed') {
                clearFallback()
                return
              }
              if (event.type === 'candidate') {
                clearFallback()
                fallbackTimer.current = window.setTimeout(() => setFallback({
                  task: event.task,
                  forward: () => {
                    clearFallback()
                    realtime.current?.forward(event.generation)
                  }
                }), 3000)
                return
              }
              if (event.type === 'talking') {
                if (event.role === 'user') clearFallback()
                setUserTalking(event.role === 'user')
                setStatus(event.role === 'user' ? 'listening' : 'speaking')
                return
              }
              if (event.type === 'transcript') {
                setUserTalking(false)
                if (event.text.trim()) setCaption(event.text.trim())
                if (event.role === 'assistant') setStatus('listening')
                return
              }
              if (event.type === 'task') {
                if (event.state.phase === 'sending') clearFallback()
                setVoiceTask(event.state)
              }
            },
            disconnected: () => {
              stopAll()
              setError('Codex Voice disconnected. Start a new conversation to reconnect.')
              setStatus('error')
            }
          }, chatId)
          return
        }
        await startListen({ preserveSpeech: true, stream })
      } catch (err) {
        console.error('conversation mic', err)
        if (session !== micSession.current) return
        liveRef.current = false
        setLive(false)
        setError(err instanceof Error ? err.message : 'Could not start the microphone')
        setStatus('error')
      }
    })()
  }, [clearFallback, setStatus, startListen, stopAll, settings?.codex])

  const toggleListen = useCallback(() => {
    if (liveRef.current || voiceRef.current.conversation) {
      toggleConversation()
      return
    }
    if (statusRef.current === 'listening') {
      const current = recorder.current
      recorder.current = null
      if (current) {
        const session = micSession.current
        void current.stop().then((clip) => handleClip(clip, session))
        return
      }
      setStatus('idle')
      return
    }
    if (statusRef.current === 'transcribing') return
    void startListen()
  }, [handleClip, setStatus, startListen, toggleConversation])

  // Only the open chat is read aloud, so switching chats ends the old chat's speech and turn.
  const spokenChat = useRef(activeChatId)
  useEffect(() => {
    if (spokenChat.current === activeChatId) return
    spokenChat.current = activeChatId
    if (liveRef.current && voiceRef.current.conversationEngine === 'codex') stopAll()
    speakEpoch.current += 1
    stopAside()
    stopSpeaking()
    awaitingReply.current = false
    if (statusRef.current === 'speaking' || statusRef.current === 'waiting') {
      setStatus(recorder.current ? 'listening' : 'idle')
    }
  }, [activeChatId, setStatus, stopAll])

  useEffect(() => {
    const shouldSpeak = liveRef.current || (voice.enabled && voice.speakReplies)
    if (!shouldSpeak || !activeChatId) return
    const spoken = speechState(activeChatId)

    const stream = streams[activeChatId]
    if (liveRef.current && voice.conversationEngine === 'codex') {
      if (stream?.status === 'streaming') return
      const messages = chatsById[activeChatId]?.messages
      const last = messages?.at(-1)
      if (last?.role === 'assistant' && !last.fromBot?.pending) spoken.ids.add(last.id)
      return
    }
    if (stream?.status === 'streaming') {
      if (!spoken.hearing) {
        spoken.hearing = true
        // A new turn. The last reply's text no longer prefixes the draft, and its chunks may be said again.
        spoken.plain = ''
        spoken.draftLen = 0
        resetSpokenLog()
        // The last reply would hold this one back until it finished. The new request wins.
        if (isSpeaking()) {
          speakEpoch.current += 1
          stopSpeaking()
          if (statusRef.current === 'speaking') setStatus('waiting')
        }
        if (spoken.silenced) {
          spoken.silenced = false
          setReplyMuted(false)
        }
      }
      if (stream.draft.length < spoken.draftLen) {
        spoken.plain = ''
        spoken.draftLen = 0
        spoken.ids.clear()
        spoken.silenced = false
        setReplyMuted(false)
        resetSpokenLog()
        speakEpoch.current += 1
        stopSpeaking()
      }
      spoken.draftLen = stream.draft.length
      if (spoken.silenced) {
        if (isSpeaking()) {
          speakEpoch.current += 1
          stopSpeaking()
        }
        if (statusRef.current === 'speaking') setStatus('waiting')
        return
      }
      const raw = dropSpokenUserEcho(
        speakableText(stream.draft),
        latestUserText(chatsById[activeChatId]?.messages)
      )
      if (!raw) return
      // Wait until there is enough text to tell the language, so the first sentence gets the right accent.
      if (!spoken.plain && voice.language === 'auto' && textLanguage(raw) === 'unknown') return
      const { speak, consumed } = takeSpeakableDelta(raw, spoken.plain, false)
      if (!speak) return
      spoken.plain = consumed
      setStatus('speaking')
      void speakText(speak, voice, { append: true, lang: speechLanguage(raw, voice) }).catch((err) => {
        if (streamsRef.current[activeChatId]?.status !== 'streaming') return
        setError(err instanceof Error ? err.message : 'Could not speak')
        setStatus('error')
      })
      return
    }

    spoken.hearing = false
    const chat = chatsById[activeChatId]
    const last = chat?.messages.at(-1)
    if (stream?.status === 'error') {
      const epoch = ++speakEpoch.current
      void speakText('', voice, { append: true }).finally(() => {
        if (epoch !== speakEpoch.current) return
        // The turn failed, so it is over: stop waiting for a reply and keep the loop listening.
        awaitingReply.current = false
        if (statusRef.current === 'speaking' || statusRef.current === 'waiting') {
          setStatus(recorder.current ? 'listening' : 'idle')
        }
        if (liveRef.current && !recorder.current) void startListen({ preserveSpeech: true })
      })
      return
    }
    // A bot's "On it." is not said: its answer takes the same message's place and is said then.
    if (!last || last.role !== 'assistant' || last.fromBot?.pending || spoken.ids.has(last.id)) {
      // A turn that ended with no new reply, such as a stopped chat, also ends the wait.
      if (awaitingReply.current && statusRef.current === 'waiting') {
        awaitingReply.current = false
        setStatus(recorder.current ? 'listening' : 'idle')
      }
      return
    }
    spoken.ids.add(last.id)
    const userText = latestUserText(chat?.messages)
    const raw = dropSpokenUserEcho(speakableText(last.content), userText, true)
    const full = spoken.silenced ? '' : raw
    const prior = spoken.plain
    const speak = leftoverSpeak(full, prior)
    spoken.plain = full.replace(/\s+/g, ' ').trim()
    spoken.draftLen = 0
    const epoch = ++speakEpoch.current
    const run = speak
      ? speakText(speak, voice, { append: Boolean(prior.trim()), lang: speechLanguage(full, voice) })
      : speakText('', voice, { append: true })
    if (speak) setStatus('speaking')
    void run
      .catch((err) => {
        if (epoch !== speakEpoch.current) return
        setError(err instanceof Error ? err.message : 'Could not speak')
        setStatus('error')
      })
      .finally(() => {
        if (epoch !== speakEpoch.current) return
        awaitingReply.current = false
        if (statusRef.current === 'speaking' || statusRef.current === 'waiting') {
          setStatus(recorder.current ? 'listening' : 'idle')
        }
        if (liveRef.current) {
          if (!recorder.current) void startListen({ preserveSpeech: true })
          return
        }
        if (voiceRef.current.handsFree && voiceRef.current.enabled && statusRef.current !== 'listening') {
          void startListen()
        }
      })
  }, [activeChatId, chatsById, setStatus, startListen, streams, voice])

  useEffect(() => {
    const timer = window.setInterval(() => {
      const chatId = activeChatIdRef.current
      const voiceNow = voiceRef.current
      const shouldSpeak = liveRef.current || (voiceNow.enabled && voiceNow.speakReplies)
      if ((liveRef.current && voiceNow.conversationEngine === 'codex') || !chatId || !shouldSpeak) return
      const stream = streamsRef.current[chatId]
      if (stream?.status !== 'streaming') {
        turnChat.current = null
        return
      }
      const speakable = speakableText(stream.draft)
      // A shorter draft means a new turn began between two ticks.
      if (turnChat.current !== chatId || speakable.length < speakableLen.current) {
        turnChat.current = chatId
        replyAt.current = Date.now()
        announcedAt.current = 0
        announcedKey.current = ''
        speakableLen.current = 0
      }
      if (speakable.length > speakableLen.current) {
        speakableLen.current = speakable.length
        replyAt.current = Date.now()
      }
      if (speechState(chatId).silenced) return
      const cue = progressRef.current
      const userText = latestUserText(chatsByIdRef.current[chatId]?.messages)
      const echoesUser = echoesUserRequest(cue.speech, userText) || echoesUserRequest(cue.label, userText)
      const userBusy =
        userTalkingRef.current ||
        clipBusy.current !== null ||
        statusRef.current === 'listening' ||
        statusRef.current === 'transcribing'
      if (
        !shouldAnnounceProgress({
          now: Date.now(),
          replyAt: replyAt.current,
          announcedAt: announcedAt.current,
          lastKey: announcedKey.current,
          key: cue.key,
          speaking: isAsideSpeaking(),
          userBusy,
          echoesUser
        })
      ) {
        return
      }
      const speech = echoesUser ? STILL_ON_IT_SPEECH : cue.speech
      announcedAt.current = Date.now()
      announcedKey.current = cue.key
      progressSpokenText = `${progressSpokenText} ${speech}`.trim().slice(-2000)
      const epoch = speakEpoch.current
      setStatus('speaking')
      void speakAside(speech, voiceNow)
        .catch((err) => {
          if (epoch !== speakEpoch.current) return
          if (streamsRef.current[chatId]?.status !== 'streaming') return
          setError(err instanceof Error ? err.message : 'Could not speak')
          setStatus('error')
        })
        .finally(() => {
          if (epoch !== speakEpoch.current) return
          if (streamsRef.current[chatId]?.status !== 'streaming') return
          if (statusRef.current === 'speaking' && !isSpeaking() && !isAsideSpeaking()) setStatus('waiting')
        })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [setStatus])

  // Voice runs on timers and animation frames, which the window slows or stops when it is hidden.
  const voiceActive =
    live || (status !== 'idle' && status !== 'error') || (activeStreaming && voice.enabled && voice.speakReplies)
  useEffect(() => {
    window.workbench.setVoiceActive(voiceActive)
  }, [voiceActive])

  const wasEnabled = useRef(voice.enabled)
  useEffect(() => {
    if (wasEnabled.current && !voice.enabled) stopAll()
    wasEnabled.current = voice.enabled
  }, [stopAll, voice.enabled])

  const previousEngine = useRef(voice.conversationEngine)
  useEffect(() => {
    if (previousEngine.current !== voice.conversationEngine && liveRef.current) stopAll()
    previousEngine.current = voice.conversationEngine
  }, [voice.conversationEngine, stopAll])

  const wasConversation = useRef(voice.conversation)
  useEffect(() => {
    if (wasConversation.current && !voice.conversation && liveRef.current) {
      stopAll()
    }
    wasConversation.current = voice.conversation
  }, [stopAll, voice.conversation])

  useEffect(() => {
    if (!recorder.current || !liveRef.current) return
    const current = recorder.current
    recorder.current = null
    void current.stop()
    // startListen skips a 'listening' status, which here belongs to the mic just closed.
    if (statusRef.current === 'listening') setStatus('loading')
    void startListen({ preserveSpeech: true })
  }, [setStatus, startListen, voice.micDeviceId])

  useEffect(() => () => stopAll(), [stopAll])

  useEffect(() => {
    if (!voice.enabled) return
    // Audio starts up while the app is idle, so the first spoken reply does not stall the window.
    const idle = requestIdleCallback(warmAudioOutput, { timeout: 5000 })
    void window.workbench.ensureVoiceModel().then((next) => {
      if (next.state === 'ready') warmAsideVoice()
    })
    return () => cancelIdleCallback(idle)
  }, [voice.enabled])

  const consumeTranscript = useCallback(() => setPendingTranscript(null), [])

  const codexVoice = voice.conversationEngine === 'codex'
  const value = useMemo<VoiceContextValue>(
    () => ({
      enabled: voice.enabled,
      conversation: voice.conversation,
      codexVoice,
      codexStream,
      live,
      userTalking,
      status,
      error,
      model,
      pendingTranscript,
      fallback,
      voiceTask,
      caption,
      consumeTranscript,
      toggleListen,
      toggleConversation,
      stopAll,
      speaks: live ? !codexVoice : voice.enabled && voice.speakReplies,
      // Muting lasts one request. Once it is over there is nothing left to mute.
      replyMuted: replyMuted && activeStreaming,
      muteReply
    }),
    [
      activeStreaming,
      codexVoice,
      codexStream,
      fallback,
      voiceTask,
      caption,
      consumeTranscript,
      error,
      live,
      model,
      muteReply,
      pendingTranscript,
      replyMuted,
      status,
      toggleConversation,
      toggleListen,
      stopAll,
      userTalking,
      voice.conversation,
      voice.enabled,
      voice.speakReplies
    ]
  )

  return <VoiceContext.Provider value={value}>{children}</VoiceContext.Provider>
}

type ChatSpeech = {
  plain: string
  ids: Set<string>
  draftLen: number
  silenced: boolean
  hearing: boolean
}

const speechByChat = new Map<string, ChatSpeech>()
let progressSpokenText = ''

function speechState(chatId: string): ChatSpeech {
  let state = speechByChat.get(chatId)
  if (!state) {
    state = { plain: '', ids: new Set(), draftLen: 0, silenced: false, hearing: false }
    speechByChat.set(chatId, state)
  }
  return state
}

function heardText(chatId: string): string {
  return `${speechState(chatId).plain} ${progressSpokenText}`.trim()
}

function latestUserText(messages: { role: string; content: string }[] | undefined): string {
  if (!messages) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return speakableText(messages[i].content)
  }
  return ''
}

const SAMPLE_FLOOR = 1600

function isLikelyEcho(transcript: string, spoken: string): boolean {
  const a = transcript.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const b = spoken.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  if (!a || !b) return false
  if (a.length >= 8 && b.includes(a)) return true
  const words = a.split(' ').filter((word) => word.length > 2)
  if (words.length < 3) return false
  const spokenWords = new Set(b.split(' '))
  const overlap = words.filter((word) => spokenWords.has(word)).length
  return overlap / words.length >= 0.55
}

export function useVoice(): VoiceContextValue {
  const value = useContext(VoiceContext)
  if (!value) {
    return {
      enabled: false,
      conversation: false,
      codexVoice: false,
      codexStream: null,
      live: false,
      userTalking: false,
      status: 'idle',
      error: null,
      model: emptyModel,
      pendingTranscript: null,
      fallback: null,
      voiceTask: null,
      caption: '',
      consumeTranscript: () => undefined,
      toggleListen: () => undefined,
      toggleConversation: () => undefined,
      stopAll: () => undefined,
      speaks: false,
      replyMuted: false,
      muteReply: () => undefined
    }
  }
  return value
}
