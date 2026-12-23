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
  expect(recover).not.toHaveBeenCalled()
  call.userStarted()
  call.transcript('user', 'Please ask the agent to set the heading to that name.')
  vi.runAllTimers()
  expect(recover).toHaveBeenCalledTimes(1)
  expect(recover.mock.calls[0][0]).toContain('Ocean')
  expect(call.claim()).toBe(true)
  expect(call.claim()).toBe(false)
})

it('cancels a delayed check for native delegation, interruption or session end', () => {
  for (const reason of ['delegated', 'userStarted', 'cancel'] as const) {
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
