import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ChatEvent } from '../shared/types'

const stub = vi.hoisted(() => ({
  chats: new Map<string, Chat>(),
  subagentModel: '',
  maxSubagents: 4,
  handoffs: [] as string[],
  scout: { chatId: null as string | null, unread: 0 },
  chief: null as string | null,
  /** The agent the last new chief was made on. */
  chiefAgent: '',
  /** Files of the bots' memory folders, by `<botId>/<name>`. */
  memory: {} as Record<string, string>,
  /** What addBotProblem was called with, as `[botId, text]`. */
  problems: [] as Array<[string, string]>,
  projects: [] as Array<{ id: string; name: string; path: string | null }>
}))
vi.mock('./git', () => ({ addChatWorktree: vi.fn(), dropWorktreeIfUnchanged: vi.fn() }))
vi.mock('./bots', () => {
  const getBot = async (botId: string) => {
    const chief = stub.chief === botId
    if (botId === 'accountant') {
      return { id: 'accountant', name: 'Accountant', agent: 'grok', model: '', folder: '/bots/accountant', chatId: null, unread: 0, chief }
    }
    if (botId === 'notetaker') {
      return { id: 'notetaker', name: 'Notetaker', agent: 'claude', model: '', folder: '/bots/notetaker', chatId: null, unread: 0, notetaker: true }
    }
    if (botId !== 'scout') throw new Error('Bot not found')
    return { id: 'scout', name: 'Scout', agent: 'claude', model: '', folder: '/bots/scout', ...stub.scout, chief }
  }
  return {
    HEARTBEAT_FILE: 'HEARTBEAT.md',
    PROBLEMS_FILE: 'PROBLEMS.md',
    STATUS_FILE: 'STATUS.md',
    botMemoryFolder: (botId: string) => `/bots/${botId}/memory`,
    addBotProblem: async (botId: string, text: string) => {
      stub.problems.push([botId, text])
    },
    readBotMemoryFile: async (botId: string, name: string) => stub.memory[`${botId}/${name}`] ?? '',
    getBot,
    ensureChiefBot: async (agent: string) => {
      const created = stub.chief === null
      if (created) {
        stub.chief = 'scout'
        stub.chiefAgent = agent
      }
      return { bot: await getBot(stub.chief!), created }
    },
    listBots: async () => [await getBot('scout'), await getBot('accountant')],
    setBotChat: async (botId: string, chatId: string) => {
      stub.scout.chatId = chatId
      return getBot(botId)
    },
    addBotUnread: async (botId: string) => {
      stub.scout.unread += 1
      return getBot(botId)
    },
    clearBotUnread: async (botId: string) => {
      stub.scout.unread = 0
      return getBot(botId)
    }
  }
})
vi.mock('./store', () => ({
  createChat: vi.fn(),
  getDefaultAgent: async () => 'grok',
  getChat: async (chatId: string) => {
    const chat = stub.chats.get(chatId)
    if (!chat) throw new Error('Chat not found')
    return structuredClone(chat)
  },
  getMaxSubagents: async () => stub.maxSubagents,
  getSubagentModel: async () => stub.subagentModel,
  listProjects: async () => stub.projects,
  listChats: async () => [...stub.chats.values()].map((chat) => ({ ...chat, messageCount: chat.messages.length })),
  mutateChat: async (chatId: string, change: (chat: Chat) => void) => {
    const chat = stub.chats.get(chatId)!
    change(chat)
    return structuredClone(chat)
  },
  saveHandoff: async (chatId: string, markdown: string) => {
    stub.handoffs.push(markdown)
    return `/data/handoffs/${chatId}.md`
  },
  // As the store reads it: the chat's own provider model, else Settings'.
  workbenchModelFor: async (chatId?: string) => (chatId && stub.chats.get(chatId)?.model) || 'wb-settings-model'
}))

import {
  agentHook,
  askBot,
  askBotFromChat,
  botChat,
  delegateTask,
  ensureChief,
  expectFollowUp,
  handoffChat,
  listProjectChats,
  listUserProjects,
  markBotRead,
  meetingChatFromBot,
  meetingNotesChat,
  newBotChat,
  notifyFromBot,
  nudgeWorker,
  offersMeetingChat,
  readProjectChat,
  registerChatTools,
  scheduleBotTask,
  setFollowUp,
  setHeartbeat,
  setHeartbeatCron,
  startProjectChat,
  startScheduler,
  waitForDelegate,
  meetingPictureFromBot,
  meetingShareFromBot,
  meetingStopShareFromBot,
  meetingLeaveFromBot
} from './chatTools'
import type { BuiltinAgent } from '../shared/builtinAgents'
import { createChat } from './store'
import { startLiveInstructions } from './meetingInstructions'

afterEach(() => {
  vi.useRealTimers()
})

describe('scheduled runs', () => {
  it('keeps a run that fails after it started in the chat, and moves the schedule on once', async () => {
    vi.useFakeTimers()
    const due = new Date(Date.now() - 60_000).toISOString()
    stub.chats.set('nightly', {
      id: 'nightly',
      title: 'Nightly',
      messages: [],
      schedule: { prompt: 'run the report', nextRunAt: due }
    } as unknown as Chat)
    const events: string[] = []
    let sends = 0
    registerChatTools({
      send: async () => {
        sends += 1
        // Started, then the agent fails (signed out) while the turn runs.
        return { chat: stub.chats.get('nightly')!, done: Promise.reject(new Error('Run `grok login` first.')) }
      },
      emit: (event) => events.push(event.type),
      isStreaming: () => false
    })

    startScheduler()
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(30_000)

    const chat = stub.chats.get('nightly')!
    expect(sends).toBe(1)
    expect(chat.schedule).toBeNull()
    expect(chat.messages.map((message) => [message.role, message.content])).toEqual([
      ['assistant', 'The scheduled run failed: Run `grok login` first.']
    ])
    expect(events).toContain('chat')
    // Not a bot's own chat, so no bot logs it as a problem.
    expect(stub.problems).toEqual([])
  })
})

describe('workers', () => {
  function started(): { sent: Array<[string, string]> } {
    const sent: Array<[string, string]> = []
    registerChatTools({
      send: async (chatId, content) => {
        sent.push([chatId, content])
        const chat = stub.chats.get(chatId)!
        chat.messages.push({ id: 'reply', role: 'assistant', content: `did: ${content}`, createdAt: '' })
        return { chat, done: Promise.resolve(chat) }
      },
      emit: () => undefined,
      isStreaming: () => false
    })
    return { sent }
  }

  function chat(id: string, extra: Partial<Chat> = {}): void {
    stub.chats.set(id, { id, projectId: 'p', title: id, messages: [], ...extra } as unknown as Chat)
  }

  async function delegated(input: Record<string, unknown>): Promise<Parameters<typeof createChat>[1]> {
    vi.mocked(createChat).mockImplementationOnce(async (_projectId, made) => {
      chat('worker', made as Partial<Chat>)
      return stub.chats.get('worker')!
    })
    await delegateTask({ from: 'boss', brief: 'rename the flag', ...input })
    return vi.mocked(createChat).mock.lastCall![1]
  }

  it('runs a worker on the model the conductor picked, on Claude Code, as its child', async () => {
    started()
    chat('boss')
    stub.subagentModel = ''
    expect(await delegated({ model: 'haiku' })).toMatchObject({ agent: 'claude', model: 'haiku', parentChatId: 'boss' })
    expect(await waitForDelegate({ chatId: 'worker', ms: 1000 })).toMatchObject({ done: true, answer: 'did: rename the flag' })
  })

  it('lets the model in Settings win, and leaves a Grok worker without one', async () => {
    started()
    chat('boss')
    stub.subagentModel = 'opus'
    expect(await delegated({ model: 'haiku' })).toMatchObject({ agent: 'claude', model: 'opus' })
    expect(await delegated({ agent: 'grok' })).toMatchObject({ agent: 'grok', model: '' })
    expect(await delegated({ agent: 'codex', model: 'haiku' })).toMatchObject({ agent: 'codex', model: '' })
  })

  it("runs a provider chat's worker on that chat's model, unless another agent or model is asked for", async () => {
    started()
    chat('boss', { agent: 'workbench', model: 'wb-or-sonnet' })
    stub.subagentModel = ''
    expect(await delegated({})).toMatchObject({ agent: 'workbench', model: 'wb-or-sonnet', parentChatId: 'boss' })
    expect(await delegated({ model: 'haiku' })).toMatchObject({ agent: 'claude', model: 'haiku' })
    expect(await delegated({ agent: 'grok' })).toMatchObject({ agent: 'grok', model: '' })
    chat('boss', { agent: 'claude' })
    expect(await delegated({ agent: 'workbench' })).toMatchObject({ agent: 'workbench', model: 'wb-settings-model' })
    expect(await delegated({})).toMatchObject({ agent: undefined, model: '' })
  })

  it('runs every worker on a provider model set in Settings, unless Claude Code or Grok is asked for', async () => {
    started()
    chat('boss', { agent: 'claude' })
    stub.subagentModel = 'wb-or-sonnet'
    expect(await delegated({ model: 'haiku' })).toMatchObject({ agent: 'workbench', model: 'wb-or-sonnet' })
    expect(await delegated({ agent: 'claude', model: 'haiku' })).toMatchObject({ agent: 'claude', model: 'haiku' })
    expect(await delegated({ agent: 'grok' })).toMatchObject({ agent: 'grok', model: '' })
    expect(await delegated({ agent: 'codex' })).toMatchObject({ agent: 'codex', model: '' })
    stub.subagentModel = ''
  })

  it('refuses a worker past the limit in Settings, until one has reported back', async () => {
    let running = true
    registerChatTools({
      send: async (chatId) => ({ chat: stub.chats.get(chatId)!, done: Promise.resolve(stub.chats.get(chatId)!) }),
      emit: () => undefined,
      isStreaming: (chatId) => running && chatId !== 'boss'
    })
    chat('boss')
    chat('first', { parentChatId: 'boss' })
    chat('second', { parentChatId: 'boss' })
    chat('elsewhere', { parentChatId: 'other' })
    stub.subagentModel = ''
    stub.maxSubagents = 2
    await expect(delegated({})).rejects.toThrow('Settings allows 2 at the same time')
    running = false
    expect(await delegated({})).toMatchObject({ parentChatId: 'boss' })
    stub.maxSubagents = 4
  })

  describe("Claude Code's own agents", () => {
    const DENIED = { hookSpecificOutput: { permissionDecision: 'deny' } }
    let agents: BuiltinAgent[] = []
    const agent = (id: string, status: BuiltinAgent['status']): BuiltinAgent =>
      ({ id, status, background: false }) as BuiltinAgent

    function own(workerRunning = false): void {
      agents = []
      registerChatTools({
        send: async (chatId) => ({ chat: stub.chats.get(chatId)!, done: Promise.resolve(stub.chats.get(chatId)!) }),
        emit: () => undefined,
        isStreaming: (chatId) => workerRunning && chatId === 'first',
        builtinAgents: () => agents
      })
      stub.subagentModel = ''
      stub.maxSubagents = 2
    }

    afterEach(() => {
      stub.subagentModel = ''
      stub.maxSubagents = 4
    })

    it('refuses an Agent call past the limit in Settings, until an agent has ended', async () => {
      own()
      // The stream shows every call of the turn as running before any of them is asked about.
      agents = [agent('a1', 'running'), agent('a2', 'running'), agent('a3', 'running')]
      expect(await agentHook('solo', { tool_use_id: 'a1' })).toEqual({})
      expect(await agentHook('solo', { tool_use_id: 'a2' })).toEqual({})
      expect(await agentHook('solo', { tool_use_id: 'a3' })).toMatchObject({
        hookSpecificOutput: { permissionDecisionReason: expect.stringContaining('Settings allows 2 at the same time') }
      })
      agents = [agent('a1', 'done'), agent('a2', 'running'), agent('a3', 'error')]
      expect(await agentHook('solo', { tool_use_id: 'a4' })).toEqual({})
      expect(await agentHook('solo', { tool_use_id: 'a5' })).toMatchObject(DENIED)
    })

    it('counts the workers of the chat too, and delegate counts the agents', async () => {
      own(true)
      chat('boss')
      chat('first', { parentChatId: 'boss' })
      expect(await agentHook('boss', { tool_use_id: 'b1' })).toEqual({})
      expect(await agentHook('boss', { tool_use_id: 'b2' })).toMatchObject(DENIED)
      await expect(delegated({})).rejects.toThrow('Settings allows 2 at the same time')
    })

    it('lets through a call made by an agent, which no list follows', async () => {
      own()
      stub.maxSubagents = 1
      expect(await agentHook('nested', { tool_use_id: 'n1' })).toEqual({})
      expect(await agentHook('nested', { tool_use_id: 'n2', agent_id: 'inner' })).toEqual({})
    })

    it("refuses a conductor's own file edits and lets its agents' and other chats' edits through", async () => {
      own()
      chat('boss', { conductor: true })
      chat('plain')
      const edit = { tool_name: 'Edit', tool_use_id: 'e1' }
      expect(await agentHook('boss', edit)).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('delegate') }
      })
      expect(await agentHook('boss', { ...edit, tool_name: 'Write' })).toMatchObject(DENIED)
      expect(await agentHook('boss', { ...edit, agent_id: 'inner' })).toEqual({})
      expect(await agentHook('plain', edit)).toEqual({})
      // An edit is not an agent, so it does not count toward the limit.
      stub.maxSubagents = 1
      expect(await agentHook('plain', { tool_name: 'Write', tool_use_id: 'e2' })).toEqual({})
      expect(await agentHook('plain', { tool_name: 'Agent', tool_use_id: 'a1' })).toEqual({})
    })

    it('refuses every agent and worker when Settings allows none, and lets a conductor edit', async () => {
      own()
      chat('boss', { conductor: true })
      stub.maxSubagents = 0
      expect(await agentHook('boss', { tool_name: 'Agent', tool_use_id: 'z1' })).toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('do this work yourself') }
      })
      expect(await agentHook('boss', { tool_name: 'Edit', tool_use_id: 'z2' })).toEqual({})
      await expect(delegated({})).rejects.toThrow('do this work yourself')
    })

    it('drops the model a call asks for when Settings fixes one, and keeps it otherwise', async () => {
      own()
      const call = { tool_input: { prompt: 'rename the flag', model: 'opus' } }
      expect(await agentHook('picks', { tool_use_id: 'm1', ...call })).toEqual({})
      stub.subagentModel = 'claude-haiku-4-5'
      expect(await agentHook('picks', { tool_use_id: 'm2', ...call })).toEqual({
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { prompt: 'rename the flag' } }
      })
      // A provider model is for `delegate`'s workers, not Claude Code's own agents.
      stub.subagentModel = 'wb-or-sonnet'
      stub.maxSubagents = 3
      expect(await agentHook('picks', { tool_use_id: 'm3', ...call })).toEqual({})
    })
  })

  it('nudges only a worker of the calling chat', async () => {
    const { sent } = started()
    chat('boss')
    chat('worker', { parentChatId: 'boss' })
    chat('other')
    await nudgeWorker({ from: 'boss', chat: 'worker', message: 'the test still fails' })
    expect(sent).toEqual([['worker', 'the test still fails']])
    expect(await waitForDelegate({ chatId: 'worker', ms: 1000 })).toMatchObject({ answer: 'did: the test still fails' })
    await expect(nudgeWorker({ from: 'boss', chat: 'other', message: 'hi' })).rejects.toThrow('not a worker')
  })
})

describe('handoff', () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7', watch: true } as unknown as Chat['pr']

  function setup(): { sent: Array<[string, string]>; events: Chat[] } {
    const sent: Array<[string, string]> = []
    const events: Chat[] = []
    registerChatTools({
      send: async (chatId, content) => {
        sent.push([chatId, content])
        const chat = stub.chats.get(chatId)!
        return { chat, done: Promise.resolve(chat) }
      },
      emit: (event) => {
        if (event.type === 'chat') events.push(event.chat)
      },
      isStreaming: () => false
    })
    stub.chats.set('long', {
      id: 'long',
      projectId: 'p',
      title: 'Move the store',
      agent: 'claude',
      model: 'opus',
      mode: 'accept',
      worktreePath: '/wt/long',
      worktreeBranch: 'workbench/long',
      pr,
      messages: [{ id: 'm', role: 'user', content: 'go', createdAt: '' }]
    } as unknown as Chat)
    // Earlier cases may leave a queued implementation behind.
    vi.mocked(createChat).mockReset()
    vi.mocked(createChat).mockImplementationOnce(async (projectId, made) => {
      stub.chats.set('fresh', { id: 'fresh', projectId, title: 'New chat', messages: [], ...made } as unknown as Chat)
      return stub.chats.get('fresh')!
    })
    return { sent, events }
  }

  it('continues in a new chat that works where the old one did, and moves the PR along', async () => {
    const { sent, events } = setup()
    const result = await handoffChat({ from: 'long', summary: '## Goal\nSQLite store', next: 'run the migration' })

    expect(result).toEqual({ chatId: 'fresh', title: 'Move the store', file: '/data/handoffs/long.md' })
    expect(vi.mocked(createChat).mock.lastCall).toEqual(['p', { title: 'Move the store', agent: 'claude', model: 'opus' }])
    const fresh = stub.chats.get('fresh')!
    expect(fresh).toMatchObject({
      handoffFrom: 'long',
      mode: 'accept',
      worktreePath: '/wt/long',
      worktreeBranch: 'workbench/long',
      pr
    })
    expect(stub.chats.get('long')).toMatchObject({ handoffTo: 'fresh', pr: null })
    expect(events.map((chat) => chat.id)).toEqual(['long', 'fresh'])
    expect(stub.handoffs.at(-1)).toBe('# Handoff from "Move the store"\n\n## Goal\nSQLite store\n\n## Next\n\nrun the migration\n')
    expect(sent).toHaveLength(1)
    expect(sent[0][0]).toBe('fresh')
    expect(sent[0][1]).toContain('## Goal\nSQLite store')
    expect(sent[0][1]).toContain('Start with this: run the migration')
  })

  it('refuses an empty handoff and leaves the chat as it was', async () => {
    setup()
    await expect(handoffChat({ from: 'long', summary: '  ' })).rejects.toThrow('summary is empty')
    expect(createChat).not.toHaveBeenCalled()
    expect(stub.chats.get('long')?.handoffTo).toBeUndefined()
  })

  it('waits for running subagents before handing off', async () => {
    setup()
    stub.chats.set('child', { id: 'child', projectId: 'p', parentChatId: 'long', messages: [] } as unknown as Chat)
    registerChatTools({
      send: async () => ({ chat: stub.chats.get('long')!, done: Promise.resolve(null) }),
      emit: () => undefined,
      isStreaming: (chatId) => chatId === 'child'
    })
    await expect(handoffChat({ from: 'long', summary: 'state' })).rejects.toThrow('Subagents of this chat are still running')
    stub.chats.delete('child')
  })
})

describe("a bot's jobs in a project", () => {
  function setUp(): Array<[string, string]> {
    const sent: Array<[string, string]> = []
    stub.projects = [
      { id: 'proj-site', name: 'Website', path: '/code/site' },
      { id: 'proj-app', name: 'App', path: '/code/app' }
    ]
    stub.chats.set('scout-own', { id: 'scout-own', projectId: '', botId: 'scout', title: 'Scout', messages: [] } as unknown as Chat)
    stub.chats.set('site-chat', {
      id: 'site-chat',
      projectId: 'proj-site',
      title: 'Fix the footer',
      messages: [{ id: 'a1', role: 'assistant', content: 'Footer fixed.', createdAt: '' }]
    } as unknown as Chat)
    stub.chats.set('site-bot-run', { id: 'site-bot-run', projectId: 'proj-site', botId: 'scout', title: 'Scout run', messages: [] } as unknown as Chat)
    vi.mocked(createChat).mockReset()
    vi.mocked(createChat).mockImplementationOnce(async (projectId, input) => {
      const chat = { id: 'site-job', projectId, messages: [], ...input } as unknown as Chat
      stub.chats.set(chat.id, chat)
      return structuredClone(chat)
    })
    registerChatTools({
      send: async (chatId, content) => {
        sent.push([chatId, content])
        return { chat: stub.chats.get(chatId)!, done: Promise.resolve(null) }
      },
      emit: () => {},
      isStreaming: () => false
    })
    return sent
  }

  afterEach(() => {
    stub.projects = []
    for (const chatId of ['scout-own', 'site-chat', 'site-bot-run', 'site-job']) stub.chats.delete(chatId)
  })

  it("starts an ordinary project chat from a bot's own chat and sends it the job", async () => {
    const sent = setUp()
    const result = await startProjectChat({ from: 'scout-own', project: 'website', prompt: 'Fix the header', title: 'Header' })

    expect(vi.mocked(createChat).mock.lastCall).toEqual(['proj-site', { title: 'Header', agent: undefined }])
    expect(stub.chats.get('site-job')!.botId).toBeUndefined()
    expect(stub.chats.get('site-job')!.parentChatId).toBeUndefined()
    expect(sent).toEqual([['site-job', 'Fix the header']])
    expect(result).toMatchObject({ chatId: 'site-job', project: 'Website', sent: true })
  })

  it('names the projects when none matches', async () => {
    setUp()
    await expect(startProjectChat({ from: 'scout-own', project: 'Shop', prompt: 'x' })).rejects.toThrow(
      'No project is named Shop. The projects are: Website, App.'
    )
    expect(createChat).not.toHaveBeenCalled()
  })

  it("refuses project from any chat but a bot's own", async () => {
    setUp()
    stub.chats.set('scout-asked', {
      id: 'scout-asked', projectId: '', botId: 'scout', replyTo: 'site-chat', title: 'Asked', messages: []
    } as unknown as Chat)
    for (const from of ['site-chat', 'site-bot-run', 'scout-asked']) {
      await expect(startProjectChat({ from, project: 'Website' })).rejects.toThrow("Only a bot's own chat can pass project.")
      await expect(listProjectChats(from, 'Website')).rejects.toThrow("Only a bot's own chat can pass project.")
      await expect(readProjectChat({ from, chat: 'footer', project: 'Website' })).rejects.toThrow(
        "Only a bot's own chat can pass project."
      )
      await expect(listUserProjects(from)).rejects.toThrow("a bot's own chats")
    }
    stub.chats.delete('scout-asked')
    expect(createChat).not.toHaveBeenCalled()
  })

  it("lists and reads the project's ordinary chats, and lists the projects", async () => {
    setUp()
    expect(await listUserProjects('scout-own')).toEqual({
      projects: [
        { id: 'proj-site', name: 'Website', path: '/code/site' },
        { id: 'proj-app', name: 'App', path: '/code/app' }
      ]
    })
    const listed = (await listProjectChats('scout-own', 'proj-site')) as { chats: Array<{ id: string }> }
    expect(listed.chats.map((chat) => chat.id)).toEqual(['site-chat'])
    const read = await readProjectChat({ from: 'scout-own', chat: 'footer', project: 'Website' })
    expect(read.text).toContain('Fix the footer (site-chat)')
    expect(read.text).toContain('Footer fixed.')
    // Without project, the bot still sees only its own chats.
    const own = (await listProjectChats('scout-own')) as { chats: Array<{ id: string }> }
    expect(own.chats.map((chat) => chat.id)).not.toContain('site-chat')
  })
})

describe('bot schedules', () => {
  function made(): void {
    vi.mocked(createChat).mockImplementationOnce(async (projectId, input) => {
      const chat = { id: 'bot-run', projectId, title: '', messages: [], ...input } as unknown as Chat
      stub.chats.set(chat.id, chat)
      return structuredClone(chat)
    })
  }

  it("opens a chat of the bot, on the bot's agent, that runs on the schedule", async () => {
    made()
    const chat = await scheduleBotTask({ botId: 'scout', prompt: '  check the feeds\nand summarise ', cron: '0 9 * * 1-5' })
    expect(vi.mocked(createChat).mock.lastCall).toEqual([
      '',
      { botId: 'scout', title: 'Scheduled: check the feeds', agent: 'claude' }
    ])
    expect(chat.schedule).toMatchObject({ prompt: 'check the feeds\nand summarise', cron: '0 9 * * 1-5' })
    expect(Date.parse(chat.schedule!.nextRunAt!)).toBeGreaterThan(Date.now())
  })

  it('runs once at a time to come', async () => {
    made()
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const chat = await scheduleBotTask({ botId: 'scout', prompt: 'remind me', at })
    expect(chat.schedule).toEqual({ prompt: 'remind me', cron: undefined, nextRunAt: at })
  })

  it('refuses a schedule it cannot run, before any chat is made', async () => {
    vi.mocked(createChat).mockClear()
    const past = new Date(Date.now() - 3_600_000).toISOString()
    await expect(scheduleBotTask({ botId: 'scout', prompt: '', cron: '0 9 * * *' })).rejects.toThrow('Write what')
    await expect(scheduleBotTask({ botId: 'scout', prompt: 'x' })).rejects.toThrow('either cron')
    await expect(scheduleBotTask({ botId: 'scout', prompt: 'x', at: past })).rejects.toThrow('in the past')
    await expect(scheduleBotTask({ botId: 'gone', prompt: 'x', cron: '0 9 * * *' })).rejects.toThrow('Bot not found')
    expect(createChat).not.toHaveBeenCalled()
  })
})

describe('@bot', () => {
  function asked(): Array<[string, string]> {
    const sent: Array<[string, string]> = []
    stub.chats.set('project-chat', {
      id: 'project-chat',
      projectId: 'p1',
      title: 'Auth',
      messages: [{ id: 'u1', role: 'user', content: 'review the login', createdAt: '' }]
    } as unknown as Chat)
    vi.mocked(createChat).mockReset()
    vi.mocked(createChat).mockImplementationOnce(async (projectId, input) => {
      const chat = { id: 'scout-run', projectId, title: '', messages: [], ...input } as unknown as Chat
      stub.chats.set(chat.id, chat)
      return structuredClone(chat)
    })
    registerChatTools({
      send: async (chatId, content) => {
        sent.push([chatId, content])
        const chat = stub.chats.get(chatId)!
        chat.messages.push({ id: 'a1', role: 'assistant', content: 'Looks fine.', createdAt: '' })
        return { chat, done: Promise.resolve(structuredClone(chat)) }
      },
      emit: () => {},
      isStreaming: () => false
    })
    return sent
  }

  it("runs the bot in the project's folder and posts its answer in the project chat", async () => {
    const sent = asked()
    await askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })

    expect(vi.mocked(createChat).mock.lastCall).toEqual([
      'p1',
      { botId: 'scout', agent: 'claude', title: 'Project: review the login' }
    ])
    expect(stub.chats.get('scout-run')!.replyTo).toBe('project-chat')
    expect(sent).toEqual([['scout-run', 'review the login']])
    expect(stub.chats.get('project-chat')!.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Looks fine.',
      fromBot: { botId: 'scout', name: 'Scout', runChatId: 'scout-run' }
    })
  })

  it("asks another bot from a bot's own chat: the bot runs in its own folder and answers there", async () => {
    const sent = asked()
    stub.chats.set('scout-chat', {
      id: 'scout-chat',
      projectId: '',
      botId: 'scout',
      title: 'Scheduled: Inbox',
      messages: [{ id: 'u1', role: 'user', content: 'forward invoices to @Accountant', createdAt: '' }]
    } as unknown as Chat)
    const result = await askBotFromChat(
      { from: 'scout-chat', bot: '@Accountant', message: 'Book this invoice.' },
      new AbortController().signal
    )

    expect(result).toEqual({ text: 'Accountant answered:\n\nLooks fine.' })
    expect(vi.mocked(createChat).mock.lastCall).toEqual([
      '',
      { botId: 'accountant', agent: 'grok', title: 'Scout: Book this invoice.' }
    ])
    expect(stub.chats.get('scout-run')).toMatchObject({ replyTo: 'scout-chat', askedAfter: 'u1' })
    expect(sent).toEqual([['scout-run', 'Book this invoice.']])
    expect(stub.chats.get('scout-chat')!.messages.at(-1)).toMatchObject({
      content: 'Looks fine.',
      fromBot: { botId: 'accountant', name: 'Accountant', runChatId: 'scout-run', delivered: true }
    })
    // The asked run is no chat of the bot's own: it does not notify, and asks no bots on.
    await expect(notifyFromBot({ from: 'scout-run', message: 'hi' })).rejects.toThrow("a bot's own chats")
    await expect(
      askBotFromChat({ from: 'scout-run', bot: 'Scout', message: 'and you?' }, new AbortController().signal)
    ).rejects.toThrow('Only a project chat or a bot')
    await askBot({ botId: 'scout', fromChatId: 'scout-run', content: 'and you?' })
    expect(stub.chats.get('scout-run')!.messages.at(-1)).toMatchObject({
      content: "Could not answer: Only a project chat or a bot's own chat can ask a bot."
    })
  })

  it('refuses a bot asking itself', async () => {
    asked()
    stub.chats.set('scout-chat', { id: 'scout-chat', projectId: '', botId: 'scout', title: 'Scout', messages: [] } as unknown as Chat)
    await expect(
      askBotFromChat({ from: 'scout-chat', bot: 'Scout', message: 'hello' }, new AbortController().signal)
    ).rejects.toThrow('cannot ask itself')
    await askBot({ botId: 'scout', fromChatId: 'scout-chat', content: 'hello' })
    expect(createChat).not.toHaveBeenCalled()
    expect(stub.chats.get('scout-chat')!.messages.at(-1)).toMatchObject({
      content: 'Could not answer: A bot cannot ask itself.'
    })
  })

  it('posts why the bot could not answer', async () => {
    asked()
    vi.mocked(createChat).mockReset()
    await askBot({ botId: 'gone', fromChatId: 'project-chat', content: 'hello' })
    expect(createChat).not.toHaveBeenCalled()
    expect(stub.chats.get('project-chat')!.messages.at(-1)).toMatchObject({
      content: 'Could not answer: Bot not found',
      fromBot: { botId: 'gone', runChatId: '' }
    })
    // The run never started, so the bot has no problem to learn from.
    expect(stub.problems).toEqual([])
  })

  it("logs a run that started and failed as the asked bot's problem", async () => {
    asked()
    registerChatTools({
      send: async (chatId) => ({ chat: stub.chats.get(chatId)!, done: Promise.reject(new Error('signed out')) }),
      emit: () => {},
      isStreaming: () => false
    })
    await askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    expect(stub.problems).toEqual([['scout', 'Could not answer: signed out']])
    stub.problems = []
  })

  it('answers with the reply of the turn the run went on in after its first turn', async () => {
    asked()
    registerChatTools({
      send: async (chatId) => {
        const chat = stub.chats.get(chatId)!
        chat.messages.push({ id: 'a1', role: 'assistant', content: 'Saved it, ending this turn.', createdAt: '' })
        const first = structuredClone(chat)
        // As after a saved secret: Workbench sends the run a turn of its own once this one ends.
        chat.messages.push({ id: 'a2', role: 'assistant', content: 'Deployed.', createdAt: '' })
        const followed = structuredClone(chat)
        expectFollowUp(chatId, new Promise((resolve) => setTimeout(() => resolve(followed), 10)))
        return { chat, done: Promise.resolve(first) }
      },
      emit: () => {},
      isStreaming: () => false
    })
    const answer = await askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'deploy it' })
    expect(answer).toBe('Deployed.')
    expect(stub.chats.get('project-chat')!.messages.at(-1)).toMatchObject({
      content: 'Deployed.',
      fromBot: { botId: 'scout', runChatId: 'scout-run' }
    })
  })

  it('says it is on it while the run works, and its answer takes that message', async () => {
    asked()
    let finish: (chat: Chat) => void = () => {}
    registerChatTools({
      send: async (chatId) => {
        const chat = stub.chats.get(chatId)!
        return { chat, done: new Promise<Chat>((resolve) => (finish = resolve)) }
      },
      emit: () => {},
      isStreaming: () => false
    })
    const answer = askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    const botMessages = () => stub.chats.get('project-chat')!.messages.filter((message) => message.fromBot)
    await vi.waitFor(() => expect(botMessages()).toHaveLength(1))
    const [ack] = botMessages()
    expect(ack).toMatchObject({
      role: 'assistant',
      content: 'On it.',
      fromBot: { botId: 'scout', name: 'Scout', runChatId: 'scout-run', pending: true }
    })
    // The bot's first prompt brings the asking chat up to the question, not its own acknowledgement.
    expect(stub.chats.get('scout-run')!.askedAfter).toBe('u1')

    const run = stub.chats.get('scout-run')!
    run.messages.push({ id: 'a1', role: 'assistant', content: 'Looks fine.', createdAt: '' })
    finish(structuredClone(run))
    expect(await answer).toBe('Looks fine.')
    expect(botMessages()).toEqual([
      {
        id: ack.id,
        role: 'assistant',
        content: 'Looks fine.',
        fromBot: { botId: 'scout', name: 'Scout', runChatId: 'scout-run' },
        createdAt: ack.createdAt
      }
    ])
  })

  it('replaces its acknowledgement with why a run that started could not answer', async () => {
    asked()
    let fail: (error: Error) => void = () => {}
    registerChatTools({
      send: async (chatId) => ({
        chat: stub.chats.get(chatId)!,
        done: new Promise<Chat>((_resolve, reject) => (fail = reject))
      }),
      emit: () => {},
      isStreaming: () => false
    })
    const answer = askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    const botMessages = () => stub.chats.get('project-chat')!.messages.filter((message) => message.fromBot)
    await vi.waitFor(() => expect(botMessages()).toMatchObject([{ content: 'On it.' }]))
    fail(new Error('signed out'))
    expect(await answer).toBe('Could not answer: signed out')
    expect(botMessages()).toHaveLength(1)
    expect(botMessages()[0].content).toBe('Could not answer: signed out')
    expect(botMessages()[0].fromBot!.pending).toBeUndefined()
    stub.problems = []
  })

  it('posts the answer last, without its acknowledgement, when the chat went on after it', async () => {
    asked()
    let finish: (chat: Chat) => void = () => {}
    registerChatTools({
      send: async (chatId) => ({
        chat: stub.chats.get(chatId)!,
        done: new Promise<Chat>((resolve) => (finish = resolve))
      }),
      emit: () => {},
      isStreaming: () => false
    })
    const answer = askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    const project = stub.chats.get('project-chat')!
    await vi.waitFor(() => expect(project.messages.at(-1)).toMatchObject({ content: 'On it.' }))
    project.messages.push({ id: 'u2', role: 'user', content: 'meanwhile', createdAt: '' })
    const run = stub.chats.get('scout-run')!
    run.messages.push({ id: 'a1', role: 'assistant', content: 'Looks fine.', createdAt: '' })
    finish(structuredClone(run))
    await answer
    expect(project.messages.map((message) => message.content)).toEqual(['review the login', 'meanwhile', 'Looks fine.'])
    expect(project.messages.at(-1)!.fromBot).toEqual({ botId: 'scout', name: 'Scout', runChatId: 'scout-run' })
  })

  it('posts the answer as a new message when its acknowledgement was deleted', async () => {
    asked()
    let finish: (chat: Chat) => void = () => {}
    registerChatTools({
      send: async (chatId) => ({
        chat: stub.chats.get(chatId)!,
        done: new Promise<Chat>((resolve) => (finish = resolve))
      }),
      emit: () => {},
      isStreaming: () => false
    })
    const answer = askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    const project = stub.chats.get('project-chat')!
    await vi.waitFor(() => expect(project.messages).toHaveLength(2))
    project.messages = project.messages.filter((message) => !message.fromBot)
    const run = stub.chats.get('scout-run')!
    run.messages.push({ id: 'a1', role: 'assistant', content: 'Looks fine.', createdAt: '' })
    finish(structuredClone(run))
    await answer
    expect(project.messages.filter((message) => message.fromBot)).toMatchObject([{ content: 'Looks fine.' }])
  })

  it('answers with the first reply when the run has no follow-up', async () => {
    asked()
    const answer = await askBot({ botId: 'scout', fromChatId: 'project-chat', content: 'review the login' })
    expect(answer).toBe('Looks fine.')
  })
})

describe("the bot's chat", () => {
  function botChats(): ChatEvent[] {
    stub.chats.clear()
    stub.scout = { chatId: null, unread: 0 }
    vi.mocked(createChat).mockReset()
    let made = 0
    vi.mocked(createChat).mockImplementation(async (projectId, input) => {
      made += 1
      const chat = { id: `scout-chat-${made}`, projectId, messages: [], ...input } as unknown as Chat
      stub.chats.set(chat.id, chat)
      return structuredClone(chat)
    })
    const events: ChatEvent[] = []
    registerChatTools({
      send: async () => {
        throw new Error('not in this test')
      },
      emit: (event) => events.push(event),
      isStreaming: () => false
    })
    return events
  }

  it('is made once, kept on the bot, and made again once it was deleted', async () => {
    const events = botChats()
    const [first, again] = await Promise.all([botChat('scout'), botChat('scout')])
    expect(vi.mocked(createChat).mock.calls).toEqual([['', { botId: 'scout', agent: 'claude', title: 'Scout' }]])
    expect(again.id).toBe(first.id)
    expect(stub.scout.chatId).toBe(first.id)
    expect(events.map((event) => event.type)).toEqual(['chat', 'bot'])
    expect((await botChat('scout')).id).toBe(first.id)

    stub.chats.delete(first.id)
    const remade = await botChat('scout')
    expect(remade.id).not.toBe(first.id)
    expect(stub.scout.chatId).toBe(remade.id)
  })

  it("follows the bot's agent: a fresh chat switches, a started one is kept and a new chat made", async () => {
    const events = botChats()
    stub.chats.set('old', { id: 'old', projectId: '', agent: 'grok', messages: [], grokSessionId: null } as unknown as Chat)
    stub.scout.chatId = 'old'
    const switched = await botChat('scout')
    expect(switched).toMatchObject({ id: 'old', agent: 'claude' })
    expect(vi.mocked(createChat)).not.toHaveBeenCalled()
    expect(events.map((event) => event.type)).toEqual(['chat'])

    stub.chats.set('old', { ...stub.chats.get('old')!, agent: 'grok', grokSessionId: 's1' })
    const fresh = await botChat('scout')
    expect(fresh.id).not.toBe('old')
    expect(fresh.agent).toBe('claude')
    expect(stub.scout.chatId).toBe(fresh.id)
    expect(stub.chats.has('old')).toBe(true)
  })

  it('/new gives the bot a fresh chat and keeps the old one', async () => {
    botChats()
    const first = await botChat('scout')
    const next = await newBotChat('scout')
    expect(next.id).not.toBe(first.id)
    expect(stub.scout.chatId).toBe(next.id)
    expect(stub.chats.has(first.id)).toBe(true)
  })

  it('is marked read', async () => {
    const events = botChats()
    stub.scout.unread = 3
    expect((await markBotRead('scout')).unread).toBe(0)
    expect(events).toEqual([{ type: 'bot', bot: expect.objectContaining({ id: 'scout', unread: 0 }) }])
  })

  /** A fresh module, so its scheduler starts on fake timers. */
  async function freshTools(
    send: (chatId: string, content: string) => Promise<{ chat: Chat; done: Promise<Chat | null> }>
  ): Promise<{
    tools: typeof import('./chatTools')
    events: ChatEvent[]
    notified: string[]
    closed: string[]
    released: string[]
  }> {
    vi.resetModules()
    const tools = await import('./chatTools')
    const events: ChatEvent[] = []
    const notified: string[] = []
    const closed: string[] = []
    const released: string[] = []
    tools.registerChatTools({
      send,
      emit: (event) => events.push(event),
      isStreaming: () => false,
      notifyBot: (_bot, _chatId, text) => notified.push(text),
      closeSession: async (sessionId) => {
        closed.push(sessionId)
      },
      closeSessionIfIdle: async (sessionId) => {
        released.push(sessionId)
      }
    })
    return { tools, events, notified, closed, released }
  }

  it("keeps a scheduled run quiet, in a fresh session, and tells the user only when it failed", async () => {
    botChats()
    vi.useFakeTimers()
    const due = new Date(Date.now() - 60_000).toISOString()
    const run = (id: string, title: string) =>
      ({
        id,
        projectId: '',
        botId: 'scout',
        title,
        grokSessionId: `old-${id}`,
        messages: [],
        schedule: { prompt: 'brief me', nextRunAt: due }
      }) as unknown as Chat
    stub.chats.set('brief', run('brief', 'Scheduled: Morning brief'))
    stub.chats.set('broken', run('broken', 'Scheduled: Backup'))
    const seen: Array<[string, string | null | undefined, unknown]> = []
    const { tools, events, notified, closed } = await freshTools(async (chatId) => {
      const chat = stub.chats.get(chatId)!
      seen.push([chatId, chat.grokSessionId, chat.unattended?.kind])
      if (chatId === 'broken') return { chat, done: Promise.reject(new Error('disk full')) }
      chat.messages.push({ id: 'a1', role: 'assistant', content: 'All quiet.', createdAt: '' })
      return { chat, done: Promise.resolve(structuredClone(chat)) }
    })

    tools.startScheduler()
    await vi.advanceTimersByTimeAsync(5_000)

    // Each run started in a fresh session, marked as running unattended.
    expect(seen).toEqual([
      ['brief', null, 'schedule'],
      ['broken', null, 'schedule']
    ])
    // The sessions of the last runs are let go.
    expect(closed).toEqual(['old-brief', 'old-broken'])
    const own = stub.chats.get(stub.scout.chatId!)!
    expect(own.messages.map((message) => [message.content, message.fromBot])).toEqual([
      ['The scheduled run failed: disk full', { botId: 'scout', name: 'Scout', runChatId: 'broken' }]
    ])
    expect(stub.scout.unread).toBe(1)
    expect(notified).toEqual(['The scheduled run failed: disk full'])
    expect(events).toContainEqual(expect.objectContaining({ type: 'bot-message', source: 'Backup' }))
    // The failure is still kept in the run's own chat, and neither run is left marked.
    expect(stub.chats.get('broken')!.messages.at(-1)?.content).toBe('The scheduled run failed: disk full')
    expect(stub.chats.get('brief')!.unattended).toBeNull()
    expect(stub.chats.get('broken')!.unattended).toBeNull()
    expect(stub.problems).toEqual([['scout', 'The scheduled run failed: disk full']])
    stub.problems = []
  })

  it('runs a one-off task in a new chat of the bot, unattended, and tells the user only when it failed', async () => {
    botChats()
    const seen: Array<[string, unknown]> = []
    let fail = false
    const { tools, notified } = await freshTools(async (chatId) => {
      const chat = stub.chats.get(chatId)!
      seen.push([chat.title, chat.unattended?.kind])
      if (fail) return { chat, done: Promise.reject(new Error('signed out')) }
      return { chat, done: Promise.resolve(structuredClone(chat)) }
    })

    await tools.runBotTask('scout', 'Notes: Sync', 'write the note')
    expect(seen).toEqual([['Notes: Sync', 'schedule']])
    const done = [...stub.chats.values()].find((chat) => chat.title === 'Notes: Sync')!
    expect(done).toMatchObject({ botId: 'scout', unattended: null, messages: [] })
    expect(notified).toEqual([])

    fail = true
    await expect(tools.runBotTask('scout', 'Notes: Review', 'write the note')).rejects.toThrow('signed out')
    const failed = [...stub.chats.values()].find((chat) => chat.title === 'Notes: Review')!
    expect(failed.messages.at(-1)?.content).toBe('The run failed: signed out')
    expect(failed.unattended).toBeNull()
    expect(notified).toEqual(['The run failed: signed out'])
    expect(stub.chats.get(stub.scout.chatId!)!.messages.map((message) => message.content)).toEqual(['The run failed: signed out'])
    expect(stub.problems).toEqual([['scout', 'The run failed: signed out']])
    stub.problems = []
  })

  it('goes on in the chat of an earlier run when resumed, keeping its session, with the folder grant and failure handling', async () => {
    botChats()
    const folder = { path: '/work/atlas/knowledge/Meetings/Transcripts', write: false }
    const seen: Array<[string, unknown, unknown, boolean]> = []
    let fail = false
    const { tools, notified, released } = await freshTools(async (chatId) => {
      const chat = stub.chats.get(chatId)!
      chat.grokSessionId = `session-${chatId}`
      seen.push([chatId, chat.unattended?.kind, runs.botRun(chatId)?.folder, await tools.offersMeetingChat(chat)])
      if (fail) return { chat, done: Promise.reject(new Error('signed out')) }
      return { chat, done: Promise.resolve(structuredClone(chat)) }
    })
    const runs = await import('./botRuns')
    const { startLiveInstructions: startLive } = await import('./meetingInstructions')
    const live = startLive({ userNames: ['Peter Sinke'], botName: 'Notetaker', say: async () => {}, run: async () => {} })
    try {
      const first = await tools.runBotTask('notetaker', 'In Sync', 'first', { folder, resume: null })
      const second = await tools.runBotTask('notetaker', 'In Sync', 'second', { folder, resume: first })
      expect(second).toBe(first)
      expect(vi.mocked(createChat)).toHaveBeenCalledTimes(1)
      // Each run is unattended, has the folder and is offered meeting_chat; the session stays for the next run.
      expect(seen).toEqual([
        [first, 'schedule', folder, true],
        [first, 'schedule', folder, true]
      ])
      expect(stub.chats.get(first)!.unattended).toBeNull()
      expect(released).toEqual([])

      fail = true
      await expect(tools.runBotTask('notetaker', 'In Sync', 'third', { folder, resume: first })).rejects.toThrow('signed out')
      expect(vi.mocked(createChat)).toHaveBeenCalledTimes(2) // the bot's own chat, to tell the user
      expect(seen.at(-1)).toEqual([first, 'schedule', folder, true])
      expect(stub.chats.get(first)!.messages.at(-1)?.content).toBe('The run failed: signed out')
      expect(stub.chats.get(first)!.unattended).toBeNull()
      expect(notified).toEqual(['The run failed: signed out'])
      expect(stub.problems).toEqual([['notetaker', 'The run failed: signed out']])
      // A failed run's session is let go.
      await vi.waitFor(() => expect(released).toEqual([`session-${first}`]))
      expect(runs.botRun(first)).toBeUndefined()

      // A chat that is gone, or another bot's, is not gone on in: a new one is made.
      fail = false
      const fresh = await tools.runBotTask('notetaker', 'In Other', 'fourth', { resume: 'gone' })
      expect(fresh).not.toBe(first)
      expect(stub.chats.get(fresh)).toMatchObject({ botId: 'notetaker', title: 'In Other' })
    } finally {
      await live.stop()
      stub.problems = []
    }
  })

  it('posts what a bot notifies in its own chat, and refuses notify outside its own chats', async () => {
    const events = botChats()
    const own = await botChat('scout')
    stub.chats.set('run', { id: 'run', projectId: '', botId: 'scout', title: 'Scheduled: Inbox', messages: [] } as unknown as Chat)
    stub.chats.set('job', { id: 'job', projectId: 'p', botId: 'scout', title: 'Job', messages: [] } as unknown as Chat)

    await expect(notifyFromBot({ from: 'run', message: 'Two new invoices.' })).resolves.toEqual({ sent: true })
    await notifyFromBot({ from: own.id, message: 'Done with the inbox.' })
    await expect(notifyFromBot({ from: 'job', message: 'hi' })).rejects.toThrow("a bot's own chats")
    await expect(notifyFromBot({ from: 'run', message: ' ' })).rejects.toThrow('Pass the message')

    expect(stub.chats.get(own.id)!.messages.map((message) => [message.content, message.fromBot])).toEqual([
      ['Two new invoices.', { botId: 'scout', name: 'Scout', runChatId: 'run' }],
      // Said in this chat's own session, so not handed back to it as news.
      ['Done with the inbox.', { botId: 'scout', name: 'Scout', runChatId: own.id, delivered: true }]
    ])
    expect(stub.scout.unread).toBe(2)
    expect(events).toContainEqual(expect.objectContaining({ type: 'bot-message', text: 'Two new invoices.', source: 'Inbox' }))
  })

  it('sets one follow-up per chat, in the session it was set from', async () => {
    botChats()
    stub.chats.set('run', {
      id: 'run',
      projectId: '',
      botId: 'scout',
      title: 'Scheduled: Deploys',
      grokSessionId: 'session-1',
      messages: []
    } as unknown as Chat)
    stub.chats.set('job', { id: 'job', projectId: 'p', botId: 'scout', title: 'Job', messages: [] } as unknown as Chat)

    const first = (await setFollowUp({ from: 'run', minutes: 30, note: 'Is the deploy green?' })) as { replaced?: string }
    expect(first.replaced).toBeUndefined()
    const wake = stub.chats.get('run')!.wake!
    expect(wake).toMatchObject({ note: 'Is the deploy green?', sessionId: 'session-1' })
    expect(Date.parse(wake.at) - Date.now()).toBeGreaterThan(29 * 60_000)

    const second = (await setFollowUp({ from: 'run', minutes: 5, note: 'Check again' })) as { replaced?: string }
    expect(second.replaced).toBe('Is the deploy green?')
    expect(stub.chats.get('run')!.wake!.note).toBe('Check again')

    await expect(setFollowUp({ from: 'run', note: 'when?' })).rejects.toThrow('either at or minutes')
    await expect(setFollowUp({ from: 'run', minutes: 0, note: 'now' })).rejects.toThrow('from 1 up to a year')
    await expect(setFollowUp({ from: 'run', minutes: 5 })).rejects.toThrow('Pass the note')
    await expect(setFollowUp({ from: 'job', minutes: 5, note: 'x' })).rejects.toThrow("a bot's own chats")
  })

  it('wakes a due follow-up in its own session, and tells the user once when it fails', async () => {
    botChats()
    vi.useFakeTimers()
    const own = await botChat('scout')
    const due = new Date(Date.now() - 60_000).toISOString()
    stub.chats.set('run', {
      id: 'run',
      projectId: '',
      botId: 'scout',
      title: 'Scheduled: Deploys',
      grokSessionId: 'newer-session',
      messages: [],
      wake: { at: due, note: 'Is the deploy green?', sessionId: 'session-1' }
    } as unknown as Chat)
    stub.chats.get(own.id)!.wake = { at: due, note: 'Look at the inbox again', sessionId: null }
    const sent: Array<[string, string, string | null | undefined]> = []
    const { tools, notified, closed } = await freshTools(async (chatId, content) => {
      const chat = stub.chats.get(chatId)!
      sent.push([chatId, content, chat.grokSessionId])
      if (chatId === own.id) return { chat, done: Promise.reject(new Error('signed out')) }
      return { chat, done: Promise.resolve(structuredClone(chat)) }
    })

    tools.startScheduler()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(sent).toEqual(
      expect.arrayContaining([
        ['run', 'Follow-up: Is the deploy green?', 'session-1'],
        [own.id, 'Follow-up: Look at the inbox again', undefined]
      ])
    )
    expect(stub.chats.get('run')!.wake).toBeNull()
    expect(stub.chats.get(own.id)!.wake).toBeNull()
    // The session a scheduled run started since is let go; the bot's own chat kept its session.
    expect(closed).toEqual(['newer-session'])
    // The failure is written once in the bot's own chat, where the follow-up ran.
    expect(stub.chats.get(own.id)!.messages.map((message) => message.content)).toEqual(['The follow-up failed: signed out'])
    expect(notified).toEqual(['The follow-up failed: signed out'])
    expect(stub.chats.get('run')!.messages).toEqual([])
    expect(stub.problems).toEqual([['scout', 'The follow-up failed: signed out']])
    stub.problems = []

    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toHaveLength(2)
  })

  it('records runs the app closed during, and tells the user about a bot\'s', async () => {
    botChats()
    vi.useFakeTimers()
    const startedAt = new Date(Date.now() - 3_600_000).toISOString()
    stub.chats.set('run', {
      id: 'run',
      projectId: '',
      botId: 'scout',
      title: 'Scheduled: Deploys',
      messages: [],
      unattended: { kind: 'schedule', startedAt }
    } as unknown as Chat)
    stub.chats.set('nightly', {
      id: 'nightly',
      projectId: 'p',
      title: 'Nightly',
      messages: [],
      unattended: { kind: 'schedule', startedAt }
    } as unknown as Chat)
    const { tools, notified } = await freshTools(async () => {
      throw new Error('nothing is due')
    })

    tools.startScheduler()
    await vi.advanceTimersByTimeAsync(5_000)

    for (const id of ['run', 'nightly']) {
      const chat = stub.chats.get(id)!
      expect(chat.unattended).toBeNull()
      expect(chat.messages.at(-1)?.content).toMatch(/^The scheduled run that started .* did not finish: Datapad Workbench closed during it\.$/)
    }
    expect(notified).toHaveLength(1)
    expect(stub.chats.get(stub.scout.chatId!)!.messages.at(-1)?.fromBot).toMatchObject({ runChatId: 'run' })
    // Only the bot's run is logged, with the text its chat got.
    expect(stub.problems).toEqual([['scout', stub.chats.get('run')!.messages.at(-1)!.content]])
    stub.problems = []
  })

  describe('the heartbeat', () => {
    afterEach(() => {
      stub.chief = null
      stub.memory = {}
    })

    function beat(nextRunAt: string): void {
      stub.chats.set('beat', {
        id: 'beat',
        projectId: '',
        botId: 'scout',
        title: 'Heartbeat',
        grokSessionId: 'old-beat',
        messages: [],
        schedule: { prompt: '', cron: '*/30 * * * *', nextRunAt, heartbeat: true }
      } as unknown as Chat)
    }

    it('makes no turn while nothing is open, and hands the open work to the chief once there is', async () => {
      botChats()
      vi.useFakeTimers()
      stub.chief = 'scout'
      // The chief's own STATUS.md is not open work for it.
      stub.memory = { 'scout/HEARTBEAT.md': '# Checklist\n- [ ]\n', 'scout/STATUS.md': '- my own work' }
      const due = new Date(Date.now() - 60_000).toISOString()
      beat(due)
      const sent: Array<[string, string, string | null | undefined, unknown]> = []
      const { tools } = await freshTools(async (chatId, content) => {
        const chat = stub.chats.get(chatId)!
        sent.push([chatId, content, chat.grokSessionId, chat.unattended?.kind])
        return { chat, done: Promise.resolve(structuredClone(chat)) }
      })

      tools.startScheduler()
      await vi.advanceTimersByTimeAsync(5_000)

      expect(sent).toEqual([])
      const skipped = stub.chats.get('beat')!.schedule!
      expect(Date.parse(skipped.nextRunAt!)).toBeGreaterThan(Date.now())
      expect(skipped.lastRunAt).toBeDefined()
      expect(skipped.heartbeat).toBe(true)
      expect(stub.chats.get('beat')!.unattended).toBeUndefined()

      stub.memory['accountant/STATUS.md'] = '- Book the March invoices by Friday'
      stub.chats.get('beat')!.schedule!.nextRunAt = due
      await vi.advanceTimersByTimeAsync(30_000)

      expect(sent).toHaveLength(1)
      const [chatId, prompt, session, kind] = sent[0]
      expect([chatId, session, kind]).toEqual(['beat', null, 'schedule'])
      expect(prompt).toContain('## Your checklist\n\n(empty)')
      expect(prompt).toContain('### Accountant\n\n- Book the March invoices by Friday')
      expect(prompt).not.toContain('my own work')
      expect(Date.parse(stub.chats.get('beat')!.schedule!.nextRunAt!)).toBeGreaterThan(Date.now())
    })

    it('runs while only a PROBLEMS.md has an entry, the chief\'s own included', async () => {
      botChats()
      vi.useFakeTimers()
      stub.chief = 'scout'
      const due = new Date(Date.now() - 60_000).toISOString()
      stub.memory = { 'scout/PROBLEMS.md': '- 18-11-2026 09:30: The scheduled run failed: disk full' }
      beat(due)
      const sent: string[] = []
      const { tools } = await freshTools(async (chatId, content) => {
        sent.push(content)
        return { chat: stub.chats.get(chatId)!, done: Promise.resolve(structuredClone(stub.chats.get(chatId)!)) }
      })

      tools.startScheduler()
      await vi.advanceTimersByTimeAsync(5_000)

      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain('## What went wrong\n\n### Scout\n\nFile: /bots/scout/memory/PROBLEMS.md\n\n- 18-11-2026 09:30: The scheduled run failed: disk full')

      stub.memory = { 'scout/PROBLEMS.md': '', 'accountant/PROBLEMS.md': '- Could not answer: signed out' }
      stub.chats.get('beat')!.schedule!.nextRunAt = due
      await vi.advanceTimersByTimeAsync(30_000)
      expect(sent).toHaveLength(2)
      expect(sent[1]).toContain('### Accountant\n\nFile: /bots/accountant/memory/PROBLEMS.md\n\n- Could not answer: signed out')
      expect(sent[1]).not.toContain('### Scout')

      stub.memory = {}
      stub.chats.get('beat')!.schedule!.nextRunAt = due
      await vi.advanceTimersByTimeAsync(30_000)
      expect(sent).toHaveLength(2)
    })

    it('stops the heartbeat of a bot that is no longer chief', async () => {
      botChats()
      vi.useFakeTimers()
      stub.chief = 'accountant'
      stub.memory = { 'accountant/STATUS.md': '- something open' }
      beat(new Date(Date.now() - 60_000).toISOString())
      const sent: string[] = []
      const { tools } = await freshTools(async (chatId) => {
        sent.push(chatId)
        return { chat: stub.chats.get(chatId)!, done: Promise.resolve(null) }
      })

      tools.startScheduler()
      await vi.advanceTimersByTimeAsync(5_000)

      expect(sent).toEqual([])
      expect(stub.chats.get('beat')!.schedule).toBeNull()
    })

    it('makes the chief with its heartbeat on, and leaves the heartbeat alone at later starts', async () => {
      const events = botChats()
      await ensureChief()
      expect(stub.chiefAgent).toBe('grok')
      expect(vi.mocked(createChat).mock.calls).toEqual([['', { botId: 'scout', title: 'Heartbeat', agent: 'claude' }]])
      const chat = [...stub.chats.values()].find((item) => item.schedule?.heartbeat)!
      expect(chat.schedule).toMatchObject({ prompt: '', cron: '*/30 8-18 * * *', heartbeat: true })
      expect(Date.parse(chat.schedule!.nextRunAt!)).toBeGreaterThan(Date.now())
      expect(events.filter((event) => event.type === 'bot')).toHaveLength(1)

      // The user deleted the Heartbeat chat: the next start does not bring it back.
      stub.chats.delete(chat.id)
      await ensureChief()
      expect(vi.mocked(createChat)).toHaveBeenCalledTimes(1)
    })

    it('turns the heartbeat off by stopping it, and on by making one when there is none', async () => {
      botChats()
      stub.chief = 'scout'
      await setHeartbeat('scout', true)
      await setHeartbeat('scout', true)
      expect(vi.mocked(createChat)).toHaveBeenCalledTimes(1)
      const chat = [...stub.chats.values()].find((item) => item.schedule?.heartbeat)!

      const changed = await setHeartbeatCron(chat.id, '0 9 * * 1-5')
      expect(changed.schedule).toMatchObject({ cron: '0 9 * * 1-5', heartbeat: true })
      await expect(setHeartbeatCron(chat.id, 'nonsense')).rejects.toThrow()

      await setHeartbeat('scout', false)
      expect(stub.chats.get(chat.id)).toMatchObject({ title: 'Heartbeat', schedule: null })
      await setHeartbeat('scout', true)
      expect(vi.mocked(createChat)).toHaveBeenCalledTimes(2)
      expect([...stub.chats.values()].find((item) => item.schedule?.heartbeat)?.schedule?.cron).toBe('*/30 8-18 * * *')

      await expect(setHeartbeat('accountant', true)).rejects.toThrow('Only the chief of staff has a heartbeat.')
    })
  })
})

describe('meeting_chat', () => {
  const own = (id: string, botId: string, extra: Partial<Chat> = {}) =>
    stub.chats.set(id, { id, projectId: '', botId, title: id, messages: [], ...extra } as unknown as Chat)

  afterEach(() => {
    for (const chatId of ['notetaker-own', 'notetaker-asked', 'scout-own']) stub.chats.delete(chatId)
  })

  it("posts in the meeting chat from the Notetaker's own chats while it acts on instructions in a meeting", async () => {
    own('notetaker-own', 'notetaker')
    own('scout-own', 'scout')
    own('notetaker-asked', 'notetaker', { replyTo: 'scout-own' })
    await expect(meetingChatFromBot({ from: 'notetaker-own', text: 'Done.' })).rejects.toThrow('No meeting is running')
    expect(await offersMeetingChat(stub.chats.get('notetaker-own')!)).toBe(false)

    const said: string[] = []
    const live = startLiveInstructions({
      userNames: ['Peter Sinke'],
      botName: 'Notetaker',
      say: async (text) => {
        said.push(text)
      },
      run: async () => {}
    })
    try {
      expect(await offersMeetingChat(stub.chats.get('notetaker-own')!)).toBe(true)
      expect(await offersMeetingChat(stub.chats.get('notetaker-asked')!)).toBe(false)
      expect(await offersMeetingChat(stub.chats.get('scout-own')!)).toBe(false)
      expect(await meetingChatFromBot({ from: 'notetaker-own', text: ' The list\nis in your vault. ' })).toEqual({ sent: true })
      expect(said).toEqual(['The list is in your vault.'])
      await expect(meetingChatFromBot({ from: 'scout-own', text: 'Hi all' })).rejects.toThrow("for the Notetaker's own chats")
      await expect(meetingChatFromBot({ from: 'notetaker-asked', text: 'Hi all' })).rejects.toThrow("for the Notetaker's own chats")
      await expect(meetingChatFromBot({ from: 'notetaker-own', text: 'x'.repeat(1001) })).rejects.toThrow('at most 1000')
      expect(said).toHaveLength(1)
    } finally {
      await live.stop()
    }
    await expect(meetingChatFromBot({ from: 'notetaker-own', text: 'Done.' })).rejects.toThrow('No meeting is running')
  })

  it("changes the picture and shares a file from the Notetaker's own chats, only in such a meeting", async () => {
    own('notetaker-own', 'notetaker')
    own('scout-own', 'scout')
    own('notetaker-asked', 'notetaker', { replyTo: 'scout-own' })
    await expect(meetingShareFromBot({ from: 'notetaker-own', path: '/v/plan.pdf' })).rejects.toThrow('No meeting is running')
    await expect(meetingPictureFromBot({ from: 'notetaker-own', path: '/v/logo.png' })).rejects.toThrow('No meeting is running')
    await expect(meetingStopShareFromBot({ from: 'notetaker-own' })).rejects.toThrow('No meeting is running')

    const log: string[] = []
    const live = startLiveInstructions({
      userNames: ['Peter Sinke'],
      botName: 'Notetaker',
      say: async () => {},
      screen: {
        setPicture: async (path) => void log.push(`picture ${path}`),
        share: async (path, page) => void log.push(`share ${path} ${page}`),
        stopShare: async () => void log.push('stop')
      },
      run: async () => {}
    })
    try {
      expect(await meetingPictureFromBot({ from: 'notetaker-own', path: ' /v/logo.png ' })).toEqual({ picture: '/v/logo.png' })
      expect(await meetingPictureFromBot({ from: 'notetaker-own' })).toEqual({ picture: 'settings' })
      expect(await meetingPictureFromBot({ from: 'notetaker-own', path: '' })).toEqual({ picture: 'settings' })
      expect(await meetingShareFromBot({ from: 'notetaker-own', path: '/v/plan.pdf', page: 4 })).toEqual({ sharing: '/v/plan.pdf' })
      expect(await meetingShareFromBot({ from: 'notetaker-own', path: '/v/notes.md' })).toEqual({ sharing: '/v/notes.md' })
      expect(await meetingStopShareFromBot({ from: 'notetaker-own' })).toEqual({ sharing: false })
      expect(log).toEqual(['picture /v/logo.png', 'picture null', 'picture null', 'share /v/plan.pdf 4', 'share /v/notes.md undefined', 'stop'])
      await expect(meetingShareFromBot({ from: 'notetaker-own' })).rejects.toThrow('Pass the full path of the file to share.')
      for (const page of [0, 1.5, '2', -1]) {
        await expect(meetingShareFromBot({ from: 'notetaker-own', path: '/v/plan.pdf', page })).rejects.toThrow('page is a whole number')
      }
      for (const from of ['scout-own', 'notetaker-asked']) {
        await expect(meetingPictureFromBot({ from, path: '/v/logo.png' })).rejects.toThrow("meeting_picture is for the Notetaker's own chats")
        await expect(meetingShareFromBot({ from, path: '/v/plan.pdf' })).rejects.toThrow("meeting_share is for the Notetaker's own chats")
        await expect(meetingStopShareFromBot({ from })).rejects.toThrow("meeting_stop_share is for the Notetaker's own chats")
      }
      expect(log).toHaveLength(6)
    } finally {
      await live.stop()
    }
    await expect(meetingShareFromBot({ from: 'notetaker-own', path: '/v/plan.pdf' })).rejects.toThrow('No meeting is running')
  })

  it("leaves the meeting from the Notetaker's own chats, at once, only in such a meeting", async () => {
    own('notetaker-own', 'notetaker')
    own('scout-own', 'scout')
    own('notetaker-asked', 'notetaker', { replyTo: 'scout-own' })
    await expect(meetingLeaveFromBot({ from: 'notetaker-own' })).rejects.toThrow('No meeting is running')

    let left = 0
    const live = startLiveInstructions({
      userNames: ['Peter Sinke'],
      botName: 'Notetaker',
      say: async () => {},
      leave: () => void left++,
      run: async () => {}
    })
    try {
      for (const from of ['scout-own', 'notetaker-asked']) {
        await expect(meetingLeaveFromBot({ from })).rejects.toThrow("meeting_leave is for the Notetaker's own chats")
      }
      expect(left).toBe(0)
      expect(await meetingLeaveFromBot({ from: 'notetaker-own' })).toEqual({ leaving: true })
      expect(left).toBe(1)
    } finally {
      await live.stop()
    }
    await expect(meetingLeaveFromBot({ from: 'notetaker-own' })).rejects.toThrow('No meeting is running')
  })
})

describe("a project's meeting chat", () => {
  it('is made once, with the summary and the note, and follow-ups carry it over', async () => {
    vi.mocked(createChat).mockReset()
    vi.mocked(createChat).mockImplementation(async (projectId, input) => {
      const chat = { id: `meeting-${stub.chats.size}`, projectId, messages: [], ...input } as unknown as Chat
      stub.chats.set(chat.id, chat)
      return structuredClone(chat)
    })
    const input = {
      project: { id: 'proj-atlas', path: '/work/atlas' },
      meeting: { id: 'microsoft:7', title: 'Budget review', start: '2026-12-15T09:00:00.000Z' },
      note: '/work/atlas/knowledge/Meetings/2026-12-15 Budget review.md',
      summary: 'Budget agreed.\n- [ ] Ann: send the sheet'
    }
    const chat = await meetingNotesChat(input)
    expect(vi.mocked(createChat).mock.calls).toHaveLength(1)
    expect(vi.mocked(createChat).mock.lastCall?.[0]).toBe('proj-atlas')
    expect(chat).toMatchObject({
      title: 'Budget review',
      carryOver: true,
      meeting: { id: 'microsoft:7', start: '2026-12-15T09:00:00.000Z', note: input.note }
    })
    expect(chat.messages).toHaveLength(1)
    expect(chat.messages[0].role).toBe('assistant')
    expect(chat.messages[0].content).toBe(
      'Budget agreed.\n- [ ] Ann: send the sheet\n\nMeeting note: [knowledge/Meetings/2026-12-15 Budget review.md](<knowledge/Meetings/2026-12-15 Budget review.md>)'
    )

    // The notes run again (a restart): the same chat, no second one.
    const again = await meetingNotesChat({ ...input, summary: 'Something else' })
    expect(again.id).toBe(chat.id)
    expect(vi.mocked(createChat).mock.calls).toHaveLength(1)
    expect(again.messages).toHaveLength(1)

    // The meeting moved to later the same day: a new occurrence, with its own chat.
    const moved = await meetingNotesChat({ ...input, meeting: { ...input.meeting, start: '2026-12-15T13:00:00.000Z' } })
    expect(moved.id).not.toBe(chat.id)
    expect(vi.mocked(createChat).mock.calls).toHaveLength(2)
    expect(moved.meeting).toMatchObject({ id: 'microsoft:7', start: '2026-12-15T13:00:00.000Z' })
    stub.chats.delete(chat.id)
    stub.chats.delete(moved.id)
    vi.mocked(createChat).mockReset()
  })
})
