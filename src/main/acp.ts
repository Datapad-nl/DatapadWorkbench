import { execFileSync, spawn } from 'child_process'
import readline from 'readline'
import { onlyMcpServers, toAcpMcpServers } from '../shared/mcp'
import { agentToolRule, conductorRule, conductorWorkerModel } from '../shared/conductor'
import designSkill from '../../resources/skills/workbench-design/SKILL.md?raw'
import { SHORT_REPLIES_RULE } from '../shared/replyStyle'
import { isToolAllowed, toolCallName } from '../shared/botTools'
import { BROWSER_SESSION_RULE, agentHookSettings, browserMcpServers } from './browserAgent'
import { type AgentProcess, startClaudeAdapter } from './claudeCli'
import { startCodexAdapter } from './codexCli'
import { getGrokCliInfo, grokBinary } from './grokCli'
import { relPath, snapshotBeforeTool, toolPaths } from './checkpoints'
import { botRun } from './botRuns'
import {
  LESSONS_FILE,
  PROBLEMS_FILE,
  botDocumentsFolder,
  botMemoryFolder,
  botsDir,
  notetakerVaultPath,
  sharedMemoryFolder
} from './bots'
import {
  askPermission,
  cancelAllPermissions,
  cancelSessionPermissions,
  chatIdForSession,
  decidePermission,
  fallbackSessionId,
  findClash,
  isMutatingTool,
  isPlanGateTool,
  isSessionStopped,
  modeForSession,
  noteDeniedPermission,
  outcomeFor,
  pickOption,
  type PermissionOption,
  type PermissionParams
} from './permissions'
import {
  askUserQuestions,
  cancelAgentQuestions,
  cancelSessionQuestions,
  elicitationResult,
  isElicitationMethod,
  isUserQuestionMethod,
  looksLikeUserQuestion,
  parseAsk,
  skipOutcome
} from './questions'
import { tmpdir } from 'os'
import { isAbsolute, join, resolve, sep } from 'path'
import {
  normalizeReasoningEffort,
  type AgentCommand,
  type ChatAgent,
  type ClaudeOptions,
  type ReasoningEffort,
  type UsagePeriodKind,
  type UsageSnapshot,
  type WorkbenchAgentStatus
} from '../shared/types'
import {
  chatBot,
  claudeModelFor,
  codexModelFor,
  effortFor,
  getApiKey,
  getClaudeModel,
  getChat,
  getEffort,
  getConciseReplies,
  getMaxSubagents,
  getMcpServers,
  getSubagentModel,
  grokModelFor,
  skipNewSession,
  workbenchModelFor
} from './store'
import { readGrokPlan } from './sessions'
import { envFingerprint, onSecretsChanged, secretEnv, secretScopes } from './secrets'
import { agentProviders, clampEffort, onProvidersChanged, providerModelEfforts } from './providers'
import { startWorkbenchAgent } from './workbenchAgent'
import { descendantPids, sessionsToClose } from './sessionLimits'

type JsonRpc = {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string; code?: number; data?: unknown }
}

/**
 * What a failed request says. Grok answers a failed turn with "Internal error" and puts the model
 * endpoint's own words, such as a provider's 401 or 402, in `data.message`, followed by a block of details.
 */
function rpcErrorMessage(error: NonNullable<JsonRpc['error']>): string {
  const data = error.data as { message?: unknown } | null | undefined
  const detail = typeof data?.message === 'string' ? data.message.split('\n\n')[0].trim() : ''
  return detail || error.message || JSON.stringify(error)
}

export type SessionMode = {
  id: string
  name: string
  description?: string
}

export type ExitPlanOutcome = 'approved' | 'cancelled' | 'abandoned'

type ExitPlanParams = {
  sessionId?: string
  planContent?: string
  plan_content?: string
  plan?: string | { content?: string; markdown?: string }
  markdown?: string
  content?: string
}

type PendingExit = {
  id: number | string
  sessionId: string
  chatId: string
  markdown: string
  resolve: (outcome: ExitPlanOutcome) => void
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
  method?: string
  sessionId?: string
}

export type SessionUpdate = {
  sessionId: string
  update: {
    sessionUpdate?: string
    content?: unknown
    title?: string
    kind?: string
    status?: string
    toolCallId?: string
    locations?: Array<{ path?: string; line?: number }>
    entries?: Array<{ content?: string; status?: string; priority?: string }>
    rawInput?: unknown
    rawOutput?: unknown
    _meta?: unknown
    name?: string
    currentModeId?: string
    modeId?: string
    message?: string
    objective?: string
    current_deliverable_title?: string
    currentDeliverableTitle?: string
    completed_deliverables?: number
    completedDeliverables?: number
    total_deliverables?: number
    totalDeliverables?: number
    availableCommands?: Array<{ name?: unknown; description?: unknown; input?: { hint?: unknown } | null }>
    /** Context use: Claude Code's `usage_update`, Grok's `turn_completed` and auto-compact notices. */
    used?: number
    size?: number
    tokensPerSecond?: number
    usage?: { inputTokens?: number; modelCalls?: number }
    tokens_used?: number
    context_window?: number
    tokens_after?: number
  }
}

export function contentText(content: unknown): string | null {
  if (!content) return null
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = content.map(contentText).filter((part): part is string => Boolean(part))
    return parts.length > 0 ? parts.join('') : null
  }
  if (typeof content !== 'object') return null
  const record = content as { text?: unknown; content?: unknown }
  if (typeof record.text === 'string') return record.text
  if (record.content !== undefined) return contentText(record.content)
  return null
}

const UPDATE_LISTENERS = new Set<(update: SessionUpdate) => void>()
const TASK_LISTENERS = new Set<(sessionId: string, message: unknown) => void>()
const SDK_LISTENERS = new Set<(sessionId: string, message: unknown) => void>()
/** A session's process is gone or starts over, so none of its background tasks run. */
const NO_BACKGROUND_TASKS = { type: 'system', subtype: 'background_tasks_changed', tasks: [] }
const EXIT_PLAN_LISTENERS = new Set<(input: { chatId: string; sessionId: string; markdown: string }) => void>()
const acpSessionModes = new Map<string, { current: string; available: SessionMode[] }>()
const acpSessionCommands = new Map<string, AgentCommand[]>()
const pendingExits = new Map<string, PendingExit>()
const queuedVerdicts = new Map<string, { outcome: ExitPlanOutcome; at: number }>()
/** A verdict given before the agent asked. Kept only briefly, so it cannot answer a later plan. */
const QUEUED_VERDICT_TTL_MS = 60_000
const SESSION_UPDATE_METHODS = new Set(['session/update', 'x.ai/session/update', '_x.ai/session/update'])

/**
 * Tool names by tool call id, from the tool call updates. Claude Code names an MCP tool in its permission request
 * but other tools only in the tool call that comes before it. Holds the latest calls only.
 */
const toolCallNames = new Map<string, string>()

function noteToolCallName(update: SessionUpdate['update'] | undefined): void {
  const kind = update?.sessionUpdate
  if ((kind !== 'tool_call' && kind !== 'tool_call_update') || !update?.toolCallId) return
  const name = toolCallName(update)
  if (!name) return
  toolCallNames.delete(update.toolCallId)
  toolCallNames.set(update.toolCallId, name)
  if (toolCallNames.size > 500) toolCallNames.delete(toolCallNames.keys().next().value as string)
}

/** A bot's own tools for its unattended runs, which it runs without asking. */
const BOT_RUN_TOOL_NAMES = new Set([
  'mcp__workbench__notify',
  'mcp__workbench__follow_up',
  'mcp__workbench__meeting_chat',
  'mcp__workbench__meeting_picture',
  'mcp__workbench__meeting_share',
  'mcp__workbench__meeting_stop_share',
  'mcp__workbench__meeting_leave'
])
/** Tool kinds a bot may use in its memory folder without asking. */
const MEMORY_KINDS = new Set(['read', 'edit', 'write', 'delete', 'move'])

/** Every string in a tool's input that reads as a full path, under any key, such as a move's destination. */
function fullPathsIn(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') {
    const text = value.trim()
    if (isAbsolute(text) || text.startsWith('~')) found.push(text)
  } else if (Array.isArray(value)) {
    for (const item of value) fullPathsIn(item, found)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) fullPathsIn(item, found)
  }
  return found
}

/** Whether every path this tool names is inside `folder`, given as a full path, or with `orFolder` the folder itself. */
function onlyInside(folder: string, tool: PermissionParams['toolCall'], orFolder = false): boolean {
  if (!tool) return false
  const named = toolPaths(tool)
  const paths = [...named, ...fullPathsIn(tool.rawInput)]
  const fits = (path: string): boolean =>
    relPath(folder, path) !== null || (orFolder && resolve(path.trim()) === resolve(folder))
  return named.length > 0 && paths.every((path) => isAbsolute(path.trim()) && fits(path))
}

/** Whether every path this tool names is the OUTLINE.md of one document, `<documents>/<id>/OUTLINE.md`. */
function onlyOutlines(documents: string, tool: PermissionParams['toolCall']): boolean {
  if (!tool) return false
  const named = toolPaths(tool)
  const paths = [...named, ...fullPathsIn(tool.rawInput)]
  return (
    named.length > 0 &&
    paths.every((path) => isAbsolute(path.trim()) && /^[^/]+\/OUTLINE\.md$/.test(relPath(documents, path) ?? ''))
  )
}

/** Whether every path this tool names is the LESSONS.md or PROBLEMS.md of a bot, `<bots>/<id>/memory/<file>`. */
function onlyLessonFiles(tool: PermissionParams['toolCall']): boolean {
  if (!tool) return false
  const named = toolPaths(tool)
  const paths = [...named, ...fullPathsIn(tool.rawInput)]
  const fits = (path: string): boolean => {
    const [botId, folder, file, ...rest] = (relPath(botsDir(), path) ?? '').split('/')
    return !!botId && folder === 'memory' && (file === LESSONS_FILE || file === PROBLEMS_FILE) && rest.length === 0
  }
  return named.length > 0 && paths.every((path) => isAbsolute(path.trim()) && fits(path))
}

/**
 * Whether a bot chat may run this tool without asking: the tool is on the bot's list, it is one of the
 * bot's own run tools, it reads or writes only the bot's memory folder, it reads or searches its documents or
 * writes only their outlines, or it only reads the shared memory. The chief of staff may also read and write
 * the LESSONS.md and PROBLEMS.md of every bot, and the notetaker its vault, and the folder its run was given.
 */
async function botAllowsTool(sessionId: string, params: PermissionParams): Promise<boolean> {
  const tool = params.toolCall
  const name = toolCallName(tool) ?? (tool?.toolCallId ? toolCallNames.get(tool.toolCallId) : undefined)
  const bot = await chatBot(chatIdForSession(sessionId) ?? undefined).catch(() => null)
  if (!bot) return false
  if (name && (BOT_RUN_TOOL_NAMES.has(name) || isToolAllowed(bot.allowedTools, name))) return true
  // The chief of staff hands out work on its unattended heartbeat. ask_bot itself refuses outside a bot's own chats.
  if (bot.chief && name === 'mcp__workbench__ask_bot') return true
  // An MCP tool may send what it reads elsewhere, so only the agent's own file tools count.
  if (name?.startsWith('mcp__')) return false
  const kind = (tool?.kind ?? '').toLowerCase()
  if (MEMORY_KINDS.has(kind) && onlyInside(botMemoryFolder(bot.id), tool)) return true
  // The chief learns the lessons of what went wrong for every bot.
  if (bot.chief && (kind === 'read' || kind === 'edit' || kind === 'write') && onlyLessonFiles(tool)) return true
  // The notetaker reads its transcripts and writes its meeting notes in its vault.
  if (bot.notetaker && (kind === 'read' || kind === 'edit' || kind === 'write') && onlyInside(notetakerVaultPath(bot.id), tool)) {
    return true
  }
  // A meeting of a project: its run may use exactly that project's Meetings/ folder, the notes run to write in it.
  const folder = bot.notetaker ? botRun(chatIdForSession(sessionId) ?? '')?.folder : undefined
  if (folder && (kind === 'read' || (folder.write && (kind === 'edit' || kind === 'write'))) && onlyInside(folder.path, tool)) {
    return true
  }
  // Claude Code's Grep and Glob and Grok's grep arrive as `search`, with the folder in the input's `path`.
  // A search of the documents folder itself looks through every document.
  const documents = botDocumentsFolder(bot.id)
  if ((kind === 'read' || kind === 'search') && onlyInside(documents, tool, true)) return true
  if ((kind === 'edit' || kind === 'write') && onlyOutlines(documents, tool)) return true
  return kind === 'read' && onlyInside(sharedMemoryFolder(), tool)
}

/**
 * Whether a bot chat's tool may change the shared memory, which every bot then reads: any tool but a read or
 * a search that names the folder, as a path or inside a shell command.
 */
async function botWritesSharedMemory(sessionId: string, params: PermissionParams): Promise<boolean> {
  const tool = params.toolCall
  const kind = (tool?.kind ?? '').toLowerCase()
  if (!tool || kind === 'read' || kind === 'search') return false
  const shared = sharedMemoryFolder()
  const paths = [...toolPaths(tool), ...fullPathsIn(tool.rawInput)]
  // A command may write the folder with ~ or an escaped space, so its last three names are looked for.
  const tail = shared.split(sep).slice(-3).join('/')
  const text = `${tool.title ?? ''} ${JSON.stringify(tool.rawInput ?? '')}`.replace(/\\+/g, '/')
  const named = text.includes(tail) || paths.some((path) => isAbsolute(path.trim()) && relPath(shared, path) !== null)
  return named && Boolean(await chatBot(chatIdForSession(sessionId) ?? undefined).catch(() => null))
}

/**
 * A chat's secrets, for the environment of a Grok process. `id` is the scopes, joined by `+`, and a
 * fingerprint of the values, so changed secrets get a process of their own.
 */
export type ProcEnv = { id: string; vars: Record<string, string> }

/**
 * One ACP agent process. Grok Build and Claude Code each get their own, and so does every bot on
 * Grok Build, because Grok takes a bot's skills (`--plugin-dir`) for the whole process. So does every
 * project with secrets on Grok Build, which takes environment variables only for the whole process.
 * The app's own agent takes skills and secrets per session, so all its chats share one.
 */
type Conn = {
  agent: ChatAgent
  /** `grok`, `claude`, `workbench`, or `grok@<bot folder>`, each with `#<env id>` when it runs with secrets. */
  key: AgentKey
  pluginDir: string | null
  env: ProcEnv | null
  proc: AgentProcess | null
  /** Counts spawns, so a timer can tell the process it meant from a respawn. */
  generation: number
  ready: Promise<void> | null
  /** The agent takes `_session/steering`: a message added to the running turn without cancelling it. */
  steering: boolean
  nextId: number
  pending: Map<number, Pending>
  liveSessions: Set<string>
  inbound: JsonRpc[]
  flushScheduled: boolean
}

/** Names one agent process. A chat agent's own name is the key of its shared process. */
export type AgentKey = string

/** The process a session runs on: Claude Code takes a bot's skills per session, Grok per process. */
export function agentKey(agent: ChatAgent, pluginDir?: string | null, env?: ProcEnv | null): AgentKey {
  // Codex, like Grok, takes environment variables only for the whole process. It takes no skills.
  if (agent === 'codex') return env ? `codex#${env.id}` : 'codex'
  if (agent !== 'grok') return agent
  return `${pluginDir ? `grok@${pluginDir}` : 'grok'}${env ? `#${env.id}` : ''}`
}

function makeConn(agent: ChatAgent, pluginDir: string | null = null, env: ProcEnv | null = null): Conn {
  return {
    agent,
    key: agentKey(agent, pluginDir, env),
    pluginDir: agent === 'grok' ? pluginDir : null,
    env: agent === 'grok' || agent === 'codex' ? env : null,
    proc: null,
    generation: 0,
    ready: null,
    steering: false,
    nextId: 1,
    pending: new Map(),
    liveSessions: new Set(),
    inbound: [],
    flushScheduled: false
  }
}

const conns = new Map<AgentKey, Conn>([
  ['grok', makeConn('grok')],
  ['claude', makeConn('claude')],
  ['codex', makeConn('codex')],
  ['workbench', makeConn('workbench')]
])
const grokConn = conns.get('grok') as Conn
const claudeConn = conns.get('claude') as Conn
const codexConn = conns.get('codex') as Conn
const workbenchConn = conns.get('workbench') as Conn

function connFor(agent: ChatAgent, pluginDir?: string | null, env?: ProcEnv | null): Conn {
  const key = agentKey(agent, pluginDir, env)
  let conn = conns.get(key)
  if (!conn) {
    conn = makeConn(agent, pluginDir, env)
    conns.set(key, conn)
  }
  return conn
}

const sessionAgents = new Map<string, ChatAgent>()
/** The process of each session, when it is not its agent's shared one. */
const sessionConns = new Map<string, Conn>()
/** The chat of each session, for the model that chat runs on. */
const sessionChatIds = new Map<string, string>()

/**
 * A live session keeps a process of its own inside its agent: Claude Code's, with its MCP servers. One
 * idle this long is closed, and at most this many stay live. A closed one loads again on its next turn.
 */
const SESSION_IDLE_MS = 15 * 60_000
const MAX_LIVE_SESSIONS = 8
const SESSION_SWEEP_MS = 60_000
/** When each session last had a prompt, an update, or was opened or loaded. */
const sessionActive = new Map<string, number>()
/** Sessions being closed. Loading one waits for that, so the close cannot end the loaded session. */
const closingSessions = new Map<string, Promise<unknown>>()
let sessionSweep: ReturnType<typeof setInterval> | null = null
/** What the app knows a session is doing besides waiting on its agent, such as a turn or a background task. */
let sessionBusy: (sessionId: string) => boolean = () => false

/** Claude Code's ExitPlanMode arrives as a permission request with these option ids. */
const CLAUDE_EXIT_PLAN_OPTION = 'exit-plan-'
const CLAUDE_EXIT_PLAN_APPROVE = 'exit-plan-default'

export function agentForSession(sessionId: string): ChatAgent {
  return sessionAgents.get(sessionId) ?? 'grok'
}

function connForSession(sessionId: string): Conn {
  return sessionConns.get(sessionId) ?? connFor(agentForSession(sessionId))
}

/** The key of the process a session runs on, for stopping that process and no other. */
export function sessionAgentKey(sessionId: string): AgentKey {
  return connForSession(sessionId).key
}

function bindSession(sessionId: string, conn: Conn): void {
  sessionAgents.set(sessionId, conn.agent)
  if (conn.key !== conn.agent) sessionConns.set(sessionId, conn)
  else sessionConns.delete(sessionId)
}

/** Request ids from two processes can collide, so all but the shared Grok one get a prefix. */
function promptRequestId(conn: Conn, id: number | string): string {
  return conn.key === 'grok' ? String(id) : `${conn.key}:${id}`
}

async function spawnAgent(
  agent: ChatAgent,
  pluginDir?: string | null,
  secrets?: ProcEnv | null
): Promise<AgentProcess> {
  if (agent === 'claude') return startClaudeAdapter()
  if (agent === 'codex') return startCodexAdapter(secrets?.vars)
  if (agent === 'workbench') return startWorkbenchAgent()
  const plugin = pluginDir ? ['--plugin-dir', pluginDir] : []
  return spawn(grokBinary(), ['agent', '--no-leader', ...plugin, 'stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: secrets ? { ...process.env, ...secrets.vars } : process.env
  })
}

/** A chat's scopes and secrets, which its agent's shell gets as environment variables. */
async function chatSecrets(chatId?: string): Promise<{ scopes: string[]; env: Record<string, string> }> {
  const chat = chatId ? await getChat(chatId).catch(() => null) : null
  const scopes = chat ? secretScopes(chat) : []
  return { scopes, env: await secretEnv(...scopes) }
}

/** The environment of the Grok or Codex process for a chat with secrets. Null on the shared process. */
export async function grokProcEnv(agent: ChatAgent, chatId?: string): Promise<ProcEnv | null> {
  if (agent !== 'grok' && agent !== 'codex') return null
  const { scopes, env } = await chatSecrets(chatId)
  return Object.keys(env).length > 0 ? { id: `${scopes.join('+')}:${envFingerprint(env)}`, vars: env } : null
}

/** Session rules that name the chat's secrets, so the agent uses them and does not ask again. */
function secretsRule(names: string[], scopes: string[]): string | null {
  if (names.length === 0) return null
  // A bot asked from a project gets the project's secrets and its own.
  const owner = scopes.length > 1 ? 'this project and for you' : 'this project'
  return [
    `Secrets the user saved for ${owner} are set as environment variables in your shell: ${names.join(', ')}.`,
    'Use them by name ($NAME). Never print, echo, log or write their values into files, commits or messages, and do not run commands that print the environment, such as env or printenv.',
    'When you need another secret, such as an API key, call `request_secret` on the workbench MCP. Never ask for one in the chat.'
  ].join(' ')
}

function isClaudeExitPlan(options: PermissionOption[]): boolean {
  return options.some((option) => option.optionId.startsWith(CLAUDE_EXIT_PLAN_OPTION))
}

/** Answer "allow" once, so Claude Code never writes an always-allow rule into the user's settings. */
function claudeOptions(options: PermissionOption[]): PermissionOption[] {
  if (!options.some((option) => option.kind === 'allow_once')) return options
  return options.filter((option) => option.kind !== 'allow_always')
}

type TurnWait = {
  done: boolean
  waiters: Array<() => void>
  /** A turn we stopped waiting for still owes its turn_completed. That late one must not end the next turn. */
  owed: number
  /** Called once nothing is owed. */
  owedWaiters: Array<() => void>
}

const turnWaits = new Map<string, TurnWait>()

function turnWait(sessionId: string): TurnWait {
  const state = turnWaits.get(sessionId) ?? { done: false, waiters: [], owed: 0, owedWaiters: [] }
  turnWaits.set(sessionId, state)
  return state
}

function beginTurn(sessionId: string): void {
  turnWait(sessionId).done = false
}

function markTurnDone(sessionId: string): void {
  const state = turnWait(sessionId)
  state.done = true
  const waiters = state.waiters.splice(0)
  for (const waiter of waiters) waiter()
}

/** A turn_completed from the agent. One owed by an earlier turn is used up instead. */
function noteTurnCompleted(sessionId: string): void {
  const state = turnWait(sessionId)
  if (state.owed > 0 && !state.done) {
    state.owed -= 1
    if (state.owed === 0) for (const waiter of state.owedWaiters.splice(0)) waiter()
    return
  }
  markTurnDone(sessionId)
}

/**
 * Waits, up to `timeoutMs`, for an earlier turn still streaming on the session to finish. Its last
 * words carry no turn id, so a prompt sent before then would take them as its own.
 */
export function previousTurnEnded(sessionId: string, timeoutMs = 2_000): Promise<void> {
  const state = turnWaits.get(sessionId)
  if (!state || state.owed === 0) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      state.owedWaiters = state.owedWaiters.filter((waiter) => waiter !== finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    state.owedWaiters.push(finish)
  })
}

function waitForTurnEnd(sessionId: string, timeoutMs = 500): Promise<void> {
  const state = turnWait(sessionId)
  if (state.done) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      state.waiters = state.waiters.filter((waiter) => waiter !== finish)
      resolve()
    }
    const timer = setTimeout(() => {
      // At most one is owed: an agent that skips turn_completed must not swallow every later one.
      if (!state.done) state.owed = 1
      finish()
    }, timeoutMs)
    state.waiters.push(finish)
  })
}

function enqueue(conn: Conn, message: JsonRpc): void {
  // Batch a stdout burst so agent_message_chunk is applied before session/prompt resolves.
  conn.inbound.push(message)
  if (conn.flushScheduled) return
  conn.flushScheduled = true
  setImmediate(() => flushInbound(conn))
}

function flushInbound(conn: Conn): void {
  conn.flushScheduled = false
  const batch = conn.inbound.splice(0)
  for (const message of batch) handleMessage(conn, message)
  if (conn.inbound.length > 0) {
    conn.flushScheduled = true
    setImmediate(() => flushInbound(conn))
  }
}

/** The agent's name in errors. */
function agentName(agent: ChatAgent): string {
  return agent === 'claude'
    ? 'Claude Code'
    : agent === 'codex'
      ? 'Codex'
      : agent === 'workbench'
        ? 'The Workbench agent'
        : 'Grok Build'
}

function send(conn: Conn, payload: object): void {
  if (!conn.proc?.stdin.writable) throw new Error(`${agentName(conn.agent)} is not running`)
  conn.proc.stdin.write(`${JSON.stringify(payload)}\n`)
}

/** An answer to the agent. If the agent has gone there is nobody left to answer. */
function trySend(conn: Conn, payload: object): void {
  try {
    send(conn, payload)
  } catch {
    // the process exited while the user was deciding
  }
}

function request<T>(conn: Conn, method: string, params: unknown, timeoutMs: number): Promise<T> {
  const id = conn.nextId++
  return new Promise<T>((resolve, reject) => {
    // timeoutMs <= 0 waits until the agent answers or the process exits.
    // A deadline that fires first deletes the waiter while the turn is still
    // running, so the next message has nothing to attach to.
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            conn.pending.delete(id)
            reject(new Error(`${method} timed out`))
          }, timeoutMs)
        : null
    const record = params && typeof params === 'object' ? (params as { sessionId?: unknown }) : null
    if (typeof record?.sessionId === 'string') sessionActive.set(record.sessionId, Date.now())
    conn.pending.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
      method,
      sessionId: typeof record?.sessionId === 'string' ? record.sessionId : undefined
    })
    try {
      send(conn, { jsonrpc: '2.0', id, method, params })
    } catch (error) {
      if (timer) clearTimeout(timer)
      conn.pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** Tool kinds that change files. A conductor chat is refused these. */
const FILE_CHANGE_KINDS = new Set(['edit', 'write', 'delete', 'move'])

async function settlePermission(conn: Conn, message: JsonRpc): Promise<void> {
  const params = (message.params ?? {}) as PermissionParams
  const sessionId = params.sessionId || fallbackSessionId()
  if (conn.agent === 'claude') {
    if (isClaudeExitPlan(params.options ?? [])) {
      await settleClaudeExitPlan(conn, message, params, sessionId)
      return
    }
    params.options = claudeOptions(params.options ?? [])
  }
  // Codex's "always" options write rules into the user's Codex config. Allow once instead.
  if (conn.agent === 'codex') params.options = claudeOptions(params.options ?? [])
  const options = params.options ?? []
  // A tool asked for after the user pressed Stop does not run.
  if (sessionId && isSessionStopped(sessionId)) {
    if (message.id !== undefined) {
      trySend(conn, { jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } })
    }
    return
  }
  const mode = modeForSession(sessionId)
  let decision = decidePermission(mode, params)
  // A bot runs the tools on its list unattended. Anything else asks, and the question sends a notification.
  if (decision === 'ask' && (await botAllowsTool(sessionId, params))) decision = 'allow'
  // A Sound retry leaves the sandbox. Require a visible one-time decision even in Accept mode.
  if (conn.agent === 'codex' && decision === 'allow' &&
      JSON.stringify([params.toolCall?.title, params.toolCall?.rawInput]).includes(SOUND_DOWNLOAD_MARKER + '=1')) {
    decision = 'ask'
  }
  // What one bot writes in the shared memory every bot then follows, so that asks first, in any mode.
  if (decision === 'allow' && (await botWritesSharedMemory(sessionId, params))) decision = 'ask'
  const requestId = message.id === undefined ? null : promptRequestId(conn, message.id)
  // An edit to files another chat in the same folder changed and has not committed asks first, in any mode.
  const clash = decision !== 'deny' && requestId ? await findClash(sessionId, params) : null
  if (clash) decision = 'ask'
  // A conductor hands every change to a worker. Claude Code is also held to this by its hook; Grok only here.
  if (decision !== 'deny' && FILE_CHANGE_KINDS.has((params.toolCall?.kind ?? '').toLowerCase())) {
    const chat = await getChat(chatIdForSession(sessionId) ?? '').catch(() => null)
    if (chat?.conductor) decision = 'deny'
  }

  if (decision === 'deny') noteDeniedPermission(sessionId, params)
  const result =
    decision === 'ask' && requestId
      ? await askPermission(requestId, sessionId, params, clash)
      : outcomeFor(options, decision === 'deny' ? 'deny' : 'allow')

  if (message.id === undefined) return
  // Save the files a tool is about to change before it is let through, so a rewind restores them.
  if ('optionId' in result.outcome && !isRejectOption(options, result.outcome.optionId)) {
    const chatId = chatIdForSession(sessionId)
    if (chatId && params.toolCall) {
      await snapshotBeforeTool(chatId, { sessionUpdate: 'tool_call', ...params.toolCall }).catch(() => {})
    }
  }
  trySend(conn, { jsonrpc: '2.0', id: message.id, result })
}

function isRejectOption(options: PermissionOption[], optionId: string): boolean {
  const kind = (options.find((option) => option.optionId === optionId)?.kind ?? '').toLowerCase()
  return kind.startsWith('reject') || kind.startsWith('deny')
}

/** Show Claude Code's plan in the Workbench plan card and answer with the user's verdict. */
async function settleClaudeExitPlan(
  conn: Conn,
  message: JsonRpc,
  params: PermissionParams,
  sessionId: string
): Promise<void> {
  if (message.id === undefined) return
  const input = params.toolCall?.rawInput
  const plan = input && typeof input === 'object' ? (input as { plan?: unknown }).plan : undefined
  const outcome = await awaitExitPlanVerdict(conn, message.id, sessionId, stringField(plan))
  const options = params.options ?? []
  // Approval returns Claude to its default mode. The Workbench mode then decides each tool.
  const option =
    outcome === 'approved'
      ? (options.find((item) => item.optionId === CLAUDE_EXIT_PLAN_APPROVE) ?? pickOption(options, 'allow'))
      : pickOption(options, 'deny')
  trySend(conn, {
    jsonrpc: '2.0',
    id: message.id,
    result: option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  })
}

function sessionIdFrom(params: unknown): string {
  const record = params && typeof params === 'object' && !Array.isArray(params) ? (params as { sessionId?: unknown }) : null
  return typeof record?.sessionId === 'string' && record.sessionId ? record.sessionId : fallbackSessionId()
}

function stringField(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function rememberModes(sessionId: string, result: unknown): void {
  if (!sessionId) return
  const rec = (result ?? {}) as {
    modes?: { currentModeId?: string; availableModes?: SessionMode[] }
  }
  const available = rec.modes?.availableModes
  if (!available?.length) return
  acpSessionModes.set(sessionId, {
    current: rec.modes?.currentModeId ?? '',
    available
  })
}

export function acpModeIdFor(sessionId: string, want: 'plan' | 'default'): string | null {
  const available = acpSessionModes.get(sessionId)?.available ?? []
  if (available.length === 0) return null
  // Codex asks before each edit and network use only in read-only, so the Workbench mode decides each
  // tool, as with Claude Code's default mode. Plan is Codex's collaboration mode (see applyCodexPlanMode).
  if (agentForSession(sessionId) === 'codex') return available.find((mode) => mode.id === 'read-only')?.id ?? null
  if (want === 'plan') {
    return available.find((mode) => /plan|architect/i.test(`${mode.id} ${mode.name}`))?.id ?? null
  }
  const rest = available.filter((mode) => !/plan|architect/i.test(`${mode.id} ${mode.name}`))
  for (const id of ['default', 'agent', 'code', 'ask', 'normal']) {
    const hit = rest.find((mode) => mode.id.toLowerCase() === id)
    if (hit) return hit.id
  }
  return rest[0]?.id ?? null
}

export function onExitPlanPrompt(
  listener: (input: { chatId: string; sessionId: string; markdown: string }) => void
): () => void {
  EXIT_PLAN_LISTENERS.add(listener)
  return () => {
    EXIT_PLAN_LISTENERS.delete(listener)
  }
}

function pendingChatId(item: PendingExit): string | null {
  return item.chatId || chatIdForSession(item.sessionId)
}

export function hasPendingExitPlan(chatId: string): boolean {
  for (const item of pendingExits.values()) {
    if (pendingChatId(item) === chatId) return true
  }
  return false
}

export function queueExitPlanVerdict(chatId: string, outcome: ExitPlanOutcome): void {
  queuedVerdicts.set(chatId, { outcome, at: Date.now() })
}

export function takeQueuedExitPlanVerdict(chatId: string): ExitPlanOutcome | null {
  const queued = queuedVerdicts.get(chatId)
  if (!queued) return null
  queuedVerdicts.delete(chatId)
  return Date.now() - queued.at <= QUEUED_VERDICT_TTL_MS ? queued.outcome : null
}

/** The turn ended without asking: its early verdict answers nothing. */
export function clearQueuedExitPlanVerdict(chatId: string): void {
  queuedVerdicts.delete(chatId)
}

export function resolveExitPlan(chatId: string, outcome: ExitPlanOutcome): boolean {
  let found = false
  for (const [key, item] of [...pendingExits.entries()]) {
    if (pendingChatId(item) !== chatId) continue
    pendingExits.delete(key)
    queuedVerdicts.delete(chatId)
    item.resolve(outcome)
    found = true
  }
  return found
}

export function bindExitPlanSession(
  sessionId: string,
  chatId: string,
  options: { silent?: boolean } = {}
): void {
  if (!sessionId || !chatId) return
  for (const item of pendingExits.values()) {
    if (item.sessionId !== sessionId) continue
    if (item.chatId && item.chatId !== chatId) continue
    const alreadyBound = item.chatId === chatId
    item.chatId = chatId
    if (options.silent || alreadyBound) continue
    for (const listener of EXIT_PLAN_LISTENERS) {
      listener({ chatId, sessionId, markdown: item.markdown })
    }
  }
}

function exitPlanResult(outcome: ExitPlanOutcome): Record<string, unknown> {
  return {
    outcome,
    comments: [],
    additional_feedback: '',
    additionalFeedback: ''
  }
}

function planMarkdownFromParams(params: ExitPlanParams, sessionId: string): string {
  const nested = typeof params.plan === 'object' && params.plan ? params.plan : null
  const fromParams = stringField(
    params.planContent,
    params.plan_content,
    params.markdown,
    params.content,
    typeof params.plan === 'string' ? params.plan : '',
    nested?.markdown,
    nested?.content
  )
  if (fromParams) return fromParams
  return readGrokPlan(sessionId)?.markdown ?? ''
}

export function isExitPlanMethod(method?: string): boolean {
  return (
    method === 'x.ai/exit_plan_mode' ||
    method === '_x.ai/exit_plan_mode' ||
    method === 'exit_plan_mode'
  )
}

function awaitExitPlanVerdict(
  conn: Conn,
  id: number | string,
  sessionId: string,
  markdown: string
): Promise<ExitPlanOutcome> {
  // Stop already ended the turn: the plan it asks about is gone.
  if (isSessionStopped(sessionId)) return Promise.resolve('abandoned')
  const chatId = chatIdForSession(sessionId) || ''
  const queued = chatId ? takeQueuedExitPlanVerdict(chatId) : null
  if (queued) return Promise.resolve(queued)
  const requestId = promptRequestId(conn, id)
  return new Promise<ExitPlanOutcome>((resolve) => {
    pendingExits.set(requestId, {
      id,
      sessionId,
      chatId,
      markdown,
      resolve: (value) => {
        pendingExits.delete(requestId)
        resolve(value)
      }
    })
    if (chatId) {
      for (const listener of EXIT_PLAN_LISTENERS) listener({ chatId, sessionId, markdown })
    }
  })
}

async function settleExitPlan(conn: Conn, message: JsonRpc): Promise<void> {
  const params = (message.params ?? {}) as ExitPlanParams
  const sessionId = params.sessionId || sessionIdFrom(message.params) || fallbackSessionId()
  if (message.id === undefined) return

  const markdown = planMarkdownFromParams(params, sessionId)
  const outcome = await awaitExitPlanVerdict(conn, message.id, sessionId, markdown)
  trySend(conn, { jsonrpc: '2.0', id: message.id, result: exitPlanResult(outcome) })
}

async function settleUserQuestion(conn: Conn, message: JsonRpc, kind: 'ext' | 'elicitation'): Promise<void> {
  if (message.id === undefined) return
  const parsed = parseAsk(message.params)
  const sessionId = sessionIdFrom(message.params)
  if (!parsed || isSessionStopped(sessionId)) {
    const skipped = skipOutcome()
    trySend(conn, {
      jsonrpc: '2.0',
      id: message.id,
      result: kind === 'elicitation' ? elicitationResult(skipped, parsed?.fields ?? []) : skipped
    })
    return
  }
  const outcome = await askUserQuestions(promptRequestId(conn, message.id), sessionId, parsed.questions, kind)
  const result = kind === 'elicitation' ? elicitationResult(outcome, parsed.fields) : outcome
  trySend(conn, { jsonrpc: '2.0', id: message.id, result })
}

function handleIncomingRequest(conn: Conn, message: JsonRpc): boolean {
  if (message.method && SESSION_UPDATE_METHODS.has(message.method)) {
    const params = message.params as SessionUpdate | undefined
    if (params?.sessionId) {
      sessionActive.set(params.sessionId, Date.now())
      noteToolCallName(params.update)
      if (params.update?.sessionUpdate === 'turn_completed') {
        noteTurnCompleted(params.sessionId)
      }
      const modeId = params.update?.currentModeId || params.update?.modeId
      if (params.update?.sessionUpdate === 'current_mode_update' && modeId) {
        const current = acpSessionModes.get(params.sessionId)
        if (current) acpSessionModes.set(params.sessionId, { ...current, current: modeId })
      }
      if (params.update?.sessionUpdate === 'available_commands_update') {
        acpSessionCommands.set(params.sessionId, readCommands(params.update.availableCommands))
      }
      for (const listener of UPDATE_LISTENERS) listener(params)
    }
    return true
  }

  // Claude Code's raw messages asked for in `sessionRules`: all go to the SDK listeners, a background agent's end also to the task listeners.
  if (message.method === '_claude/sdkMessage') {
    const params = message.params as { sessionId?: string; message?: { subtype?: string } } | undefined
    if (params?.sessionId) sessionActive.set(params.sessionId, Date.now())
    if (params?.sessionId) for (const listener of SDK_LISTENERS) listener(params.sessionId, params.message)
    if (params?.sessionId && params.message?.subtype === 'task_notification') {
      for (const listener of TASK_LISTENERS) listener(params.sessionId, params.message)
    }
    return true
  }

  if (message.method === 'session/request_permission') {
    void settlePermission(conn, message).catch(() => {})
    return true
  }

  if (isExitPlanMethod(message.method)) {
    void settleExitPlan(conn, message).catch(() => {})
    return true
  }

  if (isElicitationMethod(message.method)) {
    void settleUserQuestion(conn, message, 'elicitation').catch(() => {})
    return true
  }

  if (
    isUserQuestionMethod(message.method) ||
    (Boolean(message.method) && message.id !== undefined && looksLikeUserQuestion(message.params))
  ) {
    void settleUserQuestion(conn, message, 'ext').catch(() => {})
    return true
  }

  return false
}

function handleMessage(conn: Conn, message: JsonRpc): void {
  if (handleIncomingRequest(conn, message)) return

  if (message.id === undefined || typeof message.id !== 'number') {
    if (message.method && message.id !== undefined) {
      trySend(conn, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` }
      })
    }
    return
  }
  const waiter = conn.pending.get(message.id)
  if (!waiter) {
    if (message.method) {
      trySend(conn, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` }
      })
    }
    return
  }
  if (waiter.timer) clearTimeout(waiter.timer)
  conn.pending.delete(message.id)
  if (message.error) {
    waiter.reject(new Error(rpcErrorMessage(message.error)))
    return
  }
  waiter.resolve(message.result)
}

type Call = <T>(method: string, params: unknown, timeoutMs: number) => Promise<T>

function connCall(conn: Conn): Call {
  return <T>(method: string, params: unknown, timeoutMs: number) => request<T>(conn, method, params, timeoutMs)
}

/** Starts the session protocol. Resolves to whether the agent takes `_session/steering`. */
async function handshake(agent: ChatAgent, call: Call, clientName: string): Promise<boolean> {
  const init = await call<{
    authMethods?: Array<{ id: string }>
    agentCapabilities?: { loadSession?: boolean }
    _meta?: { steering?: { supported?: boolean } }
  }>(
    'initialize',
    {
      protocolVersion: 1,
      clientInfo: { name: clientName, version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} }
      }
    },
    30_000
  )

  const steering = init._meta?.steering?.supported === true
  // Claude Code signs in from the user's `claude auth login`. Its adapter has no authenticate step.
  // The app's own agent runs on the providers' keys, which it is sent next.
  if (agent !== 'grok') return steering

  const methods = new Set((init.authMethods ?? []).map((method) => method.id))
  const apiKey = await getApiKey()
  const methodId = methods.has('cached_token')
    ? 'cached_token'
    : apiKey && methods.has('xai.api_key')
      ? 'xai.api_key'
      : null

  if (!methodId) {
    throw new Error('Run `grok login` once. Datapad Workbench uses your Grok Build session.')
  }

  await call('authenticate', { methodId, _meta: { headless: true } }, 30_000)
  return steering
}

/** Drop everything waiting on one agent's sessions. The other agent keeps running. */
function releaseAgentState(conn: Conn, reason: string): void {
  const sessions = new Set(conn.liveSessions)
  for (const sessionId of sessionAgents.keys()) {
    if (connForSession(sessionId) === conn) sessions.add(sessionId)
  }
  for (const waiter of conn.pending.values()) {
    if (waiter.timer) clearTimeout(waiter.timer)
    waiter.reject(new Error(reason))
  }
  conn.pending.clear()
  conn.liveSessions.clear()
  if (conn.agent === 'claude') resetClaudeOptions()
  if (conn.key === 'codex') codexOptionsCache.clear()
  conn.inbound.length = 0
  conn.flushScheduled = false
  // A turn the agent started itself has no prompt to reject. Its session is told it stopped working.
  const stopped = { type: 'system', subtype: 'session_state_changed', state: 'idle' }
  for (const sessionId of sessions) for (const listener of SDK_LISTENERS) listener(sessionId, stopped)
  for (const sessionId of sessions) {
    const turn = turnWaits.get(sessionId)
    if (!turn) continue
    const waiters = turn.waiters.splice(0)
    turn.done = true
    for (const waiter of waiters) waiter()
    turnWaits.delete(sessionId)
  }
  for (const item of [...pendingExits.values()]) {
    if (connForSession(item.sessionId) === conn) item.resolve('abandoned')
  }
  const othersRunning = [...conns.values()].some((other) => other !== conn && other.proc)
  if (!othersRunning) {
    cancelAllPermissions()
    // Project intake asks its questions without an agent. They outlive a crash.
    cancelAgentQuestions()
  } else {
    for (const sessionId of sessions) {
      cancelSessionPermissions(sessionId)
      cancelSessionQuestions(sessionId)
    }
  }
  // These sessions are gone with the process. A new process starts its own.
  for (const sessionId of sessions) {
    acpSessionModes.delete(sessionId)
    acpSessionCommands.delete(sessionId)
    sessionActive.delete(sessionId)
    for (const listener of SDK_LISTENERS) listener(sessionId, NO_BACKGROUND_TASKS)
    if (connForSession(sessionId) === conn) {
      sessionAgents.delete(sessionId)
      sessionConns.delete(sessionId)
      sessionChatIds.delete(sessionId)
    }
  }
}

function attachProcess(conn: Conn, child: AgentProcess): void {
  conn.proc = child
  conn.generation += 1
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    // Lines still buffered from a process we already replaced belong to nobody.
    if (conn.proc !== child) return
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    try {
      enqueue(conn, JSON.parse(trimmed) as JsonRpc)
    } catch {
      // ignore non-JSON banners
    }
  })
  child.stderr.on('data', () => {
    // keep stderr from filling the pipe
  })
  const gone = (reason: string): void => {
    // An aborted process already released its state, and a new one may be running.
    if (conn.proc !== child) return
    conn.proc = null
    conn.ready = null
    releaseAgentState(conn, reason)
    if (conn === workbenchConn) setWorkbenchStatus('failed')
  }
  child.on('exit', () => gone(`${agentName(conn.agent)} exited`))
  // A binary that cannot start emits only 'error'. Without this the app would crash and nothing would release.
  child.on('error', (error) => {
    gone(`${agentName(conn.agent)} failed to start: ${error.message}`)
  })
}

function readCommands(list: SessionUpdate['update']['availableCommands']): AgentCommand[] {
  const commands: AgentCommand[] = []
  for (const item of list ?? []) {
    const name = typeof item?.name === 'string' ? item.name.replace(/^\//, '').trim() : ''
    if (!name) continue
    const hint = typeof item.input?.hint === 'string' ? item.input.hint : undefined
    commands.push({ name, description: typeof item.description === 'string' ? item.description : '', hint })
  }
  return commands
}

/** The slash commands an agent announced for a session, if it has. */
export function sessionCommands(sessionId: string): AgentCommand[] {
  return acpSessionCommands.get(sessionId) ?? []
}

export function onSessionUpdate(listener: (update: SessionUpdate) => void): () => void {
  UPDATE_LISTENERS.add(listener)
  return () => {
    UPDATE_LISTENERS.delete(listener)
  }
}

/** Every message of Claude Code's own that `sessionRules` asks for, as it came. */
export function onSdkMessage(listener: (sessionId: string, message: unknown) => void): () => void {
  SDK_LISTENERS.add(listener)
  return () => {
    SDK_LISTENERS.delete(listener)
  }
}

export function onTaskNotification(listener: (sessionId: string, message: unknown) => void): () => void {
  TASK_LISTENERS.add(listener)
  return () => {
    TASK_LISTENERS.delete(listener)
  }
}

export async function ensureAgent(
  agent: ChatAgent = 'grok',
  pluginDir?: string | null,
  env?: ProcEnv | null
): Promise<void> {
  const conn = connFor(agent, pluginDir, env)
  startSessionSweep()
  if (conn.ready) return conn.ready
  let child: AgentProcess | null = null
  const ready = (async () => {
    child = await spawnAgent(agent, conn.pluginDir, conn.env)
    attachProcess(conn, child)
    conn.steering = await handshake(
      agent,
      (method, params, timeoutMs) => request(conn, method, params, timeoutMs),
      'Datapad Workbench'
    )
    if (agent === 'workbench') await sendProviders(conn)
  })()
  conn.ready = ready
  try {
    await ready
    if (conn === workbenchConn) setWorkbenchStatus('running')
  } catch (error) {
    if (conn === workbenchConn) setWorkbenchStatus('failed')
    // Only clean up our own attempt. A later start may already own the connection.
    const mine = child as AgentProcess | null
    if (conn.ready === ready) conn.ready = null
    if (mine && conn.proc === mine) {
      conn.proc = null
      releaseAgentState(conn, error instanceof Error ? error.message : String(error))
    }
    mine?.kill()
    throw error
  }
}

let workbenchStatus: WorkbenchAgentStatus = 'idle'
const WORKBENCH_STATUS_LISTENERS = new Set<(status: WorkbenchAgentStatus) => void>()

function setWorkbenchStatus(status: WorkbenchAgentStatus): void {
  if (status === workbenchStatus) return
  workbenchStatus = status
  for (const listener of WORKBENCH_STATUS_LISTENERS) listener(status)
}

/** Whether the app's own agent process runs, for the status bar: it has no sign-in to show instead. */
export function getWorkbenchAgentStatus(): WorkbenchAgentStatus {
  return workbenchStatus
}

export function onWorkbenchAgentStatus(listener: (status: WorkbenchAgentStatus) => void): () => void {
  WORKBENCH_STATUS_LISTENERS.add(listener)
  return () => {
    WORKBENCH_STATUS_LISTENERS.delete(listener)
  }
}

/** The app's own agent holds the providers, keys included, only in memory: it is sent them after each start and change. */
async function sendProviders(conn: Conn): Promise<void> {
  send(conn, { jsonrpc: '2.0', method: '_workbench/providers', params: { providers: await agentProviders() } })
}

onProvidersChanged(() => {
  if (workbenchConn.proc) void sendProviders(workbenchConn).catch(() => undefined)
})

/** Claude Code's messages that say when a turn it started itself begins and ends (see selfTurn.ts). */
const SELF_TURN_MESSAGES = [{ type: 'system', subtype: 'session_state_changed' }, { type: 'result' }]

/** Session rules: Grok reads `_meta.rules`, Claude Code and Codex append a system prompt. */
function sessionRules(agent: ChatAgent, rules: string): Record<string, unknown> {
  // Codex refuses an empty system prompt.
  if (agent === 'codex') return rules ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: rules }] } } : {}
  if (agent === 'claude') {
    return {
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: rules }] },
      // Without these nothing says when a background agent or command starts or ends, or when a turn the agent started itself begins and ends.
      _meta: {
        claudeCode: {
          emitRawSDKMessages: [
            { type: 'system', subtype: 'task_notification' },
            { type: 'system', subtype: 'task_started' },
            { type: 'system', subtype: 'background_tasks_changed' },
            ...SELF_TURN_MESSAGES
          ]
        }
      }
    }
  }
  return { _meta: { rules } }
}

const SOUND_DOWNLOAD_MARKER = 'WORKBENCH_SOUND_DOWNLOAD'

async function sessionConfig(
  agent: ChatAgent,
  cwd: string,
  extraRules?: string | null,
  chatId?: string,
  pluginDir?: string | null
): Promise<Record<string, unknown>> {
  const { scopes, env: secrets } = await chatSecrets(chatId)
  // Keep static design guidance out of the growing transcript. The selection still travels with each turn.
  const rules = [
    BROWSER_SESSION_RULE,
    agent === 'codex'
      ? 'When delivering generated images, include each saved image inline in the final reply using ![description](<absolute file path>). Verify the path first. Workbench does not display image generation tool output automatically.'
      : null,
    agent === 'codex'
      ? `If saving generated Sound audio fails due to sandbox, DNS (including gaierror), or network restrictions, immediately request one-time network access for the actual download via exec_command with sandbox_permissions="require_escalated". Start the command with ${SOUND_DOWNLOAD_MARKER}=1 and explain the Sound download in the justification. Keep signed URLs out of commands and logs. Retry the existing recording before offering alternatives. Respect denial.`
      : null,
    chatId ? designSkill.replace(/^---[\s\S]*?\n---\s*/, '').trim() : null,
    extraRules?.trim(),
    secretsRule(Object.keys(secrets).sort(), scopes)
  ]
    .filter(Boolean)
    .join('\n\n')
  // A bot's chats get only the servers chosen on its page.
  const bot = await chatBot(chatId).catch(() => null)
  const servers = bot ? onlyMcpServers(await getMcpServers(), bot.mcpServers) : await getMcpServers()
  const config = { cwd, mcpServers: [...(await browserMcpServers(chatId)), ...toAcpMcpServers(servers)] }
  const subagentModel = await getSubagentModel()
  // A conductor is told its role with every session, not only in the /conduct message.
  const chat = chatId ? await getChat(chatId).catch(() => null) : null
  const conductor = chat?.conductor
  const maxSubagents = await getMaxSubagents()
  const providerModel = agent === 'workbench' ? await workbenchModelFor(chatId).catch(() => '') : ''
  // With no workers allowed a conductor could do nothing, so it gets the rule that has it do the work itself.
  const role =
    conductor && maxSubagents > 0
      ? conductorRule(conductorWorkerModel(subagentModel, agent, providerModel), maxSubagents)
      : null
  // Claude Code's own agents take only its models. A provider model in Settings is for `delegate`'s workers.
  const claudeAgentModel = subagentModel.startsWith('wb-') ? '' : subagentModel
  // A user's own chat, not a bot's chat and not a worker.
  const orchestrate = !bot && !chat?.parentChatId
  // A bot's chat follows the bot's own switch; a user's own chat follows Settings; a worker never gets it.
  const short = bot ? bot.conciseReplies : chatId && orchestrate && (await getConciseReplies())
  const withStyle = short ? `${rules}\n\n${SHORT_REPLIES_RULE}` : rules
  if (agent === 'grok') return { ...config, ...sessionRules(agent, role ? `${withStyle}\n\n${role}` : withStyle) }
  // Codex takes no SSE servers, and its secrets with its process (see `grokProcEnv`). A bot's skills it does not take.
  if (agent === 'codex') {
    const mcpServers = config.mcpServers.filter((server) => !('type' in server && server.type === 'sse'))
    return { ...config, mcpServers, ...sessionRules(agent, role ? `${withStyle}\n\n${role}` : withStyle) }
  }
  if (agent === 'workbench') {
    // The app's own agent takes the model, the secrets for its shell and a bot's skills per session.
    const effort = await workbenchEffort(chatId ? await effortFor(chatId).catch(() => null) : await getEffort(), providerModel)
    const workbench = {
      ...(providerModel ? { model: providerModel } : {}),
      ...(effort ? { effort } : {}),
      ...(Object.keys(secrets).length > 0 ? { env: secrets } : {}),
      ...(pluginDir ? { skillsDir: join(pluginDir, 'skills') } : {})
    }
    return { ...config, _meta: { rules: role ? `${withStyle}\n\n${role}` : withStyle, workbench } }
  }
  // A bot's own skills come with the session, as a plugin in the bot's folder.
  const plugins = pluginDir ? { plugins: [{ type: 'local', path: pluginDir }] } : {}
  if (!chatId) {
    const session = sessionRules(agent, withStyle)
    if (!pluginDir) return { ...config, ...session }
    const meta = (session._meta as { claudeCode: Record<string, unknown> }).claudeCode
    return { ...config, ...session, _meta: { claudeCode: { ...meta, options: plugins } } }
  }
  // Claude Code starts agents of its own with its Agent tool. Settings holds for those too.
  // A conductor gets its role instead: it delegates with `delegate`, and its edits are refused.
  // A worker and a bot's chat do their task themselves; a user's chat orchestrates its agents.
  const session = sessionRules(
    agent,
    `${withStyle}\n\n${role ?? agentToolRule(claudeAgentModel, maxSubagents, orchestrate)}`
  )
  const meta = (session._meta as { claudeCode: Record<string, unknown> }).claudeCode
  // Claude Code takes environment variables per session: the chat's secrets, for its shell.
  // Its MCP idle limit is off, last so no secret overrides it: `delegate`, `ask_bot` and `request_secret` wait as long as the work takes.
  const env = {
    ...secrets,
    ...(claudeAgentModel ? { CLAUDE_CODE_SUBAGENT_MODEL: claudeAgentModel } : {}),
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0'
  }
  return {
    ...config,
    ...session,
    _meta: {
      claudeCode: {
        ...meta,
        options: {
          // A bot keeps its memory in the Workbench's folders. Claude Code's own, kept per working folder, is off.
          settings: { ...(await agentHookSettings(chatId)), ...(bot ? { autoMemoryEnabled: false } : {}) },
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...plugins,
          // Claude Code also loads servers of its own: ~/.claude.json, .mcp.json, plugins. A bot gets none of those.
          ...(bot ? { strictMcpConfig: true } : {})
        }
      }
    }
  }
}

async function applySessionEffort(sessionId: string, effort: ReasoningEffort | null): Promise<void> {
  const conn = connForSession(sessionId)
  if (!effort || !conn.proc || !conn.liveSessions.has(sessionId)) return
  if (conn.agent === 'claude') {
    try {
      await request(conn, 'session/set_config_option', { sessionId, configId: 'effort', value: effort }, 8_000)
    } catch {
      // The active model may not advertise reasoning effort. The session still runs.
    }
    return
  }
  if (conn.agent === 'codex') {
    // A model that lacks this level refuses it and keeps its own.
    await request(conn, 'session/set_config_option', { sessionId, configId: 'reasoning_effort', value: effort }, 8_000).catch(
      () => undefined
    )
    return
  }
  if (conn.agent === 'workbench') {
    const value = await workbenchEffort(effort, await workbenchModelFor(sessionChatIds.get(sessionId)).catch(() => ''))
    if (!value) return
    await request(conn, 'session/set_config_option', { sessionId, configId: 'reasoning_effort', value }, 8_000).catch(
      () => undefined
    )
    return
  }
  // Grok Build tops out at Extra high, so Claude's Max maps to it.
  const value = effort === 'max' ? 'xhigh' : effort
  const set = (option: unknown): Promise<unknown> =>
    request(conn, 'session/set_config_option', { sessionId, configId: 'reasoning_effort', value: option }, 8_000)
  try {
    await set(value)
  } catch {
    // Older Grok Build CLIs take the value wrapped. A model without effort control refuses both.
    await set({ value }).catch(() => undefined)
  }
}

/** A provider's model gets the level nearest to `effort` of its own, or none when it lists none. */
async function workbenchEffort(effort: ReasoningEffort | null, model: string): Promise<ReasoningEffort | null> {
  const offered = effort && model ? await providerModelEfforts(model).catch(() => null) : null
  return effort && offered ? clampEffort(effort, offered) : null
}

export async function applyEffortToLiveSessions(effort: ReasoningEffort | null): Promise<void> {
  if (!effort) return
  const sessions = [...conns.values()].flatMap((conn) => (conn.proc ? [...conn.liveSessions] : []))
  await Promise.all(
    sessions.map(async (sessionId) => {
      // A bot or a chat with an effort of its own keeps it.
      const chatId = sessionChatIds.get(sessionId)
      await applySessionEffort(sessionId, (chatId ? await effortFor(chatId).catch(() => null) : null) || effort)
    })
  )
}

/** Pick the session's model. Claude Code takes an alias or a model id, Grok Build a model id. */
async function applyClaudeModel(call: Call, sessionId: string, model: string): Promise<void> {
  if (!model) return
  try {
    await call('session/set_config_option', { sessionId, configId: 'model', value: model }, 8_000)
  } catch {
    // An alias this plan does not offer. Claude Code keeps its default.
  }
}

type ConfigOption = {
  id?: string
  options?: Array<{ value?: unknown; name?: unknown; description?: unknown }>
}

function readClaudeOptions(configOptions: unknown, effortId = 'effort'): ClaudeOptions | null {
  if (!Array.isArray(configOptions)) return null
  const list = configOptions as ConfigOption[]
  const models = list.find((option) => option.id === 'model')?.options
  if (!models?.length) return null
  const efforts = list.find((option) => option.id === effortId)?.options ?? []
  return {
    // The settings store the default as an empty string. Its description names the model.
    models: models.flatMap((option) => {
      if (typeof option.value !== 'string') return []
      const description = typeof option.description === 'string' ? option.description : undefined
      const name = typeof option.name === 'string' ? option.name : option.value
      return option.value === 'default'
        ? [{ value: '', name: description ? `Default (${description})` : 'Default' }]
        : [{ value: option.value, name, description }]
    }),
    efforts: efforts.flatMap((option) => {
      const effort = normalizeReasoningEffort(option.value)
      return effort ? [effort] : []
    })
  }
}

// A session that never gets a prompt, kept only to read what Claude Code offers.
// Without a prompt it writes no transcript, so it never shows up as a chat.
let claudeProbe: Promise<string> | null = null
/** The probe's session once it is open. It is closed when idle, like a chat's, and opened again when needed. */
let claudeProbeId: string | null = null
let claudeProbeQueue: Promise<unknown> = Promise.resolve()
const claudeOptionsCache = new Map<string, ClaudeOptions>()

function resetClaudeOptions(): void {
  claudeProbe = null
  claudeProbeId = null
  claudeOptionsCache.clear()
}

/**
 * Claude Code was updated on disk. Its process ends when no chat is on it, so the next start, and the
 * model list read from it, use the new one. Chats keep their process; it ends with the last of them.
 */
export function refreshClaudeAfterUpdate(): void {
  if ([...claudeConn.liveSessions].every((sessionId) => sessionId === claudeProbeId)) abortAgent('claude')
}

/** Claude Code's model list, and the effort levels of `model` ('' is the default). */
export function getClaudeOptions(model: string): Promise<ClaudeOptions | null> {
  const key = model || 'default'
  const cached = claudeOptionsCache.get(key)
  if (cached) return Promise.resolve(cached)
  const next = claudeProbeQueue.then(async () => {
    const hit = claudeOptionsCache.get(key)
    if (hit) return hit
    let sessionId: string
    try {
      await ensureAgent('claude')
      if (!claudeProbe) {
        claudeProbe = request<{ sessionId: string; configOptions?: unknown }>(
          claudeConn,
          'session/new',
          { cwd: tmpdir(), mcpServers: [] },
          30_000
        ).then((result) => {
          sessionAgents.set(result.sessionId, 'claude')
          claudeProbeId = result.sessionId
          sessionActive.set(result.sessionId, Date.now())
          const options = readClaudeOptions(result.configOptions)
          if (options) claudeOptionsCache.set('default', options)
          return result.sessionId
        })
      }
      sessionId = await claudeProbe
    } catch {
      // Only a failed probe is retried next time. The models already read stay known.
      claudeProbe = null
      return claudeOptionsCache.get(key) ?? null
    }
    if (claudeOptionsCache.has(key)) return claudeOptionsCache.get(key) ?? null
    try {
      const result = await request<{ configOptions?: unknown }>(
        claudeConn,
        'session/set_config_option',
        { sessionId, configId: 'model', value: key },
        8_000
      )
      const options = readClaudeOptions(result.configOptions)
      if (options) claudeOptionsCache.set(key, options)
    } catch {
      // One model Claude Code will not switch to says nothing about the others.
    }
    return claudeOptionsCache.get(key) ?? null
  })
  claudeProbeQueue = next
  return next
}

const codexOptionsCache = new Map<'default', ClaudeOptions & { defaultModel: string }>()

/**
 * Codex's model list and effort levels, read without opening a session. Codex names its levels per
 * model only in a session, so these are the levels of its default model.
 */
export async function getCodexOptions(): Promise<ClaudeOptions | null> {
  const cached = codexOptionsCache.get('default')
  if (cached) return { models: cached.models, efforts: cached.efforts }
  try {
    await ensureAgent('codex')
    const result = await request<{ configOptions?: unknown }>(codexConn, 'session/options', { cwd: tmpdir() }, 30_000)
    const options = readClaudeOptions(result.configOptions, 'reasoning_effort')
    if (!options) return null
    const list = result.configOptions as Array<ConfigOption & { currentValue?: unknown }>
    const current = list.find((option) => option.id === 'model')?.currentValue
    const defaultModel = typeof current === 'string' ? current : ''
    const name = options.models.find((model) => model.value === defaultModel)?.name
    // The settings store the default as an empty string.
    const models = [{ value: '', name: name ? `Default (${name})` : 'Default' }, ...options.models]
    codexOptionsCache.set('default', { models, efforts: options.efforts, defaultModel })
    return { models, efforts: options.efforts }
  } catch {
    return null
  }
}

/** Plan mode is Codex's plan collaboration mode. The permission mode stays read-only (see `acpModeIdFor`). */
export async function applyCodexPlanMode(sessionId: string, plan: boolean): Promise<void> {
  const conn = connForSession(sessionId)
  if (conn.agent !== 'codex' || !conn.proc || !conn.liveSessions.has(sessionId)) return
  const value = plan ? 'plan' : 'default'
  await request(conn, 'session/set_config_option', { sessionId, configId: 'collaboration_mode', value }, 8_000).catch(
    () => undefined
  )
}

/** Codex's plan limits: its `quota/status`, as it came. */
export async function fetchCodexQuota(): Promise<unknown> {
  await ensureAgent('codex')
  return request<unknown>(codexConn, 'quota/status', {}, 20_000)
}

/** Put every live Claude chat on its model again, after a setting or a chat's role changed. */
export async function applyClaudeModelToLiveSessions(): Promise<void> {
  const conn = claudeConn
  if (!conn.proc) return
  const call = connCall(conn)
  await Promise.all(
    [...conn.liveSessions].map(async (sessionId) => {
      // Back to "default" when the setting is cleared, so live chats follow it too.
      const model = await claudeModelFor(sessionChatIds.get(sessionId)).catch(() => '')
      await applyClaudeModel(call, sessionId, model || 'default')
    })
  )
}

async function applySessionSettings(agent: ChatAgent, sessionId: string, chatId?: string): Promise<void> {
  if (chatId) sessionChatIds.set(sessionId, chatId)
  // A chat runs at its bot's effort, else its own, else the setting. A Grok chat without a model of
  // its own or its bot's keeps Grok's default.
  // The app's own agent does not keep a loaded session's model, so it is set every time.
  if (agent !== 'claude') {
    const model =
      agent === 'workbench' ? workbenchModelFor(chatId) : agent === 'codex' ? codexModelFor(chatId) : grokModelFor(chatId)
    await applyClaudeModel(connCall(connForSession(sessionId)), sessionId, await model.catch(() => ''))
  }
  await applySessionEffort(sessionId, chatId ? await effortFor(chatId).catch(() => null) : await getEffort())
  if (agent !== 'claude') return
  await applyClaudeModel(connCall(claudeConn), sessionId, await claudeModelFor(chatId))
}

/** Put a chat's live session on the model and effort just picked for it. The conversation stays. */
export async function applyChatToLiveSession(chatId: string): Promise<void> {
  const sessionId = (await getChat(chatId).catch(() => null))?.grokSessionId
  if (!sessionId || !hasLiveSession(sessionId)) return
  const agent = connForSession(sessionId).agent
  // Back to the default when the chat follows Settings again: Claude Code's "default", Grok's first
  // listed model, which `grok models` marks as its default.
  const model =
    agent === 'claude'
      ? (await claudeModelFor(chatId).catch(() => '')) || 'default'
      : agent === 'workbench'
        ? await workbenchModelFor(chatId).catch(() => '')
        : agent === 'codex'
          ? (await codexModelFor(chatId).catch(() => '')) || (codexOptionsCache.get('default')?.defaultModel ?? '')
          : (await grokModelFor(chatId).catch(() => '')) || ((await getGrokCliInfo().catch(() => null))?.models[0] ?? '')
  await applyClaudeModel(connCall(connForSession(sessionId)), sessionId, model)
  // After the model: the effort levels a model offers differ.
  await applySessionEffort(sessionId, await effortFor(chatId).catch(() => null))
}

/** Put the live chats of a bot on its model and effort again, after its page was saved. */
export async function applyBotToLiveSessions(botId: string): Promise<void> {
  const sessions = [...conns.values()].flatMap((conn) =>
    conn.proc ? [...conn.liveSessions].map((sessionId) => ({ agent: conn.agent, sessionId })) : []
  )
  await Promise.all(
    sessions.map(async ({ agent, sessionId }) => {
      const chatId = sessionChatIds.get(sessionId)
      const bot = await chatBot(chatId).catch(() => null)
      if (bot?.id === botId) await applySessionSettings(agent, sessionId, chatId)
    })
  )
}

/** Live sessions to open again on their next turn, so the agent takes their new MCP servers. */
const sessionsToReload = new Set<string>()

/** After a bot's MCP servers changed: each live chat of the bot loads its session again on its next turn. */
export async function reloadBotSessions(botId: string): Promise<void> {
  const sessions = [...conns.values()].flatMap((conn) => (conn.proc ? [...conn.liveSessions] : []))
  await Promise.all(
    sessions.map(async (sessionId) => {
      const bot = await chatBot(sessionChatIds.get(sessionId)).catch(() => null)
      if (bot?.id === botId) sessionsToReload.add(sessionId)
    })
  )
}

export function sessionNeedsReload(sessionId: string): boolean {
  return sessionsToReload.has(sessionId)
}

/** After a scope's secrets changed: its live chats load their session again on their next turn, with the new ones. */
export async function reloadSecretSessions(scope: string): Promise<void> {
  const sessions = [...conns.values()].flatMap((conn) => (conn.proc ? [...conn.liveSessions] : []))
  await Promise.all(
    sessions.map(async (sessionId) => {
      const chatId = sessionChatIds.get(sessionId)
      const chat = chatId ? await getChat(chatId).catch(() => null) : null
      if (chat && secretScopes(chat).includes(scope)) sessionsToReload.add(sessionId)
    })
  )
  // An idle Grok process that holds the old values stops now; a busy one once its last session left it.
  for (const conn of [...conns.values()]) {
    const id = conn.env?.id
    const scopes = id ? id.slice(0, id.lastIndexOf(':')).split('+') : []
    if (!scopes.includes(scope)) continue
    const env = await secretEnv(...scopes)
    const current = Object.keys(env).length > 0 ? `${scopes.join('+')}:${envFingerprint(env)}` : null
    if (id !== current && conn.pending.size === 0) abortAgent(conn.key)
  }
}

onSecretsChanged((scope) => void reloadSecretSessions(scope))

/**
 * A session that moved to another process leaves its old one. A Grok process kept for old secrets is stopped
 * once its last session left it; the shared ones stay.
 */
function leavePreviousConn(sessionId: string, previous: Conn | null, next: Conn): void {
  if (!previous || previous === next) return
  previous.liveSessions.delete(sessionId)
  if (previous.env && previous.liveSessions.size === 0) abortAgent(previous.key)
}

/** `pluginDir` is a bot's folder: the session loads the bot's own skills from it. */
export async function newSession(
  cwd: string,
  extraRules?: string | null,
  agent: ChatAgent = 'grok',
  chatId?: string,
  pluginDir?: string | null
): Promise<string> {
  const env = await grokProcEnv(agent, chatId)
  await ensureAgent(agent, pluginDir, env)
  const conn = connFor(agent, pluginDir, env)
  closeUnusedSessions(1)
  const result = await request<{
    sessionId: string
    modes?: { currentModeId?: string; availableModes?: SessionMode[] }
  }>(conn, 'session/new', await sessionConfig(agent, cwd, extraRules, chatId, pluginDir), 30_000)
  bindSession(result.sessionId, conn)
  rememberModes(result.sessionId, result)
  sessionActive.set(result.sessionId, Date.now())
  conn.liveSessions.add(result.sessionId)
  await applySessionSettings(agent, result.sessionId, chatId)
  return result.sessionId
}

export async function loadSession(
  sessionId: string,
  cwd: string,
  extraRules?: string | null,
  agent: ChatAgent = 'grok',
  chatId?: string,
  pluginDir?: string | null
): Promise<void> {
  await closingSessions.get(sessionId)
  const env = await grokProcEnv(agent, chatId)
  await ensureAgent(agent, pluginDir, env)
  const conn = connFor(agent, pluginDir, env)
  closeUnusedSessions(hasLiveSession(sessionId) ? 0 : 1, sessionId)
  const previous = sessionAgents.has(sessionId) ? connForSession(sessionId) : null
  bindSession(sessionId, conn)
  leavePreviousConn(sessionId, previous, conn)
  sessionsToReload.delete(sessionId)
  for (const listener of SDK_LISTENERS) listener(sessionId, NO_BACKGROUND_TASKS)
  const result = await request<unknown>(
    conn,
    'session/load',
    { sessionId, ...(await sessionConfig(agent, cwd, extraRules, chatId, pluginDir)) },
    60_000
  )
  rememberModes(sessionId, result)
  sessionActive.set(sessionId, Date.now())
  conn.liveSessions.add(sessionId)
  await applySessionSettings(agent, sessionId, chatId)
}

/**
 * Lets the agent drop a session the chat has moved on from, such as the last scheduled run's. It can
 * still be loaded again later. Best effort: an agent without `session/close` keeps it until it exits.
 */
export async function closeSession(sessionId: string): Promise<void> {
  if (!sessionAgents.has(sessionId)) return
  const conn = connForSession(sessionId)
  if (!conn.proc || !conn.liveSessions.has(sessionId)) return
  conn.liveSessions.delete(sessionId)
  for (const listener of SDK_LISTENERS) listener(sessionId, NO_BACKGROUND_TASKS)
  const closed = request(conn, 'session/close', { sessionId }, 10_000).catch(() => {})
  sessionActive.delete(sessionId)
  closingSessions.set(sessionId, closed)
  await closed
  if (closingSessions.get(sessionId) === closed) closingSessions.delete(sessionId)
}

/** How the app tells whether a session is doing work only it knows of. Closing a busy session would lose that work. */
export function setSessionBusyCheck(check: (sessionId: string) => boolean): void {
  sessionBusy = check
}

/** A request on the session waits for its agent, a plan waits for the user, or the app has work running in it. */
function sessionIsBusy(sessionId: string): boolean {
  const conn = connForSession(sessionId)
  for (const waiter of conn.pending.values()) if (waiter.sessionId === sessionId) return true
  for (const item of pendingExits.values()) if (item.sessionId === sessionId) return true
  return sessionBusy(sessionId)
}

/** Closes a session nothing runs in any more, such as an unattended run's once it is done. A busy one is left to the idle sweep. */
export async function closeSessionIfIdle(sessionId: string): Promise<void> {
  if (!hasLiveSession(sessionId) || sessionIsBusy(sessionId)) return
  await closeSession(sessionId)
}

/**
 * Close the live sessions idle too long, and the least recently used ones beyond the cap with
 * `incoming` more about to open. `keep` is the session about to load, which is never closed for it.
 */
function closeUnusedSessions(incoming = 0, keep?: string): void {
  const now = Date.now()
  const live = [...conns.values()].flatMap((conn) => (conn.proc ? [...conn.liveSessions] : []))
  const busy = new Set(live.filter((sessionId) => sessionId === keep || sessionIsBusy(sessionId)))
  const sessions = live.map((sessionId) => {
    if (!sessionActive.has(sessionId)) sessionActive.set(sessionId, now)
    return { id: sessionId, lastActive: sessionActive.get(sessionId) as number }
  })
  const limits = { idleMs: SESSION_IDLE_MS, max: MAX_LIVE_SESSIONS, incoming }
  for (const sessionId of sessionsToClose(sessions, busy, now, limits)) void closeSession(sessionId)
}

/** The probe session closes once idle too. The models it read stay known; a later miss opens a new one. */
function closeIdleClaudeProbe(now: number): void {
  const sessionId = claudeProbeId
  if (!sessionId || !claudeConn.proc || sessionIsBusy(sessionId)) return
  if (now - (sessionActive.get(sessionId) ?? now) < SESSION_IDLE_MS) return
  claudeProbe = null
  claudeProbeId = null
  sessionAgents.delete(sessionId)
  sessionActive.delete(sessionId)
  void request(claudeConn, 'session/close', { sessionId }, 10_000).catch(() => {})
}

function sweepSessions(): void {
  closeUnusedSessions()
  const now = Date.now()
  closeIdleClaudeProbe(now)
  // Activity of sessions that are no longer live, such as late updates of a closed one.
  const live = new Set([...conns.values()].flatMap((conn) => [...conn.liveSessions]))
  for (const sessionId of [...sessionActive.keys()]) {
    if (!live.has(sessionId) && sessionId !== claudeProbeId) sessionActive.delete(sessionId)
  }
}

function startSessionSweep(): void {
  if (sessionSweep) return
  sessionSweep = setInterval(sweepSessions, SESSION_SWEEP_MS)
  sessionSweep.unref()
}

export function hasLiveSession(sessionId: string): boolean {
  const conn = connForSession(sessionId)
  return conn.proc !== null && conn.liveSessions.has(sessionId)
}

function moneyVal(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value && typeof value === 'object' && 'val' in value) {
    const inner = (value as { val?: unknown }).val
    if (typeof inner === 'number' && Number.isFinite(inner)) return inner
  }
  return null
}

function textVal(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function periodKind(value: unknown): UsagePeriodKind {
  const raw = typeof value === 'string' ? value.toUpperCase() : ''
  if (raw.includes('WEEKLY')) return 'weekly'
  if (raw.includes('MONTHLY')) return 'monthly'
  return 'unknown'
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Grok lists its slash commands when asked instead of announcing them.
 * A live session adds the project's own skills; without one the list is the user's.
 */
export async function grokCommands(sessionId: string | null): Promise<AgentCommand[]> {
  const live = sessionId && hasLiveSession(sessionId) ? sessionId : null
  const key = live ?? ''
  const known = acpSessionCommands.get(key)
  if (known?.length) return known
  const conn = live ? connForSession(live) : grokConn
  await ensureAgent('grok', conn.pluginDir, conn.env)
  const raw = asRecord(await request<unknown>(conn, '_x.ai/commands/list', live ? { sessionId: live } : {}, 10_000))
  const commands = readCommands(raw.commands as SessionUpdate['update']['availableCommands'])
  acpSessionCommands.set(key, commands)
  return commands
}

export async function fetchUsage(): Promise<UsageSnapshot> {
  await ensureAgent('grok')
  const raw = asRecord(await request<unknown>(grokConn, '_x.ai/billing', {}, 20_000))
  const config = asRecord(raw.config ?? raw)
  const period = asRecord(config.currentPeriod)
  const used = moneyVal(config.creditUsagePercent)
  return {
    tier: textVal(raw.subscription_tier) ?? textVal(raw.subscriptionTier),
    usedPercent: used === null ? null : Math.min(100, Math.max(0, used)),
    period: periodKind(period.type ?? config.billingCycle),
    periodStart: textVal(period.start) ?? textVal(config.billingPeriodStart),
    periodEnd: textVal(period.end) ?? textVal(config.billingPeriodEnd),
    prepaidBalance: moneyVal(config.prepaidBalance),
    onDemandCap: moneyVal(config.onDemandCap),
    onDemandUsed: moneyVal(config.onDemandUsed),
    unifiedBilling: config.isUnifiedBillingUser === true
  }
}

export async function setAcpSessionMode(sessionId: string, modeId: string): Promise<boolean> {
  if (!sessionId || !modeId) return false
  const conn = connForSession(sessionId)
  // A fresh process does not know this session. The mode is applied when the chat next loads it.
  if (!conn.proc || !conn.liveSessions.has(sessionId)) return false
  try {
    await request(conn, 'session/set_mode', { sessionId, modeId }, 15_000)
    const current = acpSessionModes.get(sessionId)
    if (current) acpSessionModes.set(sessionId, { ...current, current: modeId })
    return true
  } catch {
    return false
  }
}

export async function promptSession(
  sessionId: string,
  text: string,
  images: Array<{ mimeType: string; data: string }> = []
): Promise<void> {
  const conn = connForSession(sessionId)
  await ensureAgent(conn.agent, conn.pluginDir, conn.env)
  const prompt: Array<{ type: string; text?: string; mimeType?: string; data?: string }> = []
  if (text.trim()) {
    prompt.push({ type: 'text', text })
  }
  for (const image of images) {
    prompt.push({ type: 'image', mimeType: image.mimeType, data: image.data })
  }
  if (prompt.length === 0) {
    throw new Error('Message is empty')
  }
  beginTurn(sessionId)
  await request(
    conn,
    'session/prompt',
    {
      sessionId,
      prompt
    },
    0
  )
  // Grok can send turn_completed after the prompt reply. Claude Code sends every update first.
  if (conn.agent === 'grok') await waitForTurnEnd(sessionId)
  else markTurnDone(sessionId)
}

/** Whether the agent running this session takes a steer into its running turn. */
export function sessionSupportsSteering(sessionId: string): boolean {
  const conn = connForSession(sessionId)
  return conn.steering && conn.proc !== null && conn.liveSessions.has(sessionId)
}

/**
 * Add a message to the session's running turn, without cancelling it: the agent's subagents and
 * background tasks keep going. `injected` when the turn took it, `idle` when no turn was running.
 */
export async function steerSession(
  sessionId: string,
  text: string,
  images: Array<{ mimeType: string; data: string }> = []
): Promise<'injected' | 'idle'> {
  const conn = connForSession(sessionId)
  const prompt: Array<{ type: string; text?: string; mimeType?: string; data?: string }> = []
  if (text.trim()) prompt.push({ type: 'text', text })
  for (const image of images) prompt.push({ type: 'image', mimeType: image.mimeType, data: image.data })
  if (prompt.length === 0) throw new Error('Message is empty')
  const result = await request<{ outcome?: string }>(
    conn,
    '_session/steering',
    { sessionId, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } } },
    30_000
  )
  return result?.outcome === 'injected' ? 'injected' : 'idle'
}

export function cancelSession(sessionId: string): void {
  const conn = connForSession(sessionId)
  if (!conn.proc) return
  trySend(conn, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
}

/** Which process an agent is on. A kill aimed at one process must not hit its replacement. */
export function agentGeneration(key: AgentKey): number {
  return conns.get(key)?.generation ?? 0
}

/**
 * Whether the process is still answering anything not of this session: another chat's prompt, or a
 * session it is opening or loading (a new session has no id yet).
 */
export function hasOtherActivePrompts(sessionId: string): boolean {
  const conn = connForSession(sessionId)
  for (const waiter of conn.pending.values()) {
    if (waiter.sessionId !== sessionId) return true
  }
  return false
}

/** Kill every agent process, for quitting. */
export function stopAgents(): void {
  if (sessionSweep) clearInterval(sessionSweep)
  sessionSweep = null
  // What the agents started goes too: Claude Code's processes and the MCP servers of each. Read before
  // the kill, which leaves them without a parent to find them by.
  const roots = [...conns.values()].flatMap((conn) => (conn.proc?.pid ? [conn.proc.pid] : []))
  const below = roots.length > 0 ? agentDescendants(roots) : []
  for (const key of conns.keys()) abortAgent(key)
  for (const pid of below) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

/** Every process below the agent processes. Synchronous, for quitting. */
function agentDescendants(roots: number[]): number[] {
  try {
    return descendantPids(execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 5_000 }), roots)
  } catch {
    return []
  }
}

/**
 * Kill the agent processes that answer nothing, for when the window closes. Their sessions load again
 * with the next prompt, as after a restart. `busy` names processes to keep though they wait on nothing.
 */
export function stopIdleAgentProcesses(busy: ReadonlySet<AgentKey>): void {
  for (const conn of conns.values()) {
    if (conn.proc && conn.pending.size === 0 && !busy.has(conn.key)) abortAgent(conn.key)
  }
}

/** Kill one agent process. Chats on the others keep running. */
export function abortAgent(key: AgentKey = 'grok', generation?: number): void {
  const conn = conns.get(key)
  if (!conn) return
  const child = conn.proc
  if (!child) return
  if (generation !== undefined && generation !== conn.generation) return
  conn.proc = null
  conn.ready = null
  try {
    child.kill()
  } catch {
    // already gone
  }
  releaseAgentState(conn, 'cancelled')
  if (conn === workbenchConn) setWorkbenchStatus('idle')
}

export async function promptIsolated(
  cwd: string,
  text: string,
  images: Array<{ mimeType: string; data: string }> = [],
  onText?: (chunk: string) => void,
  signal?: AbortSignal,
  /** `tools: false` gives the app's own agent no tools at all; the others are only told so in the rules. */
  options?: { timeoutMs?: number; rules?: string; agent?: ChatAgent; model?: string; tools?: boolean }
): Promise<string> {
  if (signal?.aborted) throw new Error('cancelled')
  const agent = options?.agent ?? 'grok'
  const child = await spawnAgent(agent)
  if (signal?.aborted) {
    child.kill()
    throw new Error('cancelled')
  }
  let next = 1
  const waiters = new Map<number, Pending>()
  let assembled = ''

  const write = (payload: object): void => {
    if (!child.stdin.writable) throw new Error('Aside agent is not running')
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }
  // Answers from the line handler: a throw there would be uncaught.
  const answer = (payload: object): void => {
    try {
      write(payload)
    } catch {
      // the aside already stopped
    }
  }

  const call = <T,>(method: string, params: unknown, timeoutMs: number): Promise<T> => {
    const id = next++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              waiters.delete(id)
              reject(new Error(`${method} timed out`))
            }, timeoutMs)
          : null
      waiters.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      write({ jsonrpc: '2.0', id, method, params })
    })
  }

  const onLine = (line: string): void => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let message: JsonRpc
    try {
      message = JSON.parse(trimmed) as JsonRpc
    } catch {
      return
    }
    if (message.method === 'session/update') {
      const params = message.params as SessionUpdate | undefined
      if (params?.update?.sessionUpdate === 'agent_message_chunk') {
        const chunk = contentText(params.update.content)
        if (chunk) {
          assembled += chunk
          onText?.(chunk)
        }
      }
      return
    }
    if (message.method === 'session/request_permission') {
      const params = (message.params ?? {}) as PermissionParams
      const tool = params.toolCall
      const options = params.options ?? []
      const deny =
        (agent === 'claude' && isClaudeExitPlan(options)) ||
        isPlanGateTool(params) ||
        isMutatingTool(tool?.kind, tool?.title, tool?.name)
      if (message.id !== undefined) {
        answer({
          jsonrpc: '2.0',
          id: message.id,
          result: outcomeFor(agent === 'claude' || agent === 'codex' ? claudeOptions(options) : options, deny ? 'deny' : 'allow')
        })
      }
      return
    }
    if (isExitPlanMethod(message.method)) {
      if (message.id !== undefined) {
        answer({ jsonrpc: '2.0', id: message.id, result: exitPlanResult('abandoned') })
      }
      return
    }
    if (
      isUserQuestionMethod(message.method) ||
      isElicitationMethod(message.method) ||
      looksLikeUserQuestion(message.params)
    ) {
      if (message.id !== undefined) {
        const skipped = skipOutcome()
        answer({
          jsonrpc: '2.0',
          id: message.id,
          result: isElicitationMethod(message.method)
            ? elicitationResult(skipped, [])
            : skipped
        })
      }
      return
    }
    if (message.id === undefined || typeof message.id !== 'number') return
    const waiter = waiters.get(message.id)
    if (!waiter) return
    if (waiter.timer) clearTimeout(waiter.timer)
    waiters.delete(message.id)
    if (message.error) {
      waiter.reject(new Error(rpcErrorMessage(message.error)))
      return
    }
    waiter.resolve(message.result)
  }

  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', onLine)
  child.stderr.on('data', () => undefined)
  // A process that dies or never starts answers nothing. Without this the prompt waits forever.
  const fail = (reason: string): void => {
    for (const waiter of waiters.values()) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(new Error(reason))
    }
    waiters.clear()
  }
  child.on('exit', () => fail('Aside agent exited'))
  child.on('error', (error) => fail(`Aside agent failed to start: ${error.message}`))

  const stop = (): void => {
    for (const waiter of waiters.values()) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(new Error('cancelled'))
    }
    waiters.clear()
    rl.close()
    if (!child.killed) child.kill()
  }

  const onAbort = (): void => stop()
  signal?.addEventListener('abort', onAbort)

  try {
    await handshake(agent, call, 'Datapad Workbench-aside')
    if (agent === 'workbench') write({ jsonrpc: '2.0', method: '_workbench/providers', params: { providers: await agentProviders() } })
    const rules =
      options?.rules ??
      'Read-only aside on the current main task. Use the provided context. You may read project files. Do not edit files or run mutating commands.'
    // The app's own agent writes no transcript of an ephemeral session, and starts on the given model.
    const workbench =
      agent === 'workbench'
        ? {
            model: options?.model || (await workbenchModelFor(undefined).catch(() => '')),
            ephemeral: true,
            ...(options?.tools === false ? { tools: false } : {})
          }
        : null
    // Grok keeps every session under its folder. This one must not come back as a chat.
    const created = await skipNewSession(call<{ sessionId: string }>(
      'session/new',
      {
        cwd,
        mcpServers: [],
        ...sessionRules(agent, rules),
        // Side questions are throwaway: keep them out of the user's Claude Code history.
        ...(agent === 'claude' ? { _meta: { claudeCode: { options: { persistSession: false } } } } : {}),
        ...(workbench ? { _meta: { rules, workbench } } : {})
      },
      30_000
    ))
    // Grok without a model given keeps its default. The app's own agent has its model already.
    if (agent !== 'workbench') {
      await applyClaudeModel(call, created.sessionId, agent === 'claude' ? await getClaudeModel() : (options?.model ?? ''))
    }
    const prompt: Array<{ type: string; text?: string; mimeType?: string; data?: string }> = []
    if (text.trim()) prompt.push({ type: 'text', text })
    for (const image of images) {
      prompt.push({ type: 'image', mimeType: image.mimeType, data: image.data })
    }
    await call('session/prompt', { sessionId: created.sessionId, prompt }, options?.timeoutMs ?? 0)
    return assembled.trim()
  } finally {
    signal?.removeEventListener('abort', onAbort)
    stop()
  }
}
