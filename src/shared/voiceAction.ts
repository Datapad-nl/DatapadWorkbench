import type { CodexVoiceEvent } from './types'

export function voiceActionMessage(action: Extract<CodexVoiceEvent, { type: 'action' }>): string {
  const task = 'Voice request\n' + action.task.trim()
  return action.context.trim() ? task + '\n\nConversation context\n' + action.context.trim() : task
}
