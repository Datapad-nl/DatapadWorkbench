import type { VoiceTask } from '../../../shared/types'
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

const phases = {
  sending: 'Sending request…', working: 'Working', approval: 'Needs approval',
  question: 'Needs your answer', completed: 'Reply ready', failed: 'Request failed', stopped: 'Stopped'
}

export function CodexVoicePanel({ stream, status, talking, caption, onEnd, task, agent, progress, onStop, fallback }: {
  stream: MediaStream | null
  status: VoiceUiStatus
  talking: boolean
  caption: string
  fallback?: { task: string; forward: () => void } | null
  task: VoiceTask | null
  agent: string
  progress: string
  onStop?: () => void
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
      {fallback && (
        <div className="mt-2 flex items-center justify-between gap-2 text-[12px]">
          <span className="min-w-0 line-clamp-3 break-words text-muted" title={fallback.task}>You said “{fallback.task}”</span>
          <button type="button" onClick={fallback.forward} className="shrink-0 rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-ink hover:bg-hover">Send to agent</button>
        </div>
      )}
      {(task || onStop) && (
        <div className="mt-3 flex items-center justify-between gap-3 border-t border-accent-line pt-2 text-[12px]">
          <div className="min-w-0">
            <div role="status" className="flex flex-wrap items-center gap-x-2">
              <span className="font-medium text-ink">{agent}</span>
              <span className="text-accent">{task ? phases[task.phase] : 'Working'}</span>
            </div>
            {task && <p className="mt-1 line-clamp-2 break-words text-ink" title={task.task}>{task.task}</p>}
            {progress && (!task || task.phase === 'working') && <p className="truncate text-muted">{progress}</p>}
          </div>
          {onStop && <button type="button" onClick={onStop} className="shrink-0 rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-ink hover:bg-hover">Stop task</button>}
        </div>
      )}
    </section>
  )
}
