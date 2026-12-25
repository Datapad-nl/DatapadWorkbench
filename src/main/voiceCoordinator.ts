import type { Chat, ChatEvent, CodexVoiceEvent, VoiceTask } from '../shared/types'
import { plainReply, replySteps } from '../shared/steps'
import { voiceActionMessage } from '../shared/voiceAction'

type VoiceCall = {
  acknowledge(id: string, accepted: boolean, message?: string): void
  speak(text: string): void
}
type Send = (chatId: string, text: string) => Promise<{ done: Promise<Chat | null> }>
type Action = Extract<CodexVoiceEvent, { type: 'action' }>

// One coordinator per chat and client. A call may disappear while its turn keeps running.
export function voiceCoordinator(chatId: string, send: Send, busy = () => false) {
  let connection: { call: VoiceCall; publish: (state: VoiceTask) => void } | undefined
  let state: VoiceTask | undefined
  let waiting: 'approval' | 'question' | undefined
  const pending: string[] = []
  let speaking = false
  let latest: string | undefined
  let timer: ReturnType<typeof setTimeout>
  const running = new Map<string, VoiceTask>()
  const seen = new Set<string>()

  function publish(next: VoiceTask): void {
    state = next
    connection?.publish(next)
  }
  function flush(): void {
    if (!pending.length || !connection || speaking) return
    connection.call.speak(pending.splice(0).join('\n').slice(-16000))
  }
  function report(text: string): void {
    pending.push(text)
    if (pending.length > 4) pending.shift()
    flush()
  }
  function describe(): string {
    if (waiting) return waiting === 'approval' ? 'Waiting for approval in Workbench.' : 'The agent needs an answer in Workbench.'
    if (busy() || running.size) return 'Working on ' + (Array.from(running.values()).at(-1)?.task ?? 'the current chat turn')
    return state ? state.phase + ': ' + state.task : 'No active agent turn.'
  }
  async function dispatch(action: Action): Promise<void> {
    const current = connection
    if (!current || seen.has(action.callId)) return
    seen.add(action.callId)
    if (seen.size > 256) seen.delete(seen.values().next().value!)
    if (action.intent === 'status') {
      current.call.acknowledge(action.callId, true, 'Live status lookup only. No new work was sent.')
      report(describe())
      return
    }
    const task: VoiceTask = { id: action.callId, task: action.task, phase: 'sending' }
    running.set(task.id, task)
    latest = task.id
    publish(task)
    let accepted = false
    try {
      const turn = await send(chatId, voiceActionMessage(action))
      accepted = true
      if (connection === current) current.call.acknowledge(task.id, true)
      task.phase = waiting ?? 'working'
      if (state?.id === task.id) publish({ ...task })
      const saved = await turn.done
      // Steering can merge several requests into one final reply.
      if (latest !== task.id) return
      const last = saved?.messages.at(-1)
      const result = last?.role === 'assistant' && !last.fromBot ? plainReply(replySteps(last.content).at(-1) ?? '') : ''
      if (!result) throw new Error('Missing reply')
      const stopped = result === '(stopped)' || result === '(interrupted to steer)'
      publish({ ...task, phase: stopped ? 'stopped' : 'completed' })
      report(stopped ? 'The task stopped.' : result.slice(0, 12000))
    } catch {
      if (!accepted && connection === current) current.call.acknowledge(task.id, false)
      if (latest !== task.id) return
      publish({ ...task, phase: 'failed' })
      report(accepted ? 'The agent did not return a final answer. Check the chat.' : 'Could not send the request. Please try again.')
    } finally {
      running.delete(task.id)
    }
  }

  return {
    describe,
    attach(call: VoiceCall, update: (state: VoiceTask) => void) {
      if (connection) throw new Error('Voice already connected to this chat')
      const current = { call, publish: update }
      connection = current
      clearTimeout(timer)
      speaking = false
      if (state && (pending.length || running.size)) update(state)
      if (pending) timer = setTimeout(flush, 1500)
      return (event: CodexVoiceEvent) => {
        if (connection !== current) return
        if (event.type === 'closed') {
          connection = undefined
          clearTimeout(timer)
        } else if (event.type === 'action') void dispatch(event)
        else if (event.type === 'talking' || event.type === 'transcript') {
          clearTimeout(timer)
          speaking = true
          // Allow a conversational pause, with a bound for missing transcript endings.
          timer = setTimeout(() => {
            speaking = false
            flush()
          }, event.type === 'talking' ? 10000 : 850)
        }
      }
    },
    activity(event: ChatEvent) {
      if (!('chatId' in event) || event.chatId !== chatId) return
      const before = waiting
      if (event.type === 'permission') waiting = 'approval'
      else if (event.type === 'question') waiting = 'question'
      else if (['permission-clear', 'question-clear', 'done', 'error'].includes(event.type)) waiting = undefined
      if (before && !waiting) {
        const index = pending.findIndex(text => text === 'Waiting for approval in Workbench.' || text === 'The agent needs an answer in Workbench.')
        if (index >= 0) pending.splice(index, 1)
      }
      if (before === waiting || !state || !running.size) return
      publish({ ...state, phase: waiting ?? 'working' })
      if (waiting) report(describe())
    }
  }
}

export type VoiceCoordinator = ReturnType<typeof voiceCoordinator>
