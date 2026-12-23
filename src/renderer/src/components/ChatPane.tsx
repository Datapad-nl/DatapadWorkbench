import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  Attachment,
  Bot,
  BotMention,
  Chat,
  ChatContext,
  ChatPlan,
  ChatPullRequest,
  ChatSummary,
  Checkpoint,
  EditClash,
  FileHit,
  FileMention,
  Message,
  PermissionMode,
  PermissionRequest,
  PlanEntry,
  PlanVerdict,
  Project,
  ProjectIndex,
  UserQuestionRequest,
  AgentCommand,
  ClaudeOptions,
  Provider,
  PublicSettings,
  ReasoningEffort
} from '../../../shared/types'
import {
  commandAt,
  completeSlash,
  filterSlashCommands,
  matchedSlashAlias,
  parseSlashLine,
  slashCommandsFor,
  type SlashDef
} from '../../../shared/slash'
import { DEFAULT_MAX_SUBAGENTS, NO_WORKERS_TO_CONDUCT, conductorPrompt, conductorWorkerModel, weakOrchestrator } from '../../../shared/conductor'
import { contextLabel, handoffAdvised, handoffPrompt } from '../../../shared/handoff'
import { resolveProjectColor } from '../../../shared/projectColor'
import { botMentionParts, mentionedBots, splitBotMentions } from '../../../shared/botMentions'
import { plainReply } from '../../../shared/steps'
import {
  CLAUDE_MODELS,
  DEFAULT_MODEL,
  REASONING_EFFORTS,
  chatAgentLabel,
  chatProviderChoices,
  chatProviderOf,
  formatGrokCli,
  grokModelChoices,
  grokModelEfforts,
  nextPermissionMode,
  providerModelKey,
  normalizeChatAgent,
  normalizePermissionMode,
  normalizeReasoningEffort,
  reasoningEffortLabel,
  type ChatAgent
} from '../../../shared/types'
import { BotAvatar, useBots } from '../bots'
import { useChatProgress } from '../progress'
import { CodexVoicePanel } from '../voice/CodexVoicePanel'
import { VoiceBlob } from '../voice/VoiceBlob'
import { useVoice } from '../voice/VoiceProvider'
import { useStreamStatuses, useStreams, useWorkspace, type RightPaneId } from '../workspace'
import { AgentReply } from './AgentReply'
import { ComposerFooter } from './ComposerFooter'
import { AgentGlyph, Icon, IconButton, type IconName } from './icons'
import { ZoomImage } from './ImageLightbox'
import { Markdown } from './Markdown'
import { recheckChatFiles } from '../fileLinks'
import { ProjectOrientation } from './OrientationCard'
import { SubagentsPanel } from './SubagentsPanel'
import wordmark from '../assets/wordmark.png'

const MAX_IMAGES = 6
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_FILE_BYTES = 25 * 1024 * 1024

/** The model a chat without one of its own runs on. Grok's default is the CLI's, unnamed here. */
function chatDefaultModel(chat: Chat, settings: PublicSettings | null): string {
  if (normalizeChatAgent(chat.agent) !== 'claude' || !settings) return ''
  return (chat.conductor && settings.orchestratorModel) || settings.claudeModel
}

function planStillOpen(plan: ChatPlan | null | undefined): boolean {
  return Boolean(plan?.awaitingApproval)
}

const DOCS_URL = 'https://docs.x.ai/build/overview'
const USAGE_URL = 'https://grok.com/?_s=usage'

type SlashRun = {
  def: SlashDef
  args: string
  draft: { attachments: Attachment[]; mentions: FileMention[] }
  chatId: string
  projectId: string
  agent: ChatAgent
  /** The model every subagent runs on: Settings', else a provider chat's own. Empty lets the conductor pick. */
  workerModel: string
  maxWorkers: number
  title: string
  sessionHint: string | null
  messages: Message[]
  /** The chat this one handed its work to, if it did. */
  handoffTo: string | null
  /** Set in a bot's chat, which has no project: /new gives the bot a fresh chat. */
  botId: string | null
  createChat: (projectId: string) => Promise<void>
  newBotChat: (botId: string) => Promise<void>
  deleteChat: (chatId: string) => Promise<void>
  renameChat: (chatId: string, title: string) => Promise<void>
  sendMessage: (
    chatId: string,
    content: string,
    attachments?: Attachment[],
    mentions?: FileMention[],
    conversation?: string,
    bots?: BotMention[]
  ) => Promise<boolean>
  setChatMode: (chatId: string, mode: PermissionMode) => Promise<void>
  setChatModel: (chatId: string, input: { model?: string; effort?: string }) => Promise<void>
  /** The model and effort this chat runs on now, for the conductor check. */
  runsOn: { model: string; effort: string | null }
  setShowSettings: (open: boolean | 'mcp') => void
  setShowUsage: (open: boolean) => void
  openRewind: () => void
}

function errorText(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function conversationMarkdown(messages: Message[]): string {
  return messages
    .map((message) => {
      const who = message.role === 'user' ? 'You' : (message.fromBot?.name ?? 'Agent')
      const extras = (message.mentions ?? []).map((item) => `@${item.path}`).join(' ')
      return `## ${who}\n\n${plainReply(message.content)}${extras ? `\n\n${extras}` : ''}`
    })
    .join('\n\n')
}

async function sendSlash(input: SlashRun, content: string): Promise<void> {
  const ok = await input.sendMessage(input.chatId, content, input.draft.attachments, input.draft.mentions)
  if (!ok) throw new Error(`Could not send /${input.def.id}`)
}

async function runSlash(input: SlashRun): Promise<string | null> {
  const { def, args } = input
  if (def.kind === 'unavailable') {
    return `/${def.id} is a ${chatAgentLabel(input.agent)} terminal command. Not available in Datapad Workbench.`
  }
  if (def.kind === 'agent') {
    await sendSlash(input, args ? `/${def.id} ${args}` : `/${def.id}`)
    return null
  }
  if (def.kind === 'prompt') {
    const body = args ? `${def.prompt ?? ''} ${args}`.trim() : (def.prompt ?? '').trim()
    if (!body) return `Usage: /${def.id} <args>`
    await sendSlash(input, body)
    return null
  }
  switch (def.id) {
    case 'new':
      if (input.botId) await input.newBotChat(input.botId)
      else await input.createChat(input.projectId)
      return null
    case 'rewind':
      input.openRewind()
      return null
    case 'plan':
      await input.setChatMode(input.chatId, 'plan')
      if (args) await sendSlash(input, args)
      return args ? null : 'Plan mode on'
    case 'ask':
      await input.setChatMode(input.chatId, 'ask')
      return 'Ask mode on'
    case 'always-approve':
      await input.setChatMode(input.chatId, 'accept')
      return 'Auto-approve on'
    case 'copy': {
      const replies = input.messages.filter((message) => message.role === 'assistant')
      const offset = args && /^\d+$/.test(args) ? Number(args) : 1
      const reply = replies.at(-offset)
      if (!reply?.content) return 'No reply to copy'
      return (await copyText(plainReply(reply.content))) ? 'Copied last reply' : 'Could not copy'
    }
    case 'export': {
      const text = conversationMarkdown(input.messages)
      if (!text.trim()) return 'Nothing to export'
      const saved = await window.workbench.exportChatMarkdown(input.title, text).catch(() => undefined)
      if (saved === undefined) return 'Could not save the export'
      return saved ? `Saved ${saved}` : 'Export cancelled'
    }
    case 'rename':
      if (!args) return 'Usage: /rename <title>'
      await input.renameChat(input.chatId, args)
      return `Renamed to ${args}`
    case 'delete':
      if (!confirm(`Delete “${input.title}”?`)) return null
      await input.deleteChat(input.chatId)
      return null
    case 'handoff':
      if (input.handoffTo) return 'This chat already handed off its work'
      await sendSlash(input, handoffPrompt(args))
      return null
    case 'conduct':
      if (!args) return 'Usage: /conduct <the job>'
      if (input.maxWorkers < 1) return NO_WORKERS_TO_CONDUCT
      await window.workbench.conductChat(input.chatId)
      await sendSlash(input, conductorPrompt(args, input.workerModel, input.maxWorkers))
      {
        // Warn, not refuse: the user may know better. A weak conductor writes thin briefs and misses failures.
        const weak = weakOrchestrator(input.runsOn.model, input.runsOn.effort)
        return weak ? `${weak} This chat will not work well as a conductor.` : null
      }
    case 'model':
      if (!args) return 'Pick the model in the menu next to Ask · Auto · Plan, or /model <id>'
      // This chat only. Settings holds the model of new chats.
      await input.setChatModel(input.chatId, { model: args })
      return `Model of this chat set to ${args}`
    case 'effort': {
      if (!args) {
        input.setShowSettings(true)
        return 'Opened settings — set effort next to the model, or /effort low|medium|high|xhigh|max'
      }
      if (args.toLowerCase() === 'default') {
        await input.setChatModel(input.chatId, { effort: '' })
        return 'This chat follows the effort in Settings again'
      }
      const effort = normalizeReasoningEffort(args)
      if (!effort) return 'Usage: /effort low | medium | high | xhigh | max | default'
      await input.setChatModel(input.chatId, { effort })
      return `Effort of this chat set to ${reasoningEffortLabel(effort)}`
    }
    case 'settings':
    case 'theme':
      input.setShowSettings(true)
      return null
    case 'mcps':
      input.setShowSettings('mcp')
      return null
    case 'docs':
      await window.workbench.openExternal(args.toLowerCase() === 'web' || !args ? DOCS_URL : DOCS_URL)
      return 'Opened docs'
    case 'usage':
      if (args.toLowerCase() === 'manage' && input.agent === 'grok') {
        await window.workbench.openExternal(USAGE_URL)
        return 'Opened billing'
      }
      input.setShowUsage(true)
      return null
    case 'login':
      input.setShowSettings(true)
      return 'Run `grok login` in a terminal, then come back'
    case 'logout':
      return 'Run `grok logout` in a terminal'
    case 'quit':
      await window.workbench.quitApp()
      return null
    case 'view-plan':
      return 'The plan card is in the thread when the agent writes one'
    case 'session-info':
      return [input.title, input.sessionHint].filter(Boolean).join(' · ') || 'Session'
    default:
      return `/${def.id} is not implemented`
  }
}

export function ChatPane({
  editor,
  header,
  newMessageId
}: {
  /** Takes the place of the title bar and the tabs, as in a bot's Chat tab. */
  editor?: ReactNode
  header?: ReactNode
  /** The first new message, with a New line above it. */
  newMessageId?: string | null
}): React.JSX.Element {
  const {
    projects,
    chats,
    indexes,
    openChatIds,
    activeChatId,
    activeProjectId,
    chatsById,
    openChat,
    closeTab,
    createChat,
    newBotChat,
    deleteChat,
    renameChat,
    setChatAgent,
    setChatModel,
    sendMessage,
    stopChat,
    setChatMode,
    approvePlan,
    resolvePermission,
    resolveQuestion,
    rewindChat,
    permissions,
    questions,
    settings,
    setShowSettings,
    setShowUsage,
    setShowNewProject,
    showSidebar,
    setShowSidebar,
    gitSummaries,
    contexts,
    openBot
  } = useWorkspace()
  const { stopAll } = useVoice()
  const streams = useStreamStatuses()
  const [rewind, setRewind] = useState<{ chatId: string; selected: string | null } | null>(null)
  const [rewindBusy, setRewindBusy] = useState(false)
  const [rewindError, setRewindError] = useState<string | null>(null)
  const drafts = useRef(new Map<string, ComposerDraft>())
  const restorers = useRef(new Map<string, (sent: ComposerDraft) => void>())

  if (rewind && rewind.chatId !== activeChatId && !rewindBusy && !rewindError) setRewind(null)
  const rewindTarget = rewind ? chatsById[rewind.chatId] : undefined

  function openRewind(chatId: string, checkpointId: string | null): void {
    if (rewindBusy) return
    setRewind({ chatId, selected: checkpointId })
    setRewindError(null)
  }

  const activeChat = activeChatId ? chatsById[activeChatId] : null
  const activeProject = projects.find(
    (project) => project.id === (activeChat?.projectId ?? activeProjectId)
  )
  const { bots } = useBots()
  const activeBot = activeChat?.botId ? bots.find((bot) => bot.id === activeChat.botId) : undefined
  // A new tab next to a bot's chat opens in the project the sidebar is on.
  const newTabProject = activeProject ?? projects.find((project) => project.id === activeProjectId)
  const stream = activeChatId ? streams[activeChatId] : undefined
  const streamingNow = stream?.status === 'streaming'
  const progress = useChatProgress(activeChat?.id ?? null, Boolean(streamingNow))
  // A chat on a provider's model is named after the provider. A bot's chat runs on the bot's model, else
  // its own, else Settings'.
  const activeAgent = normalizeChatAgent(activeChat?.agent)
  const activeModel = (activeBot?.agent === activeAgent && activeBot.model) || activeChat?.model || settings?.model || ''
  const runsOn = chatProviderOf(activeAgent, activeModel, settings?.providers ?? [])

  return (
    <section
      className={`night-pane corner-marks-over relative ${
        header ? '[--marks-top:var(--spacing-titlebar)]' : '[--marks-top:calc(var(--spacing-titlebar)+2.5rem)]'
      } flex min-w-[320px] flex-1 flex-col bg-surface`}
    >
      {header ?? (
        <>
          <header className="drag flex h-titlebar shrink-0 items-center gap-2 border-b border-line bg-canvas px-3">
            {!showSidebar && (
              <div className="flex shrink-0 items-center pl-traffic">
                <IconButton icon="sidebar" label="Show sidebar" onClick={() => setShowSidebar(true)} />
              </div>
            )}
            {activeBot ? <BotAvatar bot={activeBot} size={16} /> : <Icon name="folder" className="text-faint" />}
            <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
              {activeBot ? (
                // A bot's run goes back to the bot's window from here.
                <button
                  type="button"
                  data-testid="chat-open-bot"
                  className="no-drag max-w-[200px] truncate text-muted hover:text-ink"
                  title={`Open ${activeBot.name}`}
                  onClick={() => openBot(activeBot.id)}
                >
                  {activeBot.name}
                </button>
              ) : (
                <span className="max-w-[200px] truncate text-muted" title={activeProject?.path ?? undefined}>
                  {activeProject?.name ?? 'No project'}
                </span>
              )}
              {activeChat && (
                <>
                  <span className="text-faint">/</span>
                  <span className="truncate font-semibold text-ink" title={activeChat.title}>
                    {activeChat.title}
                  </span>
                </>
              )}
            </div>
            {activeProject && (
              <BranchChip
                branch={
                  gitSummaries[activeProject.id]?.available
                    ? (activeChat?.worktreeBranch ?? gitSummaries[activeProject.id]?.branch ?? null)
                    : null
                }
              />
            )}
            {activeChat?.pr && <PrChip chatId={activeChat.id} pr={activeChat.pr} />}
            {activeChat && contexts[activeChat.id] && <ContextChip context={contexts[activeChat.id]} />}
            <div className="min-w-2 flex-1" />
            <PaneToggles />
          </header>
          <TabBar
            openChatIds={openChatIds}
            activeChatId={activeChatId}
            chats={chats}
            projects={projects}
            streams={streams}
            onOpen={(id) => void openChat(id)}
            onClose={closeTab}
            onNew={() => {
              if (newTabProject) void createChat(newTabProject.id)
              else setShowNewProject(true)
            }}
          />
        </>
      )}
      {editor}
      <div className={editor ? 'hidden' : 'contents'}>
      {!activeChat && header ? (
        // The bot's chat is still loading.
        <div className="flex-1" />
      ) : !activeChat ? (
        <EmptyState
          projectId={activeProject?.id ?? null}
          projectName={activeProject?.name ?? null}
          agent={normalizeChatAgent(settings?.defaultAgent)}
          index={activeProject ? indexes[activeProject.id] : undefined}
          onNewChat={() => {
            if (activeProject) void createChat(activeProject.id)
          }}
          onNewProject={() => setShowNewProject(true)}
        />
      ) : (
        <>
          <ScheduleBar chat={activeChat} />
          <FollowUpBar chat={activeChat} />
          <MessageList
            chat={activeChat}
            chatId={activeChat.id}
            agent={normalizeChatAgent(activeChat.agent)}
            agentName={runsOn.name}
            projectId={activeChat.projectId}
            projectName={activeProject?.name ?? 'this project'}
            botName={activeBot?.name}
            index={indexes[activeChat.projectId]}
            streaming={Boolean(streamingNow)}
            progress={progress.label}
            error={stream?.error ?? null}
            plan={planStillOpen(activeChat.plan) ? (activeChat.plan ?? null) : null}
            checkpoints={activeChat.checkpoints ?? []}
            canApprove={Boolean(activeChat.plan?.awaitingApproval)}
            onApprove={(verdict) => approvePlan(activeChat.id, verdict)}
            onRewind={(checkpointId) => openRewind(activeChat.id, checkpointId)}
            onSuggest={(text) => void sendMessage(activeChat.id, text)}
            newMessageId={newMessageId ?? null}
          />
          <SubagentsPanel chatId={activeChat.id} />
          <HandoffBar
            chat={activeChat}
            context={contexts[activeChat.id]}
            busy={Boolean(streamingNow)}
            onOpen={(chatId) => void openChat(chatId)}
            onHandoff={() => void sendMessage(activeChat.id, handoffPrompt(''))}
          />
          <Composer
            tokensPerSecond={activeAgent === 'workbench' ? contexts[activeChat.id]?.tokensPerSecond : undefined}
            key={activeChat.id}
            streaming={Boolean(streamingNow)}
            progress={streamingNow ? progress.label : ''}
            mode={normalizePermissionMode(activeChat.mode)}
            permission={permissions[activeChat.id] ?? null}
            question={questions[activeChat.id] ?? null}
            history={activeChat.messages
              .filter((message) => message.role === 'user' && message.content.trim())
              .map((message) => message.content)}
            projectId={activeChat.projectId}
            chatId={activeChat.id}
            hasFolder={Boolean(activeProject?.path)}
            bots={activeChat.botId && (activeChat.projectId || activeChat.replyTo) ? [] : bots.filter((bot) => bot.id !== activeChat.botId)}
            drafts={drafts}
            restorers={restorers}
            onSend={(text, attachments, mentions, asked) =>
              sendMessage(activeChat.id, text, attachments, mentions, undefined, asked)
            }
            onSlash={(def, args, draft) =>
              runSlash({
                def,
                args,
                draft,
                chatId: activeChat.id,
                projectId: activeChat.projectId,
                agent: normalizeChatAgent(activeChat.agent),
                workerModel: conductorWorkerModel(
                  settings?.subagentModel ?? '',
                  activeAgent,
                  activeModel.startsWith('wb-') ? activeModel : ''
                ),
                maxWorkers: settings?.maxSubagents ?? DEFAULT_MAX_SUBAGENTS,
                title: activeChat.title,
                sessionHint: settings
                  ? (normalizeChatAgent(activeChat.agent) === 'claude'
                      ? [
                          'Claude Code',
                          settings.effort ? reasoningEffortLabel(settings.effort) : null,
                          settings.claude.subscription
                        ]
                      : normalizeChatAgent(activeChat.agent) === 'codex'
                        ? [
                            'Codex',
                            settings.effort ? reasoningEffortLabel(settings.effort) : null,
                            settings.codex.subscription
                          ]
                        : [
                            settings.model,
                            settings.effort ? reasoningEffortLabel(settings.effort) : null,
                            settings.grokBuildSignedIn ? 'Grok Build' : settings.keySource,
                            settings.cliChecking ? null : formatGrokCli(settings.grokCli)
                          ]
                    )
                      .filter(Boolean)
                      .join(' · ')
                  : null,
                messages: activeChat.messages,
                handoffTo: activeChat.handoffTo ?? null,
                botId: activeChat.botId ?? null,
                createChat,
                newBotChat,
                deleteChat,
                renameChat,
                sendMessage,
                setChatMode,
                setChatModel,
                // As a conductor: /conduct makes it one before its first turn.
                runsOn: {
                  model: activeChat.model || chatDefaultModel({ ...activeChat, conductor: true }, settings),
                  effort: activeChat.effort || settings?.effort || null
                },
                setShowSettings,
                setShowUsage,
                openRewind: () => openRewind(activeChat.id, activeChat.checkpoints?.at(-1)?.id ?? null)
              })
            }
            onStop={() => {
              stopAll()
              void stopChat(activeChat.id)
            }}
            onMode={(mode) => void setChatMode(activeChat.id, mode)}
            agent={normalizeChatAgent(activeChat.agent)}
            agentName={runsOn.name}
            agentPicker={
              <ModelPicker
                agent={normalizeChatAgent(activeChat.agent)}
                onAgent={(agent, model) =>
                  void setChatAgent(activeChat.id, agent, model).catch((error: unknown) =>
                    alert(errorText(error, 'Could not switch agents'))
                  )
                }
                claudeReady={Boolean(settings?.claude.signedIn)}
                codexReady={Boolean(settings?.codex.signedIn)}
                started={Boolean(activeChat.grokSessionId) || activeChat.messages.length > 0}
                busy={Boolean(streamingNow)}
                model={activeChat.model ?? ''}
                effort={activeChat.effort ?? ''}
                defaultModel={chatDefaultModel(activeChat, settings)}
                defaultEffort={settings?.effort ?? null}
                grokModels={settings?.grokCli.models ?? []}
                providers={settings?.providers ?? []}
                grokDefaultModel={settings?.model ?? ''}
                conductor={Boolean(activeChat.conductor)}
                locked={activeChat.botId ? "Set on the bot's Settings tab" : null}
                onModel={(model) => void setChatModel(activeChat.id, { model })}
                onEffort={(effort) => void setChatModel(activeChat.id, { effort })}
              />
            }
            onPermission={resolvePermission}
            onQuestion={resolveQuestion}
            onRewindMenu={() => openRewind(activeChat.id, activeChat.checkpoints?.at(-1)?.id ?? null)}
          />
        </>
      )}
      {rewind && rewindTarget && (
        <RewindModal
          checkpoints={[...(rewindTarget.checkpoints ?? [])].reverse()}
          selectedId={rewind.selected}
          busy={rewindBusy}
          error={rewindError}
          onSelect={(selected) => {
            setRewind({ ...rewind, selected })
            setRewindError(null)
          }}
          onClose={() => {
            if (rewindBusy) return
            setRewind(null)
            setRewindError(null)
          }}
          onRewind={() => {
            if (!rewind.selected || rewindBusy) return
            setRewindBusy(true)
            setRewindError(null)
            void rewindChat(rewind.chatId, rewind.selected)
              .then(() => setRewind(null))
              .catch((error: unknown) => setRewindError(errorText(error, 'Could not rewind')))
              .finally(() => setRewindBusy(false))
          }}
        />
      )}
      </div>
    </section>
  )
}

function BranchChip({ branch }: { branch: string | null }): React.JSX.Element {
  return (
    <span
      title={branch ?? 'Not a git repository'}
      className="flex h-[22px] max-w-[220px] shrink-0 items-center gap-1 rounded-md border border-line-strong px-1.5 font-mono text-[11px] text-muted"
    >
      <Icon name="branch" size={12} className="text-faint" />
      <span className="truncate">{branch ?? 'no git'}</span>
    </span>
  )
}

/** How full the chat's context window is. Amber once a handoff would be cheaper. */
function ContextChip({ context }: { context: ChatContext }): React.JSX.Element {
  const tokens = `${Math.round(context.used / 1000)}k tokens`
  const title = [
    context.size
      ? `Context: ${tokens} of ${Math.round(context.size / 1000)}k`
      : `Context: ${tokens}`,
    context.estimate ? 'Estimated from the last turn: Grok Build reports a turn, not a single call' : '',
    'Every model call sends this again. /handoff continues in a new chat with a fresh context.'
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <span
      data-testid="chat-context"
      title={title}
      className={`flex h-[22px] shrink-0 items-center gap-1 rounded-md border px-1.5 font-mono text-[11px] ${
        handoffAdvised(context) ? 'border-accent-line text-accent' : 'border-line-strong text-muted'
      }`}
    >
      <span className="font-sans text-faint">ctx</span>
      {contextLabel(context)}
    </span>
  )
}

function scheduleTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  })
}

/** Above the messages of a scheduled chat: when it runs, what it sends, and a way to stop it. */
/** The follow-up a bot set in this chat: when it comes back, and what for. */
function FollowUpBar({ chat }: { chat: Chat }): React.JSX.Element | null {
  const wake = chat.wake
  if (!wake) return null
  return (
    <div className="mx-auto mt-2 w-[min(var(--chat-width,720px),100%-40px)] shrink-0" data-testid="follow-up-bar">
      <div className="flex items-center gap-2 rounded-[8px] border border-line-strong bg-raised px-3 py-2 text-[12.5px]">
        <Icon name="clock" size={13} className="shrink-0 text-muted" />
        <span className="min-w-0 truncate text-muted" title={wake.note}>
          {'Follows up '}
          <span className="text-ink">{scheduleTime(wake.at)}</span>
          {` · ${wake.note}`}
        </span>
        <div className="flex-1" />
        <button
          type="button"
          data-testid="follow-up-cancel"
          className="shrink-0 font-medium text-muted hover:text-danger"
          onClick={() => {
            window.workbench
              .cancelFollowUp(chat.id)
              .catch((caught: unknown) => window.alert(errorText(caught, 'Could not cancel the follow-up')))
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

function ScheduleBar({ chat }: { chat: Chat }): React.JSX.Element | null {
  const schedule = chat.schedule
  if (!schedule) return null
  return (
    <div className="mx-auto mt-2 w-[min(var(--chat-width,720px),100%-40px)] shrink-0" data-testid="schedule-bar">
      <details className="group rounded-[8px] border border-line-strong bg-raised px-3 py-2 text-[12.5px]">
        <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
          <Icon name="clock" size={13} className="shrink-0 text-muted" />
          <span className="min-w-0 truncate text-muted">
            {schedule.cron ? (
              <>
                Repeats <span className="font-mono text-ink">{schedule.cron}</span>
              </>
            ) : (
              'Runs once'
            )}
            {schedule.nextRunAt && (
              <>
                {' · next '}
                <span className="text-ink">{scheduleTime(schedule.nextRunAt)}</span>
              </>
            )}
            {schedule.lastRunAt && ` · last ${scheduleTime(schedule.lastRunAt)}`}
          </span>
          <div className="flex-1" />
          <span className="shrink-0 text-faint group-open:hidden">Show prompt</span>
          <span className="hidden shrink-0 text-faint group-open:inline">Hide prompt</span>
          <button
            type="button"
            data-testid="schedule-stop"
            className="shrink-0 font-medium text-muted hover:text-danger"
            onClick={(event) => {
              event.preventDefault()
              if (!confirm('Stop this schedule? The chat stays.')) return
              window.workbench
                .stopSchedule(chat.id)
                .catch((caught: unknown) => window.alert(errorText(caught, 'Could not stop the schedule')))
            }}
          >
            Stop
          </button>
        </summary>
        <div className="mt-2 max-h-48 overflow-y-auto border-t border-line pt-2 whitespace-pre-wrap wrap-anywhere text-ink-2">
          {schedule.prompt}
        </div>
      </details>
    </div>
  )
}

/**
 * Above the composer: where a handed-off chat went on, where a new one came from, and the offer
 * to hand off once the context is large. Only between turns, so a turn is never cut short.
 */
function HandoffBar(props: {
  chat: Chat
  context: ChatContext | undefined
  busy: boolean
  onOpen: (chatId: string) => void
  onHandoff: () => void
}): React.JSX.Element | null {
  const { chatsById } = useWorkspace()
  const { chat } = props
  const [dismissed, setDismissed] = useState<string | null>(null)
  const linked = chat.handoffTo ?? (chat.messages.length <= 2 ? chat.handoffFrom : undefined)
  if (linked) {
    const forward = Boolean(chat.handoffTo)
    const other = chatsById[linked]
    return (
      <div className="mx-auto mb-2 w-[min(var(--chat-width),100%-40px)] shrink-0" data-testid="handoff-bar">
        <div className="flex items-center gap-2 rounded-[8px] border border-line-strong bg-raised px-3 py-2 text-[12.5px]">
          <span className="text-muted">
            {forward ? 'The work goes on in a new chat with a fresh context.' : 'This chat continues an earlier one from its handoff.'}
          </span>
          <div className="flex-1" />
          <button type="button" className="font-medium text-accent hover:underline" onClick={() => props.onOpen(linked)}>
            {forward ? 'Open the new chat' : `Open ${other?.title ? `“${other.title}”` : 'the earlier chat'}`}
          </button>
        </div>
      </div>
    )
  }
  const key = `${chat.id}:${props.context?.size ? Math.floor((props.context.used / props.context.size) * 10) : Math.floor((props.context?.used ?? 0) / 50_000)}`
  if (props.busy || !handoffAdvised(props.context) || dismissed === key) return null
  return (
    <div className="mx-auto mb-2 w-[min(var(--chat-width),100%-40px)] shrink-0" data-testid="handoff-offer">
      <div className="flex items-center gap-2 rounded-[8px] border border-accent-line bg-accent-soft px-3 py-2 text-[12.5px]">
        <span className="text-ink">
          The context of this chat is {contextLabel(props.context!)} full, and every turn sends all of it again.
        </span>
        <div className="flex-1" />
        <button type="button" className="shrink-0 font-medium text-accent hover:underline" onClick={props.onHandoff}>
          Continue in a new chat
        </button>
        <IconButton icon="close" label="Not now" onClick={() => setDismissed(key)} />
      </div>
    </div>
  )
}

const PR_REVIEW: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  REVIEW_REQUIRED: 'needs review'
}

/** The pull request linked to the chat: checks as a dot, review state, click to open it. */
function PrChip({ chatId, pr }: { chatId: string; pr: ChatPullRequest }): React.JSX.Element {
  const open = pr.state === 'OPEN'
  const dot = !open
    ? 'bg-faint'
    : pr.checks === 'failing'
      ? 'bg-danger'
      : pr.checks === 'pending'
        ? 'bg-accent animate-pulse'
        : pr.checks === 'passing'
          ? 'bg-ok'
          : 'bg-line-strong'
  const label = open ? (pr.isDraft ? 'draft' : pr.review ? PR_REVIEW[pr.review] : null) : pr.state.toLowerCase()
  const title = [
    `#${pr.number} ${pr.title}`,
    `Checks: ${pr.checksSummary}`,
    `Review: ${pr.review ? (PR_REVIEW[pr.review] ?? pr.review.toLowerCase()) : 'none required'}`,
    pr.watch ? 'Watching: this chat gets a message when checks finish or a review comes in' : 'Not watching',
    'Click to open it in the browser'
  ].join('\n')
  return (
    <span
      data-testid="chat-pr"
      className="no-drag group/pr flex h-[22px] max-w-[260px] shrink-0 items-center rounded-md border border-line-strong text-[11px] text-muted"
    >
      <button
        type="button"
        title={title}
        onClick={() => void window.workbench.navigateBrowser(pr.url)}
        className="flex min-w-0 items-center gap-1.5 px-1.5 hover:text-ink"
      >
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
        <span className="font-mono">#{pr.number}</span>
        {label && <span className="truncate">{label}</span>}
        {pr.watch && <Icon name="eye" size={11} className="shrink-0 text-faint" />}
      </button>
      <button
        type="button"
        title="Unlink this pull request"
        aria-label="Unlink pull request"
        onClick={() => {
          if (window.confirm(`Unlink #${pr.number} from this chat and stop watching it?`)) void window.workbench.unlinkPr(chatId)
        }}
        className="hidden pr-1 text-faint hover:text-ink group-hover/pr:block"
      >
        <Icon name="close" size={10} />
      </button>
    </span>
  )
}

const PANE_BUTTONS: { id: RightPaneId; icon: IconName; label: string; testId: string }[] = [
  { id: 'files', icon: 'folder', label: 'Files', testId: 'open-files' },
  { id: 'git', icon: 'commit', label: 'Git', testId: 'open-git' },
  { id: 'browser', icon: 'globe', label: 'Browser', testId: 'open-browser' },
  { id: 'activity', icon: 'pulse', label: 'Activity', testId: 'open-activity' },
  { id: 'knowledge', icon: 'book', label: 'Knowledge', testId: 'open-knowledge' }
]

/** The segmented group that opens and closes the right panes. */
function PaneToggles(): React.JSX.Element {
  const {
    showFiles, setShowFiles,
    showGit,
    showBrowser,
    showActivity,
    showKnowledge,
    setShowGit,
    setShowBrowser,
    setShowActivity,
    setShowKnowledge
  } = useWorkspace()
  const state: Record<RightPaneId, [boolean, (open: boolean) => void]> = {
    files: [showFiles, setShowFiles],
    git: [showGit, setShowGit],
    browser: [showBrowser, setShowBrowser],
    activity: [showActivity, setShowActivity],
    knowledge: [showKnowledge, setShowKnowledge]
  }
  return (
    <div className="no-drag flex shrink-0 items-center gap-0.5 rounded-[9px] border border-line bg-sidebar p-0.5">
      {PANE_BUTTONS.map((pane) => {
        const [open, setOpen] = state[pane.id]
        return (
          <IconButton
            key={pane.id}
            icon={pane.icon}
            label={`${open ? 'Hide' : 'Show'} ${pane.label}`}
            testId={pane.testId}
            active={open}
            size={26}
            onClick={() => setOpen(!open)}
          />
        )
      })}
    </div>
  )
}

function TabBar({
  openChatIds,
  activeChatId,
  chats,
  projects,
  streams,
  onOpen,
  onClose,
  onNew
}: {
  openChatIds: string[]
  activeChatId: string | null
  chats: ChatSummary[]
  projects: Project[]
  streams: Record<string, { status: string }>
  onOpen: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
}): React.JSX.Element {
  const { bots } = useBots()
  const tabs = useMemo(() => {
    const projectById = new Map(projects.map((project) => [project.id, project]))
    // A bot's chat is named after its bot.
    const nameById = new Map<string, string>([...projects, ...bots].map((item) => [item.id, item.name]))
    return new Map(
      chats.map((chat) => [
        chat.id,
        {
          title: chat.title,
          projectName: nameById.get(chat.botId ?? chat.projectId) ?? 'Project',
          color: resolveProjectColor(projectById.get(chat.projectId) ?? { id: chat.projectId })
        }
      ])
    )
  }, [chats, projects, bots])

  return (
    <div className="relative flex h-10 shrink-0 items-end bg-canvas px-3 before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-line">
      <div className="flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none]">
        {openChatIds.map((id) => {
          const active = id === activeChatId
          const streaming = streams[id]?.status === 'streaming'
          const tab = tabs.get(id)
          return (
            <div
              key={id}
              title={tab ? `${tab.projectName} · ${tab.title}` : 'Chat'}
              className={`group relative z-[1] flex h-[34px] max-w-[240px] shrink-0 items-center gap-1 rounded-t-lg border border-b-0 pr-1 pl-3 ${
                active
                  ? 'border-line bg-surface text-ink'
                  : 'border-transparent text-muted hover:bg-hover hover:text-ink'
              }`}
            >
              <button className="flex min-w-0 items-center gap-2" onClick={() => onOpen(id)}>
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${active || streaming ? '' : 'opacity-50'} ${
                    streaming ? 'streaming-dot' : ''
                  }`}
                  style={{ background: tab?.color }}
                />
                <span className={`truncate text-[12.5px] ${active ? 'font-medium' : ''}`}>
                  {tab?.title ?? 'Chat'}
                </span>
              </button>
              <button
                aria-label="Close tab"
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-hover hover:text-ink focus-visible:opacity-100 ${
                  active ? '' : 'opacity-0 group-hover:opacity-100'
                }`}
                onClick={() => onClose(id)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          )
        })}
      </div>
      <div className="mb-[5px] ml-1">
        <IconButton icon="plus" label="New chat" size={24} onClick={onNew} testId="tab-new-chat" />
      </div>
    </div>
  )
}

const SUGGESTIONS = [
  'Give me a tour of this codebase',
  'Find likely bugs in the recent changes',
  'Suggest tests for the least covered code'
]

function AgentTile({ agent, size = 28 }: { agent: ChatAgent; size?: number }): React.JSX.Element {
  return (
    <div
      className="flex shrink-0 items-center justify-center rounded-[8px] bg-ink text-canvas"
      style={{ width: size, height: size }}
    >
      <AgentGlyph agent={agent} size={Math.round(size * 0.5)} />
    </div>
  )
}

function EmptyHero({
  agent,
  projectName,
  botName,
  children
}: {
  agent: ChatAgent
  projectName: string
  botName?: string
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex flex-col items-center text-center">
      <AgentTile agent={agent} size={40} />
      <h1 className="mt-4 text-[20px] font-semibold tracking-tight text-ink">
        {botName ? (
          <>
            What should <span className="text-accent">{botName}</span> do?
          </>
        ) : (
          <>
            What should we build in <span className="text-accent">{projectName}</span>?
          </>
        )}
      </h1>
      {children}
    </div>
  )
}

function EmptyState({
  projectId,
  projectName,
  agent,
  index,
  onNewChat,
  onNewProject
}: {
  projectId: string | null
  projectName: string | null
  agent: ChatAgent
  index: ProjectIndex | undefined
  onNewChat: () => void
  onNewProject: () => void
}): React.JSX.Element {
  if (!projectId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-5">
        <img src={wordmark} alt="Datapad Workbench" className="h-11 w-auto select-none" draggable={false} />
        <p className="mt-5 max-w-md text-center text-[14.5px] leading-[1.6] text-muted">
          Open a project folder, then start as many chats as you need. Chats keep working when you
          switch tabs.
        </p>
        <button
          data-testid="empty-new-project"
          className="mt-6 flex h-8 items-center gap-1.5 rounded-[10px] bg-accent px-3.5 text-[13px] font-medium text-accent-ink hover:brightness-110 active:translate-y-px"
          onClick={onNewProject}
        >
          <Icon name="plus" size={13} />
          New project
        </button>
      </div>
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-[min(720px,100%-40px)] flex-col gap-8 py-16">
        <EmptyHero agent={agent} projectName={projectName ?? 'this project'}>
          <button
            data-testid="empty-new-chat"
            className="mt-6 flex h-8 items-center gap-1.5 rounded-[10px] bg-accent px-3.5 text-[13px] font-medium text-accent-ink hover:brightness-110 active:translate-y-px"
            onClick={onNewChat}
          >
            <Icon name="plus" size={13} />
            New chat
          </button>
        </EmptyHero>
        <ProjectOrientation projectId={projectId} index={index} />
      </div>
    </div>
  )
}

function dayLabel(date: Date): string {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (date.toDateString() === today.toDateString()) return `Today · ${time}`
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday · ${time}`
  const day = date.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  })
  return `${day} · ${time}`
}

function clockTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return time
  const day = date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric'
  })
  return `${day}, ${time}`
}

function DayDivider({ label }: { label: string }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 text-[11px] tabular-nums text-faint">
      <span className="h-px flex-1 bg-line" />
      {label}
      <span className="h-px flex-1 bg-line" />
    </div>
  )
}

function ReplyAction({
  icon,
  label,
  onClick
}: {
  icon: IconName
  label: string
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="flex h-6 w-6 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-muted"
    >
      <Icon name={icon} size={13} />
    </button>
  )
}

function CopyAction({ text }: { text: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <ReplyAction
      icon={copied ? 'check' : 'copy'}
      label={copied ? 'Copied' : 'Copy reply'}
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return
          setCopied(true)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => setCopied(false), 1200)
        })
      }}
    />
  )
}

function MessageTime({ iso }: { iso: string }): React.JSX.Element | null {
  const time = clockTime(iso)
  if (!time) return null
  return (
    <span data-testid="message-time" title={new Date(iso).toLocaleString()} className="text-[11px] tabular-nums text-faint">
      {time}
    </span>
  )
}

function AssistantHeader({
  agentName,
  bot,
  meta,
  createdAt
}: {
  /** Claude, Grok or the provider the chat runs on. */
  agentName: string
  bot?: Bot
  meta?: string
  createdAt?: string
}): React.JSX.Element {
  return (
    <div className="flex h-7 items-center gap-2">
      <span className="text-[13px] font-semibold text-ink">{bot ? bot.name : agentName}</span>
      {meta && <span className="text-[11px] tabular-nums text-faint">{meta}</span>}
      {createdAt && <MessageTime iso={createdAt} />}
    </div>
  )
}

function MessageList({
  chat,
  chatId,
  agent,
  agentName,
  projectId,
  projectName,
  botName,
  index,
  streaming,
  progress,
  error,
  plan,
  checkpoints,
  canApprove,
  onApprove,
  onRewind,
  onSuggest,
  newMessageId
}: {
  chat: { messages: Message[]; botId?: string }
  chatId: string
  agent: ChatAgent
  agentName: string
  projectId: string
  projectName: string
  /** Set for a bot's chat, which works in the bot's folder rather than a project. */
  botName?: string
  index: ProjectIndex | undefined
  streaming: boolean
  progress: string
  error: string | null
  plan: ChatPlan | null
  checkpoints: Checkpoint[]
  canApprove: boolean
  onApprove: (verdict: PlanVerdict) => Promise<void>
  onRewind: (checkpointId: string) => void
  onSuggest: (text: string) => void
  newMessageId: string | null
}): React.JSX.Element {
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [chat.messages, plan, progress, streaming])

  // A turn often writes the files its reply named before they existed.
  const wasStreaming = useRef(streaming)
  useEffect(() => {
    if (wasStreaming.current && !streaming) recheckChatFiles(chatId)
    wasStreaming.current = streaming
  }, [chatId, streaming])

  const empty =
    chat.messages.length === 0 &&
    !streaming &&
    !(plan && (plan.entries.length > 0 || plan.awaitingApproval || plan.markdown?.trim()))

  let lastDay = ''
  const { bots } = useBots()
  const { openChat } = useWorkspace()
  const streams = useStreamStatuses()
  // In a bot's chat the replies are the bot's, under its own name and avatar.
  const chatBot = chat.botId ? bots.find((bot) => bot.id === chat.botId) : undefined

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {empty ? (
        <div className="mx-auto flex w-[min(720px,100%-40px)] flex-col gap-8 py-16">
          <EmptyHero agent={agent} projectName={projectName} botName={botName}>
            <div className="mt-6 flex flex-wrap justify-center gap-2">
              {(botName ? [] : SUGGESTIONS).map((text) => (
                <button
                  key={text}
                  type="button"
                  data-testid="empty-suggestion"
                  className="rounded-[14px_14px_4px_14px] border border-line-strong bg-raised px-3.5 py-2 text-[13px] text-ink-2 hover:bg-hover hover:text-ink"
                  onClick={() => onSuggest(text)}
                >
                  {text}
                </button>
              ))}
            </div>
          </EmptyHero>
          {!botName && <ProjectOrientation projectId={projectId} index={index} />}
        </div>
      ) : (
        <div className="mx-auto flex w-[min(var(--chat-width),100%-40px)] flex-col gap-7 py-8">
          {chat.messages.map((message) => {
            const checkpoint = checkpoints.find((item) => item.messageId === message.id)
            const date = new Date(message.createdAt)
            const day = Number.isNaN(date.getTime()) ? '' : date.toDateString()
            const divider = day && day !== lastDay ? dayLabel(date) : null
            if (day) lastDay = day
            const side = message.kind === 'btw' ? 'btw' : message.kind === 'steer' ? 'steer' : null
            const fromBot = message.fromBot
            const answeringBot = fromBot ? bots.find((bot) => bot.id === fromBot.botId) : chatBot
            // Bots named in the text show there; older messages kept them out of the text.
            const chipBots = (message.bots ?? []).filter(
              (bot) => !mentionedBots(message.content, [bot]).length
            )
            const extras = (
              <>
                {chipBots.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {chipBots.map((bot) => (
                      <BotChip key={bot.id} mention={bot} />
                    ))}
                  </div>
                )}
                {message.mentions && message.mentions.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {message.mentions.map((mention) => (
                      <MentionChip key={mention.path} mention={mention} />
                    ))}
                  </div>
                )}
                {message.attachments && message.attachments.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {message.attachments.map((attachment) =>
                      attachment.path ? (
                        <FileChip key={attachment.id} attachment={attachment} />
                      ) : (
                        <ZoomImage
                          key={attachment.id}
                          src={`data:${attachment.mimeType};base64,${attachment.data}`}
                          alt="Screenshot"
                          className="max-h-64 max-w-full rounded-[8px] border border-line"
                        />
                      )
                    )}
                  </div>
                )}
              </>
            )
            return (
              <div key={message.id} className="flex flex-col gap-7">
                {divider && <DayDivider label={divider} />}
                {message.id === newMessageId && (
                  <div data-testid="new-messages" className="flex items-center gap-3 text-[11px] text-accent">
                    New
                    <span className="h-px flex-1 bg-accent-line" />
                  </div>
                )}
                {message.role === 'user' ? (
                  <article className="group flex flex-col items-end">
                    {side && <div className="mb-1 text-[11px] text-faint">{side}</div>}
                    {message.toBots && (
                      <div data-testid="to-bots" className="mb-1 text-[11px] text-faint">
                        to {splitBotMentions(message.content, message.bots ?? []).addressed.map((bot) => bot.name).join(', ')}
                      </div>
                    )}
                    <div className="max-w-[max(560px,78%)] rounded-[14px_14px_4px_14px] border border-line-strong bg-raised px-4 py-2.5 text-[14.5px] leading-[1.6] whitespace-pre-wrap wrap-anywhere text-ink">
                      <MessageText text={message.content} bots={message.bots} />
                    </div>
                    <div className="flex max-w-[max(560px,78%)] flex-col items-end">{extras}</div>
                    <div className="mt-1 flex h-5 items-center gap-1 text-[11px] tabular-nums text-faint">
                      {checkpoint && (
                        <button
                          type="button"
                          title="Rewind to before this message"
                          className="flex items-center gap-1 rounded px-1 opacity-0 group-hover:opacity-100 hover:text-muted focus-visible:opacity-100"
                          onClick={() => onRewind(checkpoint.id)}
                        >
                          <Icon name="retry" size={11} />
                          Rewind
                        </button>
                      )}
                      {clockTime(message.createdAt)}
                    </div>
                  </article>
                ) : (
                  <article className="flex gap-3" data-testid={fromBot ? 'bot-answer' : undefined}>
                    {answeringBot ? <BotAvatar bot={answeringBot} size={28} /> : <AgentTile agent={agent} />}
                    <div className="min-w-0 flex-1">
                      {fromBot ? (
                        <div className="flex h-7 items-center gap-2">
                          <span className="text-[13px] font-semibold text-ink">{answeringBot?.name ?? fromBot.name}</span>
                          <span className="text-[11px] text-faint">bot</span>
                          <MessageTime iso={message.createdAt} />
                          {fromBot.runChatId && (
                            <button
                              type="button"
                              data-testid="bot-answer-run"
                              className="text-[11px] text-muted underline-offset-2 hover:text-ink hover:underline"
                              onClick={() => void openChat(fromBot.runChatId)}
                            >
                              Open run
                            </button>
                          )}
                        </div>
                      ) : (
                        <AssistantHeader
                          agentName={agentName}
                          bot={chatBot}
                          meta={side === 'btw' ? 'side answer' : undefined}
                          createdAt={message.createdAt}
                        />
                      )}
                      <div className="mt-1 text-[14.5px] leading-[1.65]">
                        {message.content ? <AgentReply text={message.content} chatId={chatId} /> : null}
                        {message.kind === 'btw' && !message.content ? <span className="cursor" /> : null}
                      </div>
                      {/* An acknowledgement works only while its run does: after a restart mid-run it stays still. */}
                      {fromBot?.pending && streams[fromBot.runChatId]?.status === 'streaming' && (
                        <div data-testid="bot-working" className="mt-1 flex items-center gap-2 text-[13px] text-muted">
                          <span className="streaming-dot h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                          Working
                        </div>
                      )}
                      {extras}
                      {message.content && (
                        <div className="mt-2 flex items-center gap-0.5">
                          <CopyAction text={plainReply(message.content)} />
                          {checkpoint && (
                            <ReplyAction
                              icon="retry"
                              label="Rewind to here"
                              onClick={() => onRewind(checkpoint.id)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                )}
              </div>
            )
          })}
          {streaming && <LiveReply chatId={chatId} agent={agent} agentName={agentName} bot={chatBot} progress={progress} bottom={bottom} />}
          {error && <div className="text-[13px] text-danger">{error}</div>}
          {plan && (plan.entries.length > 0 || plan.awaitingApproval || plan.markdown?.trim()) && (
            <PlanCard key={chatId} plan={plan} chatId={chatId} canApprove={canApprove} onApprove={onApprove} />
          )}
        </div>
      )}
      <div ref={bottom} />
    </div>
  )
}

/** The reply as it arrives. Only this renders again for each piece of text, not the whole list. */
function LiveReply({
  chatId,
  agent,
  agentName,
  bot,
  progress,
  bottom
}: {
  chatId: string
  agent: ChatAgent
  agentName: string
  bot?: Bot
  progress: string
  bottom: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const draft = useStreams()[chatId]?.draft ?? ''
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [bottom, draft])

  return (
    <article className="flex gap-3">
      {bot ? <BotAvatar bot={bot} size={28} /> : <AgentTile agent={agent} />}
      <div className="min-w-0 flex-1">
        <AssistantHeader agentName={agentName} bot={bot} />
        <div className="mt-1 text-[14.5px] leading-[1.65]">
          {draft ? <AgentReply text={draft} chatId={chatId} live /> : null}
        </div>
        <div data-testid="chat-progress" className={`flex items-start gap-2 ${draft ? 'mt-3' : 'mt-1'}`}>
          <span className="streaming-dot mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <div className="text-[13px] leading-6 text-muted">{progress}</div>
        </div>
        {draft ? <span className="cursor" /> : null}
      </div>
    </article>
  )
}

async function fileToAttachment(file: Blob, mimeType: string): Promise<Attachment | null> {
  if (file.size > MAX_IMAGE_BYTES) return null
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return {
    id: crypto.randomUUID(),
    mimeType,
    data: btoa(binary)
  }
}

/** The files on the clipboard, read while the paste event lasts. */
function filesFromClipboard(event: React.ClipboardEvent): File[] {
  return [...event.clipboardData.items].flatMap((item) => {
    const file = item.kind === 'file' ? item.getAsFile() : null
    return file ? [file] : []
  })
}

function caretOnFirstLine(el: HTMLTextAreaElement): boolean {
  return !el.value.slice(0, el.selectionStart).includes('\n')
}

function caretOnLastLine(el: HTMLTextAreaElement): boolean {
  return !el.value.slice(el.selectionStart).includes('\n')
}

const MODE_LABEL: Record<PermissionMode, string> = {
  ask: 'Ask',
  accept: 'Auto',
  plan: 'Plan'
}

const MODE_HINT: Record<PermissionMode, string> = {
  ask: 'Tools wait for Allow',
  accept: 'Tools auto-approved',
  plan: 'Read-only until you approve'
}

const CARD = 'rounded-[8px] border border-line-strong bg-raised px-4 py-3'
const PRIMARY_BUTTON =
  'flex h-8 shrink-0 items-center rounded-[10px] bg-accent px-3.5 text-[12.5px] font-medium text-accent-ink hover:brightness-110 active:translate-y-px disabled:opacity-45'
const QUIET_BUTTON =
  'flex h-8 items-center rounded-[10px] px-3 text-[12.5px] text-muted hover:bg-hover hover:text-ink disabled:opacity-45'

function usePending(fallback: string): {
  busy: boolean
  error: string | null
  run: (action: () => Promise<void>) => void
} {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  function run(action: () => Promise<void>): void {
    if (busy) return
    setBusy(true)
    setError(null)
    void action()
      .catch((caught: unknown) => setError(errorText(caught, fallback)))
      .finally(() => setBusy(false))
  }
  return { busy, error, run }
}

function PlanMark({ status }: { status: PlanEntry['status'] }): React.JSX.Element {
  if (status === 'completed') return <span className="text-accent">✓</span>
  if (status === 'in_progress') return <span className="text-accent">→</span>
  return <span className="text-muted">○</span>
}

function PlanCard({
  plan,
  chatId,
  canApprove,
  onApprove
}: {
  plan: ChatPlan
  chatId: string
  canApprove: boolean
  onApprove: (verdict: PlanVerdict) => Promise<void>
}): React.JSX.Element {
  const { busy, error, run } = usePending('Could not answer the plan')
  const markdown = plan.markdown?.trim()
  return (
    <div className={CARD}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-[11px] text-faint">{plan.awaitingApproval ? 'Plan ready' : 'Plan'}</div>
          <div className="mt-0.5 text-[13px] font-semibold text-ink">{plan.title}</div>
        </div>
      </div>
      {markdown ? (
        <div className="mt-3 max-h-[min(50vh,420px)] overflow-y-auto rounded-[8px] border border-line bg-surface px-3 py-2">
          <Markdown text={markdown} chatId={chatId} />
        </div>
      ) : plan.entries.length > 0 ? (
        <ol className="mt-3 flex flex-col gap-1.5">
          {plan.entries.map((entry, index) => (
            <li
              key={`${index}:${entry.content}`}
              className={`flex gap-2 text-[13px] leading-5 ${
                entry.status === 'completed' ? 'text-muted line-through' : 'text-ink-2'
              }`}
            >
              <span className="w-4 shrink-0 text-center font-mono text-[11px]">
                <PlanMark status={entry.status} />
              </span>
              <span>{entry.content}</span>
            </li>
          ))}
        </ol>
      ) : (
        <div className="mt-3 text-[13px] text-muted">No plan written yet.</div>
      )}
      {canApprove && error && <div className="mt-3 text-[13px] text-danger">{error}</div>}
      {canApprove && (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={busy}
            onClick={() => run(() => onApprove('abandon'))}
          >
            Quit plan
          </button>
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={busy}
            onClick={() => run(() => onApprove('revise'))}
          >
            Request changes
          </button>
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={busy}
            onClick={() => run(() => onApprove('approve'))}
          >
            Approve & implement
          </button>
        </div>
      )}
    </div>
  )
}

function PermissionBar({
  request,
  onDecision
}: {
  request: PermissionRequest
  onDecision: (decision: 'allow' | 'deny' | 'wait') => Promise<void>
}): React.JSX.Element {
  const { busy, error, run } = usePending('Could not answer the request')
  if (request.clash) return <ClashBar request={request} clash={request.clash} onDecision={onDecision} />
  return (
    <div className={`mb-3 ${CARD}`}>
      <div className="flex items-center gap-1.5 text-[11px] text-faint">
        <Icon name="shield" size={12} className="text-accent" />
        {request.shownIn ? `Permission for ${request.shownIn.botName}` : 'Permission'}
      </div>
      <div className="mt-1 text-[13px] font-semibold text-ink">{request.title}</div>
      {request.detail && (
        <div className="mt-1 line-clamp-2 font-mono text-[11.5px] text-muted">{request.detail}</div>
      )}
      {error && <div className="mt-2 text-[13px] text-danger">{error}</div>}
      <div className="mt-3 flex justify-end gap-2">
        <button className={QUIET_BUTTON} disabled={busy} onClick={() => run(() => onDecision('deny'))}
        >
          Deny
        </button>
        <button className={PRIMARY_BUTTON} disabled={busy} onClick={() => run(() => onDecision('allow'))}
        >
          Allow
        </button>
      </div>
    </div>
  )
}

/** An edit to files another chat in this folder changed and has not committed. */
function ClashBar({
  request,
  clash,
  onDecision
}: {
  request: PermissionRequest
  clash: EditClash
  onDecision: (decision: 'allow' | 'deny' | 'wait') => Promise<void>
}): React.JSX.Element {
  const { busy, error, run } = usePending('Could not answer the request')
  const files = clash.files.join(', ')
  const canWait = clash.running && !clash.waiting
  return (
    <div className={`mb-3 ${CARD}`}>
      <div className="flex items-center gap-1.5 text-[11px] text-faint">
        <Icon name="shield" size={12} className="text-accent" />
        {request.shownIn ? `Shared file · ${request.shownIn.botName}` : 'Shared file'}
      </div>
      <div className="mt-1 text-[13px] font-semibold text-ink">{request.title}</div>
      <div className="mt-1 text-[13px] text-muted">
        <span className="font-mono text-[11.5px]">{files}</span> has changes from “{clash.chatTitle}” that are not
        committed.{' '}
        {clash.waiting
          ? 'Waiting for that chat to finish; the edit goes ahead then.'
          : clash.running
            ? 'That chat is still working.'
            : 'Commit them first, or edit anyway.'}
      </div>
      {error && <div className="mt-2 text-[13px] text-danger">{error}</div>}
      <div className="mt-3 flex justify-end gap-2">
        <button className={QUIET_BUTTON} disabled={busy} onClick={() => run(() => onDecision('deny'))}>
          Skip
        </button>
        <button
          className={canWait ? QUIET_BUTTON : PRIMARY_BUTTON}
          disabled={busy}
          onClick={() => run(() => onDecision('allow'))}
        >
          Edit anyway
        </button>
        {canWait && (
          <button className={PRIMARY_BUTTON} disabled={busy} onClick={() => run(() => onDecision('wait'))}>
            Wait for it
          </button>
        )}
      </div>
    </div>
  )
}

const OTHER_LABEL = 'Other'

function QuestionCard({
  request,
  onDecision
}: {
  request: UserQuestionRequest
  onDecision: (
    requestId: string,
    decision: { type: 'skip' } | { type: 'submit'; answers: string[][] }
  ) => Promise<void>
}): React.JSX.Element {
  const { busy, error, run } = usePending('Could not send the answer')
  const [picked, setPicked] = useState<string[][]>(() => request.questions.map(() => []))
  const [other, setOther] = useState<string[]>(() => request.questions.map(() => ''))
  // A secret is typed, like Other, into a field of its own.
  const [usingOther, setUsingOther] = useState<boolean[]>(() => request.questions.map((question) => !!question.secret))

  function toggle(index: number, label: string, multi: boolean): void {
    setUsingOther((current) => current.map((item, i) => (i === index ? false : item)))
    setPicked((current) =>
      current.map((selected, i) => {
        if (i !== index) return selected
        if (multi) {
          return selected.includes(label)
            ? selected.filter((item) => item !== label)
            : [...selected, label]
        }
        return [label]
      })
    )
  }

  function answers(): string[][] {
    return request.questions.map((_, index) => {
      if (usingOther[index]) {
        const text = other[index]?.trim()
        return text ? [text] : []
      }
      return picked[index] ?? []
    })
  }

  const ready = answers().every((item) => item.length > 0)
  const count = request.questions.length

  return (
    <div
      data-testid="question-card"
      className={`mb-3 max-h-[min(70vh,560px)] overflow-y-auto ${CARD}`}
    >
      <div className="text-[11px] text-faint">
        {request.shownIn && `${request.shownIn.botName} · `}
        {request.title?.trim() || `Ask ${count} question${count === 1 ? '' : 's'}`}
      </div>
      <div className="mt-3 flex flex-col gap-5">
        {request.questions.map((question, index) => {
          const selected = picked[index] ?? []
          const otherOn = usingOther[index]
          return (
            <div key={`${index}:${question.question}`}>
              {question.secret ? (
                <div>
                  {/* The app's words and the agent's are kept apart, so the agent can't word the request as the app. */}
                  <div className="text-[13px] leading-5 font-semibold text-ink">
                    The agent asks for a secret:{' '}
                    <span className="font-mono text-[13.5px] text-accent">{question.secret.name}</span>
                  </div>
                  <div className="mt-2 border-l-2 border-line-strong pl-3">
                    <div className="text-[11px] text-faint">The agent&apos;s reason</div>
                    <div className="text-[13px] leading-5 whitespace-pre-wrap text-ink">
                      &ldquo;{question.question}&rdquo;
                    </div>
                  </div>
                  <div className="mt-2 text-[12px] leading-4 text-danger">
                    The agent can use this value in commands, including sending it over the network. Only enter it if
                    you trust this request.
                  </div>
                  <input
                    autoFocus
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    data-testid="secret-input"
                    className="mt-2 w-full rounded-md border border-line bg-surface px-2 py-1.5 font-mono text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-accent/50"
                    placeholder={question.secret.name}
                    value={other[index] ?? ''}
                    onChange={(event) => {
                      const value = event.target.value
                      setOther((current) => current.map((item, i) => (i === index ? value : item)))
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || !ready || busy) return
                      event.preventDefault()
                      void run(() => onDecision(request.requestId, { type: 'submit', answers: answers() }))
                    }}
                  />
                  <div className="mt-1.5 text-[11.5px] text-faint">
                    Kept encrypted on this computer and set as ${question.secret.name} in the agent&apos;s shell. The
                    agent never sees the value.
                  </div>
                </div>
              ) : (
              <>
              {question.header && question.header !== question.question && (
                <div className="mb-1 text-[11px] text-faint">
                  {question.header}
                </div>
              )}
              <div className="text-[13px] leading-5 font-semibold text-ink">{question.question}</div>
              <div className="mt-2 flex flex-col gap-1.5">
                {question.options.map((option) => {
                  const on = !otherOn && selected.includes(option.label)
                  const recommended = /\(recommended\)/i.test(option.label)
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={`rounded-[8px] border px-3 py-2 text-left transition active:translate-y-px ${
                        on
                          ? 'border-accent-line bg-accent-soft'
                          : 'border-line bg-surface hover:border-line-strong hover:bg-hover'
                      }`}
                      onClick={() => toggle(index, option.label, question.multiSelect)}
                    >
                      <div className={`text-[13px] ${recommended ? 'font-medium text-ink' : 'text-ink'}`}>
                        {option.label}
                      </div>
                      {option.description && (
                        <div className="mt-0.5 text-[12px] leading-4 text-muted">{option.description}</div>
                      )}
                    </button>
                  )
                })}
                <button
                  type="button"
                  className={`rounded-[8px] border px-3 py-2 text-left transition ${
                    otherOn
                      ? 'border-accent-line bg-accent-soft'
                      : 'border-line bg-surface hover:border-line-strong hover:bg-hover'
                  }`}
                  onClick={() => {
                    setUsingOther((current) => current.map((item, i) => (i === index ? true : item)))
                    setPicked((current) => current.map((item, i) => (i === index ? [] : item)))
                  }}
                >
                  <div className="text-[13px] text-ink">{OTHER_LABEL}</div>
                  {otherOn && (
                    <input
                      autoFocus
                      className="mt-2 w-full rounded-md border border-line bg-surface px-2 py-1.5 text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-accent/50"
                      placeholder="Type your answer"
                      value={other[index] ?? ''}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => {
                        const value = event.target.value
                        setOther((current) => current.map((item, i) => (i === index ? value : item)))
                      }}
                    />
                  )}
                </button>
              </div>
              </>
              )}
            </div>
          )
        })}
      </div>
      {error && <div className="mt-3 text-[13px] text-danger">{error}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          className={QUIET_BUTTON}
          disabled={busy}
          onClick={() => run(() => onDecision(request.requestId, { type: 'skip' }))}
        >
          Skip
        </button>
        <button
          type="button"
          className={PRIMARY_BUTTON}
          disabled={!ready || busy}
          onClick={() => run(() => onDecision(request.requestId, { type: 'submit', answers: answers() }))}
        >
          Submit
        </button>
      </div>
    </div>
  )
}

function ModeToggle({
  mode,
  onMode
}: {
  mode: PermissionMode
  onMode: (mode: PermissionMode) => void
}): React.JSX.Element {
  return (
    <div className="flex shrink-0 gap-0.5 rounded-[8px] bg-surface p-0.5">
      {(['ask', 'accept', 'plan'] as const).map((item) => (
        <button
          key={item}
          type="button"
          aria-pressed={mode === item}
          className={`h-6 rounded-[6px] px-2 text-[12.5px] ${
            mode === item
              ? 'bg-accent-soft text-accent shadow-[inset_0_0_0_1px_var(--color-accent-line)]'
              : 'text-muted hover:text-ink'
          }`}
          onClick={() => onMode(item)}
        >
          {MODE_LABEL[item]}
        </button>
      ))}
    </div>
  )
}

type ModelChoice = { value: string; name: string; description?: string }

/**
 * The chat's provider, model and effort. A provider is Claude, Grok, or one whose models the app's own
 * agent runs. A model or effort change goes to the live session, which keeps the conversation, and so does
 * a move between providers on the app's own agent. A move to another agent on a started chat goes on in
 * a new session that gets the conversation handed over.
 */
function ModelPicker({
  agent,
  onAgent,
  claudeReady,
  codexReady,
  started,
  busy,
  model,
  effort,
  defaultModel,
  defaultEffort,
  grokModels,
  providers,
  grokDefaultModel,
  conductor,
  locked,
  onModel,
  onEffort
}: {
  agent: ChatAgent
  /** `model` is set with the agent. */
  onAgent: (agent: ChatAgent, model?: string) => void
  /** Claude Code is signed in, so a chat can move to it. */
  claudeReady: boolean
  /** Codex is signed in, so a chat can move to it. */
  codexReady: boolean
  started: boolean
  busy: boolean
  /** The chat's own model and effort. Empty follows Settings. */
  model: string
  effort: ReasoningEffort | ''
  /** What an empty model or effort means for this chat. */
  defaultModel: string
  defaultEffort: ReasoningEffort | null
  grokModels: string[]
  providers: Provider[]
  /** The model Settings sets: Grok's, or a provider's, which an empty model on that agent follows. */
  grokDefaultModel: string
  conductor: boolean
  /** A bot's chat: its page sets all three. */
  locked: string | null
  onModel: (model: string) => void
  /** '' follows Settings again. */
  onEffort: (effort: ReasoningEffort | '') => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [claude, setClaude] = useState<ClaudeOptions | null>(null)
  const [codex, setCodex] = useState<ClaudeOptions | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const current = model || defaultModel

  useEffect(() => {
    if (!open || agent !== 'claude') return
    let live = true
    void window.workbench.getClaudeOptions(current).then((options) => {
      if (live) setClaude(options)
    })
    return () => {
      live = false
    }
  }, [open, agent, current])

  useEffect(() => {
    if (!open || agent !== 'codex') return
    let live = true
    void window.workbench.getCodexOptions().then((options) => {
      if (live) setCodex(options)
    })
    return () => {
      live = false
    }
  }, [open, agent])

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const providerChoices = grokModelChoices([], providers)
  const grokOwn = grokModelChoices(grokModels, [])
  const entries = chatProviderChoices(providers)
  const entry = chatProviderOf(agent, model || grokDefaultModel, providers)
  // Grok's Default is the model in Settings, so it is one of Grok's own only while that model is.
  const grokDefaultOwn = !grokDefaultModel.startsWith('wb-')
  // A chat on a provider runs on its own model, else the one in Settings. One that was removed stays picked,
  // shown as removed, so the chat does not move to another model unasked.
  const wanted = agent === 'workbench' ? [model, grokDefaultModel].find((value) => value.startsWith('wb-')) : undefined
  const removed = wanted !== undefined && !providerChoices.some((option) => option.value === wanted)
  const models: ModelChoice[] =
    agent === 'claude'
      ? (claude?.models ?? CLAUDE_MODELS.map((option) => ({ value: option.value, name: option.label })))
      : agent === 'codex'
        ? (codex?.models ?? [{ value: '', name: 'Default' }])
        : agent === 'workbench'
          ? [
              ...(removed && wanted ? [{ value: wanted, name: 'Removed model' }] : []),
              ...grokModelChoices([], entry.provider ? [entry.provider] : [])
            ]
          : [...(grokDefaultOwn ? [{ value: '', name: 'Default' }] : []), ...grokOwn]
  // Without a model picked anywhere, the app's own agent runs the first.
  const picked = agent === 'workbench' ? (wanted ?? (models[0]?.value || '')) : model
  const efforts: readonly ReasoningEffort[] =
    agent === 'claude'
      ? claude?.efforts.length
        ? claude.efforts
        : REASONING_EFFORTS
      : agent === 'codex'
        ? codex?.efforts.length
          ? codex.efforts
          : REASONING_EFFORTS
        : agent === 'workbench'
          ? grokModelEfforts(providerChoices, picked)
          : grokModelEfforts(grokOwn, model)
  const modelName = (value: string): string =>
    models.find((option) => option.value === value)?.name.replace(/ \(.*\)$/, '') ||
    CLAUDE_MODELS.find((option) => option.value === value)?.label ||
    value ||
    'Default'
  // A model that takes no effort shows none.
  const shownEffort = efforts.length ? effort || defaultEffort : null
  const warning = removed
    ? 'This chat’s model was removed in Settings → Providers. Pick another model.'
    : conductor
      ? weakOrchestrator(current, shownEffort)
      : null
  // The glyph names the agent.
  const label = [modelName(agent === 'claude' ? current : picked), shownEffort ? reasoningEffortLabel(shownEffort) : null]
    .filter(Boolean)
    .join(' · ')
  const pressed = 'bg-accent-soft text-accent shadow-[inset_0_0_0_1px_var(--color-accent-line)]'

  if (locked) {
    return (
      <div
        data-testid="chat-agent"
        title={locked}
        className="flex h-7 shrink-0 items-center gap-1.5 px-1.5 text-[12.5px] text-muted"
      >
        <AgentGlyph agent={agent} size={12} />
        {entry.name}
      </div>
    )
  }

  const item = (selected: boolean): string =>
    `flex w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left text-[12.5px] ${
      selected ? 'text-ink' : 'text-muted hover:bg-hover hover:text-ink'
    }`

  return (
    <div ref={root} className="relative shrink-0">
      <button
        type="button"
        data-testid="chat-agent"
        aria-haspopup="menu"
        aria-expanded={open}
        title={warning ?? `${entry.name}: model and effort of this chat`}
        className={`flex h-7 max-w-[260px] items-center gap-1.5 rounded-[7px] px-1.5 text-[12.5px] hover:bg-hover ${
          warning ? 'text-danger' : 'text-muted hover:text-ink'
        }`}
        onClick={() => setOpen((value) => !value)}
      >
        <AgentGlyph agent={agent} size={12} />
        <span className="truncate">{label}</span>
        <Icon name="chevronDown" size={11} className="shrink-0 text-faint" />
      </button>
      {open && (
        <div
          role="menu"
          data-testid="model-picker"
          className="absolute bottom-full left-0 z-20 mb-2 max-h-[420px] w-[280px] overflow-y-auto rounded-[8px] border border-line-strong bg-raised p-2 shadow-xl"
        >
          {warning && (
            <div
              data-testid="orchestrator-warning"
              className="mb-2 rounded-[6px] bg-surface px-2 py-1.5 text-[12px] leading-5 text-danger"
            >
              {removed ? warning : `This chat is a conductor. ${warning} It will not orchestrate well on this choice.`}
            </div>
          )}
          <div className="px-2 pb-1 text-[11px] uppercase tracking-wide text-faint">Provider</div>
          <div className="flex flex-wrap gap-0.5 rounded-[8px] bg-surface p-0.5">
            {entries.map((next) => {
              const on = next.key === entry.key
              return (
                <button
                  key={next.key}
                  type="button"
                  data-testid={`model-picker-${next.key}`}
                  aria-pressed={on}
                  disabled={next.agent !== agent && (busy || (next.agent === 'claude' && !claudeReady) || (next.agent === 'codex' && !codexReady))}
                  className={`flex h-6 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-2 text-[12.5px] disabled:opacity-40 ${
                    on ? pressed : 'text-muted hover:text-ink'
                  }`}
                  onClick={() => {
                    if (on) return
                    // A provider starts on its first model. Grok starts on Default, or its first model while Settings is on a provider.
                    // Another provider on the app's own agent is only another model.
                    const nextModel = next.provider
                      ? providerModelKey(next.provider.id, next.provider.models[0].id)
                      : next.agent === 'grok' && !grokDefaultOwn
                        ? (grokOwn[0]?.value ?? DEFAULT_MODEL)
                        : ''
                    if (next.agent === agent) onModel(nextModel)
                    else onAgent(next.agent, nextModel || undefined)
                  }}
                >
                  {!next.provider && <AgentGlyph agent={next.agent} size={11} />}
                  {next.name}
                </button>
              )
            })}
          </div>
          {started && (
            <p className="px-2 pt-1 text-[11.5px] leading-4 text-faint">
              {busy
                ? 'Switch agents once this turn ends.'
                : 'Switching between Claude, Grok, Codex and a provider goes on in a new session, which gets this conversation.'}
            </p>
          )}
          <div className="px-2 pb-1 pt-3 text-[11px] uppercase tracking-wide text-faint">Model</div>
          {models.map((option) => {
            const selected = option.value === picked
            return (
              <button
                key={option.value || 'default'}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                title={option.description}
                className={item(selected)}
                onClick={() => onModel(option.value)}
              >
                <span className="w-3 shrink-0">{selected && <Icon name="check" size={11} />}</span>
                <span className="truncate">{option.name}</span>
                {conductor && weakOrchestrator(option.value || defaultModel) && (
                  <span className="ml-auto shrink-0 text-[11px] text-faint">weak conductor</span>
                )}
              </button>
            )
          })}
          <div className="px-2 pb-1 pt-3 text-[11px] uppercase tracking-wide text-faint">Effort</div>
          {efforts.length === 0 ? (
            <p data-testid="model-picker-no-effort" className="px-2 text-[11.5px] leading-4 text-faint">
              This model takes no effort setting.
            </p>
          ) : (
            <div className="flex flex-wrap gap-0.5 rounded-[8px] bg-surface p-0.5">
              {defaultEffort && (
                <button
                  type="button"
                  aria-pressed={!effort}
                  title={`Follow Settings: ${reasoningEffortLabel(defaultEffort)}`}
                  className={`h-6 flex-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] ${
                    !effort ? pressed : 'text-muted hover:text-ink'
                  }`}
                  onClick={() => onEffort('')}
                >
                  Settings
                </button>
              )}
              {efforts.map((id) => {
                const on = effort === id || (!defaultEffort && shownEffort === id)
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={on}
                    className={`h-6 flex-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] ${
                      on ? pressed : 'text-muted hover:text-ink'
                    }`}
                    onClick={() => onEffort(id)}
                  >
                    {reasoningEffortLabel(id)}
                  </button>
                )
              })}
            </div>
          )}
          {started && (
            <p className="px-2 pt-2 text-[11.5px] leading-4 text-faint">
              A new model or effort takes over from the next reply, with the conversation kept.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function recentsKey(projectId: string): string {
  return `workbench.mentions.${projectId}`
}

function loadRecents(projectId: string): FileMention[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(recentsKey(projectId)) ?? '') as FileMention[]
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.path === 'string')
      : []
  } catch {
    return []
  }
}

function saveRecent(projectId: string, mention: FileMention): void {
  const next = [mention, ...loadRecents(projectId).filter((item) => item.path !== mention.path)].slice(
    0,
    12
  )
  localStorage.setItem(recentsKey(projectId), JSON.stringify(next))
}

function mentionAt(
  text: string,
  caret: number,
  bots: Array<{ name: string }> = []
): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(before[at - 1] ?? '')) return null
  const query = before.slice(at + 1)
  if (query.includes('\n')) return null
  // A bot's whole name and a space end the mention: what follows is the sentence. Unless a longer
  // bot name still starts with what is typed.
  const lower = query.toLowerCase()
  const names = bots.map((bot) => bot.name.trim().toLowerCase()).filter(Boolean)
  const finished = names.some((name) => lower.startsWith(name) && /^\s/.test(query.slice(name.length)))
  if (finished && !names.some((name) => name.startsWith(lower))) return null
  return { start: at, query }
}

function MicIcon({ listening }: { listening: boolean }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      {listening && <circle cx="12" cy="8.5" r="1.4" fill="currentColor" />}
    </svg>
  )
}

function SlashLabel({ id, query }: { id: string; query: string }): React.JSX.Element {
  const q = query.toLowerCase()
  if (q && id.startsWith(q)) {
    return (
      <>
        /<span className="text-accent">{id.slice(0, q.length)}</span>
        {id.slice(q.length)}
      </>
    )
  }
  return <>/{id}</>
}

function MentionChip({
  mention,
  onRemove
}: {
  mention: FileMention
  onRemove?: () => void
}): React.JSX.Element {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-canvas px-2 py-0.5 font-mono text-[11px] text-ink">
      <span className="truncate">
        {mention.path}
        {mention.kind === 'folder' ? '/' : ''}
      </span>
      {onRemove && (
        <button
          type="button"
          className="text-muted hover:text-ink"
          onClick={onRemove}
          aria-label={`Remove ${mention.path}`}
        >
          ×
        </button>
      )}
    </span>
  )
}

/** A file attached to a message, other than an image. */
function FileChip({ attachment, onRemove }: { attachment: Attachment; onRemove?: () => void }): React.JSX.Element {
  const name = attachment.name || 'File'
  return (
    <span
      data-testid="file-chip"
      title={name}
      className="inline-flex max-w-64 items-center gap-1 self-start rounded-md border border-line bg-canvas px-2 py-0.5 font-mono text-[11px] text-ink"
    >
      <Icon name="clip" size={12} className="shrink-0 text-muted" />
      <span className="truncate">{name}</span>
      {onRemove && (
        <button type="button" className="text-muted hover:text-ink" onClick={onRemove} aria-label={`Remove ${name}`}>
          ×
        </button>
      )}
    </span>
  )
}

/** A user's message, with each bot named as @Name shown inline with its avatar. */
function MessageText({ text, bots: named }: { text: string; bots?: BotMention[] }): React.JSX.Element {
  const { bots } = useBots()
  if (!named || named.length === 0) return <>{text}</>
  return (
    <>
      {botMentionParts(text, named).map((part, index) => {
        if (typeof part === 'string') return <Fragment key={index}>{part}</Fragment>
        const bot = bots.find((item) => item.id === part.bot.id)
        return (
          <span key={index} data-testid="bot-mention" className="inline-flex items-center gap-1 align-bottom font-medium">
            {bot ? <BotAvatar bot={bot} size={18} /> : null}
            {bot?.name ?? part.bot.name}
          </span>
        )
      })}
    </>
  )
}

function BotChip({ mention, onRemove }: { mention: BotMention; onRemove?: () => void }): React.JSX.Element {
  const { bots } = useBots()
  const bot = bots.find((item) => item.id === mention.id)
  return (
    <span
      data-testid="bot-chip"
      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent-line bg-canvas py-0.5 pr-2 pl-0.5 text-[11px] text-ink"
    >
      {bot ? <BotAvatar bot={bot} size={16} /> : null}
      <span className="truncate">@{bot?.name ?? mention.name}</span>
      {onRemove && (
        <button
          type="button"
          className="text-muted hover:text-ink"
          onClick={onRemove}
          aria-label={`Remove ${mention.name}`}
        >
          ×
        </button>
      )}
    </span>
  )
}

type ComposerDraft = { value: string; attachments: Attachment[]; mentions: FileMention[] }

/** A failed send's text, put back ahead of what was typed since. */
function joinText(sent: string, typed: string): string {
  return typed.trim() ? `${sent.trimEnd()}\n\n${typed}` : sent
}

function joinBy<T>(sent: T[], typed: T[], key: (item: T) => string): T[] {
  const seen = new Set(sent.map(key))
  return [...sent, ...typed.filter((item) => !seen.has(key(item)))]
}

function Composer({
  tokensPerSecond,
  streaming,
  progress,
  mode,
  permission,
  question,
  projectId,
  chatId,
  hasFolder,
  bots,
  history,
  drafts,
  restorers,
  onSend,
  onSlash,
  onStop,
  onMode,
  agent,
  agentName,
  agentPicker,
  onPermission,
  onQuestion,
  onRewindMenu
}: {
  tokensPerSecond?: number
  streaming: boolean
  progress: string
  mode: PermissionMode
  permission: PermissionRequest | null
  question: UserQuestionRequest | null
  projectId: string
  chatId: string
  hasFolder: boolean
  /** Bots that can be asked with @. In a bot's own chat all but that bot; none in a bot's run in a project or one another chat asked. */
  bots: Bot[]
  history: string[]
  drafts: React.RefObject<Map<string, ComposerDraft>>
  /** By chat: puts a failed send back in the composer showing that chat now. */
  restorers: React.RefObject<Map<string, (sent: ComposerDraft) => void>>
  onSend: (text: string, attachments: Attachment[], mentions: FileMention[], bots: BotMention[]) => Promise<boolean>
  onSlash: (def: SlashDef, args: string, draft: { attachments: Attachment[]; mentions: FileMention[] }) => Promise<string | null>
  onStop: () => void
  onMode: (mode: PermissionMode) => void
  agent: ChatAgent
  /** Claude, Grok or the provider the chat runs on. */
  agentName: string
  /** The agent, model and effort picker. */
  agentPicker: ReactNode
  onPermission: (requestId: string, decision: 'allow' | 'deny' | 'wait') => Promise<void>
  onQuestion: (
    requestId: string,
    decision: { type: 'skip' } | { type: 'submit'; answers: string[][] }
  ) => Promise<void>
  onRewindMenu: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(() => drafts.current.get(chatId)?.value ?? '')
  const [attachments, setAttachments] = useState<Attachment[]>(
    () => drafts.current.get(chatId)?.attachments ?? []
  )
  const [mentions, setMentions] = useState<FileMention[]>(() => drafts.current.get(chatId)?.mentions ?? [])
  const [hits, setHits] = useState<FileHit[]>([])
  const [hitsQuery, setHitsQuery] = useState<string | null>(null)
  const [hitIndex, setHitIndex] = useState(0)
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [command, setCommand] = useState<{ start: number; query: string } | null>(null)
  const [cmdIndex, setCmdIndex] = useState(0)
  const [pasteError, setPasteError] = useState<string | null>(null)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const [announced, setAnnounced] = useState<AgentCommand[]>([])
  const draftRef = useRef('')
  const historyRef = useRef<string[]>([])
  const lastEscAt = useRef(0)
  const ref = useRef<HTMLTextAreaElement>(null)
  const selectedCmd = useRef<HTMLButtonElement>(null)
  const {
    enabled: voiceOn,
    conversation: voiceConversation,
    codexVoice,
    codexStream,
    live: voiceLive,
    userTalking,
    status: voiceStatus,
    error: voiceError,
    pendingTranscript,
    fallback: voiceFallback,
    voiceTask,
    caption: voiceCaption,
    consumeTranscript,
    toggleListen,
    toggleConversation,
    speaks: voiceSpeaks,
    replyMuted,
    muteReply
  } = useVoice()
  // Without auto-send a finished clip goes into the box instead.
  const voiceAutoSend = useWorkspace().settings?.voice.autoSend === true
  const voiceMode =
    voiceStatus === 'listening' || (voiceLive && userTalking)
      ? 'user'
      : voiceStatus === 'speaking'
        ? 'grok'
        : voiceStatus === 'transcribing' || voiceStatus === 'loading' || voiceStatus === 'waiting'
          ? 'wait'
          : voiceLive
            ? 'listen'
            : null

  useEffect(() => {
    if (!pendingTranscript) return
    setValue((current) => (current.trim() ? `${current.trim()} ${pendingTranscript}` : pendingTranscript))
    consumeTranscript()
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      el.focus()
      const pos = el.value.length
      el.setSelectionRange(pos, pos)
    })
  }, [consumeTranscript, pendingTranscript])

  useEffect(() => {
    ref.current?.focus()
  }, [])

  // "Quote in Reply" from the right-click menu adds the selection as a Markdown quote, ready for a question.
  useEffect(
    () =>
      window.workbench.onQuoteSelection((text) => {
        const quote = text
          .trim()
          .split('\n')
          .map((line) => (line.trim() ? `> ${line.trimEnd()}` : '>'))
          .join('\n')
        setValue((current) => `${current.trim() ? `${current.trimEnd()}\n\n` : ''}${quote}\n\n`)
        requestAnimationFrame(() => {
          const el = ref.current
          if (!el) return
          el.focus()
          const pos = el.value.length
          el.setSelectionRange(pos, pos)
          el.scrollTop = el.scrollHeight
        })
      }),
    []
  )

  useEffect(() => {
    if (!value && attachments.length === 0 && mentions.length === 0)
      drafts.current.delete(chatId)
    else drafts.current.set(chatId, { value, attachments, mentions })
  }, [attachments, chatId, drafts, mentions, value])

  // A send that fails after its chat was switched away and back lands in this composer, not the old one.
  useEffect(() => {
    const put = (sent: ComposerDraft): void => {
      setValue((typed) => joinText(sent.value, typed))
      setAttachments((typed) => joinBy(sent.attachments, typed, (item) => item.id))
      setMentions((typed) => joinBy(sent.mentions, typed, (item) => item.path))
    }
    const live = restorers.current
    live.set(chatId, put)
    return () => {
      if (live.get(chatId) === put) live.delete(chatId)
    }
  }, [chatId, restorers])

  useEffect(() => {
    let cancelled = false
    let seq = 0
    const load = (): void => {
      const mine = ++seq
      void window.workbench.getChatCommands(chatId).then((next) => {
        if (!cancelled && mine === seq) setAnnounced(next)
      })
    }
    load()
    const unsub = window.workbench.onChatEvent((event) => {
      if (!('chatId' in event) || event.chatId !== chatId) return
      if (event.type === 'commands') {
        seq++
        setAnnounced(event.commands)
      }
      // A new or reloaded session can announce before this chat is linked to it.
      else if (event.type === 'done') load()
    })
    return () => {
      cancelled = true
      unsub()
    }
  }, [chatId])

  const slashList = useMemo(() => slashCommandsFor(agent, announced), [agent, announced])
  const commands = command ? filterSlashCommands(command.query, slashList) : []

  useEffect(() => {
    selectedCmd.current?.scrollIntoView({ block: 'nearest' })
  }, [cmdIndex, command?.query])

  const commandOpen = command !== null

  useEffect(() => {
    if (commandOpen || !mention || !hasFolder) {
      setHits([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        const found = await window.workbench.searchFiles(projectId, mention.query, chatId)
        if (cancelled) return
        const recents = loadRecents(projectId)
        const q = mention.query.toLowerCase()
        const recentHits: FileHit[] = recents
          .filter((item) => !q || item.path.toLowerCase().includes(q) || item.path.toLowerCase().split('/').pop()?.startsWith(q))
          .map((item) => ({
            path: item.path,
            name: item.path.split('/').pop() || item.path,
            kind: item.kind
          }))
        const seen = new Set(recentHits.map((item) => item.path))
        const merged = [...recentHits, ...found.filter((item) => !seen.has(item.path))].slice(0, 30)
        setHits(merged)
        setHitsQuery(mention.query)
        setHitIndex(0)
      })()
    }, 60)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [chatId, commandOpen, hasFolder, mention, projectId])

  function syncTrigger(text: string, caret: number): void {
    const nextCommand = commandAt(text, caret)
    if (nextCommand) {
      setCommand(nextCommand)
      setCmdIndex(0)
      setMention(null)
      return
    }
    setCommand(null)
    setMention(mentionAt(text, caret, bots))
  }

  function fillCommand(def: SlashDef): void {
    const caret = ref.current?.selectionStart ?? value.length
    const at = command ?? commandAt(value, caret)
    const token = completeSlash(def)
    const start = at?.start ?? 0
    const next = at ? value.slice(0, start) + token + value.slice(caret) : token
    setValue(next)
    setHistoryIndex(null)
    if (def.needsArgs) {
      setCommand(null)
    } else {
      setCommand({ start, query: def.id })
      setCmdIndex(0)
    }
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      el.focus()
      const pos = start + token.length
      el.setSelectionRange(pos, pos)
    })
  }

  async function runPicked(def: SlashDef, args: string): Promise<void> {
    setCommand(null)
    setHistoryIndex(null)
    if (def.needsArgs && !args) {
      setValue(`/${def.id} `)
      requestAnimationFrame(() => {
        const el = ref.current
        if (!el) return
        el.focus()
        const pos = el.value.length
        el.setSelectionRange(pos, pos)
      })
      return
    }
    setValue('')
    try {
      const notice = await onSlash(def, args, { attachments, mentions })
      if (def.kind === 'prompt' || def.kind === 'agent' || def.id === 'new' || def.id === 'delete') {
        setAttachments([])
        setMentions([])
      }
      if (notice) setPasteError(notice)
    } catch (error) {
      const line = args ? `/${def.id} ${args}` : `/${def.id}`
      setValue((current) => current || line)
      setPasteError(errorText(error, `/${def.id} failed`))
    }
  }

  /** Puts a failed send back, ahead of anything typed since. */
  function restore(sent: ComposerDraft): void {
    const live = restorers.current.get(chatId)
    if (live) return live(sent)
    // Its chat is not on screen: the draft waits for it.
    const typed = drafts.current.get(chatId)
    drafts.current.set(
      chatId,
      typed
        ? {
            value: joinText(sent.value, typed.value),
            attachments: joinBy(sent.attachments, typed.attachments, (item) => item.id),
            mentions: joinBy(sent.mentions, typed.mentions, (item) => item.path)
          }
        : sent
    )
  }

  const botHits = useMemo(() => {
    if (!mention || commandOpen) return []
    const q = mention.query.trim().toLowerCase()
    return bots.filter((bot) => bot.name.toLowerCase().includes(q))
  }, [bots, commandOpen, mention])
  /** Bots first, then files. */
  const pickCount = botHits.length + hits.length

  /** The bot's name goes into the text, where it is part of the sentence. */
  function pickBot(bot: Bot): void {
    const caret = ref.current?.selectionStart ?? value.length
    const at = mentionAt(value, caret)
    const name = `@${bot.name} `
    const start = at ? at.start : caret
    const nextText = value.slice(0, start) + name + value.slice(caret).replace(/^ /, '')
    setValue(nextText)
    setMention(null)
    setHits([])
    setHistoryIndex(null)
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      const pos = start + name.length
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  function pickHit(hit: FileHit): void {
    const current = ref.current
    const caret = current?.selectionStart ?? value.length
    const at = mentionAt(value, caret)
    const nextText = at ? value.slice(0, at.start) + value.slice(caret) : value
    const next: FileMention = { path: hit.path, kind: hit.kind }
    setMentions((existing) =>
      existing.some((item) => item.path === next.path) ? existing : [...existing, next]
    )
    saveRecent(projectId, next)
    setValue(nextText)
    setMention(null)
    setHits([])
    setHistoryIndex(null)
    requestAnimationFrame(() => {
      const el = ref.current
      if (!el) return
      const pos = at ? at.start : nextText.length
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  function recall(nextIndex: number): void {
    if (historyIndex === null) {
      if (history.length === 0) return
      historyRef.current = history
      draftRef.current = value
    }
    const list = historyRef.current
    if (nextIndex < 0) nextIndex = 0
    if (nextIndex >= list.length) {
      setHistoryIndex(null)
      setValue(draftRef.current)
      return
    }
    setHistoryIndex(nextIndex)
    setValue(list[nextIndex])
  }

  async function addAttachments(incoming: Attachment[], skipped: string | null = null): Promise<void> {
    if (incoming.length === 0) {
      if (skipped) setPasteError(skipped)
      return
    }
    setAttachments((current) => {
      const room = MAX_IMAGES - current.length
      if (room <= 0) {
        setPasteError(`Up to ${MAX_IMAGES} files per message`)
        return current
      }
      setPasteError(skipped)
      return [...current, ...incoming.slice(0, room)]
    })
  }

  function submit(): void {
    const parsed = parseSlashLine(value, slashList)
    if (parsed?.def) {
      void runPicked(parsed.def, parsed.args)
      return
    }
    const text = value.trim()
    if (!text && attachments.length === 0 && mentions.length === 0) return
    const sent: ComposerDraft = { value, attachments, mentions }
    void onSend(text, attachments, mentions, mentionedBots(text, bots)).then((ok) => {
      if (!ok) restore(sent)
    })
    setValue('')
    setAttachments([])
    setMentions([])
    setMention(null)
    setCommand(null)
    setHits([])
    setPasteError(null)
    setHistoryIndex(null)
    draftRef.current = ''
    drafts.current.delete(chatId)
  }

  /** Types a trigger character at the caret, as if the user had typed it. */
  function insertTrigger(char: '@' | '/'): void {
    const el = ref.current
    const caret = el?.selectionStart ?? value.length
    const before = value.slice(0, caret)
    const lineEmpty = before.slice(before.lastIndexOf('\n') + 1) === ''
    const lead =
      char === '/' ? (lineEmpty ? '' : '\n') : before && !/\s$/.test(before) ? ' ' : ''
    const token = lead + char
    const next = before + token + value.slice(caret)
    const pos = caret + token.length
    setValue(next)
    setHistoryIndex(null)
    syncTrigger(next, pos)
    requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.setSelectionRange(pos, pos)
    })
  }

  /** Images go as themselves. Any other file is saved by the app, and the agent gets its path. */
  async function attachFiles(files: File[]): Promise<void> {
    const images = files.filter((file) => file.type.startsWith('image/'))
    const others = files.filter((file) => !file.type.startsWith('image/'))
    const skipped: string[] = []
    const incoming = (await Promise.all(images.map((file) => fileToAttachment(file, file.type)))).filter(
      (item): item is Attachment => item !== null
    )
    if (images.length > incoming.length) skipped.push('Images over 8 MB were skipped')
    const large = others.filter((file) => file.size > MAX_FILE_BYTES)
    if (large.length > 0) skipped.push(`Files over 25 MB were skipped: ${large.map((file) => file.name).join(', ')}`)
    const saved = await Promise.all(
      others
        .filter((file) => file.size <= MAX_FILE_BYTES)
        .map(async (file) => {
          try {
            const bytes = await file.arrayBuffer()
            return await window.workbench.saveAttachment({ chatId, name: file.name, mimeType: file.type, bytes })
          } catch (error) {
            skipped.push(errorText(error, `Could not attach ${file.name}`))
            return null
          }
        })
    )
    incoming.push(...saved.filter((item): item is Attachment => item !== null))
    await addAttachments(incoming, skipped.length > 0 ? skipped.join('. ') : null)
  }

  const empty = !value.trim() && attachments.length === 0 && mentions.length === 0
  const status = replyMuted
    ? 'Muted for this request'
    : (voiceError ??
      (voiceLive
        ? voiceStatus === 'listening'
          ? 'Conversation on · listening'
          : voiceStatus === 'transcribing'
            ? 'Conversation on · transcribing…'
            : voiceStatus === 'speaking'
              ? 'Conversation on · speaking — keep talking to steer'
              : voiceStatus === 'loading'
                ? 'Conversation on · starting…'
                : 'Conversation on · working'
        : voiceStatus === 'listening'
          ? voiceAutoSend || voiceConversation
            ? 'Listening… click the mic or pause to send'
            : 'Listening… click the mic or pause when done'
          : voiceStatus === 'transcribing'
            ? 'Transcribing on this machine…'
            : voiceStatus === 'speaking'
              ? 'Speaking…'
              : voiceStatus === 'loading'
                ? 'Loading local speech model…'
                : (pasteError ??
                  (streaming ? 'Esc stops the task' : null))))

  return (
    <div className="shrink-0 pt-2 pb-[18px]">
      <div className="mx-auto w-[min(var(--chat-width),100%-40px)]">
        {question && (
          <QuestionCard
            key={question.requestId}
            request={question}
            onDecision={(requestId, decision) => onQuestion(requestId, decision)}
          />
        )}
        {permission && (
          <PermissionBar
            key={permission.requestId}
            request={permission}
            onDecision={(decision) => onPermission(permission.requestId, decision)}
          />
        )}
      <div className="rounded-[16px] border border-line-strong bg-raised px-3 pt-3 pb-2.5 shadow-[0_18px_40px_-18px_rgba(0,0,0,.7)] focus-within:border-accent-line">
        {voiceLive && codexVoice ? (
          <CodexVoicePanel
            stream={codexStream}
            status={voiceStatus}
            talking={userTalking}
            caption={voiceCaption}
            task={voiceTask}
            fallback={voiceFallback}
            agent={agentName}
            progress={streaming ? progress : ''}
            onStop={streaming ? onStop : undefined}
            onEnd={toggleConversation}
          />
        ) : (voiceLive || voiceError) && (
          <div className="mb-3 overflow-hidden rounded-xl bg-black">
            {voiceLive && (
              <VoiceBlob
                variant={
                  voiceMode === 'grok' ? 'grok' : voiceMode === 'user' || voiceMode === 'listen' ? 'user' : 'idle'
                }
              />
            )}
            <div
              className={`px-3 ${voiceLive ? 'pb-2.5' : 'py-2.5'} text-center text-[11px] font-medium tracking-tight ${
                voiceError ? 'text-red-400' : 'text-white/70'
              }`}
            >
              {voiceError
                ? voiceError
                : voiceCaption
                  ? voiceCaption
                  : voiceMode === 'user'
                    ? userTalking
                      ? 'You’re talking'
                      : 'Listening…'
                  : voiceMode === 'grok'
                    ? 'Agent is talking'
                    : voiceMode === 'wait'
                      ? progress ||
                        (voiceStatus === 'loading'
                          ? 'Starting conversation…'
                          : voiceStatus === 'waiting'
                            ? 'Working…'
                            : 'Got it — working')
                      : 'Listening…'}
            </div>
          </div>
        )}
        {(attachments.length > 0 || mentions.length > 0) && (
          <div className="mb-3 flex flex-wrap gap-2">
            {mentions.map((item) => (
              <MentionChip
                key={item.path}
                mention={item}
                onRemove={() =>
                  setMentions((current) => current.filter((mention) => mention.path !== item.path))
                }
              />
            ))}
            {attachments.map((attachment) =>
              attachment.path ? (
                <FileChip
                  key={attachment.id}
                  attachment={attachment}
                  onRemove={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
                />
              ) : (
                <div key={attachment.id} className="relative">
                  <img
                    src={`data:${attachment.mimeType};base64,${attachment.data}`}
                    alt=""
                    className="h-16 w-16 rounded-md border border-line object-cover"
                  />
                  <button
                    className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-raised text-[10px] text-muted hover:text-ink"
                    onClick={() =>
                      setAttachments((current) => current.filter((item) => item.id !== attachment.id))
                    }
                  >
                    ×
                  </button>
                </div>
              )
            )}
          </div>
        )}
        <div className="relative">
        {command && (
          <div
            data-testid="slash-menu"
            className="absolute inset-x-0 bottom-full z-10 mb-2 max-h-56 overflow-y-auto rounded-[8px] border border-line-strong bg-raised py-1 shadow-xl"
          >
            {commands.length === 0 ? (
              <div className="px-3 py-2 text-[12px] text-muted">No matching commands</div>
            ) : (
              commands.map((item, index) => {
                const alias = matchedSlashAlias(item, command.query)
                return (
                <button
                  key={item.id}
                  ref={index === cmdIndex ? selectedCmd : undefined}
                  type="button"
                  className={`flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left ${
                    index === cmdIndex ? 'bg-hover' : 'hover:bg-hover'
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    void runPicked(item, '')
                  }}
                >
                  <span className="shrink-0 font-mono text-[12px] text-ink">
                    <SlashLabel id={item.id} query={command.query} />
                    {alias && <span className="ml-2 text-muted">{alias}</span>}
                  </span>
                  <span className="truncate text-[11px] text-muted">
                    {item.kind === 'unavailable' ? `TUI only · ${item.hint}` : item.hint}
                  </span>
                </button>
                )
              })
            )}
          </div>
        )}
        {mention && (hasFolder || botHits.length > 0) && !command && (
          <div
            data-testid="mention-menu"
            className="absolute inset-x-0 bottom-full z-10 mb-2 max-h-56 overflow-y-auto rounded-[8px] border border-line-strong bg-raised py-1 shadow-xl"
          >
            {botHits.map((bot, index) => (
              <button
                key={`bot:${bot.id}`}
                type="button"
                data-testid="mention-bot"
                className={`flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left ${
                  index === hitIndex ? 'bg-hover' : 'hover:bg-hover'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  pickBot(bot)
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <BotAvatar bot={bot} size={16} />
                  <span className="truncate text-[12px] text-ink">{bot.name}</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-muted">bot</span>
              </button>
            ))}
            {!hasFolder ? null : hits.length === 0 ? (
              botHits.length > 0 ? null : (
              <div className="px-3 py-2 text-[12px] text-muted">
                {mention.query ? 'No matching files' : 'Type to search files'}
              </div>
              )
            ) : (
              hits.map((hit, fileIndex) => {
                const index = botHits.length + fileIndex
                return (
                <button
                  key={`${hit.kind}:${hit.path}`}
                  type="button"
                  className={`flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left ${
                    index === hitIndex ? 'bg-hover' : 'hover:bg-hover'
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    pickHit(hit)
                  }}
                >
                  <span className="min-w-0 truncate font-mono text-[12px] text-ink">{hit.path}</span>
                  <span className="shrink-0 font-mono text-[10px] text-muted">
                    {hit.kind === 'folder' ? 'folder' : 'file'}
                  </span>
                </button>
                )
              })
            )}
          </div>
        )}
        <textarea
          ref={ref}
          rows={2}
          value={value}
          placeholder={
            streaming
              ? 'Steer the running task…  /btw asks an aside'
              : mode === 'plan'
                ? `Ask ${agentName} to plan a change…`
                : `Ask ${agentName} anything…`
          }
          className="w-full resize-none bg-transparent px-1 text-[14.5px] leading-[1.6] text-ink outline-none placeholder:text-faint focus-visible:outline-none disabled:opacity-60"
          onChange={(event) => {
            setValue(event.target.value)
            setHistoryIndex(null)
            syncTrigger(event.target.value, event.target.selectionStart)
          }}
          onClick={(event) => syncTrigger(event.currentTarget.value, event.currentTarget.selectionStart)}
          onKeyUp={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              syncTrigger(event.currentTarget.value, event.currentTarget.selectionStart)
            }
          }}
          onPaste={(event) => {
            const files = filesFromClipboard(event)
            if (files.length === 0) return
            event.preventDefault()
            void attachFiles(files)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (command && commands.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setCmdIndex((current) => (current + 1) % commands.length)
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setCmdIndex((current) => (current - 1 + commands.length) % commands.length)
                return
              }
              if (event.key === 'Tab') {
                event.preventDefault()
                fillCommand(commands[cmdIndex] ?? commands[0])
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                void runPicked(commands[cmdIndex] ?? commands[0], '')
                return
              }
            }
            if (mention && pickCount > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setHitIndex((current) => (current + 1) % pickCount)
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setHitIndex((current) => (current - 1 + pickCount) % pickCount)
                return
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault()
                const index = hitIndex < pickCount ? hitIndex : 0
                if (index < botHits.length) pickBot(botHits[index])
                else if (hitsQuery === mention.query) pickHit(hits[index - botHits.length] ?? hits[0])
                return
              }
            }
            if (event.key === 'Backspace' && mentions.length > 0) {
              const el = event.currentTarget
              if (el.selectionStart === 0 && el.selectionEnd === 0) {
                event.preventDefault()
                setMentions((current) => current.slice(0, -1))
                return
              }
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              if (command) {
                setCommand(null)
                lastEscAt.current = 0
                return
              }
              if (mention) {
                setMention(null)
                setHits([])
                lastEscAt.current = 0
                return
              }
              if (streaming) {
                onStop()
                lastEscAt.current = 0
                return
              }
              const at = Date.now()
              if (at - lastEscAt.current < 700) {
                lastEscAt.current = 0
                onRewindMenu()
                return
              }
              lastEscAt.current = at
              return
            }
            if (event.key === 'Tab' && event.shiftKey) {
              event.preventDefault()
              onMode(nextPermissionMode(mode))
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              submit()
              return
            }
            if (event.altKey || event.metaKey || event.ctrlKey) return
            const el = ref.current
            if (!el || (historyIndex === null && history.length === 0)) return
            if (event.key === 'ArrowUp' && (historyIndex !== null || caretOnFirstLine(el))) {
              event.preventDefault()
              recall(historyIndex === null ? history.length - 1 : historyIndex - 1)
              return
            }
            if (event.key === 'ArrowDown' && historyIndex !== null && caretOnLastLine(el)) {
              event.preventDefault()
              recall(historyIndex + 1)
            }
          }}
        />
        </div>
        <div className="mt-2 flex items-center gap-1">
          <label
            title="Attach files"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-muted hover:bg-hover hover:text-ink focus-within:outline-2 focus-within:outline-accent-line"
          >
            <Icon name="clip" />
            <input
              type="file"
              multiple
              aria-label="Attach files"
              data-testid="composer-attach"
              className="sr-only"
              onChange={(event) => {
                const input = event.currentTarget
                void attachFiles([...(input.files ?? [])]).finally(() => {
                  input.value = ''
                })
              }}
            />
          </label>
          {hasFolder && (
            <IconButton icon="at" label="Mention a file" onClick={() => insertTrigger('@')} />
          )}
          <IconButton icon="slash" label="Commands" onClick={() => insertTrigger('/')} />
          <span className="mx-1.5 h-4 w-px shrink-0 bg-line" />
          <ModeToggle mode={mode} onMode={onMode} />
          {agentPicker}
          <div className="min-w-2 flex-1" />
          {voiceSpeaks && (streaming || voiceStatus === 'speaking' || replyMuted) && (
            <button
              type="button"
              data-testid="voice-mute"
              className={`flex h-7 items-center rounded-[7px] px-2 text-[12.5px] active:translate-y-px ${
                replyMuted ? 'text-faint hover:bg-hover' : 'text-muted hover:bg-hover hover:text-ink'
              }`}
              aria-label={replyMuted ? 'Unmute this reply' : 'Mute this reply'}
              onClick={muteReply}
            >
              {replyMuted ? 'Muted' : 'Mute'}
            </button>
          )}
          {voiceOn && voiceConversation && (
            <button
              type="button"
              data-testid="voice-conversation"
              className={`flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[12.5px] active:translate-y-px ${
                voiceLive
                  ? 'bg-accent-soft text-accent shadow-[inset_0_0_0_1px_var(--color-accent-line)]'
                  : 'text-muted hover:bg-hover hover:text-ink'
              }`}
              aria-label={codexVoice ? (voiceLive ? 'Stop Codex Voice' : 'Start Codex Voice') :
                (voiceLive ? 'Stop conversation' : 'Start conversation')}
              onClick={toggleConversation}
            >
              {voiceLive && !codexVoice ? (
                <span className="h-[18px] w-6 overflow-hidden rounded-sm bg-black">
                  <VoiceBlob size="chip" variant={voiceMode === 'grok' ? 'grok' : 'user'} />
                </span>
              ) : (
                <MicIcon listening={false} />
              )}
              {codexVoice ? 'Codex Voice' : 'Local voice'}
            </button>
          )}
          {voiceOn && !voiceLive && !(voiceConversation && codexVoice) && (
            <button
              type="button"
              data-testid="voice-mic"
              title={voiceStatus === 'listening' ? 'Stop listening' : 'Dictate'}
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] active:translate-y-px ${
                voiceStatus === 'listening'
                  ? 'bg-accent-soft text-accent shadow-[inset_0_0_0_1px_var(--color-accent-line)]'
                  : 'text-muted hover:bg-hover hover:text-ink'
              }`}
              aria-label={voiceStatus === 'listening' ? 'Stop listening' : 'Start listening'}
              onClick={toggleListen}
            >
              <MicIcon listening={voiceStatus === 'listening'} />
            </button>
          )}
          {streaming ? (
            <>
              {!empty && (
                <button
                  type="button"
                  className="ml-1 flex h-8 shrink-0 items-center rounded-[10px] px-3 text-[12.5px] font-medium text-accent shadow-[inset_0_0_0_1px_var(--color-accent-line)] hover:bg-accent-soft active:translate-y-px"
                  onClick={submit}
                >
                  Steer
                </button>
              )}
              <button
                type="button"
                data-testid="composer-stop"
                title="Stop (Esc)"
                aria-label="Stop"
                className="ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-accent text-accent-ink hover:brightness-110 active:translate-y-px"
                onClick={onStop}
              >
                <span className="h-2.5 w-2.5 rounded-[2px] bg-current" />
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="composer-send"
              title="Send (↵)"
              aria-label="Send"
              className="ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-accent text-accent-ink transition hover:brightness-110 active:translate-y-px disabled:opacity-45 disabled:hover:brightness-100"
              disabled={empty}
              onClick={submit}
            >
              <Icon name="arrowUp" size={15} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      <ComposerFooter status={status} modeHint={MODE_HINT[mode]} tokensPerSecond={tokensPerSecond} />
      </div>
    </div>
  )
}

function rewindClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function RewindModal({
  checkpoints,
  selectedId,
  busy,
  error,
  onSelect,
  onClose,
  onRewind
}: {
  checkpoints: Checkpoint[]
  selectedId: string | null
  busy: boolean
  error: string | null
  onSelect: (id: string) => void
  onClose: () => void
  onRewind: () => void
}): React.JSX.Element {
  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  return (
    <div
      className="fixed inset-0 z-20 flex items-center justify-center bg-overlay"
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div
        className="corner-marks w-[440px] rounded-2xl border border-line bg-surface p-5 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="text-[15px] font-semibold tracking-tight">Rewind</div>
        <p className="mt-1 text-[12.5px] text-muted">
          Restores files to that turn and drops later messages.
        </p>
        {checkpoints.length === 0 ? (
          <div className="mt-4 rounded-lg border border-line bg-canvas px-3 py-3 text-[12.5px] text-muted">
            No checkpoints yet. Send a message so the agent can snapshot the tree first.
          </div>
        ) : (
          <div className="mt-4 max-h-[320px] overflow-y-auto rounded-lg border border-line">
            {checkpoints.map((item) => {
              const active = item.id === selectedId
              const extra =
                item.files.length > 0
                  ? `${item.files.length} file${item.files.length === 1 ? '' : 's'}`
                  : item.kind !== 'files'
                    ? 'Full tree'
                    : 'Chat only'
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`flex w-full items-start justify-between gap-3 border-b border-line px-3 py-2.5 text-left last:border-b-0 ${
                    active ? 'bg-raised' : 'hover:bg-canvas'
                  }`}
                  onClick={() => onSelect(item.id)}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[13px] text-ink">{item.label}</div>
                    <div className="mt-0.5 font-mono text-[10px] text-muted">
                      {extra} · {item.kind === 'git' ? 'git' : item.kind === 'shadow' ? 'snapshot' : 'files'}
                    </div>
                  </div>
                  <div className="shrink-0 font-mono text-[10px] text-muted">
                    {rewindClock(item.createdAt)}
                  </div>
                </button>
              )
            })}
          </div>
        )}
        {error && <div className="mt-3 text-[12.5px] text-danger">{error}</div>}
        <div className="mt-5 flex justify-end gap-2">
          <button
            className="rounded-lg px-3 py-2 text-[12px] text-muted hover:text-ink"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-accent-ink hover:brightness-110 active:translate-y-px disabled:opacity-40"
            disabled={busy || !selectedId}
            onClick={onRewind}
          >
            {busy ? 'Rewinding…' : 'Rewind to here'}
          </button>
        </div>
      </div>
    </div>
  )
}
