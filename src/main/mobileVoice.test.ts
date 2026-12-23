import { voiceCoordinator } from './voiceCoordinator'
import { expect, it, vi } from 'vitest'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once, EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { AddressInfo } from 'node:net'
import type { Chat } from '../shared/types'
import { mobileVoice } from './mobileVoice'
import { connectVoice, voiceCall } from './realtimeVoice'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))
vi.mock('./codexCli', () => ({ bundledCodexBinary: () => 'stub' }))

it('authenticates, signals, dispatches once and reports only a completed agent reply', async () => {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const kill = vi.fn()
  spawn.mockReturnValue(Object.assign(new EventEmitter(), { stdin, stdout, kill }))
  const emit = (message: object) => stdout.write(JSON.stringify(message) + '\n')
  const writes: string[] = []
  stdin.on('data', chunk => {
    writes.push(chunk.toString())
    const { id, method } = JSON.parse(chunk.toString())
    if (method === 'turn/start') emit({ id, result: { turn: { id: 't' } } })
    if (method === 'initialize') emit({ id, result: {} })
    if (method === 'account/read') emit({ id, result: { account: { type: 'chatgpt', planType: 'plus' } } })
    if (method === 'thread/start') emit({ id, result: { thread: { id: 'thread' } } })
    if (method === 'thread/realtime/start') {
      emit({ method: 'thread/realtime/sdp', params: { threadId: 'thread', sdp: 'answer' } })
    }
  })
  let finish!: (chat: Chat) => void
  const done = new Promise<Chat>(resolve => { finish = resolve })
  const send = vi.fn(async () => ({ done }))
  const key = randomBytes(32).toString('hex')
  const server = mobileVoice('Demo', createHash('sha256').update(key).digest('hex'),
    { connect: connectVoice, call: voiceCall, coordinator: voiceCoordinator('pinned', send) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const session = randomUUID()
  const post = (path: string, token = key, id = session) => fetch(base + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-voice-id': id },
    body: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111'
  })
  try {
    expect((await post('/offer', '0'.repeat(64))).status).toBe(401)
    expect(spawn).not.toHaveBeenCalled()
    expect(await (await post('/offer')).json()).toEqual({ answer: 'answer', title: 'Demo' })
    expect((await post('/offer')).status).toBe(409)
    expect((await post('/end', key, randomUUID())).status).toBe(404)
    expect((await post('/pulse')).status).toBe(200)
    // Reproduce a spoken promise with no native tool invocation.
    const transcript = (role: string, text: string) => emit({
      method: 'thread/realtime/transcript/done', params: { threadId: 'thread', role, text }
    })
    transcript('user', 'Go ahead and check that release.')
    transcript('assistant', 'I will check the release.')
    expect(send).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(writes.some(line => line.includes('turn/start'))).toBe(true), { timeout: 2500 })
    expect(writes.find(line => line.includes('turn/start'))).toContain('Go ahead and check that release.')
    expect(send).not.toHaveBeenCalled()
    const params = { threadId: 'thread', tool: 'workbench_action', turnId: 't', callId: 'c',
      arguments: { task: 'Check status', context: 'Release' } }
    emit({ id: 21, method: 'item/tool/call', params })
    emit({ id: 22, method: 'item/tool/call', params })
    await vi.waitFor(() => expect(writes.join('')).toContain('accepted the task'))
    expect(send).toHaveBeenCalledExactlyOnceWith('pinned', 'Voice request\nCheck status\n\nConversation context\nRelease')
    expect(writes.join('')).not.toContain('appendText')
    finish({ messages: [{ role: 'assistant', content: 'Working<!--step-->Release ready' }] } as Chat)
    await vi.waitFor(() => expect(writes.at(-1)).toContain('Release ready'))
    expect(writes.at(-1)).toContain('thread/realtime/appendText')
    expect(writes.at(-1)).not.toContain('Working')
    expect((await post('/end')).status).toBe(200)
    expect(kill).toHaveBeenCalledOnce()
    expect((await post('/pulse')).status).toBe(404)
  } finally {
    server.close()
  }
})
