// Give the native handoff first chance, then ask the dispatcher to classify the
// utterance. A native handoff request alone is not proof of tool execution.
export function voiceHandoff(recover: (input: string, generation: number) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let delegated = false
  let speaking = false
  let delivered = false
  let generation = 0
  let checked = false
  const history: { role: string; text: string }[] = []

  function cancel(): void {
    clearTimeout(timer)
    timer = undefined
  }
  function schedule(): void {
    cancel()
    if (delivered || checked || speaking || !history.length) return
    timer = setTimeout(() => {
      checked = true
      recover(JSON.stringify(history), generation)
    }, delegated ? 5000 : 1200)
  }
  function begin(): void {
    cancel()
    speaking = true
    delegated = false
    delivered = false
    checked = false
    generation++
  }

  return {
    userStarted() {
      if (!speaking) begin()
    },
    delegated() {
      if (!delegated) {
        delegated = true
        schedule()
      }
    },
    transcript(role: 'user' | 'assistant', text: string) {
      if (role === 'user') {
        if (!speaking) begin()
        speaking = false
      }
      if (!text.trim()) return
      history.push({ role, text: text.trim().slice(0, 3000) })
      if (history.length > 10) history.shift()
      if (role === 'user') schedule()
    },
    candidate() {
      const last = history.at(-1)
      if (delivered || speaking || last?.role !== 'user') return
      return { generation, task: last.text, context: history.slice(0, -1).map(item => item.role + ': ' + item.text).join('\n').slice(-3000) }
    },
    claim(turn = generation) {
      if (delivered || turn !== generation) return false
      delivered = true
      cancel()
      return true
    },
    cancel
  }
}
