import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { voiceHandoff } from './voiceHandoff'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('recovers explicit agent requests with prior context, without forwarding conversation as tasks', () => {
  const recover = vi.fn()
  const call = voiceHandoff(recover)
  call.userStarted()
  call.transcript('user', 'Our project is called Ocean. What color suits it?')
  call.transcript('assistant', 'Teal.')
  vi.runAllTimers()
  expect(recover).toHaveBeenCalledTimes(1)
  recover.mockClear()
  call.userStarted()
  call.transcript('user', 'Please ask the agent to set the heading to that name.')
  vi.runAllTimers()
  expect(recover).toHaveBeenCalledTimes(1)
  expect(recover.mock.calls[0][0]).toContain('Ocean')
  expect(call.claim()).toBe(true)
  expect(call.claim()).toBe(false)
})

it('cancels a delayed check for interruption or session end', () => {
  for (const reason of ['userStarted', 'cancel'] as const) {
    const recover = vi.fn()
    const call = voiceHandoff(recover)
    call.userStarted()
    call.transcript('user', 'Ask the agent to test this.')
    call[reason]()
    vi.runAllTimers()
    expect(recover).not.toHaveBeenCalled()
  }
})

it('handles native handoffs before the final transcript and accepts the next request', () => {
  const recover = vi.fn()
  const call = voiceHandoff(recover)
  call.userStarted()
  call.delegated()
  call.userStarted()
  call.transcript('user', 'Tell the agent to use teal.')
  expect(call.claim()).toBe(true)
  expect(call.claim()).toBe(false)
  vi.runAllTimers()
  expect(recover).not.toHaveBeenCalled()
  call.userStarted()
  expect(call.claim()).toBe(true)
})

it('recovers a spoken promise without a tool call even after a handoff_request', () => {
  const recover = vi.fn()
  const call = voiceHandoff(recover)
  call.userStarted()
  call.transcript('user', 'Go ahead and do that.')
  call.delegated()
  call.transcript('assistant', 'I will prepare the Xcode instructions.')
  vi.advanceTimersByTime(4999)
  expect(recover).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(recover).toHaveBeenCalledOnce()
  const [history, turn] = recover.mock.calls[0]
  expect(history).toContain('Go ahead')
  call.userStarted()
  expect(call.claim(turn)).toBe(false)
  expect(call.claim()).toBe(true)
})

it('never runs a second check after the real tool arrives', () => {
  const recover = vi.fn()
  const call = voiceHandoff(recover)
  call.transcript('user', 'Research the API.')
  call.delegated()
  expect(call.claim()).toBe(true)
  vi.runAllTimers()
  expect(recover).not.toHaveBeenCalled()
})

it('allows a manual send only for the current unclaimed utterance', () => {
  const recover = vi.fn()
  const call = voiceHandoff(recover)
  call.transcript('user', 'Prepare the Xcode instructions')
  const candidate = call.candidate()!
  expect(candidate.task).toBe('Prepare the Xcode instructions')
  call.transcript('assistant', 'I will get started.')
  expect(call.claim(candidate.generation)).toBe(true)
  expect(call.claim()).toBe(false)
  vi.runAllTimers()
  expect(recover).not.toHaveBeenCalled()
  call.userStarted()
  expect(call.claim(candidate.generation)).toBe(false)
})
