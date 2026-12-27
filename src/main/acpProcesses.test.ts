import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Call = { method: string; params: Record<string, unknown> }
type FakeProc = EventEmitter & {
  args: string[]
  env: Record<string, string | undefined> | undefined
  calls: Call[]
  /** The notifications the app sent, which want no answer. */
  notes: Call[]
  /** The answers the app sent to the agent's own requests. */
  replies: Array<{ id: unknown; result?: unknown }>
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  kill: () => void
}

const fake = vi.hoisted(() => ({
  procs: [] as FakeProc[],
  sessions: 0,
  /** What Claude Code answers a steer: `injected` while a turn runs, `promptRequired` when idle. */
  steerOutcome: 'injected',
  /** Methods the agent takes but does not answer yet, like a prompt still running. */
  hold: new Set<string>(),
  /** The bot of each chat, by chat id. */
  bots: {} as Record<
    string,
    {
      id?: string
      agent: string
      model: string
      effort: string
      conciseReplies?: boolean
      allowedTools?: string[]
      mcpServers?: string[]
      notetaker?: boolean
    }
  >,
  /** The MCP servers in Settings. */
  mcp: {} as Record<string, unknown>,
  /** Chats made conductor with /conduct, by id. */
  conductors: new Set<string>(),
  /** The chat that delegated to each worker, by worker id. */
  parents: {} as Record<string, string>,
  /** Most subagents at once, from Settings. */
  maxSubagents: 2,
  /** Short replies, from Settings. */
  conciseReplies: false,
  /** The project of each chat, by chat id. */
  projects: {} as Record<string, string>,
  /** Saved secrets by scope: a project id or `bot:<id>`. */
  secrets: {} as Record<string, Record<string, string>>,
  secretListeners: [] as Array<(scope: string) => void>,
  /** The efforts each provider model offers, by model key. */
  providerEfforts: {} as Record<string, string[]>,
  /** The first provider's first model, or null for no provider. */
  firstProviderModel: null as string | null,
  /** The providers the app's own agent is told about. */
  agentProviders: [] as unknown[],
  providerListeners: [] as Array<() => void>,
  /** The sign-in methods Grok offers: `cached_token` after `grok login`. */
  authMethods: ['cached_token'],
  /** Errors the agent answers a method with, by method. */
  errors: {} as Record<string, unknown>,
  /** The worker model in Settings. */
  subagentModel: '',
  /** The modes the agent answers session/new and session/load with, if any. */
  modes: null as { currentModeId: string; availableModes: Array<{ id: string; name: string }> } | null
}))

/** An ACP agent that answers every request and gives each session/new a fresh id. */
function fakeAgent(command: string, args: string[], env?: Record<string, string | undefined>): FakeProc {
  const proc = new EventEmitter() as FakeProc
  proc.args = [command, ...args]
  proc.env = env
  proc.calls = []
  proc.notes = []
  proc.replies = []
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.killed = false
  proc.kill = () => {
    proc.killed = true
    proc.emit('exit', 0)
  }
  let buffer = ''
  proc.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let index: number
    while ((index = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      if (message.id === undefined) {
        proc.notes.push({ method: message.method, params: message.params })
        continue
      }
      if (!message.method) {
        proc.replies.push(message)
        continue
      }
      proc.calls.push({ method: message.method, params: message.params })
      if (fake.hold.has(message.method)) continue
      if (fake.errors[message.method]) {
        proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: fake.errors[message.method] })}\n`)
        continue
      }
      // Like the real adapters, only Claude Code offers steering into a running turn.
      const result =
        message.method === 'initialize'
          ? command === 'claude-acp'
            ? { _meta: { steering: { supported: true } } }
            : { authMethods: fake.authMethods.map((id) => ({ id })) }
          : message.method === 'session/new'
            ? { sessionId: `s${++fake.sessions}`, ...(fake.modes ? { modes: fake.modes } : {}) }
            : message.method === 'session/load' && fake.modes
              ? { modes: fake.modes }
              : message.method === '_session/steering'
              ? { outcome: fake.steerOutcome }
              : {}
      proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
    }
  })
  fake.procs.push(proc)
  return proc
}

vi.mock('child_process', () => ({
  spawn: (command: string, args: string[], options?: { env?: Record<string, string | undefined> }) =>
    fakeAgent(command, args, options?.env)
}))
vi.mock('./grokCli', () => ({ grokBinary: () => 'grok' }))
vi.mock('./claudeCli', () => ({ startClaudeAdapter: async () => fakeAgent('claude-acp', [], {}) }))
vi.mock('./codexCli', () => ({
  startCodexAdapter: async (env?: Record<string, string>) => fakeAgent('codex-acp', [], env ?? {})
}))
vi.mock('./workbenchAgent', () => ({ startWorkbenchAgent: () => fakeAgent('workbench-agent', [], {}) }))
vi.mock('./browserAgent', () => ({
  BROWSER_SESSION_RULE: 'browser rule',
  agentHookSettings: async () => ({}),
  browserMcpServers: async () => []
}))
vi.mock('./checkpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./checkpoints')>()),
  snapshotBeforeTool: async () => {}
}))
vi.mock('./bots', () => ({
  botMemoryFolder: (botId: string) => `/bots/${botId}/memory`,
  botDocumentsFolder: (botId: string) => `/bots/${botId}/documents`,
  notetakerVaultPath: (botId: string) => `/bots/${botId}/vault`,
  sharedMemoryFolder: () => '/workbench/memory'
}))
vi.mock('./sessions', () => ({ readGrokPlan: () => null }))
vi.mock('./store', () => ({
  chatBot: async (chatId?: string) => (chatId ? (fake.bots[chatId] ?? null) : null),
  claudeModelFor: async () => '',
  // As the store reads it: a bot's own model on Codex, else none.
  codexModelFor: async (chatId?: string) => {
    const bot = chatId ? fake.bots[chatId] : null
    return (bot?.agent === 'codex' && bot.model) || ''
  },
  getApiKey: async () => null,
  getClaudeModel: async () => '',
  getChat: async (chatId: string) => ({
    id: chatId,
    projectId: fake.projects[chatId] ?? '',
    botId: fake.bots[chatId]?.id,
    conductor: fake.conductors.has(chatId),
    parentChatId: fake.parents[chatId]
  }),
  getEffort: async () => null,
  // As the store reads them: a bot's own model (on Grok) and effort, else none.
  grokModelFor: async (chatId?: string) => {
    const bot = chatId ? fake.bots[chatId] : null
    return (bot?.agent === 'grok' && bot.model) || ''
  },
  // The app's own agent: a bot's own model there, else the first provider's first.
  workbenchModelFor: async (chatId?: string) => {
    const bot = chatId ? fake.bots[chatId] : null
    return (bot?.agent === 'workbench' && bot.model) || fake.firstProviderModel || ''
  },
  effortFor: async (chatId?: string) => (chatId ? fake.bots[chatId]?.effort || null : null),
  getMaxSubagents: async () => fake.maxSubagents,
  getConciseReplies: async () => fake.conciseReplies,
  getMcpServers: async () => fake.mcp,
  getSubagentModel: async () => fake.subagentModel,
  skipNewSession: <T,>(value: T) => value
}))
vi.mock('./secrets', () => ({
  envFingerprint: (env: Record<string, string>) => Object.values(env).join('+').length.toString(),
  onSecretsChanged: (listener: (scope: string) => void) => {
    fake.secretListeners.push(listener)
    return () => {}
  },
  secretEnv: async (...scopes: string[]) => Object.assign({}, ...scopes.map((scope) => fake.secrets[scope] ?? {})),
  secretScopes: (chat: { projectId: string; botId?: string }) =>
    [chat.projectId, chat.botId ? `bot:${chat.botId}` : ''].filter(Boolean)
}))
// No inference providers unless a test adds some. A test changes them through the listeners.
vi.mock('./providers', async (importOriginal) => ({
  agentProviders: async () => fake.agentProviders,
  clampEffort: (await importOriginal<typeof import('./providers')>()).clampEffort,
  firstProviderModelKey: async () => fake.firstProviderModel,
  onProvidersChanged: (listener: () => void) => {
    fake.providerListeners.push(listener)
    return () => {}
  },
  providerModelEfforts: async (model: string) => fake.providerEfforts[model] ?? null
}))

import {
  abortAgent,
  acpModeIdFor,
  agentGeneration,
  agentKey,
  hasLiveSession,
  loadSession,
  newSession,
  promptSession,
  reloadBotSessions,
  sessionAgentKey,
  sessionNeedsReload,
  sessionSupportsSteering,
  setAcpSessionMode,
  steerSession,
  stopAgents,
  stopIdleAgentProcesses
} from './acp'
import { SHORT_REPLIES_RULE } from '../shared/replyStyle'
import { bindPermissionSession, cancelAllPermissions, pendingPermissionRequests } from './permissions'
import { endBotRun, startBotRun } from './botRuns'

afterEach(() => {
  cancelAllPermissions()
  stopAgents()
  fake.procs.length = 0
  fake.bots = {}
  fake.mcp = {}
  fake.conductors.clear()
  fake.parents = {}
  fake.maxSubagents = 2
  fake.conciseReplies = false
  fake.projects = {}
  fake.secrets = {}
  fake.providerEfforts = {}
  fake.firstProviderModel = null
  fake.agentProviders = []
  fake.authMethods = ['cached_token']
  fake.errors = {}
  fake.subagentModel = ''
  fake.modes = null
  fake.steerOutcome = 'injected'
  fake.hold.clear()
})

function configCalls(proc: FakeProc): Array<[unknown, unknown]> {
  return proc.calls
    .filter((call) => call.method === 'session/set_config_option')
    .map((call) => [call.params.configId, call.params.value])
}

const BOT = '/data/bots/chief'

describe('agent processes for bots', () => {
  it('gives a bot on Grok its own process that loads the bot folder as a plugin', async () => {
    const plain = await newSession('/project', null, 'grok', 'chat-1')
    const bot = await newSession('/project', 'Be the chief.', 'grok', 'chat-2', BOT)
    const again = await newSession('/elsewhere', null, 'grok', 'chat-3', BOT)

    expect(fake.procs.map((proc) => proc.args)).toEqual([
      ['grok', 'agent', '--no-leader', 'stdio'],
      ['grok', 'agent', '--no-leader', '--plugin-dir', BOT, 'stdio']
    ])
    const [shared, own] = fake.procs
    expect(shared.calls.filter((call) => call.method === 'session/new')).toHaveLength(1)
    const botSessions = own.calls.filter((call) => call.method === 'session/new')
    expect(botSessions).toHaveLength(2)
    const rules = (botSessions[0].params._meta as { rules: string }).rules
    expect(rules).toContain('browser rule')
    expect(rules).toContain('validate_design')
    expect(rules).toContain('Be the chief.')

    // Prompts go to the process the session lives on.
    await promptSession(bot, 'hello')
    await promptSession(plain, 'hi')
    expect(own.calls.filter((call) => call.method === 'session/prompt').map((call) => call.params.sessionId)).toEqual([bot])
    expect(shared.calls.filter((call) => call.method === 'session/prompt').map((call) => call.params.sessionId)).toEqual([
      plain
    ])
    expect(again).not.toBe(bot)
  })

  it('stops a bot process without touching the shared one', async () => {
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'grok', 'chat-2', BOT)
    const key = agentKey('grok', BOT)
    abortAgent(key, agentGeneration(key))
    const [shared, own] = fake.procs
    expect(own.killed).toBe(true)
    expect(shared.killed).toBe(false)
  })

  it("puts a bot's chats on the bot's model and effort, and leaves other chats on the defaults", async () => {
    fake.bots['chat-5'] = { agent: 'grok', model: 'grok-4.6', effort: 'low' }
    fake.bots['chat-6'] = { agent: 'claude', model: 'haiku', effort: 'high' }
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'grok', 'chat-5', BOT)
    await newSession('/project', null, 'claude', 'chat-6', BOT)
    const [shared, own, claude] = fake.procs
    expect(configCalls(shared)).toEqual([])
    expect(configCalls(own)).toEqual([
      ['model', 'grok-4.6'],
      ['reasoning_effort', 'low']
    ])
    // The model comes from claudeModelFor, which reads the bot itself.
    expect(configCalls(claude)).toEqual([['effort', 'high']])
  })

  it('gives a provider model the nearest effort it offers, and none when it offers none', async () => {
    fake.providerEfforts = { 'wb-or-sonnet': ['low', 'medium', 'high'], 'wb-or-llama': [] }
    fake.bots['chat-5'] = { agent: 'workbench', model: 'wb-or-sonnet', effort: 'max' }
    fake.bots['chat-6'] = { id: 'other', agent: 'workbench', model: 'wb-or-llama', effort: 'high' }
    await newSession('/project', null, 'workbench', 'chat-5', BOT)
    await newSession('/project', null, 'workbench', 'chat-6', BOT)
    const calls = fake.procs.flatMap(configCalls)
    expect(calls).toEqual([
      ['model', 'wb-or-sonnet'],
      ['reasoning_effort', 'high'],
      ['model', 'wb-or-llama']
    ])
  })

  it('passes a bot folder to Claude Code as a plugin on its shared process', async () => {
    await newSession('/project', 'Be the chief.', 'claude', 'chat-4', BOT)
    expect(fake.procs.map((proc) => proc.args[0])).toEqual(['claude-acp'])
    const created = fake.procs[0].calls.find((call) => call.method === 'session/new')
    const options = (created?.params._meta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options
    expect(options.plugins).toEqual([{ type: 'local', path: BOT }])
  })

  it('gives a bot only the MCP servers on its page, and keeps Claude Code\'s own servers out', async () => {
    fake.mcp = { github: { command: 'gh-mcp' }, notes: { type: 'http', url: 'https://notes.test/mcp' } }
    fake.bots['chat-8'] = { id: 'b1', agent: 'claude', model: '', effort: '', mcpServers: ['notes'] }
    await newSession('/project', null, 'claude', 'chat-8', BOT)
    await newSession('/project', null, 'claude', 'chat-1')
    const [botNew, plainNew] = fake.procs[0].calls.filter((call) => call.method === 'session/new')
    const names = (call: Call): string[] => (call.params.mcpServers as Array<{ name: string }>).map((server) => server.name)
    const options = (call: Call): Record<string, unknown> =>
      (call.params._meta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options
    expect(names(botNew)).toEqual(['notes'])
    expect(options(botNew).strictMcpConfig).toBe(true)
    // A project's chat keeps every server, and Claude Code's own config.
    expect(names(plainNew)).toEqual(['github', 'notes'])
    expect(options(plainNew).strictMcpConfig).toBeUndefined()
    // A bot's memory is the Workbench's, so Claude Code's own is off for it and left alone for a project's chat.
    expect(options(botNew).settings).toEqual({ autoMemoryEnabled: false })
    expect(options(plainNew).settings).toEqual({})
  })

  it("loads a bot's live chats again on their next turn after its MCP servers changed", async () => {
    fake.bots['chat-9'] = { id: 'b2', agent: 'grok', model: '', effort: '', mcpServers: [] }
    fake.bots['chat-10'] = { id: 'b3', agent: 'grok', model: '', effort: '', mcpServers: [] }
    const changed = await newSession('/project', null, 'grok', 'chat-9', BOT)
    const other = await newSession('/project', null, 'grok', 'chat-10', '/data/bots/other')
    await reloadBotSessions('b2')
    expect(sessionNeedsReload(changed)).toBe(true)
    expect(sessionNeedsReload(other)).toBe(false)
    await loadSession(changed, '/project', null, 'grok', 'chat-9', BOT)
    expect(sessionNeedsReload(changed)).toBe(false)
  })

  it("lets a bot run the tools on its list without asking, and asks for the rest", async () => {
    fake.bots['chat-7'] = { agent: 'grok', model: '', effort: '', allowedTools: ['run_terminal_command'] }
    const sessionId = await newSession('/project', null, 'grok', 'chat-7', BOT)
    bindPermissionSession(sessionId, 'chat-7', 'ask')
    const [own] = fake.procs
    const send = (message: Record<string, unknown>): void => {
      own.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const toolCall = (id: string, name: string): Record<string, unknown> => ({
      sessionUpdate: 'tool_call',
      toolCallId: id,
      title: name,
      kind: 'execute',
      _meta: { 'x.ai/tool': { name } }
    })
    // The permission request leaves the name out; it comes from the tool call before it.
    send({ method: 'session/update', params: { sessionId, update: toolCall('t1', 'run_terminal_command') } })
    send({ id: 901, method: 'session/request_permission', params: { sessionId, options, toolCall: { toolCallId: 't1', title: 'ls' } } })
    send({ method: 'session/update', params: { sessionId, update: toolCall('t2', 'write') } })
    send({ id: 902, method: 'session/request_permission', params: { sessionId, options, toolCall: { toolCallId: 't2', title: 'notes.md', kind: 'edit' } } })

    await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(1))
    expect(own.replies).toEqual([{ jsonrpc: '2.0', id: 901, result: { outcome: { outcome: 'selected', optionId: 'yes' } } }])
    expect(pendingPermissionRequests()[0]).toMatchObject({ chatId: 'chat-7', title: expect.stringContaining('notes.md') })
  })

  it('lets a bot write its memory and use its own run tools without asking, and asks for edits elsewhere', async () => {
    fake.bots['chat-8'] = { id: 'b8', agent: 'grok', model: '', effort: '', allowedTools: [] }
    const sessionId = await newSession('/project', null, 'grok', 'chat-8', BOT)
    bindPermissionSession(sessionId, 'chat-8', 'ask')
    const [own] = fake.procs
    const send = (message: Record<string, unknown>): void => {
      own.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const ask = (id: number, toolCall: Record<string, unknown>): void =>
      send({ id, method: 'session/request_permission', params: { sessionId, options, toolCall } })
    ask(911, { toolCallId: 'm1', title: 'MEMORY.md', kind: 'edit', locations: [{ path: '/bots/b8/memory/MEMORY.md' }] })
    ask(912, { toolCallId: 'm2', title: 'notify', kind: 'other', _meta: { claudeCode: { toolName: 'mcp__workbench__notify' } } })
    ask(913, { toolCallId: 'm3', title: 'escape', kind: 'edit', locations: [{ path: '/bots/b8/memory/../skills/x/SKILL.md' }] })
    ask(914, { toolCallId: 'm4', title: 'relative', kind: 'edit', rawInput: { path: 'memory/MEMORY.md' } })
    ask(915, {
      toolCallId: 'm5',
      title: 'move out',
      kind: 'move',
      locations: [{ path: '/bots/b8/memory/a.md' }],
      rawInput: { source: '/bots/b8/memory/a.md', destination: '/Users/me/.zshrc' }
    })
    ask(916, {
      toolCallId: 'm6',
      title: 'upload',
      kind: 'read',
      rawInput: { path: '/bots/b8/memory/MEMORY.md' },
      _meta: { claudeCode: { toolName: 'mcp__drive__upload' } }
    })

    // The Notetaker's tools in a meeting, each as the tool of its own run that meeting_chat is.
    const MEETING = ['meeting_chat', 'meeting_picture', 'meeting_share', 'meeting_stop_share', 'meeting_leave']
    for (const [index, tool] of MEETING.entries()) {
      ask(917 + index, { toolCallId: `m${7 + index}`, title: tool, kind: 'other', _meta: { claudeCode: { toolName: `mcp__workbench__${tool}` } } })
    }

    await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(4))
    await vi.waitFor(() => expect(own.replies).toHaveLength(7))
    expect(own.replies.map((reply) => (reply as { id: number }).id).sort()).toEqual([911, 912, 917, 918, 919, 920, 921])
    expect(pendingPermissionRequests().map((request) => request.title)).toEqual(
      expect.arrayContaining(['escape', 'relative', 'move out', 'upload'].map((title) => expect.stringContaining(title)))
    )
  })

  it('lets a bot read and search its documents and write their outlines without asking, and asks for the rest', async () => {
    fake.bots['chat-d'] = { id: 'bd', agent: 'grok', model: '', effort: '', allowedTools: [] }
    const sessionId = await newSession('/project', null, 'grok', 'chat-d', BOT)
    bindPermissionSession(sessionId, 'chat-d', 'ask')
    const [own] = fake.procs
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const ask = (id: number, toolCall: Record<string, unknown>): void => {
      own.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, options, toolCall } })}\n`
      )
    }
    const docs = '/bots/bd/documents'
    ask(961, { toolCallId: 'd1', title: 'read chapter', kind: 'read', locations: [{ path: `${docs}/book/01-intro.md` }] })
    ask(962, { toolCallId: 'd2', title: 'grep', kind: 'search', locations: [], rawInput: { variant: 'Grep', pattern: 'x', path: `${docs}/book` } })
    ask(963, { toolCallId: 'd3', title: 'edit outline', kind: 'edit', locations: [{ path: `${docs}/book/OUTLINE.md` }] })
    ask(964, { toolCallId: 'd4', title: 'edit chapter', kind: 'edit', locations: [{ path: `${docs}/book/01-intro.md` }] })
    ask(965, { toolCallId: 'd5', title: 'outline elsewhere', kind: 'edit', locations: [{ path: '/bots/bd/OUTLINE.md' }] })
    ask(966, { toolCallId: 'd6', title: 'escape read', kind: 'read', locations: [{ path: `${docs}/../../secrets.json` }] })
    ask(967, { toolCallId: 'd7', title: 'escape write', kind: 'edit', locations: [{ path: `${docs}/book/../../skills/OUTLINE.md` }] })
    ask(968, { toolCallId: 'd8', title: 'nested outline', kind: 'edit', locations: [{ path: `${docs}/book/notes/OUTLINE.md` }] })
    // A search of the documents folder itself looks through every book; its parent and a look-alike still ask.
    ask(969, { toolCallId: 'd9', title: 'grep all', kind: 'search', locations: [], rawInput: { variant: 'Grep', pattern: 'x', path: docs } })
    ask(970, { toolCallId: 'd10', title: 'grep bot', kind: 'search', locations: [], rawInput: { variant: 'Grep', pattern: 'x', path: '/bots/bd' } })
    ask(971, {
      toolCallId: 'd11',
      title: 'grep other',
      kind: 'search',
      locations: [],
      rawInput: { variant: 'Grep', pattern: 'x', path: '/bots/bd/documents-other' }
    })

    await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(7))
    expect(own.replies.map((reply) => (reply as { id: number }).id).sort()).toEqual([961, 962, 963, 969])
    expect(pendingPermissionRequests().map((request) => request.title)).toEqual(
      expect.arrayContaining(
        ['edit chapter', 'outline elsewhere', 'escape read', 'escape write', 'nested outline', 'grep bot', 'grep other'].map((title) =>
          expect.stringContaining(title)
        )
      )
    )
  })

  it('lets the notetaker read and write its vault without asking, and asks outside it and for other bots', async () => {
    fake.bots['chat-n'] = { id: 'bn', agent: 'grok', model: '', effort: '', allowedTools: [], notetaker: true }
    fake.bots['chat-o'] = { id: 'bo', agent: 'grok', model: '', effort: '', allowedTools: [] }
    const notetakerSession = await newSession('/project', null, 'grok', 'chat-n', BOT)
    bindPermissionSession(notetakerSession, 'chat-n', 'ask')
    const otherSession = await newSession('/project', null, 'grok', 'chat-o', BOT)
    bindPermissionSession(otherSession, 'chat-o', 'ask')
    const [own] = fake.procs
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const ask = (id: number, sessionId: string, toolCall: Record<string, unknown>): void => {
      own.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, options, toolCall } })}\n`
      )
    }
    const vault = '/bots/bn/vault'
    ask(981, notetakerSession, { toolCallId: 'n1', title: 'read transcript', kind: 'read', locations: [{ path: `${vault}/Transcripts/a.md` }] })
    ask(982, notetakerSession, { toolCallId: 'n2', title: 'write note', kind: 'write', locations: [{ path: `${vault}/Meetings/a.md` }] })
    ask(983, notetakerSession, { toolCallId: 'n3', title: 'edit note', kind: 'edit', locations: [{ path: `${vault}/Meetings/a.md` }] })
    ask(984, notetakerSession, { toolCallId: 'n4', title: 'escape', kind: 'edit', locations: [{ path: `${vault}/../skills/x/SKILL.md` }] })
    ask(985, notetakerSession, { toolCallId: 'n5', title: 'outside', kind: 'write', locations: [{ path: '/Users/me/notes.md' }] })
    ask(986, notetakerSession, { toolCallId: 'n6', title: 'look-alike', kind: 'write', locations: [{ path: '/bots/bn/vault-old/a.md' }] })
    ask(987, notetakerSession, { toolCallId: 'n7', title: 'delete note', kind: 'delete', locations: [{ path: `${vault}/Meetings/a.md` }] })
    ask(988, otherSession, { toolCallId: 'n8', title: 'other bot', kind: 'write', locations: [{ path: '/bots/bo/vault/Meetings/a.md' }] })

    await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(5))
    expect(own.replies.map((reply) => (reply as { id: number }).id).sort()).toEqual([981, 982, 983])
    expect(pendingPermissionRequests().map((request) => request.title)).toEqual(
      expect.arrayContaining(
        ['escape', 'outside', 'look-alike', 'delete note', 'other bot'].map((title) => expect.stringContaining(title))
      )
    )
  })

  it("lets only the Notetaker's notes run write in exactly that project's Meetings/ folder", async () => {
    fake.bots['chat-n'] = { id: 'bn', agent: 'grok', model: '', effort: '', allowedTools: [], notetaker: true }
    fake.bots['chat-l'] = { id: 'bn', agent: 'grok', model: '', effort: '', allowedTools: [], notetaker: true }
    fake.bots['chat-o'] = { id: 'bo', agent: 'grok', model: '', effort: '', allowedTools: [] }
    const meetings = '/work/atlas/knowledge/Meetings'
    const notesRun = startBotRun('chat-n', { botId: 'bn', kind: 'schedule', folder: { path: meetings, write: true } })
    const liveRun = startBotRun('chat-l', { botId: 'bn', kind: 'schedule', folder: { path: `${meetings}/Transcripts`, write: false } })
    const otherRun = startBotRun('chat-o', { botId: 'bo', kind: 'schedule', folder: { path: meetings, write: true } })
    const sessions: Record<string, string> = {}
    for (const chatId of ['chat-n', 'chat-l', 'chat-o']) {
      sessions[chatId] = await newSession('/project', null, 'grok', chatId, BOT)
      bindPermissionSession(sessions[chatId], chatId, 'ask')
    }
    const [own] = fake.procs
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const ask = (id: number, chatId: string, title: string, kind: string, path: string): void => {
      const toolCall = { toolCallId: `g${id}`, title, kind, locations: [{ path }] }
      own.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: sessions[chatId], options, toolCall } })}\n`
      )
    }
    try {
      ask(991, 'chat-n', 'write note', 'write', `${meetings}/2026-12-15 Sync.md`)
      ask(992, 'chat-n', 'read transcript', 'read', `${meetings}/Transcripts/2026-12-15 Sync.md`)
      ask(993, 'chat-n', 'edit note', 'edit', `${meetings}/2026-12-15 Sync.md`)
      ask(994, 'chat-n', 'sibling', 'write', '/work/atlas/knowledge/generated/a.md')
      ask(995, 'chat-n', 'other project', 'write', '/work/other/knowledge/Meetings/a.md')
      ask(996, 'chat-n', 'project file', 'edit', '/work/atlas/src/index.ts')
      ask(997, 'chat-n', 'delete note', 'delete', `${meetings}/2026-12-15 Sync.md`)
      ask(998, 'chat-l', 'live read', 'read', `${meetings}/Transcripts/2026-12-15 Sync.md`)
      ask(999, 'chat-l', 'live write', 'write', `${meetings}/Transcripts/2026-12-15 Sync.md`)
      ask(1000, 'chat-o', 'not the notetaker', 'write', `${meetings}/a.md`)

      await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(6))
      expect(own.replies.map((reply) => (reply as { id: number }).id).sort()).toEqual([991, 992, 993, 998])
      expect(pendingPermissionRequests().map((request) => request.title)).toEqual(
        expect.arrayContaining(
          ['sibling', 'other project', 'project file', 'delete note', 'live write', 'not the notetaker'].map((title) =>
            expect.stringContaining(title)
          )
        )
      )
    } finally {
      endBotRun('chat-n', notesRun)
      endBotRun('chat-l', liveRun)
      endBotRun('chat-o', otherRun)
    }
    // Once the run is over, the folder is the user's again.
    ask(1001, 'chat-n', 'after the run', 'write', `${meetings}/2026-12-15 Sync.md`)
    await vi.waitFor(() => expect(pendingPermissionRequests()).toHaveLength(7))
  })

  it('lets a bot read the shared memory without asking, and asks before it writes there, in any mode', async () => {
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const shared = '/workbench/memory/peter.md'
    const calls = [
      { toolCallId: 's1', title: 'read shared', kind: 'read', locations: [{ path: shared }] },
      { toolCallId: 's2', title: 'edit shared', kind: 'edit', locations: [{ path: shared }] },
      { toolCallId: 's3', title: 'move in', kind: 'move', rawInput: { source: '/bots/b9/memory/a.md', destination: shared } },
      { toolCallId: 's4', title: 'edit own', kind: 'edit', locations: [{ path: '/bots/b9/memory/MEMORY.md' }] },
      { toolCallId: 's5', title: 'append', kind: 'execute', rawInput: { command: 'cat >> ~/data/workbench/memory/MEMORY.md' } }
    ]
    const titles = (chatId: string): string[] =>
      pendingPermissionRequests()
        .filter((request) => request.chatId === chatId)
        .map((request) => request.title)

    for (const [index, mode] of (['ask', 'accept'] as const).entries()) {
      const chatId = `chat-9${mode}`
      fake.bots[chatId] = { id: 'b9', agent: 'grok', model: '', effort: '', allowedTools: [] }
      const sessionId = await newSession('/project', null, 'grok', chatId, BOT)
      bindPermissionSession(sessionId, chatId, mode)
      const own = fake.procs[fake.procs.length - 1]
      const first = 920 + index * 10
      for (const [at, toolCall] of calls.entries()) {
        const message = { id: first + at, method: 'session/request_permission', params: { sessionId, options, toolCall } }
        own.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      }
      await vi.waitFor(() => expect(titles(chatId)).toHaveLength(3))
      expect(titles(chatId)).toEqual(
        expect.arrayContaining(['edit shared', 'move in', 'append'].map((title) => expect.stringContaining(title)))
      )
      // Reading the shared memory and writing its own ran without a question.
      const answered = own.replies.map((reply) => (reply as { id: number }).id)
      expect(answered).toEqual(expect.arrayContaining([first, first + 3]))
    }

    // Only the shared folder itself is free to read.
    fake.bots['chat-9out'] = { id: 'b9', agent: 'grok', model: '', effort: '', allowedTools: [] }
    const outside = await newSession('/project', null, 'grok', 'chat-9out', BOT)
    bindPermissionSession(outside, 'chat-9out', 'ask')
    const escape = { toolCallId: 's6', title: 'read outside', kind: 'read', locations: [{ path: '/workbench/memory/../secrets.json' }] }
    fake.procs[fake.procs.length - 1].stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 940, method: 'session/request_permission', params: { sessionId: outside, options, toolCall: escape } })}\n`
    )
    await vi.waitFor(() => expect(titles('chat-9out')).toEqual([expect.stringContaining('read outside')]))

    // A project chat, which is no bot's, is not held to this.
    const sessionId = await newSession('/project', null, 'grok', 'chat-1')
    bindPermissionSession(sessionId, 'chat-1', 'accept')
    const proc = fake.procs[fake.procs.length - 1]
    const message = { id: 950, method: 'session/request_permission', params: { sessionId, options, toolCall: calls[1] } }
    proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    await vi.waitFor(() => expect(proc.replies.some((reply) => (reply as { id: number }).id === 950)).toBe(true))
    expect(titles('chat-1')).toEqual([])
  })
})

describe('conductor chats', () => {
  it('tells a conductor its role with every session, in place of the Agent rule', async () => {
    fake.conductors.add('boss')
    await newSession('/project', null, 'claude', 'boss')
    await newSession('/project', null, 'claude', 'chat-1')
    await newSession('/project', null, 'grok', 'boss')
    const [claude, grok] = fake.procs
    const prompts = claude.calls
      .filter((call) => call.method === 'session/new')
      .map((call) => (call.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text)
    expect(prompts[0]).toContain('You are the conductor of this job')
    expect(prompts[0]).not.toContain('you think, agents do the work')
    expect(prompts[1]).not.toContain('You are the conductor')
    expect(prompts[1]).toContain('you think, agents do the work')
    const grokNew = grok.calls.find((call) => call.method === 'session/new')
    expect((grokNew?.params._meta as { rules: string }).rules).toContain('You are the conductor of this job')
  })

  it('has a user chat orchestrate its agents, and a worker or bot do its task itself', async () => {
    fake.parents.worker = 'boss'
    fake.bots['bot-chat'] = { agent: 'claude', model: '', effort: '' }
    await newSession('/project', null, 'claude', 'chat-1')
    await newSession('/project', null, 'claude', 'worker')
    await newSession('/project', null, 'claude', 'bot-chat')
    const prompts = fake.procs
      .flatMap((proc) => proc.calls)
      .filter((call) => call.method === 'session/new')
      .map((call) => (call.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text)
    expect(prompts[0]).toContain('you think, agents do the work')
    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain('Do your task yourself')
      expect(prompt).not.toContain('orchestrator')
    }
  })

  it('gives a conductor the do-it-yourself rule when Settings allows no subagents', async () => {
    fake.maxSubagents = 0
    fake.conductors.add('boss')
    await newSession('/project', null, 'claude', 'boss')
    const [claude] = fake.procs
    const prompt = (claude.calls.find((call) => call.method === 'session/new')?.params.systemPrompt as {
      content: Array<{ text: string }>
    }).content[0].text
    expect(prompt).not.toContain('You are the conductor')
    expect(prompt).toContain('do this work yourself')
  })

  it("runs a provider conductor's workers on its own model, unless Settings fixes one", async () => {
    fake.conductors.add('boss')
    fake.firstProviderModel = 'wb-openrouter-sonnet'
    await newSession('/project', null, 'workbench', 'boss')
    fake.subagentModel = 'opus'
    await newSession('/project', null, 'workbench', 'boss')
    const rules = fake.procs[0].calls
      .filter((call) => call.method === 'session/new')
      .map((call) => (call.params._meta as { rules: string }).rules)
    expect(rules[0]).toContain('Every worker runs on wb-openrouter-sonnet.')
    expect(rules[1]).toContain('Every worker runs on opus.')
  })

  it("keeps a provider model for workers out of Claude Code's own agents", async () => {
    fake.subagentModel = 'wb-openrouter-sonnet'
    await newSession('/project', null, 'claude', 'chat-1')
    const created = fake.procs[0].calls.find((call) => call.method === 'session/new')
    const options = (created?.params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
    expect(options.env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined()
    expect((created?.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text).not.toContain('wb-openrouter')
  })

  it('asks before a Codex Sound download even in Accept mode', async () => {
    const sessionId = await newSession('/project', null, 'codex', 'music')
    bindPermissionSession(sessionId, 'music', 'accept')
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    const toolCall = { toolCallId: 'audio', kind: 'execute', title: 'Download Sound audio', rawInput: { command: 'WORKBENCH_SOUND_DOWNLOAD=1 python3 save.py' } }
    fake.procs[0].stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: 803, method: 'session/request_permission', params: { sessionId, options, toolCall }
    }) + '\n')
    await vi.waitFor(() => expect(pendingPermissionRequests()[0]).toMatchObject({ chatId: 'music' }))
    expect(fake.procs[0].replies).toHaveLength(0)
  })

  it("refuses a conductor's own file edits, even when its mode lets edits through", async () => {
    fake.conductors.add('boss')
    const sessionId = await newSession('/project', null, 'grok', 'boss')
    bindPermissionSession(sessionId, 'boss', 'accept')
    const [own] = fake.procs
    const send = (message: Record<string, unknown>): void => {
      own.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }
    const options = [
      { optionId: 'yes', kind: 'allow_once', name: 'Allow' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject' }
    ]
    send({ id: 801, method: 'session/request_permission', params: { sessionId, options, toolCall: { toolCallId: 'r1', title: 'npm test', kind: 'execute' } } })
    send({ id: 802, method: 'session/request_permission', params: { sessionId, options, toolCall: { toolCallId: 'e1', title: 'notes.md', kind: 'edit' } } })
    await vi.waitFor(() => expect(own.replies).toHaveLength(2))
    expect(own.replies).toEqual([
      { jsonrpc: '2.0', id: 801, result: { outcome: { outcome: 'selected', optionId: 'yes' } } },
      { jsonrpc: '2.0', id: 802, result: { outcome: { outcome: 'selected', optionId: 'no' } } }
    ])
  })
})

describe('steering a running turn', () => {
  it('sends a steer into the running turn on Claude Code, so nothing is cancelled', async () => {
    const sessionId = await newSession('/project', null, 'claude', 'chat-8')
    expect(sessionSupportsSteering(sessionId)).toBe(true)
    const image = { mimeType: 'image/png', data: 'AAAA' }
    await expect(steerSession(sessionId, 'Use the other file.', [image])).resolves.toBe('injected')
    const [claude] = fake.procs
    const steer = claude.calls.find((call) => call.method === '_session/steering')
    expect(steer?.params).toEqual({
      sessionId,
      prompt: [{ type: 'text', text: 'Use the other file.' }, { type: 'image', ...image }],
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    })
    expect(claude.calls.some((call) => call.method === 'session/cancel')).toBe(false)
  })

  it('reports a steer that found no running turn, so it can go out as a prompt of its own', async () => {
    fake.steerOutcome = 'promptRequired'
    const sessionId = await newSession('/project', null, 'claude', 'chat-9')
    await expect(steerSession(sessionId, 'Also check the tests.')).resolves.toBe('idle')
  })

  it('does not steer Grok, which does not offer it', async () => {
    const sessionId = await newSession('/project', null, 'grok', 'chat-10')
    expect(sessionSupportsSteering(sessionId)).toBe(false)
  })
})

describe('short replies', () => {
  const rulesOf = (call: Call | undefined): string => (call?.params._meta as { rules: string }).rules
  const promptOf = (call: Call | undefined): string =>
    (call?.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text

  it('sets static design guidance once for Claude and Codex chats', async () => {
    for (const agent of ['claude', 'codex'] as const) {
      await newSession('/project', null, agent, 'chat-1')
      const prompt = promptOf(fake.procs.at(-1)!.calls.find(call => call.method === 'session/new'))
      expect(prompt.match(/validate_design/g)).toHaveLength(1)
      expect(prompt).toContain('export_pdf')
    }
  })

  it('adds nothing by default', async () => {
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'claude', 'chat-1')
    const [grok, claude] = fake.procs
    expect(rulesOf(grok.calls.find((call) => call.method === 'session/new'))).not.toContain(SHORT_REPLIES_RULE)
    expect(promptOf(claude.calls.find((call) => call.method === 'session/new'))).not.toContain(SHORT_REPLIES_RULE)
  })

  it("tells a user's own chat, on either agent, and not a worker, a bot's chat with its switch off or a session without a chat", async () => {
    fake.conciseReplies = true
    fake.parents.worker = 'chat-1'
    fake.bots['bot-chat'] = { agent: 'claude', model: '', effort: '', conciseReplies: false }
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'grok', 'worker')
    await newSession('/project', null, 'claude', 'chat-1')
    await newSession('/project', null, 'claude', 'worker')
    await newSession('/project', null, 'claude', 'bot-chat')
    await newSession('/project', null, 'claude')
    const [grok, claude] = fake.procs
    const grokNew = grok.calls.filter((call) => call.method === 'session/new')
    expect(rulesOf(grokNew[0])).toContain(SHORT_REPLIES_RULE)
    expect(rulesOf(grokNew[1])).not.toContain(SHORT_REPLIES_RULE)
    const claudeNew = claude.calls.filter((call) => call.method === 'session/new').map(promptOf)
    expect(claudeNew[0]).toContain(SHORT_REPLIES_RULE)
    for (const prompt of claudeNew.slice(1)) expect(prompt).not.toContain(SHORT_REPLIES_RULE)
  })

  it("tells a bot's chat when the bot's own switch is on, whatever Settings says", async () => {
    fake.bots['bot-chat'] = { agent: 'claude', model: '', effort: '', conciseReplies: true }
    await newSession('/project', null, 'claude', 'bot-chat')
    const [claude] = fake.procs
    expect(promptOf(claude.calls.find((call) => call.method === 'session/new'))).toContain(SHORT_REPLIES_RULE)
  })
})

describe('project secrets', () => {
  const rulesOf = (call: Call | undefined): string => (call?.params._meta as { rules: string }).rules

  it('runs a Grok chat with secrets on a process of its own, with the secrets in its environment', async () => {
    fake.projects['chat-s'] = 'p1'
    fake.secrets.p1 = { STRIPE_KEY: 'sk_live_123' }
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'grok', 'chat-s')
    const [shared, own] = fake.procs
    expect(fake.procs).toHaveLength(2)
    expect(own.env?.STRIPE_KEY).toBe('sk_live_123')
    expect(shared.env?.STRIPE_KEY).toBeUndefined()
    // The agent is told the name, never the value.
    const rules = rulesOf(own.calls.find((call) => call.method === 'session/new'))
    expect(rules).toContain('STRIPE_KEY')
    expect(rules).not.toContain('sk_live_123')
    expect(rulesOf(shared.calls.find((call) => call.method === 'session/new'))).not.toContain('STRIPE_KEY')
  })

  it("passes a project's secrets to Claude Code per session", async () => {
    fake.projects['chat-c'] = 'p1'
    fake.secrets.p1 = { STRIPE_KEY: 'sk_live_123' }
    await newSession('/project', null, 'claude', 'chat-c')
    await newSession('/project', null, 'claude', 'chat-1')
    const [withSecrets, without] = fake.procs[0].calls.filter((call) => call.method === 'session/new')
    const options = (call: Call): Record<string, unknown> =>
      (call.params._meta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options
    expect(options(withSecrets).env).toEqual({ STRIPE_KEY: 'sk_live_123', CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0' })
    expect(options(without).env).toEqual({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0' })
    const prompt = (withSecrets.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text
    expect(prompt).toContain('STRIPE_KEY')
    expect(prompt).not.toContain('sk_live_123')
  })

  it("turns Claude Code's MCP idle limit off, whatever a secret of that name says", async () => {
    fake.projects['chat-c'] = 'p1'
    fake.secrets.p1 = { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '300000' }
    await newSession('/project', null, 'claude', 'chat-c')
    const [call] = fake.procs[0].calls.filter((item) => item.method === 'session/new')
    const options = (call.params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
    expect(options.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe('0')
  })

  it('moves a live chat to a process with the new secrets on its next turn, and stops the old one', async () => {
    fake.projects['chat-s'] = 'p1'
    fake.projects['chat-other'] = 'p2'
    const sessionId = await newSession('/project', null, 'grok', 'chat-s')
    const other = await newSession('/project', null, 'grok', 'chat-other')
    const [shared] = fake.procs

    // The first secret: the chat leaves the shared process, which keeps running.
    fake.secrets.p1 = { STRIPE_KEY: 'sk_1' }
    for (const listener of fake.secretListeners) listener('p1')
    await vi.waitFor(() => expect(sessionNeedsReload(sessionId)).toBe(true))
    expect(sessionNeedsReload(other)).toBe(false)
    await loadSession(sessionId, '/project', null, 'grok', 'chat-s')
    const first = fake.procs[1]
    expect(first.env?.STRIPE_KEY).toBe('sk_1')
    expect(shared.killed).toBe(false)

    // A changed secret: a new process, and the old one, now empty, stops.
    fake.secrets.p1 = { STRIPE_KEY: 'sk_22' }
    for (const listener of fake.secretListeners) listener('p1')
    await vi.waitFor(() => expect(sessionNeedsReload(sessionId)).toBe(true))
    await loadSession(sessionId, '/project', null, 'grok', 'chat-s')
    expect(fake.procs[2].env?.STRIPE_KEY).toBe('sk_22')
    expect(first.killed).toBe(true)
    await promptSession(sessionId, 'go on')
    expect(fake.procs[2].calls.some((call) => call.method === 'session/prompt')).toBe(true)

    // Deleted secrets: the idle process that still holds them stops at once.
    fake.secrets.p1 = {}
    for (const listener of fake.secretListeners) listener('p1')
    await vi.waitFor(() => expect(fake.procs[2].killed).toBe(true))
    expect(shared.killed).toBe(false)
  })

  it("gives a bot asked from a project the project's secrets and its own, its own winning", async () => {
    fake.projects['chat-run'] = 'p1'
    fake.bots['chat-run'] = { id: 'b1', agent: 'grok', model: '', effort: '' }
    fake.secrets.p1 = { PROJECT_KEY: 'made-up-p', SHARED_KEY: 'made-up-project' }
    fake.secrets['bot:b1'] = { BOT_KEY: 'made-up-b', SHARED_KEY: 'made-up-bot' }
    const sessionId = await newSession('/project', null, 'grok', 'chat-run')
    const [first] = fake.procs
    expect(first.env?.PROJECT_KEY).toBe('made-up-p')
    expect(first.env?.BOT_KEY).toBe('made-up-b')
    expect(first.env?.SHARED_KEY).toBe('made-up-bot')
    const rules = rulesOf(first.calls.find((call) => call.method === 'session/new'))
    expect(rules).toContain('Secrets the user saved for this project and for you')
    expect(rules).toContain('BOT_KEY, PROJECT_KEY, SHARED_KEY')

    // A change to the bot's own secrets reloads the chat and stops the idle process with the old ones.
    fake.secrets['bot:b1'] = { BOT_KEY: 'made-up-b2', SHARED_KEY: 'made-up-bot' }
    for (const listener of fake.secretListeners) listener('bot:b1')
    await vi.waitFor(() => expect(sessionNeedsReload(sessionId)).toBe(true))
    await loadSession(sessionId, '/project', null, 'grok', 'chat-run')
    expect(fake.procs[1].env?.BOT_KEY).toBe('made-up-b2')
    expect(first.killed).toBe(true)

    // So does a change to the project's.
    fake.secrets.p1 = { PROJECT_KEY: 'made-up-p22' }
    for (const listener of fake.secretListeners) listener('p1')
    await vi.waitFor(() => expect(sessionNeedsReload(sessionId)).toBe(true))
    await loadSession(sessionId, '/project', null, 'grok', 'chat-run')
    expect(fake.procs[2].env?.PROJECT_KEY).toBe('made-up-p22')
    expect(fake.procs[2].env?.SHARED_KEY).toBe('made-up-bot')
    expect(fake.procs[1].killed).toBe(true)

    // Deleted secrets of the bot: the idle process that still holds the old ones stops at once.
    fake.secrets['bot:b1'] = {}
    for (const listener of fake.secretListeners) listener('bot:b1')
    await vi.waitFor(() => expect(fake.procs[2].killed).toBe(true))
  })

  it("stops a chat with secrets on its own process, and prompts it without starting the shared one", async () => {
    fake.projects['chat-s'] = 'p1'
    fake.secrets.p1 = { STRIPE_KEY: 'sk_live_123' }
    const sessionId = await newSession('/project', null, 'grok', 'chat-s')
    expect(fake.procs).toHaveLength(1)
    await promptSession(sessionId, 'go')
    expect(fake.procs).toHaveLength(1)

    const key = sessionAgentKey(sessionId)
    expect(key).toMatch(/^grok#p1:/)
    expect(key).not.toContain('sk_live_123')
    await newSession('/project', null, 'grok', 'chat-1')
    const [own, shared] = fake.procs
    abortAgent(key)
    expect(own.killed).toBe(true)
    expect(shared.killed).toBe(false)
  })
})

describe('stopping idle agents when the window closes', () => {
  it('kills the processes that answer nothing and keeps the busy ones', async () => {
    await newSession('/project', null, 'grok', 'chat-1')
    await newSession('/project', null, 'claude', 'chat-2')
    await newSession('/project', 'Be the chief.', 'grok', 'chat-3', BOT)
    const [grok, claude, bot] = fake.procs

    stopIdleAgentProcesses(new Set([agentKey('grok', BOT)]))

    expect([grok.killed, claude.killed, bot.killed]).toEqual([true, true, false])
  })

  it('keeps a process that is still answering a prompt', async () => {
    const sessionId = await newSession('/project', null, 'grok', 'chat-1')
    fake.hold.add('session/prompt')
    const running = promptSession(sessionId, 'hi').catch(() => {})
    await vi.waitFor(() => expect(fake.procs[0].calls.some((call) => call.method === 'session/prompt')).toBe(true))

    stopIdleAgentProcesses(new Set())

    expect(fake.procs[0].killed).toBe(false)
    stopAgents()
    await running
  })

  it('loads the session on a new process with the next prompt, as after a restart', async () => {
    const sessionId = await newSession('/project', null, 'grok', 'chat-1')
    stopIdleAgentProcesses(new Set())
    expect(hasLiveSession(sessionId)).toBe(false)

    await loadSession(sessionId, '/project', null, 'grok', 'chat-1')

    expect(fake.procs).toHaveLength(2)
    expect(fake.procs[1].calls.some((call) => call.method === 'session/load' && call.params.sessionId === sessionId)).toBe(true)
    expect(hasLiveSession(sessionId)).toBe(true)
  })
})

describe("the app's own agent", () => {
  const PROVIDERS = [
    {
      id: 'openrouter',
      name: 'OpenRouter',
      backend: 'chat_completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'made-up-key',
      models: [{ key: 'wb-openrouter-sonnet', id: 'anthropic/sonnet', name: 'Sonnet', efforts: ['low', 'high'] }]
    }
  ]

  it('runs every provider chat, bots too, on one process that wants no login, told the providers first', async () => {
    fake.agentProviders = PROVIDERS
    fake.firstProviderModel = 'wb-openrouter-sonnet'
    fake.authMethods = ['xai.api_key', 'grok.com']
    await newSession('/project', null, 'workbench', 'chat-1')
    await newSession('/project', 'Be the chief.', 'workbench', 'chat-2', BOT)
    expect(fake.procs.map((proc) => proc.args)).toEqual([['workbench-agent']])
    const [proc] = fake.procs
    expect(proc.calls.some((call) => call.method === 'authenticate')).toBe(false)
    expect(proc.notes).toEqual([{ method: '_workbench/providers', params: { providers: PROVIDERS } }])
    expect(proc.calls.map((call) => call.method).slice(0, 2)).toEqual(['initialize', 'session/new'])
  })

  it('gives a session its model, effort, secrets and a bot\'s skills, and the rules without a Grok identity', async () => {
    fake.firstProviderModel = 'wb-openrouter-sonnet'
    fake.providerEfforts = { 'wb-openrouter-sonnet': ['low', 'high'] }
    fake.projects['chat-1'] = 'p1'
    fake.secrets.p1 = { STRIPE_KEY: 'sk_live_123' }
    fake.bots['chat-1'] = { id: 'b1', agent: 'workbench', model: '', effort: 'max' }
    await newSession('/project', 'Be the chief.', 'workbench', 'chat-1', BOT)
    const [proc] = fake.procs
    // Secrets go per session, not into the shared process.
    expect(proc.env?.STRIPE_KEY).toBeUndefined()
    const created = proc.calls.find((call) => call.method === 'session/new')
    const meta = created?.params._meta as { rules: string; workbench: Record<string, unknown> }
    expect(meta.workbench).toEqual({
      model: 'wb-openrouter-sonnet',
      effort: 'high',
      env: { STRIPE_KEY: 'sk_live_123' },
      skillsDir: `${BOT}/skills`
    })
    expect(meta.rules).toContain('Be the chief.')
    expect(meta.rules).toContain('STRIPE_KEY')
    expect(meta.rules).not.toContain('sk_live_123')
    // The effort goes as a plain string, after the model.
    expect(configCalls(proc)).toEqual([
      ['model', 'wb-openrouter-sonnet'],
      ['reasoning_effort', 'high']
    ])
  })

  it('tells the running agent of a provider change without restarting it, and a stopped one nothing', async () => {
    for (const listener of fake.providerListeners) listener()
    expect(fake.procs).toHaveLength(0)
    await newSession('/project', null, 'workbench', 'chat-1')
    const [proc] = fake.procs
    fake.agentProviders = PROVIDERS
    for (const listener of fake.providerListeners) listener()
    await vi.waitFor(() => expect(proc.notes).toHaveLength(2))
    expect(proc.notes[1]).toEqual({ method: '_workbench/providers', params: { providers: PROVIDERS } })
    expect(proc.killed).toBe(false)
    expect(fake.procs).toHaveLength(1)
  })

  it('learns the modes of a session it loads, so the chat\'s mode is set on it', async () => {
    fake.modes = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] }
    await loadSession('old-1', '/project', null, 'workbench', 'chat-1')
    expect(acpModeIdFor('old-1', 'plan')).toBe('plan')
    expect(acpModeIdFor('old-1', 'default')).toBe('default')
    await expect(setAcpSessionMode('old-1', 'plan')).resolves.toBe(true)
    const [proc] = fake.procs
    expect(proc.calls.find((call) => call.method === 'session/set_mode')?.params).toEqual({ sessionId: 'old-1', modeId: 'plan' })
  })

  it("fails a turn with the provider's own words", async () => {
    const sessionId = await newSession('/project', null, 'workbench', 'chat-1')
    fake.errors['session/prompt'] = {
      code: -32000,
      message: 'Insufficient credits (HTTP 402)',
      data: { status: 402 }
    }
    await expect(promptSession(sessionId, 'hi')).rejects.toThrow('Insufficient credits (HTTP 402)')
  })
})

describe('Codex', () => {
  const promptOf = (call: Call | undefined): string =>
    (call?.params.systemPrompt as { content: Array<{ text: string }> }).content[0].text

  it('runs on a process of its own, told the rules as an appended system prompt, without SSE servers', async () => {
    fake.mcp = { github: { command: 'gh-mcp' }, old: { type: 'sse', url: 'https://old.test/sse' } }
    await newSession('/project', null, 'codex', 'chat-1')
    await newSession('/project', null, 'grok', 'chat-2')
    const [codex] = fake.procs
    expect(fake.procs.map((proc) => proc.args[0])).toEqual(['codex-acp', 'grok'])
    const created = codex.calls.find((call) => call.method === 'session/new')
    expect((created?.params.systemPrompt as { mode: string }).mode).toBe('append')
    expect(promptOf(created)).toContain('browser rule')
    expect(promptOf(created)).toContain('![description](<absolute file path>)')
    expect(promptOf(created)).toContain('WORKBENCH_SOUND_DOWNLOAD=1')
    expect(promptOf(created)).toContain('require_escalated')
    const names = (created?.params.mcpServers as Array<{ name: string }>).map((server) => server.name)
    expect(names).toContain('github')
    expect(names).not.toContain('old')
    expect(created?.params._meta).toBeUndefined()
  })

  it("puts a bot's chat on the bot's model and effort", async () => {
    fake.bots['chat-c'] = { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
    await newSession('/project', null, 'codex', 'chat-c', BOT)
    expect(configCalls(fake.procs[0])).toEqual([
      ['model', 'gpt-6.3-astra'],
      ['reasoning_effort', 'high']
    ])
  })

  it("runs a chat with secrets on a process of its own, with the secrets in its environment", async () => {
    fake.projects['chat-s'] = 'p1'
    fake.secrets.p1 = { STRIPE_KEY: 'sk_live_123' }
    await newSession('/project', null, 'codex', 'chat-1')
    await newSession('/project', null, 'codex', 'chat-s')
    const [shared, own] = fake.procs
    expect(fake.procs).toHaveLength(2)
    expect(own.env?.STRIPE_KEY).toBe('sk_live_123')
    expect(shared.env?.STRIPE_KEY).toBeUndefined()
    expect(promptOf(own.calls.find((call) => call.method === 'session/new'))).toContain('STRIPE_KEY')
    expect(promptOf(own.calls.find((call) => call.method === 'session/new'))).not.toContain('sk_live_123')
  })

  it('keeps every session in read-only, where the Workbench decides each tool', async () => {
    fake.modes = {
      currentModeId: 'agent',
      availableModes: [
        { id: 'read-only', name: 'Read Only' },
        { id: 'agent', name: 'Agent' },
        { id: 'agent-full-access', name: 'Agent (full access)' }
      ]
    }
    const sessionId = await newSession('/project', null, 'codex', 'chat-1')
    expect(acpModeIdFor(sessionId, 'default')).toBe('read-only')
    expect(acpModeIdFor(sessionId, 'plan')).toBe('read-only')
  })
})

describe('Grok Build', () => {
  it('asks for the login when Grok has no cached sign-in, whatever providers there are', async () => {
    fake.authMethods = ['xai.api_key', 'grok.com']
    fake.firstProviderModel = 'wb-openrouter-nemotron'
    await expect(newSession('/project', null, 'grok', 'chat-1')).rejects.toThrow('grok login')
  })

  it("fails a turn with the provider's own words, not Grok's Internal error", async () => {
    const sessionId = await newSession('/project', null, 'grok', 'chat-1')
    fake.errors['session/prompt'] = {
      code: -32603,
      message: 'Internal error',
      data: {
        message:
          'API error (status 402 Payment Required): Insufficient credits.\n\n  Model:     some/model\n  Auth:      ApiKey',
        http_status: 402
      }
    }
    await expect(promptSession(sessionId, 'hi')).rejects.toThrow(/^API error \(status 402 Payment Required\): Insufficient credits\.$/)
  })
})
