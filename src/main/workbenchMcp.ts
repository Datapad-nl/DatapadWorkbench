import type { ServerResponse } from 'http'
import { getBrowserState, requestShowBrowser, stopBrowser } from './browser'
import {
  back,
  click,
  consoleLog,
  evaluate,
  forward,
  navigate,
  press,
  reload,
  screenshot,
  snapshot,
  type,
  waitFor,
  type Target
} from './browserDrive'
import { transcribeYoutube } from './youtube'
import {
  askBotFromChat,
  cancelProjectSchedule,
  delegateTask,
  handoffChat,
  joinMeetingFromChat,
  listProjectChats,
  listUserProjects,
  meetingChatFromBot,
  meetingLeaveFromBot,
  meetingPictureFromBot,
  meetingShareFromBot,
  meetingStopShareFromBot,
  notifyFromBot,
  offersJoinMeeting,
  offersMeetingChat,
  nudgeWorker,
  readProjectChat,
  scheduleTask,
  setFollowUp,
  startProjectChat,
  waitForDelegate
} from './chatTools'
import { linkPr, prStatus, unlinkCallerPr } from './pullRequests'
import { cancelSecret, requestSecret, waitForSecret } from './secretTools'
import { designPdf, validateDesign } from './design'
import { getChat, saveAttachment } from './store'
import { showVisual } from './visuals'
import {
  BOT_RUN_TOOLS,
  BROWSER_TOOLS,
  MEETING_TOOLS,
  PROJECT_CHAT_TOOLS,
  WORKBENCH_TOOLS,
  type McpTool
} from './workbenchMcpTools'

/**
 * The Workbench's own MCP servers, served over streamable HTTP from the main process. The agents connect to
 * them by URL, so no helper process runs Electron as Node. Each chat has its own token, and a tool acts for
 * the chat its token was given to: nothing in a call can name another chat.
 */

export type Toolset = 'browser' | 'workbench'
type Args = Record<string, unknown>
type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args }

/** How often a long tool call sends a comment down its stream, so no client or proxy takes it for dead. */
const KEEPALIVE_MS = 15_000

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function targetOf(args: Args): Target | null {
  const target: Target = { ref: num(args.ref), selector: str(args.selector), text: str(args.text) }
  return target.ref == null && !target.selector && !target.text ? null : target
}

/** Resolves when `signal` aborts, so a wait in progress ends at a cancel rather than after it. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error('Cancelled'))
    signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
  })
}

async function delegate(
  start: Promise<unknown>,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const cancel = aborted(signal)
  cancel.catch(() => undefined)
  const started = (await Promise.race([start, cancel])) as { chatId: string; title?: string; model?: string }
  while (!signal.aborted) {
    const result = (await Promise.race([waitForDelegate({ chatId: started.chatId, ms: 60_000 }), cancel])) as {
      done?: boolean
    }
    if (result.done) return { ...result, chatId: started.chatId, title: started.title, model: started.model }
  }
  throw new Error('Cancelled')
}

async function secret(args: Args, from: string, signal: AbortSignal): Promise<unknown> {
  const { requestId } = await requestSecret({ ...args, from })
  const cancel = aborted(signal)
  cancel.catch(() => undefined)
  try {
    while (!signal.aborted) {
      const result = await Promise.race([waitForSecret({ requestId, ms: 60_000 }), cancel])
      if (result.done) return result
    }
    throw new Error('Cancelled')
  } finally {
    // The turn moved on without an answer: the password field closes and nothing is saved.
    if (signal.aborted) cancelSecret({ requestId })
  }
}

async function workbenchTool(name: string, args: Args, from: string, signal: AbortSignal): Promise<unknown> {
  if (name === 'validate_design' || name === 'export_pdf') {
    const owner = await getChat(from)
    if (name === 'validate_design') return validateDesign(owner, args.source)
    const { bytes, system, warnings } = await designPdf(owner, args.title, args.body, signal)
    const { path } = await saveAttachment({ chatId: from, name: 'Report.pdf', mimeType: 'application/pdf', bytes })
    return { path, system, warnings }
  }
  if (name === 'show_visual') {
    const html = str(args.html)
    if (!html?.trim()) throw new Error('Pass the HTML to show.')
    await showVisual(from, html, str(args.title))
    return { shown: true }
  }
  if (name === 'delegate') return delegate(delegateTask({ ...args, from }), signal)
  if (name === 'nudge') return delegate(nudgeWorker({ ...args, from }), signal)
  if (name === 'list_projects') return listUserProjects(from)
  if (name === 'list_chats') return listProjectChats(from, args.project)
  if (name === 'read_chat') return readProjectChat({ ...args, from })
  if (name === 'start_chat') return startProjectChat({ ...args, from })
  if (name === 'handoff') return handoffChat({ ...args, from })
  if (name === 'schedule_task') return scheduleTask({ ...args, from })
  if (name === 'cancel_schedule') return cancelProjectSchedule({ ...args, from })
  if (name === 'join_meeting') return joinMeetingFromChat({ ...args, from })
  if (name === 'link_pr') return linkPr({ ...args, from })
  if (name === 'pr_status') return prStatus({ ...args, from })
  if (name === 'unlink_pr') return unlinkCallerPr({ from })
  if (name === 'request_secret') return secret(args, from, signal)
  if (name === 'ask_bot') {
    // A Stop ends the wait; the bot still finishes and its answer reaches the agent with the next prompt.
    const cancel = aborted(signal)
    cancel.catch(() => undefined)
    return Promise.race([askBotFromChat({ ...args, from }, signal), cancel])
  }
  if (name === 'notify') return notifyFromBot({ ...args, from })
  if (name === 'follow_up') return setFollowUp({ ...args, from })
  if (name === 'meeting_chat') return meetingChatFromBot({ ...args, from })
  if (name === 'meeting_picture') return meetingPictureFromBot({ ...args, from })
  if (name === 'meeting_share') return meetingShareFromBot({ ...args, from })
  if (name === 'meeting_stop_share') return meetingStopShareFromBot({ ...args, from })
  if (name === 'meeting_leave') return meetingLeaveFromBot({ ...args, from })
  throw new Error(`Unknown tool: ${name}`)
}

/**
 * The workbench tools of a chat: a bot's own chat also has the tools of its unattended runs, and the Notetaker's
 * the meeting chat while it acts on instructions in a meeting. The Notetaker's chats are not offered join_meeting.
 */
async function workbenchTools(chatId: string): Promise<McpTool[]> {
  const chat = await getChat(chatId).catch(() => null)
  const common =
    chat && !(await offersJoinMeeting(chat)) ? WORKBENCH_TOOLS.filter((tool) => tool.name !== 'join_meeting') : WORKBENCH_TOOLS
  // A bot's own chat asks other bots. A run another chat asked answers there and asks no bots on, so asking cannot loop.
  if (chat?.botId && !chat.projectId && !chat.replyTo) {
    const meeting = (await offersMeetingChat(chat)) ? MEETING_TOOLS : []
    return [...common, ...PROJECT_CHAT_TOOLS, ...BOT_RUN_TOOLS, ...meeting]
  }
  return chat?.botId ? common : [...common, ...PROJECT_CHAT_TOOLS]
}

/** The browser page a chat drives: its project's, or for a bot's own chat, the bot's. */
async function browserScope(chatId: string): Promise<string> {
  const chat = await getChat(chatId)
  if (chat.projectId) return chat.projectId
  if (chat.botId) return `bot:${chat.botId}`
  throw new Error('This chat has no project, so it has no browser page.')
}

async function browserTool(name: string, args: Args, scope: string): Promise<unknown> {
  if (name === 'get_state') return getBrowserState(scope)
  if (name === 'navigate') {
    requestShowBrowser(scope)
    return navigate(scope, String(args.url ?? ''))
  }
  if (name === 'back') {
    requestShowBrowser(scope)
    return back(scope)
  }
  if (name === 'forward') {
    requestShowBrowser(scope)
    return forward(scope)
  }
  if (name === 'reload') return reload(scope)
  if (name === 'stop') return stopBrowser(scope)
  if (name === 'screenshot') return screenshot(scope)
  if (name === 'snapshot') return snapshot(scope, num(args.maxChars))
  if (name === 'click') {
    const target = targetOf(args)
    if (!target) throw new Error('Pass ref, selector or text')
    return click(scope, target)
  }
  if (name === 'type') {
    const field = targetOf({ ref: args.ref, selector: args.selector, text: args.field })
    return type(scope, field, typeof args.text === 'string' ? args.text : '', args.clear === true)
  }
  if (name === 'press') return press(scope, str(args.key) ?? '', Array.isArray(args.modifiers) ? args.modifiers.map(String) : [])
  if (name === 'wait_for') return waitFor(scope, str(args.selector), str(args.text), num(args.timeoutMs))
  if (name === 'evaluate') return { result: await evaluate(scope, str(args.expression) ?? 'undefined') }
  if (name === 'console') return consoleLog(scope, str(args.level), num(args.limit))
  if (name === 'transcribe_youtube') return transcribeYoutube(String(args.url ?? ''), str(args.lang))
  throw new Error(`Unknown tool: ${name}`)
}

function snapshotText(data: {
  title?: string
  url?: string
  text?: string
  elements?: Array<{
    ref: number
    role: string
    name: string
    value?: string
    checked?: boolean
    disabled?: boolean
    offscreen?: boolean
  }>
}): string {
  const lines = [`${data.title || '(no title)'} — ${data.url}`, '', data.text || '(no text)', '', 'Elements:']
  for (const el of data.elements ?? []) {
    let line = `[${el.ref}] ${el.role} "${el.name}"`
    if (el.value !== undefined) line += ` value="${el.value}"`
    if (el.checked !== undefined) line += el.checked ? ' (checked)' : ' (unchecked)'
    if (el.disabled) line += ' (disabled)'
    if (el.offscreen) line += ' (scrolled out of view)'
    lines.push(line)
  }
  if (!data.elements?.length) lines.push('(none)')
  return lines.join('\n')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toContent(name: string, data: any): Array<Record<string, unknown>> {
  if (name === 'screenshot') {
    return [
      { type: 'image', data: data.png, mimeType: 'image/png' },
      { type: 'text', text: `${data.width}×${data.height}` }
    ]
  }
  if (name === 'snapshot') return [{ type: 'text', text: snapshotText(data) }]
  if (name === 'show_visual') return [{ type: 'text', text: 'Shown in the chat.' }]
  if (name === 'delegate' || name === 'nudge') {
    const head = `${data.title} (${data.chatId})${data.model ? ` on ${data.model}` : ''}${data.worktreeBranch ? ` on branch ${data.worktreeBranch}` : ''}`
    if (data.error) return [{ type: 'text', text: `${head} stopped: ${data.error}\n\n${data.answer ?? ''}`.trim() }]
    return [{ type: 'text', text: `${head} finished.\n\n${data.answer || '(no answer)'}` }]
  }
  if (
    name === 'read_chat' ||
    name === 'ask_bot' ||
    name === 'link_pr' ||
    name === 'pr_status' ||
    name === 'request_secret' ||
    name === 'join_meeting'
  ) {
    return [{ type: 'text', text: data.text }]
  }
  return [{ type: 'text', text: JSON.stringify(data, null, 2) }]
}

/** Tool calls in flight, by token and request id, so a `notifications/cancelled` can stop one. */
const running = new Map<string, AbortController>()

/** Runs one tool for `chatId` and gives the MCP result. A failed tool is a result too, marked as an error. */
export async function callTool(
  toolset: Toolset,
  chatId: string,
  name: string,
  args: Args,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  try {
    const data =
      toolset === 'workbench'
        ? await workbenchTool(name, args, chatId, signal)
        : await browserTool(name, args, await browserScope(chatId))
    return { content: toContent(name, data) }
  } catch (error) {
    return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

/**
 * Answers one POST of the MCP streamable HTTP transport. A tool call is answered as an event stream that
 * stays open while the tool runs (a delegate can run for hours) and carries the result as its one message.
 */
export async function handleMcp(
  res: ServerResponse,
  binding: { token: string; chatId: string },
  toolset: Toolset,
  body: unknown
): Promise<void> {
  // Batches left the protocol in 2025-06-18, and no client of ours sends one.
  if (Array.isArray(body)) {
    sendJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } })
    return
  }
  const message = (body && typeof body === 'object' ? body : {}) as JsonRpc
  const { id, method, params } = message
  const reply = (result: unknown): void => sendJson(res, 200, { jsonrpc: '2.0', id, result })

  if (method === 'initialize') {
    reply({
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: toolset === 'workbench' ? 'workbench' : 'workbench-browser', version: '0.2.0' }
    })
    return
  }
  if (method === 'notifications/cancelled') {
    running.get(`${binding.token}:${toolset}:${String(params?.requestId)}`)?.abort()
  }
  // Notifications and responses get no answer of their own.
  if (id === undefined || id === null) {
    res.writeHead(202).end()
    return
  }
  if (method === 'ping') return reply({})
  if (method === 'tools/list') {
    return reply({ tools: toolset === 'workbench' ? await workbenchTools(binding.chatId) : BROWSER_TOOLS })
  }
  if (method !== 'tools/call') {
    sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } })
    return
  }

  // Each toolset is its own connection with its own request ids.
  const key = `${binding.token}:${toolset}:${String(id)}`
  const abort = new AbortController()
  running.set(key, abort)
  // A client that hangs up has given up on the call.
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  res.flushHeaders()
  // A comment keeps the socket open but is no message, so a client's idle timer runs on. Claude Code aborts
  // a silent call after 300 s, so a call that asks for progress also gets a progress notification each tick.
  const meta = params?._meta as { progressToken?: unknown } | undefined
  const progressToken =
    typeof meta?.progressToken === 'string' || typeof meta?.progressToken === 'number' ? meta.progressToken : undefined
  let progress = 0
  const keepalive = setInterval(() => {
    if (abort.signal.aborted || res.writableEnded) return
    res.write(': keepalive\n\n')
    if (progressToken === undefined) return
    progress += 1
    const note = { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress } }
    res.write(`event: message\ndata: ${JSON.stringify(note)}\n\n`)
  }, KEEPALIVE_MS)
  try {
    const name = typeof params?.name === 'string' ? params.name : ''
    const args = params?.arguments && typeof params.arguments === 'object' ? (params.arguments as Args) : {}
    const result = await callTool(toolset, binding.chatId, name, args, abort.signal)
    // A cancelled request gets no reply.
    if (!abort.signal.aborted) res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`)
  } finally {
    clearInterval(keepalive)
    if (running.get(key) === abort) running.delete(key)
    res.end()
  }
}
