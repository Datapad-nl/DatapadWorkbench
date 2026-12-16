import { useEffect, useState } from 'react'
import {
  CLAUDE_MODELS,
  DEFAULT_MODEL,
  REASONING_EFFORTS,
  chatProviderChoices,
  chatProviderOf,
  grokModelChoices,
  grokModelEfforts,
  normalizeReasoningEffort,
  providerModelKey,
  reasoningEffortLabel,
  type Bot,
  type ChatAgent,
  type ClaudeOptions,
  type DefaultBotAvatar,
  type ReasoningEffort
} from '../../../shared/types'
import { BOT_TOOLS, WORKBENCH_MCP_SERVERS, mcpServerTool, toolsForAgent } from '../../../shared/botTools'
import { BotAvatar, useBots } from '../bots'
import { BotChief } from './BotChief'
import { BotDocuments } from './BotDocuments'
import { BotMemory } from './BotMemory'
import { BotSchedules } from './BotSchedules'
import { BotSkills } from './BotSkills'
import { useWorkspace, type BotTab } from '../workspace'
import { IconButton } from './icons'
import { Toggle } from './Toggle'

function errorText(error: unknown, fallback: string): string {
  // IPC errors arrive as "Error invoking remote method '…': Error: <message>".
  const message = error instanceof Error ? error.message : ''
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') || fallback
}

type Draft = {
  name: string
  agent: ChatAgent
  model: string
  effort: string
  conciseReplies: boolean
  instructions: string
  allowedTools: string
  mcpServers: string
}

function draftOf(bot: Bot): Draft {
  return {
    name: bot.name,
    agent: bot.agent,
    model: bot.model,
    effort: bot.effort,
    conciseReplies: bot.conciseReplies,
    instructions: bot.instructions,
    allowedTools: bot.allowedTools.join('\n'),
    mcpServers: bot.mcpServers.join('\n')
  }
}

const field =
  'mt-1 w-full rounded-lg border border-line bg-canvas px-3 py-2 text-[13px] text-ink outline-none focus:border-accent/60'

/** The title bar of a bot's window, with its Chat and Settings tabs. */
export function BotHeader({ bot }: { bot: Bot }): React.JSX.Element {
  const { showSidebar, setShowSidebar, openBot, botTab, showKnowledge, setShowKnowledge } = useWorkspace()
  return (
    <header className="drag flex h-titlebar shrink-0 items-center gap-2 border-b border-line bg-canvas px-3">
      {!showSidebar && (
        <div className="flex shrink-0 items-center pl-traffic">
          <IconButton icon="sidebar" label="Show sidebar" onClick={() => setShowSidebar(true)} />
        </div>
      )}
      <BotAvatar bot={bot} size={18} />
      <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
        <span className="text-muted">Bots</span>
        <span className="text-faint">/</span>
        <span className="truncate font-semibold text-ink">{bot.name}</span>
      </div>
      <div className="no-drag ml-3 flex shrink-0 gap-0.5 rounded-[7px] bg-surface p-0.5">
        {(
          [
            ['chat', 'Chat'],
            ['settings', 'Settings']
          ] as Array<[BotTab, string]>
        ).map(([tab, label]) => (
          <button
            key={tab}
            type="button"
            data-testid={`bot-tab-${tab}`}
            aria-pressed={botTab === tab}
            className={`rounded-[5px] px-3 py-[3px] text-[12px] ${
              botTab === tab ? 'bg-raised text-ink' : 'text-muted hover:text-ink'
            }`}
            onClick={() => openBot(bot.id, tab)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex-1" />
      {/* The Notetaker's meeting notes, in the knowledge pane a project's chat opens the same way. */}
      {bot.notetaker && (
        <IconButton
          icon="book"
          label={`${showKnowledge ? 'Hide' : 'Show'} Knowledge`}
          testId="open-knowledge"
          active={showKnowledge}
          onClick={() => setShowKnowledge(!showKnowledge)}
        />
      )}
      <IconButton icon="close" label="Close bot" onClick={() => openBot(null)} />
    </header>
  )
}

/** The Settings tab of a bot's window. */
export function BotPage({ bot }: { bot: Bot }): React.JSX.Element {
  const { settings, openBot, chats, deleteChat } = useWorkspace()
  const { updateBot, deleteBot, pickAvatar, setDefaultAvatar, clearAvatar } = useBots()
  const [draft, setDraft] = useState<Draft>(() => draftOf(bot))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [claudeOptions, setClaudeOptions] = useState<ClaudeOptions | null>(null)
  const [codexOptions, setCodexOptions] = useState<ClaudeOptions | null>(null)
  const [mcpNames, setMcpNames] = useState<string[]>([])
  const [otherTool, setOtherTool] = useState('')
  const [defaultAvatars, setDefaultAvatars] = useState<DefaultBotAvatar[] | null>(null)
  const [choosingAvatar, setChoosingAvatar] = useState(false)

  // The MCP servers from Settings that are switched on, next to the Workbench's own.
  useEffect(() => {
    void window.workbench.getMcpServers().then((servers) =>
      setMcpNames(Object.keys(servers).filter((name) => !servers[name].disabled))
    )
  }, [])

  // Another bot opened, or this one changed elsewhere: start from what is saved.
  // A new count of unread messages changes the bot too, and must not throw away an edit.
  const savedKey = JSON.stringify(draftOf(bot))
  useEffect(() => {
    setDraft(JSON.parse(savedKey) as Draft)
    setError(null)
  }, [bot.id, savedKey])

  // The grid of bundled avatars closes when another bot opens.
  useEffect(() => {
    setChoosingAvatar(false)
  }, [bot.id])

  const toggleDefaultAvatars = (): void => {
    setChoosingAvatar((open) => !open)
    if (!defaultAvatars) void window.workbench.listDefaultBotAvatars().then(setDefaultAvatars).catch(() => setDefaultAvatars([]))
  }

  const saved = draftOf(bot)
  const dirty = (Object.keys(draft) as Array<keyof Draft>).some((key) => draft[key] !== saved[key])

  // Claude Code names the models this plan offers, and each model has its own effort levels.
  const onClaude = draft.agent === 'claude'
  useEffect(() => {
    if (!onClaude) return
    let cancelled = false
    void window.workbench.getClaudeOptions(draft.model).then((options) => {
      if (!cancelled && options) setClaudeOptions(options)
    })
    return () => {
      cancelled = true
    }
  }, [onClaude, draft.model])

  // Codex names the models this plan offers too.
  const onCodex = draft.agent === 'codex'
  useEffect(() => {
    if (!onCodex) return
    let cancelled = false
    void window.workbench.getCodexOptions().then((options) => {
      if (!cancelled && options) setCodexOptions(options)
    })
    return () => {
      cancelled = true
    }
  }, [onCodex])

  const providers = settings?.providers ?? []
  const grokDefault = settings?.model ?? ''
  const grokChoices = grokModelChoices(settings?.grokCli.models ?? [], providers)
  const grokOwn = grokModelChoices(settings?.grokCli.models ?? [], [])
  // Claude, Grok or a provider. Without a model of its own the bot runs on Settings' model, and so on its provider.
  const runsOn = chatProviderOf(draft.agent, draft.model || grokDefault, providers)
  // Default is Settings' model: Grok lists it while that model is one of Grok's own. A provider lists its models only.
  const grokDefaultOwn = !grokDefault.startsWith('wb-')
  const models: Array<{ value: string; label: string }> = onClaude
    ? (claudeOptions?.models.map((option) => ({ value: option.value, label: option.name })) ?? CLAUDE_MODELS)
    : onCodex
      ? (codexOptions?.models.map((option) => ({ value: option.value, label: option.name })) ?? [
          { value: '', label: 'Default' }
        ])
      : [
          ...(runsOn.provider || !grokDefaultOwn ? [] : [{ value: '', label: 'Default' }]),
          ...grokModelChoices(runsOn.provider ? [] : (settings?.grokCli.models ?? []), runsOn.provider ? [runsOn.provider] : []).map(
            (choice) => ({ value: choice.value, label: choice.name })
          )
        ]
  // On a provider with no model of its own, the bot shows the model it runs on: Settings' when listed, else the first.
  const providerModels = runsOn.provider ? grokModelChoices([], [runsOn.provider]).map((choice) => choice.value) : []
  const shownModel =
    draft.model || (providerModels.includes(grokDefault) ? grokDefault : (providerModels[0] ?? ''))
  const modelKnown = models.some((option) => option.value === shownModel)
  const efforts: readonly ReasoningEffort[] = onClaude
    ? (claudeOptions?.efforts ?? REASONING_EFFORTS)
    : onCodex
      ? codexOptions?.efforts.length
        ? codexOptions.efforts
        : REASONING_EFFORTS
      : grokModelEfforts(grokChoices, draft.model || (settings?.model ?? ''))
  const noEffort = !onClaude && !onCodex && efforts.length === 0
  const draftEffort = normalizeReasoningEffort(draft.effort)
  const settingEffort = settings?.effort ? `, ${reasoningEffortLabel(settings.effort)}` : ''

  const allowed = draft.allowedTools ? draft.allowedTools.split('\n') : []
  const agentTools = BOT_TOOLS.flatMap((tool) => {
    const name = tool[draft.agent]
    return name ? [{ name, label: tool.label }] : []
  })
  const servers = draft.mcpServers ? draft.mcpServers.split('\n') : []
  // Only the servers the bot gets can have their tools approved.
  const serverTools = [...WORKBENCH_MCP_SERVERS, ...mcpNames.filter((name) => servers.includes(name))].map((server) => ({
    name: mcpServerTool(server),
    label: server
  }))
  const listed = new Set([...agentTools, ...serverTools].map((tool) => tool.name))
  const otherTools = allowed.filter((name) => !listed.has(name))

  function setAllowed(tools: string[]): void {
    edit({ allowedTools: [...new Set(tools)].join('\n') })
  }

  function setServer(name: string, on: boolean): void {
    edit({
      mcpServers: (on ? [...servers, name] : servers.filter((item) => item !== name)).join('\n'),
      // A server the bot no longer gets has no tools left to approve.
      ...(on ? {} : { allowedTools: allowed.filter((tool) => tool !== mcpServerTool(name)).join('\n') })
    })
  }

  function addOtherTool(): void {
    const name = otherTool.trim()
    if (name) setAllowed([...allowed, name])
    setOtherTool('')
  }

  function edit(patch: Partial<Draft>): void {
    setDraft((current) => ({ ...current, ...patch }))
  }

  async function run(action: () => Promise<unknown>, fallback: string): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (caught) {
      setError(errorText(caught, fallback))
    } finally {
      setBusy(false)
    }
  }

  function save(): Promise<void> {
    return run(
      () =>
        updateBot({
          id: bot.id,
          name: draft.name,
          agent: draft.agent,
          model: draft.model,
          effort: draft.effort || null,
          conciseReplies: draft.conciseReplies,
          instructions: draft.instructions,
          allowedTools: allowed,
          mcpServers: servers
        }),
      'Could not save the bot'
    )
  }

  return (
    <section className="night-pane relative flex min-w-[320px] flex-1 flex-col bg-surface" data-testid="bot-page">
      <BotHeader bot={bot} />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[620px] flex-col gap-5 px-6 py-8">
          <div className="flex flex-col items-center gap-3">
            <BotAvatar bot={bot} size={96} />
            <div className="text-[17px] font-medium text-ink">{bot.name}</div>
            <div className="flex gap-2">
              <button
                className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50"
                disabled={busy}
                onClick={() => void run(() => pickAvatar(bot.id), 'Could not set the avatar')}
              >
                Upload image
              </button>
              <button
                data-testid="bot-default-avatars-toggle"
                className="rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50"
                disabled={busy}
                onClick={toggleDefaultAvatars}
              >
                Choose from defaults
              </button>
              {bot.avatar && (
                <button
                  className="rounded-md px-2.5 py-1 text-[12px] text-muted hover:text-ink disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void run(() => clearAvatar(bot.id), 'Could not remove the avatar')}
                >
                  Remove
                </button>
              )}
            </div>
            {choosingAvatar && (
              <div data-testid="bot-default-avatars" className="flex flex-wrap justify-center gap-2">
                {(defaultAvatars ?? []).map((avatar) => (
                  <button
                    key={avatar.name}
                    title={avatar.label}
                    aria-label={avatar.label}
                    className="h-14 w-14 overflow-hidden rounded-full border border-line hover:border-line-strong hover:ring-2 hover:ring-line-strong disabled:opacity-50"
                    disabled={busy}
                    onClick={() => {
                      setChoosingAvatar(false)
                      void run(() => setDefaultAvatar(bot.id, avatar.name), 'Could not set the avatar')
                    }}
                  >
                    <img src={avatar.url} alt="" className="h-full w-full object-cover" />
                  </button>
                ))}
              </div>
            )}
            <div className="text-[11px] text-faint">SVG (animated too), PNG, APNG, JPEG, GIF or WebP, up to 5 MB</div>
          </div>

          <label className="block text-[12px] text-muted">
            Name
            <input
              data-testid="bot-name"
              value={draft.name}
              onChange={(event) => edit({ name: event.target.value })}
              className={field}
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="text-[12px] text-muted">Provider</div>
              <div className="mt-1 flex flex-wrap rounded-md bg-canvas p-0.5">
                {chatProviderChoices(providers).map((choice) => (
                  <button
                    key={choice.key}
                    type="button"
                    data-testid={`bot-provider-${choice.key}`}
                    aria-pressed={runsOn.key === choice.key}
                    className={`flex-1 whitespace-nowrap rounded px-2.5 py-1.5 text-[12px] ${
                      runsOn.key === choice.key ? 'bg-raised text-ink' : 'text-muted hover:text-ink'
                    }`}
                    onClick={() => {
                      if (runsOn.key === choice.key) return
                      // A provider starts on its first model; Grok on Default, or its first model while Settings is on a provider.
                      const model = choice.provider
                        ? providerModelKey(choice.provider.id, choice.provider.models[0].id)
                        : choice.agent === 'grok' && !grokDefaultOwn
                          ? (grokOwn[0]?.value ?? DEFAULT_MODEL)
                          : ''
                      edit({
                        agent: choice.agent,
                        model,
                        allowedTools: toolsForAgent(allowed, draft.agent, choice.agent).join('\n')
                      })
                    }}
                  >
                    {choice.name}
                  </button>
                ))}
              </div>
            </div>
            <label className="block text-[12px] text-muted">
              Model
              <select
                data-testid="bot-model"
                value={shownModel}
                onChange={(event) => edit({ model: event.target.value })}
                className={field}
              >
                {modelKnown ? null : <option value={shownModel}>{shownModel}</option>}
                {models.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-[12px] text-muted">
              Effort
              <select
                data-testid="bot-effort"
                value={draft.effort}
                disabled={noEffort}
                onChange={(event) => edit({ effort: event.target.value })}
                className={`${field} disabled:opacity-50`}
              >
                <option value="">{`As in Settings${settingEffort}`}</option>
                {draftEffort && !efforts.includes(draftEffort) && (
                  <option value={draftEffort}>{reasoningEffortLabel(draftEffort)}</option>
                )}
                {efforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {reasoningEffortLabel(effort)}
                  </option>
                ))}
              </select>
              {noEffort && <span className="mt-1 block text-[11px] text-faint">This model takes no effort setting.</span>}
            </label>
          </div>

          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-[12px] text-muted">Short replies</div>
              <span className="mt-1 block text-[11px] text-faint">
                The bot answers briefly: the result first, steps numbered, one question at the end. Holds for runs
                started after the change.
              </span>
            </div>
            <Toggle
              label="Short replies"
              testId="bot-conciseReplies"
              on={draft.conciseReplies}
              onClick={() => edit({ conciseReplies: !draft.conciseReplies })}
            />
          </div>

          <label className="block text-[12px] text-muted">
            Instructions
            <textarea
              data-testid="bot-instructions"
              value={draft.instructions}
              rows={8}
              placeholder="Who this bot is, what it does and how it answers."
              onChange={(event) => edit({ instructions: event.target.value })}
              className={`${field} resize-y leading-5`}
            />
          </label>

          <div data-testid="bot-mcp-servers">
            <div className="text-[12px] text-muted">Connectors (MCP servers) it can use</div>
            <div className="mt-1 rounded-lg border border-line bg-canvas px-3 py-2">
              {mcpNames.length === 0 ? (
                <div className="py-1 text-[12px] text-faint">No MCP servers are switched on in Settings.</div>
              ) : (
                <div className="grid grid-cols-2 gap-x-4">
                  {mcpNames.map((name) => (
                    <label
                      key={name}
                      className="flex min-w-0 cursor-pointer items-center gap-2 py-1 text-[12.5px] text-ink-2 hover:text-ink"
                    >
                      <input
                        type="checkbox"
                        className="shrink-0 accent-accent"
                        checked={servers.includes(name)}
                        onChange={(event) => setServer(name, event.target.checked)}
                      />
                      <span className="truncate">{name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <span className="mt-1 block text-[11px] text-faint">
              Only these, from Settings, next to the Workbench&apos;s own browser and workbench servers.
              {draft.agent === 'claude' && ' The servers in your own Claude Code config are left out.'}
            </span>
          </div>

          <div data-testid="bot-allowed-tools">
            <div className="text-[12px] text-muted">Tools it may use without asking</div>
            <div className="mt-1 rounded-lg border border-line bg-canvas px-3 py-2">
              {[
                { title: null, tools: agentTools },
                { title: 'MCP servers, with all their tools', tools: serverTools }
              ].map((group) => (
                <div key={group.title ?? 'agent'}>
                  {group.title && <div className="mb-0.5 mt-2.5 text-[11px] text-faint">{group.title}</div>}
                  <div className="grid grid-cols-2 gap-x-4">
                    {group.tools.map((tool) => (
                      <label
                        key={tool.name}
                        className="flex min-w-0 cursor-pointer items-center gap-2 py-1 text-[12.5px] text-ink-2 hover:text-ink"
                      >
                        <input
                          type="checkbox"
                          className="shrink-0 accent-accent"
                          checked={allowed.includes(tool.name)}
                          onChange={(event) =>
                            setAllowed(
                              event.target.checked
                                ? [...allowed, tool.name]
                                : allowed.filter((name) => name !== tool.name)
                            )
                          }
                        />
                        <span className="truncate">{tool.label}</span>
                        <span className="truncate font-mono text-[11px] text-faint">{tool.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
              <div className="mb-0.5 mt-2.5 text-[11px] text-faint">Other tools</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {otherTools.map((name) => (
                  <span
                    key={name}
                    className="flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 font-mono text-[11px] text-ink-2"
                  >
                    {name}
                    <button
                      aria-label={`Remove ${name}`}
                      className="text-faint hover:text-ink"
                      onClick={() => setAllowed(allowed.filter((item) => item !== name))}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <input
                  data-testid="bot-other-tool"
                  value={otherTool}
                  placeholder="Tool name, e.g. mcp__github__create_issue"
                  onChange={(event) => setOtherTool(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') addOtherTool()
                  }}
                  onBlur={addOtherTool}
                  className="min-w-[200px] flex-1 bg-transparent py-0.5 font-mono text-[11.5px] text-ink outline-none placeholder:text-faint"
                />
              </div>
            </div>
            <span className="mt-1 block text-[11px] text-faint">
              Anything else waits and asks you with a notification.
            </span>
          </div>

          <BotMemory bot={bot} />

          <BotDocuments bot={bot} />

          <BotSkills bot={bot} />

          {bot.chief && <BotChief bot={bot} />}

          <BotSchedules bot={bot} />

          <div className="rounded-lg border border-line bg-canvas px-3 py-2.5">
            <div className="text-[12px] text-muted">Folder</div>
            <div className="mt-0.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-2" title={bot.folder}>
                {bot.folder}
              </span>
              <button
                className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11.5px] text-ink-2 hover:border-line-strong hover:text-ink"
                onClick={() => void run(() => window.workbench.openBotFolder(bot.id), 'Could not open the folder')}
              >
                Open
              </button>
            </div>
            <div className="mt-1 text-[11px] text-faint">
              Its skills are saved as <span className="font-mono">skills/&lt;name&gt;/SKILL.md</span> here, and its
              memory in <span className="font-mono">memory/</span>, and its documents in{' '}
              <span className="font-mono">documents/</span>. Scripts or files a skill uses can go next to its SKILL.md.
            </div>
          </div>

          {error && <div className="text-[12px] text-danger">{error}</div>}

          <div className="flex items-center gap-2">
            {bot.chief ? (
              <span className="text-[11px] text-faint">The chief of staff cannot be deleted.</span>
            ) : (
              <button
                className="rounded-md px-2.5 py-1.5 text-[12px] text-muted hover:text-danger disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  if (
                    !confirm(
                      bot.notetaker
                        ? `Delete ${bot.name}?\n\nIts chats and schedules are deleted, and its folder goes to the Trash with its vault: every meeting note and transcript. While the notetaker is on, the next start of the app makes a new Notetaker with an empty vault.`
                        : `Delete ${bot.name}?\n\nIts chats and schedules are deleted, and its folder, with its skills and avatar, goes to the Trash.`
                    )
                  )
                    return
                  void run(async () => {
                    // Its own chat may not be in the list yet if it was made since the last refresh.
                    const ids = new Set(chats.filter((item) => item.botId === bot.id).map((item) => item.id))
                    if (bot.chatId) ids.add(bot.chatId)
                    for (const id of ids) await deleteChat(id)
                    await deleteBot(bot.id)
                    openBot(null)
                  }, 'Could not delete the bot')
                }}
              >
                Delete bot
              </button>
            )}
            <div className="flex-1" />
            {dirty && (
              <button
                className="rounded-md px-2.5 py-1.5 text-[12px] text-muted hover:text-ink"
                disabled={busy}
                onClick={() => setDraft(saved)}
              >
                Discard
              </button>
            )}
            <button
              data-testid="bot-save"
              className="rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-ink disabled:opacity-50"
              disabled={busy || !dirty || !draft.name.trim()}
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
