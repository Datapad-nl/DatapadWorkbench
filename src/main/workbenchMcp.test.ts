import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  delegateDone: false,
  inMeeting: false,
  visualError: '',
  chat: { botId: undefined as string | undefined, projectId: 'p', replyTo: undefined as string | undefined }
}))
vi.mock('./store', () => ({
  getChat: async (chatId: string) => ({ id: chatId, ...fake.chat }),
  saveAttachment: async ({ chatId, name }: { chatId: string; name: string }) => ({ path: chatId + '/' + name })
}))
vi.mock('./design', () => ({
  designPdf: async (owner: { id: string }) => ({ bytes: Buffer.from('pdf'), system: owner.id, warnings: [] })
}))

vi.mock('./browser', () => ({
  getBrowserState: () => ({ url: 'about:blank' }),
  requestShowBrowser: () => undefined,
  stopBrowser: () => ({ ok: true })
}))
vi.mock('./browserDrive', () => ({
  navigate: async (scope: string, url: string) => {
    fake.calls.push(['navigate', [scope, url]])
    return { url }
  }
}))
vi.mock('./youtube', () => ({}))
vi.mock('./visuals', () => ({
  showVisual: async (...args: unknown[]) => {
    fake.calls.push(['show_visual', args])
    if (fake.visualError) throw new Error(fake.visualError)
  }
}))
vi.mock('./pullRequests', () => ({}))
vi.mock('./secretTools', () => ({}))
vi.mock('./chatTools', () => ({
  listProjectChats: async (from: unknown, project?: unknown) => {
    fake.calls.push(['list', project === undefined ? from : [from, project]])
    return { chats: [] }
  },
  listUserProjects: async (from: unknown) => {
    fake.calls.push(['projects', from])
    return { projects: [] }
  },
  offersMeetingChat: async () => fake.inMeeting,
  offersJoinMeeting: async (chat: { botId?: string }) => chat.botId !== 'notetaker',
  joinMeetingFromChat: async (input: unknown) => {
    fake.calls.push(['join_meeting', input])
    return { text: 'The Notetaker is joining the meeting now.' }
  },
  meetingChatFromBot: async (input: unknown) => {
    fake.calls.push(['meeting_chat', input])
    return { sent: true }
  },
  meetingPictureFromBot: async (input: unknown) => {
    fake.calls.push(['meeting_picture', input])
    return { picture: 'settings' }
  },
  meetingShareFromBot: async (input: unknown) => {
    fake.calls.push(['meeting_share', input])
    return { sharing: '/v/plan.pdf' }
  },
  meetingStopShareFromBot: async (input: unknown) => {
    fake.calls.push(['meeting_stop_share', input])
    return { sharing: false }
  },
  meetingLeaveFromBot: async (input: unknown) => {
    fake.calls.push(['meeting_leave', input])
    return { leaving: true }
  },
  readProjectChat: async (input: unknown) => {
    fake.calls.push(['read', input])
    return { text: 'the chat' }
  },
  delegateTask: async (input: unknown) => {
    fake.calls.push(['delegate', input])
    return { chatId: 'child', title: 'Child' }
  },
  waitForDelegate: async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return fake.delegateDone ? { done: true, answer: 'all done' } : { done: false }
  }
}))

import { handleMcp, type Toolset } from './workbenchMcp'

let server: Server
let base = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const toolset = (req.url ?? '').slice('/mcp/'.length) as Toolset
      void handleMcp(res, { token: 't1', chatId: 'chat-1' }, toolset, JSON.parse(Buffer.concat(chunks).toString()))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())
beforeEach(() => {
  fake.calls.length = 0
  fake.delegateDone = false
  fake.inMeeting = false
  fake.visualError = ''
  fake.chat = { botId: undefined, projectId: 'p', replyTo: undefined }
})

function post(toolset: Toolset, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`${base}/mcp/${toolset}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
    signal
  })
}

/** The JSON-RPC messages of an event stream. */
async function events(res: Response): Promise<unknown[]> {
  const text = await res.text()
  return text
    .split('\n\n')
    .filter((block) => block.startsWith('event: message'))
    .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 'data: '.length)))
}

describe('Workbench MCP over HTTP', () => {
  it('answers initialize and tools/list as JSON, and a notification with 202', async () => {
    const init = await post('workbench', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(init.headers.get('content-type')).toBe('application/json')
    expect(await init.json()).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'workbench' } } })

    expect((await post('workbench', { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)

    const workbench = (await (await post('workbench', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(workbench.result.tools.map((tool) => tool.name)).toContain('request_secret')
    const browser = (await (await post('browser', { jsonrpc: '2.0', id: 3, method: 'tools/list' })).json()) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(browser.result.tools.map((tool) => tool.name)).toContain('navigate')
    expect(browser.result.tools.map((tool) => tool.name)).not.toContain('delegate')
  })

  it('draws a visual in the calling chat, and says so only once it is in', async () => {
    const show = async (args: unknown): Promise<unknown> => {
      const params = { name: 'show_visual', arguments: args }
      const [message] = await events(await post('workbench', { jsonrpc: '2.0', id: 40, method: 'tools/call', params }))
      return (message as { result: unknown }).result
    }
    expect(await show({ html: '<p>Hi</p>', title: 'Sales' })).toEqual({ content: [{ type: 'text', text: 'Shown in the chat.' }] })
    expect(fake.calls).toEqual([['show_visual', ['chat-1', '<p>Hi</p>', 'Sales']]])

    fake.calls.length = 0
    for (const html of ['', '  ', undefined, 5]) expect(await show({ html })).toMatchObject({ isError: true })
    expect(fake.calls).toEqual([])

    fake.visualError = 'This turn was stopped.'
    expect(await show({ html: '<p>Hi</p>' })).toEqual({ content: [{ type: 'text', text: 'This turn was stopped.' }], isError: true })
  })

  it("lists notify and follow_up only in a bot's own chats", async () => {
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 9, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    expect(await names()).not.toContain('notify')
    fake.chat = { botId: 'scout', projectId: 'p', replyTo: undefined }
    expect(await names()).not.toContain('notify')
    fake.chat = { botId: 'scout', projectId: '', replyTo: undefined }
    expect(await names()).toEqual(expect.arrayContaining(['notify', 'follow_up', 'request_secret']))
  })

  it("lists meeting_chat only in a bot's own chat that is offered it, and hands the call on", async () => {
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 30, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    fake.chat = { botId: 'notetaker', projectId: '', replyTo: undefined }
    expect(await names()).not.toContain('meeting_chat')
    fake.inMeeting = true
    expect(await names()).toContain('meeting_chat')
    fake.chat = { botId: 'notetaker', projectId: 'p', replyTo: undefined }
    expect(await names()).not.toContain('meeting_chat')
    fake.chat = { botId: undefined, projectId: 'p', replyTo: undefined }
    expect(await names()).not.toContain('meeting_chat')

    const call = await post('workbench', {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: 'meeting_chat', arguments: { text: 'Done.' } }
    })
    await events(call)
    expect(fake.calls).toEqual([['meeting_chat', { text: 'Done.', from: 'chat-1' }]])
  })

  it('lists the picture, share and leave tools exactly where meeting_chat is, and hands their calls on', async () => {
    const SCREEN = ['meeting_picture', 'meeting_share', 'meeting_stop_share', 'meeting_leave']
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 32, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    const chats = [
      { botId: 'notetaker', projectId: '', replyTo: undefined },
      { botId: 'notetaker', projectId: 'p', replyTo: undefined },
      { botId: undefined, projectId: 'p', replyTo: undefined }
    ]
    for (const inMeeting of [false, true]) {
      fake.inMeeting = inMeeting
      for (const chat of chats) {
        fake.chat = chat
        const listed = await names()
        const withChat = listed.includes('meeting_chat')
        expect(withChat).toBe(inMeeting && chat === chats[0])
        for (const tool of SCREEN) expect(listed.includes(tool)).toBe(withChat)
      }
    }

    const calls: Array<[string, Record<string, unknown>]> = [
      ['meeting_picture', { path: '/v/logo.png' }],
      ['meeting_share', { path: '/v/plan.pdf', page: 2 }],
      ['meeting_stop_share', {}],
      ['meeting_leave', {}]
    ]
    for (const [name, args] of calls) {
      await events(await post('workbench', { jsonrpc: '2.0', id: 33, method: 'tools/call', params: { name, arguments: args } }))
    }
    expect(fake.calls).toEqual(calls.map(([name, args]) => [name, { ...args, from: 'chat-1' }]))
  })

  it("lists join_meeting in every chat but the Notetaker's own, and answers its call as text", async () => {
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 34, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    for (const chat of [
      { botId: undefined, projectId: 'p', replyTo: undefined },
      { botId: 'scout', projectId: '', replyTo: undefined },
      { botId: 'scout', projectId: 'p', replyTo: 'project-chat' }
    ]) {
      fake.chat = chat
      expect(await names()).toContain('join_meeting')
    }
    for (const inMeeting of [false, true]) {
      fake.inMeeting = inMeeting
      for (const projectId of ['', 'p']) {
        fake.chat = { botId: 'notetaker', projectId, replyTo: undefined }
        expect(await names()).not.toContain('join_meeting')
      }
    }

    fake.chat = { botId: undefined, projectId: 'p', replyTo: undefined }
    const call = await post('workbench', {
      jsonrpc: '2.0',
      id: 35,
      method: 'tools/call',
      params: { name: 'join_meeting', arguments: { link: 'https://teams.live.com/meet/1', project: 'Website' } }
    })
    expect(await events(call)).toEqual([
      { jsonrpc: '2.0', id: 35, result: { content: [{ type: 'text', text: 'The Notetaker is joining the meeting now.' }] } }
    ])
    expect(fake.calls).toEqual([['join_meeting', { link: 'https://teams.live.com/meet/1', project: 'Website', from: 'chat-1' }]])
  })

  it("lists list_projects only in a bot's own chats, and passes project on to list_chats", async () => {
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 17, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    expect(await names()).not.toContain('list_projects')
    fake.chat = { botId: 'scout', projectId: 'p', replyTo: undefined }
    expect(await names()).not.toContain('list_projects')
    fake.chat = { botId: 'scout', projectId: '', replyTo: 'accountant-chat' }
    expect(await names()).not.toContain('list_projects')
    fake.chat = { botId: 'scout', projectId: '', replyTo: undefined }
    expect(await names()).toContain('list_projects')

    const projects = await post('workbench', { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'list_projects' } })
    await events(projects)
    const list = await post('workbench', {
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'list_chats', arguments: { project: 'Website' } }
    })
    await events(list)
    expect(fake.calls).toEqual([
      ['projects', 'chat-1'],
      ['list', ['chat-1', 'Website']]
    ])
  })

  it("lists ask_bot in project chats and a bot's own chats, not in a bot's run another chat asked", async () => {
    const names = async (): Promise<string[]> => {
      const list = (await (await post('workbench', { jsonrpc: '2.0', id: 12, method: 'tools/list' })).json()) as {
        result: { tools: Array<{ name: string }> }
      }
      return list.result.tools.map((tool) => tool.name)
    }
    expect(await names()).toContain('ask_bot')
    fake.chat = { botId: 'scout', projectId: '', replyTo: undefined }
    expect(await names()).toContain('ask_bot')
    fake.chat = { botId: 'scout', projectId: 'p', replyTo: 'project-chat' }
    expect(await names()).not.toContain('ask_bot')
    // Asked from another bot's chat: it answers there, and asks no bots on, nor notifies.
    fake.chat = { botId: 'scout', projectId: '', replyTo: 'accountant-chat' }
    const asked = await names()
    expect(asked).not.toContain('ask_bot')
    expect(asked).not.toContain('notify')
    expect(asked).toEqual(expect.arrayContaining(['request_secret', 'validate_design', 'export_pdf']))
  })

  it('binds both the report design and its output to the calling chat', async () => {
    const res = await post('workbench', {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'export_pdf', arguments: { from: 'other', path: '/other', title: 'Title', body: 'Text' } }
    })
    expect(await events(res)).toEqual([{
      jsonrpc: '2.0', id: 22, result: { content: [{ type: 'text', text: JSON.stringify({
        path: 'chat-1/Report.pdf', system: 'chat-1', warnings: []
      }, null, 2) }] }
    }])
  })

  it('runs a tool for the chat of the token, whatever the arguments name', async () => {
    const res = await post('workbench', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read_chat', arguments: { chat: 'other', from: 'someone-else' } }
    })
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await events(res)).toEqual([{ jsonrpc: '2.0', id: 4, result: { content: [{ type: 'text', text: 'the chat' }] } }])
    expect(fake.calls).toEqual([['read', { chat: 'other', from: 'chat-1' }]])

    const list = await post('workbench', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_chats' } })
    await events(list)
    expect(fake.calls[1]).toEqual(['list', 'chat-1'])
  })

  it('keeps a browser tool off the chat tools, and reports a failing tool as an error result', async () => {
    const res = await post('browser', {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'navigate', arguments: { url: 'http://localhost:5173' } }
    })
    expect(await events(res)).toHaveLength(1)
    expect(fake.calls).toEqual([['navigate', ['p', 'http://localhost:5173']]])

    const wrong = await post('browser', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'delegate', arguments: {} } })
    expect(await events(wrong)).toEqual([
      { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'Unknown tool: delegate' }], isError: true } }
    ])
  })

  it("drives the browser page of the chat's project, or of its bot", async () => {
    const navigate = (id: number): Promise<Response> =>
      post('browser', { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'navigate', arguments: { url: 'http://localhost:3000' } } })
    fake.chat = { botId: undefined, projectId: 'other', replyTo: undefined }
    await events(await navigate(15))
    fake.chat = { botId: 'scout', projectId: '', replyTo: undefined }
    await events(await navigate(16))
    expect(fake.calls).toEqual([
      ['navigate', ['other', 'http://localhost:3000']],
      ['navigate', ['bot:scout', 'http://localhost:3000']]
    ])
  })

  it('waits out a delegate, and ends the stream without an answer when the call is cancelled', async () => {
    const waiting = post('workbench', { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'delegate', arguments: { brief: 'x' } } })
    await new Promise((resolve) => setTimeout(resolve, 60))
    fake.delegateDone = true
    const [message] = (await events(await waiting)) as Array<{ result: { content: Array<{ text: string }> } }>
    expect(message.result.content[0].text).toBe('Child (child) finished.\n\nall done')

    fake.delegateDone = false
    const cancelled = post('workbench', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'delegate', arguments: { brief: 'y' } } })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const note = await post('workbench', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } })
    expect(note.status).toBe(202)
    expect(await events(await cancelled)).toEqual([])
  })

  it('keeps the calls of the two toolsets apart: a cancel on one does not stop the other', async () => {
    const delegating = post('workbench', { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'delegate', arguments: { brief: 'z' } } })
    await new Promise((resolve) => setTimeout(resolve, 40))
    await post('browser', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10 } })
    fake.delegateDone = true
    expect(await events(await delegating)).toHaveLength(1)
  })

  it('sends progress with the keepalive of a call that asks for it, and the result last', async () => {
    // Only the keepalive interval is faked: the socket and the delegate's polling run on real time.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const call = (id: number, params: Record<string, unknown>): Promise<Response> =>
        post('workbench', { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'delegate', arguments: { brief: 'p' }, ...params } })
      const tracked = call(13, { _meta: { progressToken: 'tok-13' } })
      const silent = call(14, {})
      await new Promise((resolve) => setTimeout(resolve, 60))
      for (let tick = 0; tick < 3; tick++) vi.advanceTimersByTime(15_000)
      fake.delegateDone = true

      const messages = (await events(await tracked)) as Array<{ method?: string; params?: { progressToken: unknown; progress: number } }>
      const notes = messages.slice(0, -1)
      expect(notes).toHaveLength(3)
      for (const note of notes) {
        expect(note).toMatchObject({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'tok-13' } })
      }
      expect(notes.map((note) => note.params?.progress)).toEqual([1, 2, 3])
      expect(messages.at(-1)).toMatchObject({ jsonrpc: '2.0', id: 13, result: { content: [{ type: 'text' }] } })

      expect(await events(await silent)).toEqual([expect.objectContaining({ id: 14, result: expect.anything() })])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a batch', async () => {
    const res = await post('workbench', [{ jsonrpc: '2.0', id: 11, method: 'ping' }])
    expect(await res.json()).toMatchObject({ error: { code: -32600 } })
  })
})
