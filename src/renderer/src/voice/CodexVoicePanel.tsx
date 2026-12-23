import { useEffect, useRef } from 'react'
import type { VoiceUiStatus } from './VoiceProvider'

function MicrophoneMeter({ stream }: { stream: MediaStream | null }): React.JSX.Element {
  const meter = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!stream || !meter.current) return
    const context = new AudioContext()
    const source = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    analyser.fftSize = 1024
    source.connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    const bars = Array.from(meter.current.children) as HTMLElement[]
    const levels = bars.map(() => 0)
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples)
      const energy = samples.reduce((sum, value) => sum + value * value, 0)
      levels.shift()
      levels.push(Math.min(1, Math.sqrt(energy / samples.length) * 9))
      bars.forEach((bar, i) => { bar.style.height = 3 + levels[i] * 25 + 'px' })
    }, 65)
    return () => {
      window.clearInterval(timer)
      source.disconnect()
      void context.close()
    }
  }, [stream])
  return (
    <div ref={meter} aria-hidden="true" className="flex h-8 items-center justify-center gap-[3px] text-accent">
      {Array.from({ length: 32 }, (_, i) => (
        <span key={i} className="h-[3px] w-[3px] rounded-full bg-current" />
      ))}
    </div>
  )
}

export function CodexVoicePanel({ stream, status, talking, caption, onEnd }: {
  stream: MediaStream | null
  status: VoiceUiStatus
  talking: boolean
  caption: string
  onEnd: () => void
}): React.JSX.Element {
  const label = !stream ? 'Connecting…' : talking ? 'You’re talking' :
    status === 'speaking' ? 'Speaking' : status === 'waiting' ? 'Working…' :
      status === 'transcribing' ? 'Transcribing…' : 'Listening'
  return (
    <section aria-label="Codex Voice" className="mb-3 rounded-xl border border-accent-line bg-accent-soft px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="font-medium text-ink">Codex Voice</span>
          <span role="status" className="text-accent">{label}</span>
        </div>
        <button type="button" onClick={onEnd} className="rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-[12px] text-ink hover:bg-hover">
          End conversation
        </button>
      </div>
      <MicrophoneMeter stream={stream} />
      {caption && <p className="mt-1 line-clamp-2 text-center text-[13px] break-words text-ink" title={caption}>{caption}</p>}
    </section>
  )
}
