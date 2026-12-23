import type { CodexVoiceEvent } from '../shared/types'
import type { GrammarCatalog } from '../shared/grammarCatalog'
import type { ExplorerStatus, FileEdit, FileEntry, FileScope } from '../shared/explorer'
import { contextBridge, ipcRenderer } from 'electron'
import type { BackgroundTask, BackgroundTasksFeed } from '../shared/backgroundTasks'
import type { BuiltinAgent, BuiltinAgentsFeed } from '../shared/builtinAgents'
import type { TelegramStatus } from '../shared/channels'
import type { CalendarProvider, NotetakerStatus } from '../shared/notetaker'
import type { McpServers } from '../shared/mcp'
import type { RegistrySearchResult } from '../shared/mcpRegistry'
import type { ThemeFile, ThemeSummary } from '../shared/theme'
import type { YoutubeTranscriptResult } from '../shared/youtube'
import type {
  AgentCommand,
  Attachment,
  ActivityFeed,
  ActivitySnapshot,
  BrowserAnnotationHit,
  BrowserBounds,
  BrowserState,
  Bot,
  BotDocument,
  BotMention,
  BotMemory,
  BotSkill,
  Chat,
  ChatLiveState,
  ChatAgent,
  ChatEvent,
  CreateProjectInput,
  DefaultBotAvatar,
  FileHit,
  FileMention,
  GitActionResult,
  GitDiffResult,
  GitSnapshot,
  GitSummary,
  IndexEvent,
  KnowledgeNote,
  KnowledgeSnapshot,
  PermissionMode,
  PlanVerdict,
  ProviderBackend,
  ProviderModel,
  PublicSettings,
  WorkbenchAgentStatus,
  SaveBotSkillInput,
  SaveProviderInput,
  SecretScope,
  UpdateBotInput,
  UpdateProjectInput,
  UpdateState,
  UsageSnapshot,
  ClaudeOptions,
  ClaudeUsage,
  VoiceModelStatus,
  VoiceSettings
} from '../shared/types'

/** A main-process error arrives as `{ error }`, so it is thrown here with its own words. */
async function unwrap<T>(answer: Promise<{ value: T } | { error: string }>): Promise<T> {
  const result = await answer
  if ('error' in result) throw new Error(result.error)
  return result.value
}

import type { DesignRequest, DesignResult } from '../shared/design'
const api = {
  listGrammars: (): Promise<GrammarCatalog> => ipcRenderer.invoke('grammars:list'),
  downloadGrammar: (version: string, id: string): Promise<string> =>
    ipcRenderer.invoke('grammars:download', version, id),
  readProjectImage: (scope: FileScope, path: string): Promise<string> =>
    ipcRenderer.invoke('files:image', scope, path),
  getExplorerStatus: (scope: FileScope): Promise<ExplorerStatus | null> =>
    ipcRenderer.invoke('files:status', scope),
  listFolder: (scope: FileScope, path: string): Promise<FileEntry[]> =>
    ipcRenderer.invoke('files:list', scope, path),
  editFile: (scope: FileScope, path: string, edit?: FileEdit): Promise<string> =>
    ipcRenderer.invoke('files:edit', scope, path, edit),
  design: (request: DesignRequest): Promise<DesignResult> => ipcRenderer.invoke('design:request', request),
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  createProject: (input: CreateProjectInput) => ipcRenderer.invoke('project:create', input),
  updateProject: (input: UpdateProjectInput) => ipcRenderer.invoke('project:update', input),
  deleteProject: (projectId: string) => ipcRenderer.invoke('project:delete', projectId),
  indexProject: (projectId: string) => ipcRenderer.invoke('project:index', projectId),
  getOrientation: (projectId: string) => ipcRenderer.invoke('project:orientation', projectId),
  getProjectIcon: (projectId: string) =>
    ipcRenderer.invoke('project:icon', projectId) as Promise<string | null>,
  ensureProjectIntake: (projectId: string, chatId: string) =>
    ipcRenderer.invoke('project:ensureIntake', { projectId, chatId }),
  pickFolder: () => ipcRenderer.invoke('project:pickFolder'),
  listBots: (): Promise<Bot[]> => ipcRenderer.invoke('bot:list'),
  createBot: (name: string): Promise<Bot> => ipcRenderer.invoke('bot:create', name),
  updateBot: (input: UpdateBotInput): Promise<Bot> => ipcRenderer.invoke('bot:update', input),
  deleteBot: (botId: string): Promise<void> => ipcRenderer.invoke('bot:delete', botId),
  getBotAvatar: (botId: string): Promise<string | null> => ipcRenderer.invoke('bot:avatar', botId),
  pickBotAvatar: (botId: string): Promise<Bot | null> => ipcRenderer.invoke('bot:pickAvatar', botId),
  listDefaultBotAvatars: (): Promise<DefaultBotAvatar[]> => ipcRenderer.invoke('bot:defaultAvatars'),
  setDefaultBotAvatar: (botId: string, name: string): Promise<Bot> =>
    ipcRenderer.invoke('bot:setDefaultAvatar', botId, name),
  clearBotAvatar: (botId: string): Promise<Bot> => ipcRenderer.invoke('bot:clearAvatar', botId),
  openBotFolder: (botId: string): Promise<void> => ipcRenderer.invoke('bot:openFolder', botId),
  /** The bot's memory folder: its MEMORY.md index and the other files in it. */
  getBotMemory: (botId: string): Promise<BotMemory> => ipcRenderer.invoke('bot:memory', botId),
  saveBotMemory: (botId: string, index: string): Promise<BotMemory> => ipcRenderer.invoke('bot:saveMemory', botId, index),
  /** The chief of staff's checklist, HEARTBEAT.md in its memory folder. */
  getBotHeartbeat: (botId: string): Promise<string> => ipcRenderer.invoke('bot:heartbeat', botId),
  saveBotHeartbeat: (botId: string, text: string): Promise<string> =>
    ipcRenderer.invoke('bot:saveHeartbeat', botId, text),
  /** The memory folder every bot reads, in the same shape as a bot's own. */
  getSharedMemory: (): Promise<BotMemory> => ipcRenderer.invoke('memory:shared'),
  saveSharedMemory: (index: string): Promise<BotMemory> => ipcRenderer.invoke('memory:saveShared', index),
  listBotDocuments: (botId: string): Promise<BotDocument[]> => ipcRenderer.invoke('bot:documents', botId),
  /** Adds the books chosen in a file dialog and returns the bot's documents; null when the dialog was cancelled. */
  pickBotDocuments: (botId: string): Promise<BotDocument[] | null> => ipcRenderer.invoke('bot:pickDocuments', botId),
  removeBotDocument: (botId: string, id: string): Promise<BotDocument[]> =>
    ipcRenderer.invoke('bot:removeDocument', botId, id),
  listBotSkills: (botId: string): Promise<BotSkill[]> => ipcRenderer.invoke('bot:skills', botId),
  saveBotSkill: (input: SaveBotSkillInput): Promise<BotSkill> => ipcRenderer.invoke('bot:saveSkill', input),
  removeBotSkill: (botId: string, name: string): Promise<void> => ipcRenderer.invoke('bot:removeSkill', botId, name),
  grokCommandNames: (): Promise<string[]> => ipcRenderer.invoke('bot:grokCommandNames'),
  /** The bot's own chat for its Chat tab, made the first time. */
  openBotChat: (botId: string): Promise<Chat> => ipcRenderer.invoke('bot:chat', botId),
  /** A fresh chat for the bot's Chat tab; the old one is kept. */
  newBotChat: (botId: string): Promise<Chat> => ipcRenderer.invoke('bot:newChat', botId),
  /** The user has seen the bot's chat: its unread count goes back to 0. */
  markBotRead: (botId: string): Promise<Bot> => ipcRenderer.invoke('bot:markRead', botId),
  /** `cron` repeats; `at` (an ISO time) runs once. */
  scheduleBot: (input: { botId: string; prompt: string; cron?: string; at?: string }): Promise<Chat> =>
    ipcRenderer.invoke('bot:schedule', input),
  /** The chief's heartbeat: off stops it, on makes one when there is none. */
  setHeartbeat: (botId: string, on: boolean): Promise<void> => ipcRenderer.invoke('bot:setHeartbeat', botId, on),
  setHeartbeatCron: (chatId: string, cron: string): Promise<Chat> => ipcRenderer.invoke('bot:heartbeatCron', chatId, cron),
  createChat: (projectId: string) => ipcRenderer.invoke('chat:create', projectId),
  getChat: (chatId: string) => ipcRenderer.invoke('chat:get', chatId),
  searchChats: (query: string): Promise<string[]> => ipcRenderer.invoke('chat:search', query),
  getMcpServers: (): Promise<McpServers> => ipcRenderer.invoke('mcp:get'),
  setMcpServers: (text: string): Promise<{ servers: McpServers } | { error: string }> =>
    ipcRenderer.invoke('mcp:set', text),
  searchMcpRegistry: (query: string, cursor?: string): Promise<RegistrySearchResult | { error: string }> =>
    ipcRenderer.invoke('mcp:search', { query, cursor }),
  exportChatMarkdown: (title: string, markdown: string): Promise<string | null> =>
    ipcRenderer.invoke('chat:exportMarkdown', { title, markdown }),
  getChatCommands: (chatId: string) => ipcRenderer.invoke('chat:commands', chatId) as Promise<AgentCommand[]>,
  deleteChat: (chatId: string) => ipcRenderer.invoke('chat:delete', chatId),
  stopSchedule: (chatId: string) => ipcRenderer.invoke('chat:stopSchedule', chatId) as Promise<Chat>,
  /** Drops the follow-up a bot set in this chat. */
  cancelFollowUp: (chatId: string) => ipcRenderer.invoke('chat:cancelFollowUp', chatId) as Promise<Chat>,
  unlinkPr: (chatId: string) => ipcRenderer.invoke('chat:unlinkPr', chatId) as Promise<Chat>,
  renameChat: (id: string, title: string) => ipcRenderer.invoke('chat:rename', { id, title }),
  conductChat: (chatId: string) => ipcRenderer.invoke('chat:conduct', chatId) as Promise<Chat>,
  setChatAgent: (id: string, agent: ChatAgent) =>
    ipcRenderer.invoke('chat:setAgent', { id, agent }) as Promise<Chat>,
  /** The chat's own model and effort. '' follows Settings again. */
  setChatModel: (id: string, input: { model?: string; effort?: string }) =>
    ipcRenderer.invoke('chat:setModel', { id, ...input }) as Promise<Chat>,
  sendMessage: (
    chatId: string,
    content: string,
    attachments?: Array<{ id: string; mimeType: string; data: string }>,
    mentions?: FileMention[],
    conversation?: string,
    bots?: BotMention[]
  ) => ipcRenderer.invoke('chat:send', { chatId, content, attachments, mentions, conversation, bots }),
  /** Saves a file, other than an image, for a message in the chat, and returns its attachment. */
  saveAttachment: (input: { chatId: string; name: string; mimeType: string; bytes: ArrayBuffer }) =>
    ipcRenderer.invoke('chat:saveAttachment', input) as Promise<Attachment>,
  /** Ending a voice conversation takes back the corrections said in it that the agent has not received. */
  endConversation: (conversation: string) =>
    ipcRenderer.invoke('chat:endConversation', conversation) as Promise<void>,
  searchFiles: (projectId: string, query: string, chatId?: string) =>
    ipcRenderer.invoke('project:searchFiles', { projectId, query, chatId }) as Promise<FileHit[]>,
  /** False when nothing was running. Otherwise the turn sends done once its reply is saved. */
  stopChat: (chatId: string) => ipcRenderer.invoke('chat:stop', chatId) as Promise<boolean>,
  /** Running turns and open requests, so a window that loads mid-turn can catch up. */
  getLiveState: () => ipcRenderer.invoke('chat:liveState') as Promise<ChatLiveState>,
  setChatMode: (chatId: string, mode: PermissionMode) =>
    ipcRenderer.invoke('chat:setMode', { chatId, mode }),
  resolvePermission: (requestId: string, decision: 'allow' | 'deny' | 'wait') =>
    ipcRenderer.invoke('chat:resolvePermission', { requestId, decision }),
  resolveQuestion: (
    requestId: string,
    decision: { type: 'skip' } | { type: 'submit'; answers: string[][] }
  ) => ipcRenderer.invoke('chat:resolveQuestion', { requestId, ...decision }),
  resolvePlanApproval: (chatId: string, decision?: 'allow' | 'deny' | PlanVerdict) =>
    ipcRenderer.invoke('chat:resolvePlanApproval', { chatId, decision }) as Promise<boolean>,
  rewindChat: (chatId: string, checkpointId: string) =>
    ipcRenderer.invoke('chat:rewind', { chatId, checkpointId }),
  setSettings: (input: {
    apiKey?: string
    model?: string
    effort?: string | null
    voice?: Partial<VoiceSettings>
    defaultAgent?: ChatAgent
    claudeModel?: string
    orchestratorModel?: string
    subagentModel?: string
    maxSubagents?: number
    conciseReplies?: boolean
  }) =>
    ipcRenderer.invoke('settings:set', input),
  saveProvider: (input: SaveProviderInput): Promise<PublicSettings> =>
    unwrap(ipcRenderer.invoke('provider:save', input)),
  removeProvider: (id: string): Promise<PublicSettings> => unwrap(ipcRenderer.invoke('provider:remove', id)),
  /** The provider's models. With `id` and no `apiKey` it uses the stored key. */
  listProviderModels: (input: {
    id?: string
    baseUrl: string
    backend: ProviderBackend
    apiKey?: string
  }): Promise<ProviderModel[]> => unwrap(ipcRenderer.invoke('provider:listModels', input)),
  getVoiceModelStatus: () => ipcRenderer.invoke('voice:modelStatus') as Promise<VoiceModelStatus>,
  ensureVoiceModel: () => ipcRenderer.invoke('voice:ensureModel') as Promise<VoiceModelStatus>,
  connectVoice: (id: string, sdp: string, chatId: string) => ipcRenderer.invoke('voice:connect', id, sdp, chatId) as Promise<string>,
  forwardVoice: (id: string, generation: number) => ipcRenderer.send('voice:forward', id, generation),
  acknowledgeVoice: (id: string, callId: string, accepted: boolean) =>
    ipcRenderer.send('voice:ack', id, callId, accepted),
  speakVoice: (id: string, text: string) => ipcRenderer.send('voice:speak', id, text),
  closeVoice: (id: string) => ipcRenderer.send('voice:close', id),
  onVoiceEvent: (id: string, listener: (event: CodexVoiceEvent) => void) => {
    const wrapped = (_event: unknown, session: string, event: CodexVoiceEvent): void => {
      if (session === id) listener(event)
    }
    ipcRenderer.on('voice:event', wrapped)
    return () => { ipcRenderer.removeListener('voice:event', wrapped) }
  },
  ensureMic: () => ipcRenderer.invoke('voice:ensureMic') as Promise<boolean>,
  getMicAccess: () =>
    ipcRenderer.invoke('voice:micAccess') as Promise<
      'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'
    >,
  openMicSettings: () => ipcRenderer.invoke('voice:openMicSettings') as Promise<void>,
  /** While voice is in use, a hidden or covered window keeps its timers running. */
  setVoiceActive: (active: boolean) => ipcRenderer.send('voice:active', active),
  onVoiceModelStatus: (listener: (status: VoiceModelStatus) => void) => {
    const wrapped = (_event: unknown, payload: VoiceModelStatus): void => listener(payload)
    ipcRenderer.on('voice:modelStatus', wrapped)
    return () => {
      ipcRenderer.removeListener('voice:modelStatus', wrapped)
    }
  },
  onSettingsChanged: (listener: (settings: PublicSettings) => void) => {
    const wrapped = (_event: unknown, payload: PublicSettings): void => listener(payload)
    ipcRenderer.on('settings:changed', wrapped)
    return () => {
      ipcRenderer.removeListener('settings:changed', wrapped)
    }
  },
  getUpdateState: () => ipcRenderer.invoke('update:state') as Promise<UpdateState>,
  checkForUpdates: () => ipcRenderer.invoke('update:check') as Promise<UpdateState>,
  installUpdate: () => ipcRenderer.invoke('update:install') as Promise<void>,
  onUpdateState: (listener: (state: UpdateState) => void) => {
    const wrapped = (_event: unknown, payload: UpdateState): void => listener(payload)
    ipcRenderer.on('update:state', wrapped)
    return () => {
      ipcRenderer.removeListener('update:state', wrapped)
    }
  },
  listSecrets: (): Promise<SecretScope[]> => ipcRenderer.invoke('secrets:list'),
  deleteSecret: (scope: string, name: string): Promise<SecretScope[]> =>
    ipcRenderer.invoke('secrets:delete', { scope, name }),
  channels: {
    get: (): Promise<TelegramStatus> => ipcRenderer.invoke('channels:get'),
    /** Checked with Telegram first; rejects with the reason. Null removes the token and unpairs. */
    setToken: (token: string | null): Promise<TelegramStatus> => ipcRenderer.invoke('channels:set-token', token),
    startPairing: (): Promise<TelegramStatus> => ipcRenderer.invoke('channels:start-pairing'),
    unpair: (): Promise<TelegramStatus> => ipcRenderer.invoke('channels:unpair'),
    setReachable: (input: { bots: string[]; projects: string[] }): Promise<TelegramStatus> =>
      ipcRenderer.invoke('channels:set-reachable', input),
    onEvent: (listener: (status: TelegramStatus) => void) => {
      const wrapped = (_event: unknown, payload: TelegramStatus): void => listener(payload)
      ipcRenderer.on('channels:event', wrapped)
      return () => {
        ipcRenderer.removeListener('channels:event', wrapped)
      }
    }
  },
  notetaker: {
    get: (): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:get'),
    /** The client secret goes to the main process here and never comes back. Empty keeps the saved one. */
    saveAccount: (
      provider: CalendarProvider,
      input: { clientId: string; tenantId?: string; clientSecret?: string }
    ): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:saveAccount', provider, input),
    /** Settles once the browser sign-in is done or failed. */
    connect: (provider: CalendarProvider): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:connect', provider),
    disconnect: (provider: CalendarProvider): Promise<NotetakerStatus> =>
      ipcRenderer.invoke('notetaker:disconnect', provider),
    setEnabled: (enabled: boolean): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setEnabled', enabled),
    setDisplayName: (name: string): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setDisplayName', name),
    setActing: (on: boolean): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setActing', on),
    setCallWords: (words: string[]): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setCallWords', words),
    setSkip: (id: string, skip: boolean): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setSkip', id, skip),
    /** Null for the Notetaker's own vault. */
    setProject: (id: string, projectId: string | null): Promise<NotetakerStatus> =>
      ipcRenderer.invoke('notetaker:setProject', id, projectId),
    /** Sends the bot into the Teams meeting of `link` now; null for the Notetaker's own vault. Rejects with why not. */
    joinNow: (link: string, projectId: string | null): Promise<NotetakerStatus> =>
      ipcRenderer.invoke('notetaker:joinNow', link, projectId),
    setTranscriptsInGit: (on: boolean): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:setTranscriptsInGit', on),
    sync: (): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:sync'),
    /** Picks the image in the main process's file dialog; a cancel changes nothing. */
    pickPicture: (): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:pickPicture'),
    removePicture: (): Promise<NotetakerStatus> => ipcRenderer.invoke('notetaker:removePicture'),
    onEvent: (listener: (status: NotetakerStatus) => void) => {
      const wrapped = (_event: unknown, payload: NotetakerStatus): void => listener(payload)
      ipcRenderer.on('notetaker:event', wrapped)
      return () => {
        ipcRenderer.removeListener('notetaker:event', wrapped)
      }
    }
  },
  getThemeState: (): Promise<{ active: ThemeFile; themes: ThemeSummary[]; activeId: string }> =>
    ipcRenderer.invoke('theme:state'),
  activateTheme: (id: string): Promise<{ active: ThemeFile; themes: ThemeSummary[]; activeId: string }> =>
    ipcRenderer.invoke('theme:activate', id),
  saveTheme: (theme: ThemeFile): Promise<{ active: ThemeFile; themes: ThemeSummary[]; activeId: string }> =>
    ipcRenderer.invoke('theme:save', theme),
  deleteTheme: (id: string): Promise<{ active: ThemeFile; themes: ThemeSummary[]; activeId: string }> =>
    ipcRenderer.invoke('theme:delete', id),
  importTheme: (): Promise<{ active: ThemeFile; themes: ThemeSummary[]; activeId: string } | null> =>
    ipcRenderer.invoke('theme:import'),
  exportTheme: (id: string): Promise<boolean> => ipcRenderer.invoke('theme:export', id),
  onThemeChanged: (
    listener: (state: { active: ThemeFile; themes: ThemeSummary[]; activeId: string }) => void
  ) => {
    const wrapped = (
      _event: unknown,
      payload: { active: ThemeFile; themes: ThemeSummary[]; activeId: string }
    ): void => listener(payload)
    ipcRenderer.on('theme:changed', wrapped)
    return () => {
      ipcRenderer.removeListener('theme:changed', wrapped)
    }
  },
  /** Text quoted from the right-click menu. While something listens, the menu offers "Quote in Reply". */
  onQuoteSelection: (listener: (text: string) => void) => {
    const wrapped = (_event: unknown, payload: string): void => listener(payload)
    ipcRenderer.on('contextMenu:quote', wrapped)
    ipcRenderer.send('contextMenu:quoteTarget', true)
    return () => {
      ipcRenderer.removeListener('contextMenu:quote', wrapped)
      ipcRenderer.send('contextMenu:quoteTarget', ipcRenderer.listenerCount('contextMenu:quote') > 0)
    }
  },
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    const wrapped = (_event: unknown, payload: ChatEvent): void => listener(payload)
    ipcRenderer.on('chat:event', wrapped)
    return () => {
      ipcRenderer.removeListener('chat:event', wrapped)
    }
  },
  onIndexEvent: (listener: (event: IndexEvent) => void) => {
    const wrapped = (_event: unknown, payload: IndexEvent): void => listener(payload)
    ipcRenderer.on('index:event', wrapped)
    return () => {
      ipcRenderer.removeListener('index:event', wrapped)
    }
  },
  getBuiltinAgents: (chatId: string) => ipcRenderer.invoke('builtinAgents:get', chatId) as Promise<BuiltinAgent[]>,
  onBuiltinAgents: (listener: (feed: BuiltinAgentsFeed) => void) => {
    const wrapped = (_event: unknown, payload: BuiltinAgentsFeed): void => listener(payload)
    ipcRenderer.on('builtinAgents:event', wrapped)
    return () => {
      ipcRenderer.removeListener('builtinAgents:event', wrapped)
    }
  },
  getBackgroundTasks: (chatId: string) =>
    ipcRenderer.invoke('backgroundTasks:get', chatId) as Promise<BackgroundTask[]>,
  onBackgroundTasks: (listener: (feed: BackgroundTasksFeed) => void) => {
    const wrapped = (_event: unknown, payload: BackgroundTasksFeed): void => listener(payload)
    ipcRenderer.on('backgroundTasks:event', wrapped)
    return () => {
      ipcRenderer.removeListener('backgroundTasks:event', wrapped)
    }
  },
  getActivity: () => ipcRenderer.invoke('activity:get') as Promise<ActivitySnapshot>,
  clearActivity: () => ipcRenderer.invoke('activity:clear') as Promise<ActivitySnapshot>,
  onActivityEvent: (listener: (event: ActivityFeed) => void) => {
    const wrapped = (_event: unknown, payload: ActivityFeed): void => listener(payload)
    ipcRenderer.on('activity:event', wrapped)
    return () => {
      ipcRenderer.removeListener('activity:event', wrapped)
    }
  },
  getBrowserState: () => ipcRenderer.invoke('browser:getState') as Promise<BrowserState>,
  setBrowserScope: (scope: string | null) =>
    ipcRenderer.invoke('browser:setScope', scope) as Promise<BrowserState>,
  setBrowserVisible: (visible: boolean) =>
    ipcRenderer.invoke('browser:setVisible', visible) as Promise<BrowserState>,
  setBrowserBounds: (bounds: BrowserBounds) =>
    ipcRenderer.invoke('browser:setBounds', bounds) as Promise<BrowserState>,
  navigateBrowser: (url: string) =>
    ipcRenderer.invoke('browser:navigate', url) as Promise<BrowserState>,
  browserBack: () => ipcRenderer.invoke('browser:back') as Promise<BrowserState>,
  browserForward: () => ipcRenderer.invoke('browser:forward') as Promise<BrowserState>,
  reloadBrowser: () => ipcRenderer.invoke('browser:reload') as Promise<BrowserState>,
  stopBrowser: () => ipcRenderer.invoke('browser:stop') as Promise<BrowserState>,
  newBrowserTab: (url?: string) => ipcRenderer.invoke('browser:newTab', url) as Promise<BrowserState>,
  selectBrowserTab: (tabId: string) =>
    ipcRenderer.invoke('browser:selectTab', tabId) as Promise<BrowserState>,
  closeBrowserTab: (tabId: string) =>
    ipcRenderer.invoke('browser:closeTab', tabId) as Promise<BrowserState>,
  toggleBrowserDevTools: () => ipcRenderer.invoke('browser:devTools') as Promise<void>,
  clearBrowserData: () => ipcRenderer.invoke('browser:clearData') as Promise<BrowserState>,
  startBrowserAnnotate: () =>
    ipcRenderer.invoke('browser:annotateStart') as Promise<BrowserAnnotationHit | null>,
  cancelBrowserAnnotate: () => ipcRenderer.invoke('browser:annotateCancel') as Promise<void>,
  transcribeYoutube: (url: string, lang?: string) =>
    ipcRenderer.invoke('youtube:transcribe', { url, lang }) as Promise<YoutubeTranscriptResult>,
  onBrowserState: (listener: (state: BrowserState) => void) => {
    const wrapped = (_event: unknown, payload: BrowserState): void => listener(payload)
    ipcRenderer.on('browser:state', wrapped)
    return () => {
      ipcRenderer.removeListener('browser:state', wrapped)
    }
  },
  onBrowserRequestShow: (listener: () => void) => {
    const wrapped = (): void => listener()
    ipcRenderer.on('browser:requestShow', wrapped)
    return () => {
      ipcRenderer.removeListener('browser:requestShow', wrapped)
    }
  },
  getGitSnapshot: (projectId: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:snapshot', { projectId, chatId }) as Promise<GitSnapshot>,
  getGitSummaries: () => ipcRenderer.invoke('git:summaries') as Promise<Record<string, GitSummary>>,
  getGitDiff: (projectId: string, path: string, staged: boolean, chatId?: string | null) =>
    ipcRenderer.invoke('git:diff', { projectId, path, staged, chatId }) as Promise<GitDiffResult>,
  stageGitPath: (projectId: string, path: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:stage', { projectId, path, chatId }) as Promise<GitActionResult>,
  unstageGitPath: (projectId: string, path: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:unstage', { projectId, path, chatId }) as Promise<GitActionResult>,
  discardGitPath: (projectId: string, path: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:discard', { projectId, path, chatId }) as Promise<GitActionResult>,
  commitGit: (projectId: string, message: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:commit', { projectId, message, chatId }) as Promise<GitActionResult>,
  checkoutGit: (projectId: string, ref: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:checkout', { projectId, ref, chatId }) as Promise<GitActionResult>,
  createGitBranch: (projectId: string, name: string, chatId?: string | null) =>
    ipcRenderer.invoke('git:createBranch', { projectId, name, chatId }) as Promise<GitActionResult>,
  mergeChatBranch: (projectId: string, chatId: string) =>
    ipcRenderer.invoke('git:mergeChat', { projectId, chatId }) as Promise<GitActionResult>,
  setGitActiveProject: (projectId: string | null, chatId?: string | null) =>
    ipcRenderer.invoke('git:setActive', { projectId, chatId }) as Promise<boolean>,
  onGitSnapshot: (listener: (snapshot: GitSnapshot) => void) => {
    const wrapped = (_event: unknown, payload: GitSnapshot): void => listener(payload)
    ipcRenderer.on('git:snapshot', wrapped)
    return () => {
      ipcRenderer.removeListener('git:snapshot', wrapped)
    }
  },
  onGitSummaries: (listener: (summaries: Record<string, GitSummary>) => void) => {
    const wrapped = (_event: unknown, payload: Record<string, GitSummary>): void => listener(payload)
    ipcRenderer.on('git:summaries', wrapped)
    return () => {
      ipcRenderer.removeListener('git:summaries', wrapped)
    }
  },
  getKnowledgeSnapshot: (projectId: string) =>
    ipcRenderer.invoke('knowledge:snapshot', projectId) as Promise<KnowledgeSnapshot>,
  rebuildKnowledge: (projectId: string) =>
    ipcRenderer.invoke('knowledge:rebuild', projectId) as Promise<KnowledgeSnapshot>,
  getKnowledgeNote: (projectId: string, path: string) =>
    ipcRenderer.invoke('knowledge:note', { projectId, path }) as Promise<KnowledgeNote | null>,
  openKnowledgeVault: (projectId: string) =>
    ipcRenderer.invoke('knowledge:openVault', projectId) as Promise<boolean>,
  revealKnowledgeVault: (projectId: string) =>
    ipcRenderer.invoke('knowledge:revealVault', projectId) as Promise<boolean>,
  setKnowledgeActiveProject: (projectId: string | null) =>
    ipcRenderer.invoke('knowledge:setActive', projectId) as Promise<boolean>,
  onKnowledgeSnapshot: (listener: (snapshot: KnowledgeSnapshot) => void) => {
    const wrapped = (_event: unknown, payload: KnowledgeSnapshot): void => listener(payload)
    ipcRenderer.on('knowledge:snapshot', wrapped)
    return () => {
      ipcRenderer.removeListener('knowledge:snapshot', wrapped)
    }
  },
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url) as Promise<boolean>,
  openMedia: (chatId: string, src: string) =>
    ipcRenderer.invoke('media:open', { chatId, src }) as Promise<boolean>,
  openFile: (chatId: string, src: string) =>
    ipcRenderer.invoke('browser:openFile', { chatId, src }) as Promise<boolean>,
  filesResolvable: (chatId: string, srcs: string[]) =>
    ipcRenderer.invoke('files:resolvable', { chatId, srcs }) as Promise<boolean[]>,
  getUsage: () => ipcRenderer.invoke('usage:get') as Promise<UsageSnapshot>,
  getWorkbenchAgentStatus: () => ipcRenderer.invoke('workbenchAgent:status') as Promise<WorkbenchAgentStatus>,
  onWorkbenchAgentStatus: (listener: (status: WorkbenchAgentStatus) => void) => {
    const wrapped = (_event: unknown, payload: WorkbenchAgentStatus): void => listener(payload)
    ipcRenderer.on('workbenchAgent:status', wrapped)
    return () => {
      ipcRenderer.removeListener('workbenchAgent:status', wrapped)
    }
  },
  getClaudeUsage: () => ipcRenderer.invoke('usage:claude') as Promise<ClaudeUsage>,
  getClaudeOptions: (model: string) =>
    ipcRenderer.invoke('claude:options', model) as Promise<ClaudeOptions | null>,
  getCodexUsage: () => ipcRenderer.invoke('usage:codex') as Promise<ClaudeUsage>,
  getCodexOptions: () => ipcRenderer.invoke('codex:options') as Promise<ClaudeOptions | null>,
  quitApp: () => ipcRenderer.invoke('app:quit') as Promise<boolean>
}

export type WorkbenchApi = typeof api

contextBridge.exposeInMainWorld('workbench', api)
