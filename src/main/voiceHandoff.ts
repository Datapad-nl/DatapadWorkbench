// Some voice turns finish as speech alone even when the user explicitly addresses
// the agent. Give native delegation priority, then ask the same dispatcher to
// check the request. Never send a transcript directly to the project chat.
const addressesAgent = /^(?:(?:can|could|would|will) you )?(?:please )?(?:(?:ask|tell|have|get|instruct) (?:the |my |our )?(?:workbench |coding |project )?agents?\b|(?:send|pass|forward|delegate) .{1,160}? to (?:the |my |our )?(?:workbench |coding |project )?agents?\b|(?:vraag|zeg|laat) (?:de |mijn )?(?:workbench )?agents?\b)/i

export function voiceHandoff(recover: (input: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let delegated = false
  let speaking = false
  let delivered = false
  const history: { role: string; text: string }[] = []

  function cancel(): void {
    clearTimeout(timer)
    timer = undefined
  }

  return {
    userStarted() {
      if (speaking) return
      cancel()
      speaking = true
      delegated = false
      delivered = false
    },
    delegated() {
      delegated = true
      cancel()
    },
    transcript(role: 'user' | 'assistant', text: string) {
      if (role === 'user') speaking = false
      if (!text.trim()) return
      history.push({ role, text: text.trim().slice(0, 1500) })
      if (history.length > 8) history.shift()
      if (role !== 'user' || delegated || !addressesAgent.test(text.trim().replace(/[,.:!?]+/g, ''))) return
      const input = JSON.stringify(history)
      cancel()
      timer = setTimeout(() => {
        timer = undefined
        recover(input)
      }, 1800)
    },
    claim() {
      if (delivered) return false
      delivered = true
      cancel()
      return true
    },
    cancel
  }
}
