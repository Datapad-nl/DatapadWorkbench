import { voiceCoordinator, type VoiceCoordinator } from './voiceCoordinator'
import { mobileVoice } from './mobileVoice'
import { connectVoice, voiceCall } from './realtimeVoice'
import { listFolder, editFile, readProjectImage } from './explorer'
import { designRequest } from './design'
import { grammarService } from './grammarCatalog'
import { app, BrowserWindow, dialog, ipcMain, net, shell } from 'electron'
import { writeFile } from 'fs/promises'
import { basename, join } from 'path'
import type {
  Bot,
  BrowserBounds,
  Chat,
  ChatAgent,
  ChatEvent,
  CreateProjectInput,
  ProviderBackend,
  SaveProviderInput,
  FileMention,
  IndexEvent,
  BotMention,
  PermissionMode,
  PlanVerdict,
  PublicSettings,
  SaveBotSkillInput,
  ShownIn,
  UpdateBotInput,
  UpdateProjectInput,
  UserQuestionAnswer,
  VoiceSettings
} from '../shared/types'
import { normalizeChatAgent, normalizePermissionMode, normalizeReasoningEffort } from '../shared/types'
import { isAppSender } from './appUrl'
import { notifyChat, watchAttention } from './attention'
import {
  clearActivity,
  emitPermissionActivity,
  getActivitySnapshot,
  startActivityBridge
} from './activity'
import {
  AVATAR_MIME,
  botAvatarUrl,
  botFolder,
  clearBotAvatar,
  listDefaultAvatars,
  createBot,
  getBot,
  HEARTBEAT_FILE,
  listBots,
  readBotMemory,
  readBotMemoryFile,
  readSharedMemory,
  removeBot,
  saveBotHeartbeat,
  saveBotMemoryIndex,
  saveSharedMemoryIndex,
  setBotAvatar,
  setDefaultBotAvatar,
  updateBot
} from './bots'
import { getBuiltinAgents, startBuiltinAgentsBridge } from './builtinAgents'
import { getBackgroundTasks, startBackgroundTasksBridge } from './backgroundTasks'
import {
  activeBrowserScope,
  cancelBrowserAnnotate,
  clearBrowserData,
  closeBrowserTab,
  getBrowserState,
  goBack,
  goForward,
  navigateBrowser,
  newBrowserTab,
  reloadBrowser,
  sanitizeWebUrl,
  selectBrowserTab,
  setBrowserBounds,
  setBrowserScope,
  setBrowserVisible,
  startBrowserAnnotate,
  stopBrowser,
  toggleBrowserDevTools
} from './browser'
import { chatFilesResolvable, openChatFile } from './fileView'
import { openChatMedia } from './media'
import { searchMcpRegistry } from './mcpRegistry'
import { transcribeYoutube } from './youtube'
import { buildOrientation, collectIndexes, onIndexChange, queueIndex } from './codegraph'
import {
  getKnowledgeNote,
  getKnowledgeSnapshot,
  maintainVault,
  maintainVaultForProjectId,
  openKnowledgeVault,
  rebuildKnowledge,
  revealKnowledgeVault,
  setKnowledgeActiveProject,
  syncKnowledgeWatchers
} from './knowledge'
import { searchProjectFiles } from './files'
import { projectIcon } from './projectIcon'
import { killProcessesUnder } from './worktreeProcs'
import { deleteAllCheckpoints } from './checkpoints'
import {
  chatCommands,
  conversationEnded,
  endConversation,
  forgetChat,
  isStreaming,
  liveState,
  loadChat,
  onChatLive,
  onSelfTurnReply,
  rewindChat,
  switchChatAgent,
  saveMessageToBots,
  sendUserTurn,
  setChatMode,
  settleChatPlan,
  startAside,
  stopAndWait,
  stopStream
} from './grok'
import { splitBotMentions } from '../shared/botMentions'
import {
  abortAgent,
  agentKey,
  applyBotToLiveSessions,
  reloadBotSessions,
  applyChatToLiveSession,
  applyClaudeModelToLiveSessions,
  applyEffortToLiveSessions,
  closeSession,
  closeSessionIfIdle,
  fetchUsage,
  getClaudeOptions,
  getCodexOptions,
  getWorkbenchAgentStatus,
  grokCommands,
  onWorkbenchAgentStatus
} from './acp'
import { listBotSkills, removeBotSkill, saveBotSkill } from './botSkills'
import { addBotDocuments, listBotDocuments, outlinePrompt, removeBotDocument } from './botDocuments'
import { BOOK_EXTENSIONS } from './bookConvert'
import { fetchClaudeUsage } from './claudeUsage'
import { fetchCodexUsage } from './codexUsage'
import {
  onPermissionDenied,
  onPermissionPrompt,
  onPermissionSettled,
  onPermissionUpdated,
  resolvePermission,
  setEditGuard
} from './permissions'
import { findEditClash } from './fileClash'
import { cancelProjectIntake, maybeStartProjectIntake, scheduleProjectIntake } from './intake'
import {
  askBot,
  botChat,
  botMessage,
  cancelFollowUp,
  forgetBotRun,
  markBotRead,
  newBotChat,
  registerChatTools,
  scheduleBotTask,
  setHeartbeat,
  setHeartbeatCron,
  stopSchedule,
  tellFromBot
} from './chatTools'
import { isBotRun } from './botRuns'
import { unlinkPr } from './pullRequests'
import { cancelChatQuestions, onUserQuestionPrompt, onUserQuestionSettled, resolveUserQuestion } from './questions'
import {
  createChat,
  createProject,
  deleteChat,
  removeProject,
  getChat,
  listChats,
  listProjects,
  mutateChat,
  renameChat,
  saveAttachment,
  searchChats,
  getDefaultAgent,
  getMaxSubagents,
  getMcpServers,
  getPublicSettings,
  onCliInfoChange,
  setMcpServers,
  snapshot,
  updateProject,
  updateSettings
} from './store'
import { NO_WORKERS_TO_CONDUCT } from '../shared/conductor'
import {
  ensureMicAccess,
  ensureModelPack,
  ensureVoiceModel,
  getMicAccess,
  onVoiceModelStatus,
  openMicPrivacySettings,
  readVoiceModelStatus,
  VOICE_NOTE_PACK
} from './voice'
import { speakVoiceMemo, transcribeVoiceNote } from './voiceHelper'
import { checkForUpdates, getUpdateState, installUpdate, onUpdateState } from './updater'
import { deleteSecret, listSecrets } from './secrets'
import { listProviderModels, removeProvider, saveProvider } from './providers'
import {
  getTelegramStatus,
  registerChannels,
  setTelegramReachable,
  setTelegramToken,
  startPairing,
  startedInApp,
  telegramBotMessage,
  unpairTelegram
} from './channels'
import {
  connectNotetakerAccount,
  disconnectNotetakerAccount,
  getNotetakerStatus,
  joinMeetingNow,
  registerNotetaker,
  removeNotetakerPicture,
  saveNotetakerAccount,
  setMeetingProject,
  setMeetingSkip,
  setNotetakerActing,
  setNotetakerCallWords,
  setNotetakerDisplayName,
  setNotetakerEnabled,
  setNotetakerPicture,
  setNotetakerTranscriptsInGit,
  syncNotetakerCalendars
} from './notetaker'
import { ensureNotetaker, runLiveInstruction, runMeetingNotes } from './meetingNotes'
import { joinMeeting } from './meetingJoin'
import { startRecording } from './meetingRecorder'
import type { CalendarProvider } from '../shared/notetaker'
import { plainReply, replySteps } from '../shared/steps'
import {
  checkoutGit,
  chatWorkingDir,
  commitGit,
  createGitBranch,
  mergeChatBranch,
  discardGitPath,
  getGitDiff,
  getGitSnapshot,
  getExplorerStatus,
  getGitSummaries,
  removeChatWorktree,
  setGitActiveProject,
  setMergeGuard,
  stageGitPath,
  syncGitWatchers,
  unstageGitPath
} from './git'
import {
  activateTheme,
  deleteUserTheme,
  exportThemeFile,
  getThemeState,
  importThemeFile,
  saveUserTheme
} from './themes'

const voiceChats = new Map<string, VoiceCoordinator>()

function coordinatorFor(chatId: string): VoiceCoordinator {
  const existing = voiceChats.get(chatId)
  if (existing) return existing
  const coordinator = voiceCoordinator(chatId, async (id, message) => {
    if (isStreaming(id)) {
      // A steer can restart an agent. Wait for the last turn, not the interrupted draft.
      const steered = await startAside(id, undefined, message)
      if (!isStreaming(id)) return { done: getChat(id) }
      const done = new Promise<Chat | null>((resolve, reject) => {
        const unsubscribe = onChatLive(event => {
          if ((event.type !== 'done' && event.type !== 'error') || event.chatId !== id) return
          setImmediate(() => {
            if (isStreaming(id)) return
            unsubscribe()
            if (event.type === 'error') reject(new Error(event.error))
            else resolve(event.chat.messages.length >= steered.messages.length ? event.chat : null)
          })
        })
      })
      return { done }
    }
    const turn = sendTurn(id, message)
    startedInApp(id, turn.then(({ told }) => told))
    return turn
  }, () => isStreaming(chatId))
  voiceChats.set(chatId, coordinator)
  return coordinator
}

function voiceContext(chat: Chat): string {
  return JSON.stringify({ title: chat.title, agent: chat.agent ?? 'grok', working: isStreaming(chat.id),
    recent: chat.messages.slice(-2).map(({ role, content }) => ({ role, text: content.slice(-1200) })) })
}

function emit(event: ChatEvent): void {
  if ('chatId' in event) voiceChats.get(event.chatId)?.activity(event)
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('chat:event', event)
  }
}

let showWindow: () => boolean = () => false
/** What to open in a window that is still loading. It asks for the live state once it listens. */
let queuedOpen: ChatEvent | null = null

/** Show the window, made again if it was closed, and open the chat or bot in it. */
function showAndOpen(event: ChatEvent): void {
  if (showWindow()) queuedOpen = event
  else emit(event)
}

export function openFromNotice(chatId: string): void {
  showAndOpen({ type: 'open', chatId })
}

export function openBotFromTray(botId: string): void {
  showAndOpen({ type: 'open-bot', botId })
}

/** A bot asked from another chat asks the user there, where they wait, and not in its own run chat. */
function shownChat(request: { chatId: string; shownIn?: ShownIn }): string {
  return request.shownIn?.chatId ?? request.chatId
}

/** Names the bot in a notice from the asking chat, so it is not taken for that chat's own agent. */
function askedBy(request: { shownIn?: ShownIn }): string {
  return request.shownIn ? `${request.shownIn.botName}: ` : ''
}

/** System notification for a chat that needs the user, when the app is in the background. */
async function noticeFor(chatId: string, body: string, urgent = false): Promise<void> {
  const chat = await getChat(chatId).catch(() => null)
  if (!chat) return
  // A bot's chat may run unattended, so its notice says which bot asks.
  const bot = chat.botId ? await getBot(chat.botId).catch(() => null) : null
  // The bot's own chat lives in the bot's window, so that is what the notice opens.
  if (bot && bot.chatId === chat.id) {
    notifyChat({ id: chat.id, title: bot.name }, body, () => openBotFromTray(bot.id), urgent)
    return
  }
  notifyChat(bot ? { id: chat.id, title: `${bot.name}: ${chat.title}` } : chat, body, openFromNotice, urgent)
}

function emitIndex(event: IndexEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('index:event', event)
  }
}

/** A new message in a bot's chat: the notice is from the bot, and clicking it opens the bot's window. */
function noticeForBot(bot: Bot, chatId: string, text: string): void {
  const firstLine = text.split('\n').find((line) => line.trim()) ?? text
  notifyChat({ id: chatId, title: bot.name }, firstLine, () => openBotFromTray(bot.id))
}

/** A finished turn: a reply in a bot's own chat is a new message there, any other chat gets its notice. */
async function noticeForReply(chat: Chat): Promise<void> {
  const reply = chat.messages.at(-1)
  const answer = reply?.role === 'assistant' ? plainReply(replySteps(reply.content).at(-1) ?? '') : undefined
  const bot = chat.botId ? await getBot(chat.botId).catch(() => null) : null
  if (bot && bot.chatId === chat.id) {
    if (answer) await botMessage(bot.id, chat.id, answer)
    return
  }
  notifyChat(chat, answer || 'Finished', openFromNotice)
}

/** Add the user's message and run the turn; `done` settles when the reply is in. */
async function sendTurn(
  chatId: string,
  content: string,
  attachments: Array<{ id: string; mimeType: string; data: string }> = [],
  mentions: FileMention[] = [],
  bots: BotMention[] = []
): Promise<{ chat: Chat; done: Promise<Chat | null>; told: Promise<void> }> {
  // The turn sends its own done or error event; this only adds the system notification.
  const { chat, done } = await sendUserTurn(chatId, content, attachments, mentions, bots)
  let noticed: Promise<void> = Promise.resolve()
  // A bot's scheduled run or follow-up gets no notice of its own: the bot tells the user with notify.
  const notified = done.then(
    (saved) => {
      if (saved && !isBotRun(saved.id)) noticed = noticeForReply(saved).catch(() => {})
      return saved
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : 'Grok request failed'
      if (!isBotRun(chatId)) void noticeFor(chatId, `Stopped: ${message}`)
      throw error
    }
  )
  // Settles once the reply has been passed on, which is after `done`.
  return { chat, done: notified, told: notified.then(() => noticed, () => {}) }
}

/** Every channel answers only the app's own page, so nothing loaded inside the window can call in. */
function guardIpc(): void {
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, listener) =>
    handle(channel, (event, ...args) => {
      if (!isAppSender(event)) throw new Error(`${channel} is only for the app window`)
      return listener(event, ...args)
    })
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (channel, listener) =>
    on(channel, (event, ...args) => {
      if (isAppSender(event)) listener(event, ...args)
    })
}

function broadcastSettings(settings: PublicSettings): PublicSettings {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send('settings:changed', settings)
  return settings
}

export function registerIpc(show: () => boolean): void {
  showWindow = show
  // Before any channel is registered, here or in contextMenu.ts.
  guardIpc()
  // A merge mid-turn would take files the agent is still writing.
  setMergeGuard((_projectId, chatId) =>
    isStreaming(chatId) ? 'This chat is still working. Merge once it finishes.' : null
  )
  // Two chats in one folder: an edit to a file the other changed and has not committed asks first.
  setEditGuard({
    find: (chatId, toolCall) => findEditClash(chatId, toolCall, isStreaming),
    isRunning: isStreaming
  })
  registerChatTools({
    send: sendTurn,
    emit,
    isStreaming,
    builtinAgents: getBuiltinAgents,
    // Every message of a bot in its own chat passes here with its full text, once.
    notifyBot: (bot, chatId, text) => {
      noticeForBot(bot, chatId, text)
      void telegramBotMessage(bot, text).catch(() => {})
    },
    closeSession,
    closeSessionIfIdle
  })
  const mobileChat = app.commandLine.getSwitchValue('mobile-chat')
  const digest = app.commandLine.getSwitchValue('mobile-key-sha256')
  if (/^[a-f0-9-]{36}$/i.test(mobileChat) && /^[a-f0-9]{64}$/.test(digest)) {
    void getChat(mobileChat).then((chat) => {
      const server = mobileVoice(chat.title, digest, {
        connect: async (receive, id, offer, coordinator) =>
          connectVoice(receive, id, offer, coordinator, voiceContext(await getChat(chat.id))),
        call: voiceCall, coordinator: coordinatorFor(chat.id)
      })
      server.on('error', () => console.error('Mobile voice could not listen on localhost:47831'))
      server.listen(47831, '127.0.0.1')
      app.once('before-quit', () => server.close())
    }).catch(() => console.error('Mobile voice chat unavailable'))
  }
  startActivityBridge()
  startBuiltinAgentsBridge()
  startBackgroundTasksBridge()
  watchAttention()
  onIndexChange((index) => {
    emitIndex({ type: 'status', projectId: index.projectId, index })
    if (index.state === 'indexing' || index.state === 'installing' || index.state === 'no-folder') return
    void maintainVaultForProjectId(index.projectId)
  })
  onChatLive((event) => emit(event))
  onSelfTurnReply((chat) => {
    if (!isBotRun(chat.id)) void noticeForReply(chat).catch(() => {})
  })
  onPermissionPrompt((request) => {
    emit({ type: 'permission', chatId: shownChat(request), request })
    void noticeFor(shownChat(request), `${askedBy(request)}Needs approval: ${request.title}`, true)
    emitPermissionActivity({
      chatId: request.chatId,
      sessionId: null,
      title: request.title,
      detail: request.detail,
      status: 'running',
      requestId: request.requestId
    })
  })
  onPermissionUpdated((request) => emit({ type: 'permission', chatId: shownChat(request), request }))
  onPermissionSettled((request) => {
    emit({ type: 'permission-clear', chatId: shownChat(request), requestId: request.requestId })
    emitPermissionActivity({
      chatId: request.chatId,
      sessionId: null,
      title: request.title,
      detail: request.detail,
      status: 'done',
      requestId: request.requestId
    })
  })
  onPermissionDenied((request) => {
    emitPermissionActivity({
      chatId: request.chatId,
      sessionId: null,
      title: request.title,
      detail: request.detail,
      status: 'done',
      requestId: request.requestId
    })
  })
  onUserQuestionPrompt((request) => {
    emit({ type: 'question', chatId: shownChat(request), request })
    void noticeFor(
      shownChat(request),
      askedBy(request) + (request.questions[0]?.question || request.title || 'Has a question for you'),
      true
    )
  })
  onUserQuestionSettled((request) => {
    emit({ type: 'question-clear', chatId: shownChat(request), requestId: request.requestId })
  })

  ipcMain.handle('design:request', (_event, request) => designRequest(request))
  ipcMain.handle('workspace:get', async () => {
    const current = await snapshot()
    return { ...current, indexes: await collectIndexes(current.projects) }
  })

  ipcMain.handle('project:create', async (_event, input: CreateProjectInput) => {
    const name = input.name?.trim() || (input.path ? basename(input.path) : 'Untitled project')
    const project = await createProject(name, input.path ?? null, input.color)
    const chat = await createChat(project.id)
    void syncGitWatchers()
    void syncKnowledgeWatchers()
    void maintainVault(project)
    scheduleProjectIntake(project, chat.id)
    return { project, chat }
  })

  ipcMain.handle('project:update', async (_event, input: UpdateProjectInput) => {
    const project = await updateProject(input)
    void syncGitWatchers()
    void syncKnowledgeWatchers()
    void maintainVault(project)
    return project
  })

  ipcMain.handle('project:delete', async (_event, projectId: string) => {
    // Removing a project only hides it. Its chats, intake and files on disk are kept.
    const chats = await listChats()
    for (const chat of chats.filter((item) => item.projectId === projectId)) {
      await stopAndWait(chat.id)
      // Asked again if the project comes back, rather than recorded as declined.
      cancelProjectIntake(chat.id)
      if (chat.worktreePath) await killProcessesUnder(chat.worktreePath)
    }
    await removeProject(projectId)
    void syncGitWatchers()
    void syncKnowledgeWatchers()
    return snapshot()
  })

  ipcMain.handle('project:index', async (_event, projectId: string) => {
    const projects = await listProjects()
    const project = projects.find((item) => item.id === projectId)
    if (!project) throw new Error('Project not found')
    if (!project.path) throw new Error('Attach a folder before indexing')
    queueIndex(project.id, project.path)
    return true
  })

  ipcMain.handle('project:orientation', async (_event, projectId: string) => {
    const projects = await listProjects()
    const project = projects.find((item) => item.id === projectId)
    if (!project) throw new Error('Project not found')
    return buildOrientation(project)
  })

  ipcMain.handle('project:icon', async (_event, projectId: string) => {
    const projects = await listProjects()
    const project = projects.find((item) => item.id === projectId)
    return project?.path ? projectIcon(project.path) : null
  })

  ipcMain.handle(
    'project:searchFiles',
    async (_event, input: { projectId: string; query: string; chatId?: string }) => {
      return searchProjectFiles(input.projectId, String(input.query ?? ''), input.chatId)
    }
  )

  const catalog = grammarService((url, options) => net.fetch(url, options))
  ipcMain.handle('grammars:list', () => catalog.list())
  ipcMain.handle('grammars:download', (_, version, id) => catalog.download(version, id))

  ipcMain.handle('files:image', (_, scope, path) => readProjectImage(scope, path))
  ipcMain.handle('files:status', (_, scope) => getExplorerStatus(scope.projectId, scope.chatId))
  ipcMain.handle('files:list', (_, scope, path) => listFolder(scope, path))
  ipcMain.handle('files:edit', (_, scope, path, edit) => editFile(scope, path, edit))

  ipcMain.handle('project:pickFolder', async () => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Choose project folder',
      properties: ['openDirectory' as const, 'createDirectory' as const]
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('bot:list', () => listBots())
  ipcMain.handle('bot:create', async (_event, name: unknown) =>
    createBot(typeof name === 'string' ? name : '', await getDefaultAgent())
  )
  ipcMain.handle('bot:update', async (_event, input: UpdateBotInput) => {
    const before = await getBot(input.id).catch(() => null)
    const bot = await updateBot(input)
    await applyBotToLiveSessions(bot.id)
    if (before && before.mcpServers.join('\n') !== bot.mcpServers.join('\n')) await reloadBotSessions(bot.id)
    // Every other bot's rules name the chief, so their live chats load their session again.
    if (bot.chief && before && before.name !== bot.name) {
      for (const item of await listBots()) if (item.id !== bot.id) await reloadBotSessions(item.id)
    }
    return bot
  })
  ipcMain.handle('bot:delete', async (_event, botId: string) => {
    // The bot's own Grok process, which loaded its skills, goes with it.
    abortAgent(agentKey('grok', botFolder(String(botId))))
    await removeBot(String(botId))
  })
  ipcMain.handle('bot:avatar', (_event, botId: string) => botAvatarUrl(String(botId)))
  ipcMain.handle('bot:clearAvatar', (_event, botId: string) => clearBotAvatar(String(botId)))
  ipcMain.handle('bot:defaultAvatars', () => listDefaultAvatars())
  ipcMain.handle('bot:setDefaultAvatar', (_event, botId: string, name: string) =>
    setDefaultBotAvatar(String(botId), String(name))
  )
  ipcMain.handle('bot:pickAvatar', async (_event, botId: string) => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Choose an avatar',
      properties: ['openFile' as const],
      filters: [{ name: 'Images', extensions: Object.keys(AVATAR_MIME).map((ext) => ext.slice(1)) }]
    }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return setBotAvatar(String(botId), result.filePaths[0])
  })
  ipcMain.handle('bot:skills', (_event, botId: string) => listBotSkills(String(botId)))
  ipcMain.handle('bot:saveSkill', (_event, input: SaveBotSkillInput) => saveBotSkill(input))
  ipcMain.handle('bot:removeSkill', (_event, botId: string, name: string) => removeBotSkill(String(botId), String(name)))
  // Grok names a bot's skills without the bot's name, so one can hide a global command of the same name.
  ipcMain.handle('bot:grokCommandNames', async () =>
    (await grokCommands(null).catch(() => [])).map((command) => command.name)
  )
  ipcMain.handle('bot:chat', (_event, botId: string) => botChat(String(botId)))
  ipcMain.handle('bot:newChat', (_event, botId: string) => newBotChat(String(botId)))
  ipcMain.handle('bot:markRead', (_event, botId: string) => markBotRead(String(botId)))
  ipcMain.handle('bot:schedule', (_event, input: { botId: string; prompt: string; cron?: string; at?: string }) =>
    scheduleBotTask(input ?? {})
  )
  ipcMain.handle('bot:memory', (_event, botId: string) => readBotMemory(String(botId)))
  ipcMain.handle('bot:saveMemory', (_event, botId: string, index: string) =>
    saveBotMemoryIndex(String(botId), String(index ?? ''))
  )
  ipcMain.handle('bot:heartbeat', (_event, botId: string) => readBotMemoryFile(String(botId), HEARTBEAT_FILE))
  ipcMain.handle('bot:saveHeartbeat', (_event, botId: string, text: string) =>
    saveBotHeartbeat(String(botId), String(text ?? ''))
  )
  ipcMain.handle('bot:setHeartbeat', (_event, botId: string, on: boolean) => setHeartbeat(String(botId), on === true))
  ipcMain.handle('bot:heartbeatCron', (_event, chatId: string, cron: string) =>
    setHeartbeatCron(String(chatId), String(cron ?? ''))
  )
  ipcMain.handle('bot:documents', (_event, botId: string) => listBotDocuments(String(botId)))
  ipcMain.handle('bot:pickDocuments', async (_event, botId: string) => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Add documents',
      properties: ['openFile' as const, 'multiSelections' as const],
      filters: [{ name: 'Books and documents', extensions: BOOK_EXTENSIONS.map((ext) => ext.slice(1)) }]
    }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    const { added, errors } = await addBotDocuments(String(botId), result.filePaths)
    // The bot writes the outlines in a run of its own. The documents stay added when it cannot be scheduled.
    if (added.length > 0) {
      const prompt = outlinePrompt(String(botId), added)
      await scheduleBotTask({ botId: String(botId), prompt, at: new Date().toISOString() }).catch(() => {})
      // Its live chats load their session again on their next turn, with the new list in their rules.
      await reloadBotSessions(String(botId))
    }
    if (errors.length > 0) throw new Error(errors.join('\n'))
    return listBotDocuments(String(botId))
  })
  ipcMain.handle('bot:removeDocument', async (_event, botId: string, id: string) => {
    const documents = await removeBotDocument(String(botId), String(id))
    await reloadBotSessions(String(botId))
    return documents
  })
  ipcMain.handle('memory:shared', () => readSharedMemory())
  ipcMain.handle('memory:saveShared', (_event, index: string) => saveSharedMemoryIndex(String(index ?? '')))
  ipcMain.handle('bot:openFolder', async (_event, botId: string) => {
    const bot = await getBot(String(botId))
    const error = await shell.openPath(bot.folder)
    if (error) throw new Error(error)
  })

  ipcMain.handle('project:ensureIntake', async (_event, input: { projectId: string; chatId: string }) => {
    void maybeStartProjectIntake(input.projectId, input.chatId)
    return true
  })

  ipcMain.handle('chat:create', async (_event, projectId: string) => {
    const chat = await createChat(projectId)
    void maybeStartProjectIntake(projectId, chat.id)
    return chat
  })

  ipcMain.handle('chat:stopSchedule', (_event, chatId: string) => stopSchedule(String(chatId)))
  ipcMain.handle('chat:cancelFollowUp', (_event, chatId: string) => cancelFollowUp(String(chatId)))
  ipcMain.handle('chat:unlinkPr', (_event, chatId: string) => unlinkPr(String(chatId)))
  ipcMain.handle('chat:search', (_event, query: string) => searchChats(String(query ?? '')))
  ipcMain.handle('mcp:get', () => getMcpServers())
  ipcMain.handle('mcp:set', async (_event, text: string) => {
    try {
      return { servers: await setMcpServers(String(text ?? '')) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('mcp:search', async (_event, input: { query?: string; cursor?: string }) => {
    try {
      return await searchMcpRegistry(String(input?.query ?? ''), input?.cursor ? String(input.cursor) : undefined)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('chat:exportMarkdown', async (_event, input: { title: string; markdown: string }) => {
    const window = BrowserWindow.getFocusedWindow()
    const name = String(input.title ?? '').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Chat'
    const options = {
      title: 'Export chat',
      defaultPath: join(app.getPath('downloads'), `${name}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, String(input.markdown ?? ''), 'utf8')
    return result.filePath
  })

  ipcMain.handle('chat:get', async (_event, chatId: string) => {
    return loadChat(chatId)
  })
  ipcMain.handle('chat:commands', async (_event, chatId: string) => {
    return chatCommands(String(chatId ?? '')).catch(() => [])
  })

  ipcMain.handle('chat:delete', async (_event, chatId: string) => {
    // A scheduled bot run stopped below must not post into the bot's chat, or bring that chat back.
    forgetBotRun(chatId)
    // Let a running turn save before its files go, so it cannot write the chat back.
    await stopAndWait(chatId)
    // Cancelled, not declined: a declined intake is recorded and never asked again.
    cancelProjectIntake(chatId)
    cancelChatQuestions(chatId)
    const chat = await getChat(chatId).catch(() => null)
    const projects = await listProjects()
    const project = chat ? projects.find((item) => item.id === chat.projectId) : null
    let cwd = chat && project ? chatWorkingDir(chat, project.path) : project?.path ?? null
    // After a handoff two chats work in one worktree. It goes with the last of them.
    const shared =
      Boolean(chat?.worktreePath) &&
      (await listChats()).some((item) => item.id !== chatId && item.worktreePath === chat?.worktreePath)
    if (chat?.worktreePath && project?.path && !shared) {
      const removed = await removeChatWorktree(project.path, chat.worktreePath)
      // Deleting the chat now would leave its worktree with nothing pointing at it.
      if (!removed) {
        throw new Error(
          `Could not remove the worktree at ${chat.worktreePath}, so the chat was kept. Commit or discard its uncommitted and untracked files, close anything using it, and try again.`
        )
      }
      // A worktree shares its refs with the project's repo, so its checkpoints are deleted from there.
      cwd = project.path
    }
    // Only once the chat is sure to go: a chat that stays keeps its checkpoints.
    await deleteAllCheckpoints(chatId, cwd)
    await deleteChat(chatId)
    forgetChat(chatId)
    return snapshot()
  })

  ipcMain.handle('chat:rename', async (_event, input: { id: string; title: string }) => {
    return renameChat(input.id, input.title)
  })

  ipcMain.handle('chat:conduct', async (_event, chatId: string) => {
    if ((await getMaxSubagents()) < 1) throw new Error(NO_WORKERS_TO_CONDUCT)
    const chat = await mutateChat(chatId, (latest) => {
      latest.conductor = true
    })
    await applyClaudeModelToLiveSessions()
    return chat
  })

  // A started chat goes on in a new session on the other agent, which is handed the conversation.
  ipcMain.handle('chat:setAgent', async (_event, input: { id: string; agent: ChatAgent }) => {
    return switchChatAgent(input.id, normalizeChatAgent(input.agent))
  })

  // The live session switches at once and keeps the conversation. '' follows Settings again.
  ipcMain.handle('chat:setModel', async (_event, input: { id: string; model?: string; effort?: string }) => {
    const chat = await mutateChat(input.id, (latest) => {
      if (input.model !== undefined) {
        if (input.model.trim()) latest.model = input.model.trim()
        else delete latest.model
      }
      if (input.effort !== undefined) {
        const effort = normalizeReasoningEffort(input.effort)
        if (effort) latest.effort = effort
        else delete latest.effort
      }
    })
    await applyChatToLiveSession(input.id).catch(() => undefined)
    return chat
  })

  ipcMain.handle(
    'chat:send',
    async (
      _event,
      input: {
        chatId: string
        content: string
        attachments?: Array<{ id: string; mimeType: string; data: string }>
        mentions?: FileMention[]
        conversation?: string
        /** The bots named with @ in the message. */
        bots?: BotMention[]
      }
    ) => {
    const conversation = typeof input.conversation === 'string' ? input.conversation : undefined
    const bots = (Array.isArray(input.bots) ? input.bots : []).filter(
      (bot, index, all) =>
        typeof bot?.id === 'string' &&
        typeof bot.name === 'string' &&
        all.findIndex((item) => item?.id === bot.id) === index
    )
    const asked = bots.map((bot) => ({ id: bot.id, name: bot.name }))
    // A message that starts with @bots goes to those bots, each in a run of its own, and the chat's
    // agent does not answer it. Bots named later in a message are part of what the agent is asked.
    const { addressed, rest } = splitBotMentions(input.content, asked)
    if (addressed.length > 0) {
      if (!rest && !input.attachments?.length && !input.mentions?.length) {
        throw new Error('Write what you want from the bot after its name.')
      }
      if (conversationEnded(conversation)) return getChat(input.chatId)
      const chat = await saveMessageToBots(
        input.chatId,
        input.content,
        input.attachments ?? [],
        input.mentions ?? [],
        asked
      )
      for (const bot of addressed) {
        void askBot({
          botId: bot.id,
          fromChatId: input.chatId,
          content: rest,
          attachments: input.attachments ?? [],
          mentions: input.mentions ?? [],
          question: rest
        })
      }
      return chat
    }
    // Nothing is awaited before a new turn is reserved, so a Stop sent right after this finds it.
    if (isStreaming(input.chatId)) {
      const projects = await listProjects()
      const current = await getChat(input.chatId)
      const project = projects.find((item) => item.id === current.projectId)
      const started = await startAside(
        input.chatId,
        project,
        input.content,
        input.attachments ?? [],
        input.mentions ?? [],
        conversation,
        asked
      )
      return started
    }
    // A clip from a conversation that ended while it was on its way does not start a turn.
    if (conversationEnded(conversation)) return getChat(input.chatId)
    const turn = sendTurn(input.chatId, input.content, input.attachments ?? [], input.mentions ?? [], asked)
    // Marked before the turn can ask anything: what it says stays in the app, not on Telegram.
    startedInApp(input.chatId, turn.then(({ told }) => told))
    const { chat, done } = await turn
    done.catch(() => {})
    return chat
  })

  ipcMain.handle(
    'chat:saveAttachment',
    async (_event, input: { chatId: string; name: string; mimeType: string; bytes: Uint8Array | ArrayBuffer }) => {
      if (typeof input?.chatId !== 'string' || typeof input.name !== 'string') throw new Error('Invalid attachment')
      const bytes = input.bytes instanceof ArrayBuffer ? new Uint8Array(input.bytes) : input.bytes
      if (!(bytes instanceof Uint8Array)) throw new Error('Invalid attachment')
      return saveAttachment({
        chatId: input.chatId,
        name: input.name,
        mimeType: typeof input.mimeType === 'string' ? input.mimeType : '',
        bytes
      })
    }
  )

  // The turn ends itself and sends done once its reply is saved. False when nothing was running.
  ipcMain.handle('chat:stop', async (_event, chatId: string) => {
    return stopStream(chatId)
  })

  ipcMain.handle('chat:endConversation', async (_event, conversation: unknown) => {
    if (typeof conversation === 'string') await endConversation(conversation)
  })

  ipcMain.handle('chat:liveState', async () => {
    const open = queuedOpen
    queuedOpen = null
    // After the reply, so the chats it restores are there to open into.
    if (open) setImmediate(() => emit(open))
    return liveState()
  })

  ipcMain.handle('chat:setMode', async (_event, input: { chatId: string; mode: PermissionMode }) => {
    return setChatMode(input.chatId, normalizePermissionMode(input.mode))
  })

  ipcMain.handle(
    'chat:resolvePermission',
    async (_event, input: { requestId: string; decision: 'allow' | 'deny' | 'wait' }) => {
      const decision = input.decision === 'deny' || input.decision === 'wait' ? input.decision : 'allow'
      return resolvePermission(input.requestId, decision)
    }
  )

  ipcMain.handle(
    'chat:resolveQuestion',
    async (
      _event,
      input:
        | { requestId: string; type: 'skip' }
        | { requestId: string; type: 'submit'; answers: UserQuestionAnswer[] }
    ) => {
      if (input.type === 'submit') {
        return resolveUserQuestion(input.requestId, { type: 'submit', answers: input.answers })
      }
      return resolveUserQuestion(input.requestId, { type: 'skip' })
    }
  )

  ipcMain.handle(
    'chat:resolvePlanApproval',
    async (
      _event,
      input: { chatId: string; decision?: 'allow' | 'deny' | PlanVerdict }
    ) => {
      const verdict: PlanVerdict =
        input.decision === 'deny' || input.decision === 'abandon'
          ? 'abandon'
          : input.decision === 'revise'
            ? 'revise'
            : 'approve'
      return settleChatPlan(input.chatId, verdict)
    }
  )

  ipcMain.handle('chat:rewind', async (_event, input: { chatId: string; checkpointId: string }) => {
    const chat = await getChat(input.chatId)
    const projects = await listProjects()
    const project = projects.find((item) => item.id === chat.projectId)
    return rewindChat(input.chatId, input.checkpointId, chatWorkingDir(chat, project?.path))
  })

  ipcMain.handle(
    'settings:set',
    async (
      _event,
      input: {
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
      }
    ) => {
      const settings = await updateSettings(input)
      if (input.effort !== undefined) await applyEffortToLiveSessions(settings.effort)
      if (input.claudeModel !== undefined || input.orchestratorModel !== undefined) {
        await applyClaudeModelToLiveSessions()
      }
      return settings
    }
  )
  // Settings answer before the CLI probes finish; what they find arrives here.
  onCliInfoChange(() => {
    void getPublicSettings()
      .then(broadcastSettings)
      .catch(() => undefined)
  })
  // Answered as `{ value }` or `{ error }`: the preload throws the error in its own words.
  const answer = async <T>(work: () => Promise<T>): Promise<{ value: T } | { error: string }> => {
    try {
      return { value: await work() }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
  // Every window's model pickers follow; `grok models` is probed again behind it.
  ipcMain.handle('provider:save', (_event, input: SaveProviderInput) =>
    answer(async () => broadcastSettings(await saveProvider(input)))
  )
  ipcMain.handle('provider:remove', (_event, id: string) =>
    answer(async () => broadcastSettings(await removeProvider(String(id))))
  )
  ipcMain.handle(
    'provider:listModels',
    (_event, input: { id?: string; baseUrl: string; backend: ProviderBackend; apiKey?: string }) =>
      answer(() => listProviderModels(input))
  )

  ipcMain.handle('claude:options', (_event, model: string) => getClaudeOptions(model ?? ''))
  ipcMain.handle('codex:options', () => getCodexOptions())
  ipcMain.handle('voice:connect', async ({ sender }, id: string, sdp: string, chatId: string) => {
    if (!chatId) throw new Error('Open a chat before starting voice.')
    const chat = await getChat(chatId)
    if (sender.isDestroyed()) throw new Error('Voice window closed')
    return connectVoice(sender, id, sdp, coordinatorFor(chat.id), voiceContext(chat))
  })
  ipcMain.on('voice:forward', ({ sender }, id: string, generation: number) => voiceCall(sender, id)?.forward(generation))
  ipcMain.on('voice:ack', ({ sender }, id: string, callId: string, accepted: boolean) =>
    voiceCall(sender, id)?.acknowledge(callId, accepted))
  ipcMain.on('voice:speak', ({ sender }, id: string, text: string) => voiceCall(sender, id)?.speak(text))
  ipcMain.on('voice:close', ({ sender }, id: string) => voiceCall(sender, id)?.close())
  ipcMain.handle('voice:modelStatus', () => readVoiceModelStatus())
  ipcMain.handle('voice:ensureModel', async () => ensureVoiceModel())
  ipcMain.handle('voice:ensureMic', async () => ensureMicAccess())
  ipcMain.handle('voice:micAccess', () => getMicAccess())
  ipcMain.handle('voice:openMicSettings', () => {
    openMicPrivacySettings()
  })
  // A hidden or covered window slows its timers and stops animation frames, which voice relies on.
  ipcMain.on('voice:active', (event, active: unknown) => {
    event.sender.setBackgroundThrottling(active !== true)
  })
  onVoiceModelStatus((payload) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('voice:modelStatus', payload)
    }
  })

  ipcMain.handle('update:state', () => getUpdateState())
  ipcMain.handle('update:check', async () => checkForUpdates())
  ipcMain.handle('update:install', () => {
    installUpdate()
  })
  onUpdateState((payload) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('update:state', payload)
    }
  })

  registerChannels({
    onStatus: (status) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('channels:event', status)
    },
    prepareTranscribe: (fetching) => ensureModelPack(VOICE_NOTE_PACK, fetching),
    transcribe: transcribeVoiceNote,
    speak: async (text) => speakVoiceMemo(text, (await getPublicSettings()).voice)
  })
  ipcMain.handle('channels:get', async () => getTelegramStatus())
  ipcMain.handle('channels:set-token', async (_event, token: unknown) =>
    setTelegramToken(typeof token === 'string' ? token : null)
  )
  ipcMain.handle('channels:start-pairing', async () => startPairing())
  ipcMain.handle('channels:unpair', async () => unpairTelegram())
  ipcMain.handle('channels:set-reachable', async (_event, input: { bots?: unknown; projects?: unknown }) =>
    setTelegramReachable(input ?? {})
  )

  registerNotetaker({
    onStatus: (status) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('notetaker:event', status)
    },
    ensureBot: ensureNotetaker,
    meetings: {
      bot: ensureNotetaker,
      join: joinMeeting,
      record: startRecording,
      transcribe: async (bytes) => {
        await ensureModelPack(VOICE_NOTE_PACK)
        return transcribeVoiceNote(bytes)
      },
      notes: runMeetingNotes,
      act: runLiveInstruction,
      projects: listProjects,
      tell: async (text) => {
        const bot = await ensureNotetaker()
        await tellFromBot(bot.id, await botChat(bot.id), text)
      }
    }
  })
  const calendarProvider = (value: unknown): CalendarProvider => {
    if (value === 'microsoft' || value === 'google') return value
    throw new Error('Unknown calendar')
  }
  ipcMain.handle('notetaker:get', async () => getNotetakerStatus())
  ipcMain.handle(
    'notetaker:saveAccount',
    async (_event, provider: unknown, input: { clientId?: unknown; tenantId?: unknown; clientSecret?: unknown }) =>
      saveNotetakerAccount(calendarProvider(provider), input ?? {})
  )
  ipcMain.handle('notetaker:connect', async (_event, provider: unknown) =>
    connectNotetakerAccount(calendarProvider(provider))
  )
  ipcMain.handle('notetaker:disconnect', async (_event, provider: unknown) =>
    disconnectNotetakerAccount(calendarProvider(provider))
  )
  ipcMain.handle('notetaker:setEnabled', async (_event, enabled: unknown) => setNotetakerEnabled(enabled === true))
  ipcMain.handle('notetaker:setActing', async (_event, on: unknown) => setNotetakerActing(on === true))
  ipcMain.handle('notetaker:setCallWords', async (_event, words: unknown) => setNotetakerCallWords(words))
  ipcMain.handle('notetaker:setDisplayName', async (_event, name: unknown) =>
    setNotetakerDisplayName(typeof name === 'string' ? name : '')
  )
  ipcMain.handle('notetaker:setSkip', async (_event, id: unknown, skip: unknown) =>
    setMeetingSkip(String(id), skip === true)
  )
  ipcMain.handle('notetaker:setProject', async (_event, id: unknown, projectId: unknown) =>
    setMeetingProject(String(id), typeof projectId === 'string' && projectId ? projectId : null)
  )
  ipcMain.handle('notetaker:joinNow', async (_event, link: unknown, projectId: unknown) =>
    joinMeetingNow({ link, projectId: typeof projectId === 'string' && projectId ? projectId : null })
  )
  ipcMain.handle('notetaker:setTranscriptsInGit', async (_event, on: unknown) => setNotetakerTranscriptsInGit(on === true))
  ipcMain.handle('notetaker:sync', async () => syncNotetakerCalendars())
  ipcMain.handle('notetaker:pickPicture', async () => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Choose a picture',
      properties: ['openFile' as const],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return getNotetakerStatus()
    return setNotetakerPicture(result.filePaths[0])
  })
  ipcMain.handle('notetaker:removePicture', async () => removeNotetakerPicture())

  // Only the names reach the window; values stay in the main process.
  ipcMain.handle('secrets:list', async () => listSecrets())
  ipcMain.handle('secrets:delete', async (_event, input: { scope: string; name: string }) => {
    await deleteSecret(input.scope, input.name)
    return listSecrets()
  })

  ipcMain.handle('theme:state', async () => {
    return getThemeState()
  })

  // Every window hears about a change, the one that made it too, ahead of its reply.
  function themeChanged<T>(state: T): T {
    if (state) {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('theme:changed', state)
    }
    return state
  }

  ipcMain.handle('theme:activate', async (_event, id: string) => {
    return themeChanged(await activateTheme(id))
  })

  ipcMain.handle('theme:save', async (_event, theme: unknown) => {
    return themeChanged(await saveUserTheme(theme))
  })

  ipcMain.handle('theme:delete', async (_event, id: string) => {
    return themeChanged(await deleteUserTheme(id))
  })

  ipcMain.handle('theme:import', async () => {
    return themeChanged(await importThemeFile())
  })

  ipcMain.handle('theme:export', async (_event, id: string) => {
    return exportThemeFile(id)
  })

  ipcMain.handle('activity:get', async () => {
    return getActivitySnapshot()
  })

  ipcMain.handle('builtinAgents:get', (_event, chatId: string) => getBuiltinAgents(String(chatId ?? '')))
  ipcMain.handle('backgroundTasks:get', (_event, chatId: string) => getBackgroundTasks(String(chatId ?? '')))

  ipcMain.handle('activity:clear', async () => {
    return clearActivity()
  })

  // The user's own browser actions act on the page the window shows.
  ipcMain.handle('browser:getState', () => getBrowserState(activeBrowserScope()))
  ipcMain.handle('browser:setScope', (_event, scope: unknown) =>
    setBrowserScope(typeof scope === 'string' && scope ? scope : null)
  )
  ipcMain.handle('browser:setVisible', (_event, next: boolean) => setBrowserVisible(Boolean(next)))
  ipcMain.handle('browser:setBounds', (_event, bounds: BrowserBounds) => setBrowserBounds(bounds))
  ipcMain.handle('browser:navigate', (_event, url: string) => navigateBrowser(activeBrowserScope(), String(url ?? '')))
  ipcMain.handle('browser:back', () => goBack(activeBrowserScope()))
  ipcMain.handle('browser:forward', () => goForward(activeBrowserScope()))
  ipcMain.handle('browser:reload', () => reloadBrowser(activeBrowserScope()))
  ipcMain.handle('browser:stop', () => stopBrowser(activeBrowserScope()))
  ipcMain.handle('browser:newTab', (_event, url: unknown) =>
    newBrowserTab(activeBrowserScope(), typeof url === 'string' && url ? url : undefined)
  )
  ipcMain.handle('browser:selectTab', (_event, tabId: string) => selectBrowserTab(activeBrowserScope(), String(tabId ?? '')))
  ipcMain.handle('browser:closeTab', (_event, tabId: string) => closeBrowserTab(activeBrowserScope(), String(tabId ?? '')))
  ipcMain.handle('browser:devTools', () => toggleBrowserDevTools())
  ipcMain.handle('browser:clearData', () => clearBrowserData())
  ipcMain.handle('browser:annotateStart', () => startBrowserAnnotate())
  ipcMain.handle('browser:annotateCancel', () => cancelBrowserAnnotate())
  ipcMain.handle('browser:openFile', (_event, input: { chatId?: string; src?: string }) =>
    openChatFile(String(input?.chatId ?? ''), String(input?.src ?? ''))
  )
  ipcMain.handle('files:resolvable', (_event, input: { chatId?: string; srcs?: unknown }) => {
    const srcs = Array.isArray(input?.srcs) ? input.srcs.slice(0, 200).map((src) => String(src ?? '')) : []
    return chatFilesResolvable(String(input?.chatId ?? ''), srcs)
  })
  ipcMain.handle('youtube:transcribe', (_event, input: { url?: string; lang?: string }) =>
    transcribeYoutube(String(input?.url ?? ''), input?.lang)
  )

  ipcMain.handle('git:snapshot', async (_event, input: { projectId: string; chatId?: string | null }) => {
    return getGitSnapshot(String(input?.projectId ?? ''), input?.chatId)
  })
  ipcMain.handle('git:summaries', async () => {
    return getGitSummaries()
  })
  ipcMain.handle(
    'git:diff',
    async (_event, input: { projectId: string; path: string; staged: boolean; chatId?: string | null }) => {
      return getGitDiff(
        String(input.projectId ?? ''),
        String(input.path ?? ''),
        Boolean(input.staged),
        input.chatId
      )
    }
  )
  ipcMain.handle(
    'git:stage',
    async (_event, input: { projectId: string; path: string; chatId?: string | null }) => {
      return stageGitPath(String(input.projectId ?? ''), String(input.path ?? ''), input.chatId)
    }
  )
  ipcMain.handle(
    'git:unstage',
    async (_event, input: { projectId: string; path: string; chatId?: string | null }) => {
      return unstageGitPath(String(input.projectId ?? ''), String(input.path ?? ''), input.chatId)
    }
  )
  ipcMain.handle(
    'git:discard',
    async (_event, input: { projectId: string; path: string; chatId?: string | null }) => {
      return discardGitPath(String(input.projectId ?? ''), String(input.path ?? ''), input.chatId)
    }
  )
  ipcMain.handle(
    'git:commit',
    async (_event, input: { projectId: string; message: string; chatId?: string | null }) => {
      return commitGit(String(input.projectId ?? ''), String(input.message ?? ''), input.chatId)
    }
  )
  ipcMain.handle(
    'git:checkout',
    async (_event, input: { projectId: string; ref: string; chatId?: string | null }) => {
      return checkoutGit(String(input.projectId ?? ''), String(input.ref ?? ''), input.chatId)
    }
  )
  ipcMain.handle(
    'git:createBranch',
    async (_event, input: { projectId: string; name: string; chatId?: string | null }) => {
      return createGitBranch(String(input.projectId ?? ''), String(input.name ?? ''), input.chatId)
    }
  )
  ipcMain.handle('git:mergeChat', async (_event, input: { projectId: string; chatId: string }) => {
    return mergeChatBranch(String(input.projectId ?? ''), String(input.chatId ?? ''))
  })
  ipcMain.handle(
    'git:setActive',
    async (_event, input: { projectId: string | null; chatId?: string | null }) => {
      await setGitActiveProject(input?.projectId ? String(input.projectId) : null, input?.chatId)
      return true
    }
  )

  void syncGitWatchers()
  void syncKnowledgeWatchers()

  ipcMain.handle('knowledge:snapshot', async (_event, projectId: string) => {
    return getKnowledgeSnapshot(String(projectId ?? ''))
  })
  ipcMain.handle('knowledge:rebuild', async (_event, projectId: string) => {
    return rebuildKnowledge(String(projectId ?? ''))
  })
  ipcMain.handle('knowledge:note', async (_event, input: { projectId: string; path: string }) => {
    return getKnowledgeNote(String(input?.projectId ?? ''), String(input?.path ?? ''))
  })
  ipcMain.handle('knowledge:openVault', async (_event, projectId: string) => {
    return openKnowledgeVault(String(projectId ?? ''))
  })
  ipcMain.handle('knowledge:revealVault', async (_event, projectId: string) => {
    return revealKnowledgeVault(String(projectId ?? ''))
  })
  ipcMain.handle('knowledge:setActive', async (_event, projectId: string | null) => {
    await setKnowledgeActiveProject(projectId ? String(projectId) : null)
    return true
  })

  ipcMain.handle('usage:get', async () => fetchUsage())
  ipcMain.handle('workbenchAgent:status', () => getWorkbenchAgentStatus())
  onWorkbenchAgentStatus((status) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('workbenchAgent:status', status)
  })
  ipcMain.handle('usage:claude', async () => fetchClaudeUsage())
  ipcMain.handle('usage:codex', async () => fetchCodexUsage())

  ipcMain.handle('app:quit', () => {
    app.quit()
    return true
  })

  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
    const clean = sanitizeWebUrl(String(url ?? ''))
    if (!clean) return false
    await shell.openExternal(clean)
    return true
  })

  ipcMain.handle('media:open', async (_event, input: { chatId?: string; src?: string }) => {
    return openChatMedia(String(input?.chatId ?? ''), String(input?.src ?? ''))
  })
}
