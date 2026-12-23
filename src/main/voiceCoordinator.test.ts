import { afterEach, expect, it, vi } from 'vitest'
import type { Chat } from '../shared/types'
import { voiceCoordinator } from './voiceCoordinator'

afterEach(() => vi.useRealTimers())
const action = { type: 'action', task: 'Research Xcode', context: '', callId: '1' } as const
const reply = { messages: [{ role: 'assistant', content: 'Reading<!--step-->Use the team selector.' }] } as Chat
function setup() {
  let finish!: (chat: Chat | null) => void
  const done = new Promise<Chat | null>(resolve => { finish = resolve })
  const send = vi.fn(async () => ({ done }))
  const coordinator = voiceCoordinator('chat', send)
  const call = { acknowledge: vi.fn(), speak: vi.fn() }
  const update = vi.fn()
  const receive = coordinator.attach(call, update)
  return { send, coordinator, finish, call, update, receive }
}

it('waits for acceptance and pauses speech until the conversation is quiet', async () => {
  vi.useFakeTimers()
  const { receive, call, update, finish, send } = setup()
  receive(action)
  receive(action)
  expect(call.acknowledge).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(send).toHaveBeenCalledOnce()
  expect(call.acknowledge).toHaveBeenCalledWith('1', true)
  expect(update.mock.lastCall?.[0].phase).toBe('working')
  receive({ type: 'talking', role: 'user' })
  finish(reply)
  await Promise.resolve()
  expect(call.speak).not.toHaveBeenCalled()
  receive({ type: 'transcript', role: 'user', text: 'Thanks' })
  vi.advanceTimersByTime(900)
  expect(call.speak).toHaveBeenCalledExactlyOnceWith('Use the team selector.')
  expect(update.mock.lastCall?.[0].phase).toBe('completed')
})

it('delivers an offline result on reconnect and ignores old session events', async () => {
  vi.useFakeTimers()
  const { coordinator, receive, call, finish, send } = setup()
  receive(action)
  receive({ type: 'closed' })
  await Promise.resolve()
  finish(reply)
  await Promise.resolve()
  const next = { speak: vi.fn(), acknowledge: vi.fn() }
  coordinator.attach(next, vi.fn())
  receive({ ...action, callId: 'late' })
  vi.runAllTimers()
  expect(send).toHaveBeenCalledOnce()
  expect(call.speak).not.toHaveBeenCalled()
  expect(next.speak).toHaveBeenCalledExactlyOnceWith('Use the team selector.')
})

it('answers live status without steering the agent or inventing a result', async () => {
  const { receive, coordinator, send, call } = setup()
  receive(action)
  await Promise.resolve()
  coordinator.activity({ type: 'permission', chatId: 'chat', request: {} as never })
  expect(call.speak).toHaveBeenCalledWith(expect.stringContaining('approval'))
  receive({ ...action, intent: 'status', callId: '2' })
  expect(send).toHaveBeenCalledOnce()
  expect(call.speak).toHaveBeenLastCalledWith(expect.stringContaining('approval'))
})

it('reports failed submissions without claiming success', async () => {
  const { send, receive, call, update } = setup()
  send.mockRejectedValueOnce(new Error('offline'))
  receive(action)
  await vi.waitFor(() => expect(call.acknowledge).toHaveBeenCalledWith('1', false))
  expect(update.mock.lastCall?.[0].phase).toBe('failed')
  expect(call.speak).toHaveBeenCalledWith(expect.stringContaining('try again'))
})

it('keeps only the final reply after a correction steers a running turn', async () => {
  const { receive, call, finish, send } = setup()
  receive(action)
  await Promise.resolve()
  receive({ ...action, callId: '2', task: 'Include signing details' })
  await Promise.resolve()
  expect(send).toHaveBeenCalledTimes(2)
  finish(reply)
  await Promise.resolve()
  expect(call.speak).toHaveBeenCalledExactlyOnceWith('Use the team selector.')
})
