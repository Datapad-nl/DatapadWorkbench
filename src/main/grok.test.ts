import { existsSync, mkdtempSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ChatEvent } from '../shared/types'

const fake = vi.hoisted(() => ({ userData: '', chats: new Map<string, Chat>() }))
vi.mock('electron', () => ({ app: { getPath: () => fake.userData }, protocol: {} }))
// Signing in never settles, so a turn stays open until it is stopped.
vi.mock('./claudeCli', () => ({ getClaudeCliInfo: () => new Promise(() => undefined) }))
vi.mock('./acp', () => ({
  agentKey: () => 'claude',
  clearQueuedExitPlanVerdict: () => undefined,
  grokProcEnv: async () => undefined,
  onExitPlanPrompt: () => undefined,
  onSdkMessage: () => undefined,
  onSessionUpdate: () => undefined,
  resolveExitPlan: () => false,
  setSessionBusyCheck: () => undefined
}))
vi.mock('./store', () => ({
  getChat: async (chatId: string) => {
    const chat = fake.chats.get(chatId)
    if (!chat) throw new Error('Chat not found')
    return structuredClone(chat)
  },
  mutateChat: async (chatId: string, change: (chat: Chat) => void) => {
    const chat = structuredClone(fake.chats.get(chatId))
    if (!chat) throw new Error('Chat not found')
    change(chat)
    fake.chats.set(chatId, chat)
    return structuredClone(chat)
  }
}))

import { liveState, onChatLive, rewindChat, sendUserTurn, stopAndWait, stopStream } from './grok'
import { showVisual } from './visuals'

const HTML = '<p>Hi</p>'
const BLOCK = /^```visual\n\{"id":"[0-9a-f-]{36}","title":"Sales"\}\n```$/

const events: ChatEvent[] = []
const off = onChatLive((event) => events.push(event))
afterAll(off)

const contents = (): string[] => fake.chats.get('c1')!.messages.map((message) => message.content)
const savedPages = (): string[] => {
  const dir = join(fake.userData, 'workbench', 'visuals')
  return existsSync(dir) ? readdirSync(dir) : []
}

beforeEach(() => {
  fake.userData = mkdtempSync(join(tmpdir(), 'visuals-'))
  fake.chats.clear()
  fake.chats.set('c1', { id: 'c1', title: 'Chat', projectId: 'p', agent: 'claude', messages: [] } as unknown as Chat)
  events.length = 0
})

describe('show_visual in a chat', () => {
  it('goes into the reply of the open turn', async () => {
    const { done } = await sendUserTurn('c1', 'Draw it')
    await showVisual('c1', HTML, 'Sales')
    expect(liveState().turns[0].draft.trim()).toMatch(BLOCK)
    expect(contents()).toEqual(['Draw it'])
    expect(savedPages()).toHaveLength(1)

    stopStream('c1')
    await done
    expect(contents()).toEqual(['Draw it', expect.stringMatching(BLOCK)])
  })

  it('is refused once the turn is stopped', async () => {
    const { done } = await sendUserTurn('c1', 'Draw it')
    stopStream('c1')
    await expect(showVisual('c1', HTML)).rejects.toThrow('This turn was stopped')
    await done
    expect(savedPages()).toEqual([])
    expect(contents()).toEqual(['Draw it', '(stopped)'])
  })

  it('becomes a message of its own without a turn', async () => {
    await showVisual('c1', HTML, 'Sales')
    expect(contents()).toEqual([expect.stringMatching(BLOCK)])
    expect(events).toEqual([{ type: 'chat', chatId: 'c1', chat: expect.objectContaining({ id: 'c1' }) }])
    expect(liveState().turns).toEqual([])
  })

  it('is refused while the chat rewinds, and in a chat that is gone', async () => {
    const rewind = rewindChat('c1', 'none', null)
    await expect(showVisual('c1', HTML)).rejects.toThrow('rewinding')
    await expect(rewind).rejects.toThrow('Checkpoint not found')
    await expect(showVisual('gone', HTML)).rejects.toThrow('Chat not found')
    await stopAndWait('c1')
    expect(savedPages()).toEqual([])
  })
})
