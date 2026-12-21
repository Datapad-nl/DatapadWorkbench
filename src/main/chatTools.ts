import type {
  Attachment,
  Bot,
  Chat,
  ChatAgent,
  ChatEvent,
  ChatSchedule,
  ChatSummary,
  ChatWake,
  FileMention,
  Project,
} from "../shared/types";
import { join, relative, sep } from "path";
import { runningAdmitted, type BuiltinAgent } from "../shared/builtinAgents";
import {
  CONDUCTOR_EDIT_REFUSED,
  NO_SUBAGENTS,
  isFileEditTool,
} from "../shared/conductor";
import { nextCronRun } from "../shared/cron";
import { handoffOpening } from "../shared/handoff";
import { plainReply } from "../shared/steps";
import { chatAgentLabel, normalizeChatAgent } from "../shared/types";
import {
  HEARTBEAT_FILE,
  PROBLEMS_FILE,
  STATUS_FILE,
  addBotProblem,
  addBotUnread,
  botMemoryFolder,
  clearBotUnread,
  ensureChiefBot,
  getBot,
  listBots,
  readBotMemoryFile,
  setBotChat,
} from "./bots";
import { hasOpenItems, promptForHeartbeat } from "./botPrompt";
import { botRun as runningBotRun, endBotRun, startBotRun } from "./botRuns";
import { addChatWorktree, dropWorktreeIfUnchanged } from "./git";
import { meetingChat, meetingChatText, meetingLeave, meetingScreen, type MeetingScreen } from "./meetingInstructions";
import { id, now } from "./ids";
import { joinMeetingNow } from "./notetaker";
import { setRunShownIn } from "./permissions";
import {
  createChat,
  getChat,
  getDefaultAgent,
  getMaxSubagents,
  getSubagentModel,
  listChats,
  listProjects,
  mutateChat,
  saveHandoff,
  workbenchModelFor,
} from "./store";

/**
 * The `workbench` MCP tools that reach other chats: delegate, nudge, list_chats,
 * read_chat, start_chat and the scheduled tasks. Turns run through the same path as a send from
 * the chat box, which ipc.ts hands over with `registerChatTools`.
 */

type SendTurn = (
  chatId: string,
  content: string,
  attachments?: Attachment[],
  mentions?: FileMention[],
) => Promise<{ chat: Chat; done: Promise<Chat | null> }>;

let sendTurn: SendTurn | null = null;
let emit: ((event: ChatEvent) => void) | null = null;
let streaming: (chatId: string) => boolean = () => false;
let builtinAgents: (chatId: string) => BuiltinAgent[] = () => [];
let notifyBot: (bot: Bot, chatId: string, text: string) => void = () => {};
let closeSession: (sessionId: string) => Promise<void> = async () => {};
let closeSessionIfIdle: (sessionId: string) => Promise<void> = async () => {};

// The streaming check is handed over too: importing grok.ts here would close an import cycle
// through acp.ts and browserAgent.ts, and grok.ts would then run before acp.ts is ready.
// Claude Code's own agents come the same way, for the same reason.
export function registerChatTools(input: {
  send: SendTurn;
  emit: (event: ChatEvent) => void;
  isStreaming: (chatId: string) => boolean;
  builtinAgents?: (chatId: string) => BuiltinAgent[];
  /** The system notification for a new message in a bot's chat. */
  notifyBot?: (bot: Bot, chatId: string, text: string) => void;
  /** Lets the agent drop a session a chat has moved on from. */
  closeSession?: (sessionId: string) => Promise<void>;
  /** Lets the agent drop a session nothing runs in any more. */
  closeSessionIfIdle?: (sessionId: string) => Promise<void>;
}): void {
  sendTurn = input.send;
  if (input.closeSession) closeSession = input.closeSession;
  if (input.closeSessionIfIdle) closeSessionIfIdle = input.closeSessionIfIdle;
  emit = input.emit;
  streaming = input.isStreaming;
  if (input.builtinAgents) builtinAgents = input.builtinAgents;
  if (input.notifyBot) notifyBot = input.notifyBot;
}

/** Whether a chat's turn is running. */
export function chatRunning(chatId: string): boolean {
  return streaming(chatId);
}

type Run = {
  done: Promise<void>;
  answer: string;
  error: string | null;
  finishedAt: number | null;
};

const runs = new Map<string, Run>();

/**
 * A turn Workbench sends a chat by itself once its running turn has ended, such as after a secret was
 * saved. It resolves with that turn's reply, or undefined when none was sent.
 */
const followUps = new Map<string, Promise<Chat | null | undefined>>();

export function expectFollowUp(
  chatId: string,
  reply: Promise<Chat | null | undefined>,
): void {
  followUps.set(chatId, reply);
  void reply.finally(() => {
    if (followUps.get(chatId) === reply) followUps.delete(chatId);
  });
}

/** The chat's reply once the turns Workbench sent after this one have ended too. */
async function afterFollowUps(
  chatId: string,
  reply: Chat | null,
): Promise<Chat | null> {
  for (let next = followUps.get(chatId); next && reply; next = followUps.get(chatId)) {
    const followed = await next;
    if (followUps.get(chatId) === next) followUps.delete(chatId);
    if (followed !== undefined) reply = followed;
  }
  return reply;
}
/** How long a finished run waits for its caller to collect the answer. */
const RUN_KEEP_MS = 30 * 60_000;

function pruneRuns(): void {
  const cutoff = Date.now() - RUN_KEEP_MS;
  for (const [chatId, run] of runs) {
    if (run.finishedAt !== null && run.finishedAt < cutoff) runs.delete(chatId);
  }
}

export async function callerChat(from: unknown): Promise<Chat> {
  if (typeof from !== "string" || !from)
    throw new Error("This chat is not known to Datapad Workbench.");
  return getChat(from);
}

export function emitChat(chat: Chat): void {
  emit?.({ type: "chat", chatId: chat.id, chat });
}

function agentOf(value: unknown): ChatAgent | undefined {
  return value === "grok" || value === "claude" || value === "codex" || value === "workbench"
    ? normalizeChatAgent(value)
    : undefined;
}

function localTime(iso: string | null | undefined): string | undefined {
  return iso ? new Date(iso).toString() : undefined;
}

/** Chats of the same project, or of the same bot. */
function sameOwner(a: Pick<Chat, "projectId" | "botId">, b: Pick<Chat, "projectId" | "botId">): boolean {
  return a.projectId === b.projectId && (a.botId ?? null) === (b.botId ?? null);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

async function openChat(
  from: Chat,
  input: { agent?: unknown; title?: unknown },
  fallbackTitle: string,
  worker?: { agent?: ChatAgent; model: string },
): Promise<Chat> {
  const title =
    typeof input.title === "string" && input.title.trim()
      ? clip(input.title.trim(), 80)
      : fallbackTitle;
  const chat = await createChat(from.projectId, {
    title,
    agent: worker?.agent ?? agentOf(input.agent),
    ...(worker ? { model: worker.model, parentChatId: from.id } : {}),
    // A bot's chat starts chats of the same bot.
    botId: from.botId,
  });
  emit?.({ type: "chat", chatId: chat.id, chat });
  return chat;
}

export async function send(
  chatId: string,
  content: string,
  attachments?: Attachment[],
  mentions?: FileMention[],
): Promise<{ done: Promise<Chat | null> }> {
  if (!sendTurn) throw new Error("Datapad Workbench is still starting.");
  return sendTurn(chatId, content, attachments, mentions);
}

/**
 * A bot asked with @ in a project chat or in another bot's own chat. The bot runs in a chat of its own,
 * in the project's folder next to the project's agent, or in its own folder when there is no project,
 * and its answer is posted in the asking chat once it is done.
 */
export async function askBot(input: {
  botId: string;
  fromChatId: string;
  content: string;
  attachments?: Attachment[];
  mentions?: FileMention[];
  /** The user's message addressed to the bot, which the chat's agent learns about with the answer. */
  question?: string;
  /** The chat's agent asked with ask_bot and waits: the answer is its tool result, unless it stopped waiting. */
  waiting?: AbortSignal;
}): Promise<string> {
  let name = "The bot";
  let runChatId = "";
  // The bot's "On it." in the asking chat, which its answer replaces.
  let ackId: string | undefined;
  try {
    const caller = await getChat(input.fromChatId);
    if (caller.botId && !isBotsOwn(caller)) throw new Error("Only a project chat or a bot's own chat can ask a bot.");
    if (caller.botId === input.botId) throw new Error("A bot cannot ask itself.");
    const bot = await getBot(input.botId);
    name = bot.name;
    const project = (await listProjects()).find(
      (item) => item.id === caller.projectId,
    );
    const from = project?.name ?? (caller.botId ? (await getBot(caller.botId)).name : "Project");
    const firstLine =
      input.content.trim().split("\n")[0] ||
      input.mentions?.[0]?.path ||
      "Question";
    const created = await createChat(caller.projectId, {
      botId: bot.id,
      agent: bot.agent,
      title: `${from}: ${clip(firstLine, 50)}`,
    });
    runChatId = created.id;
    const run = await mutateChat(created.id, (latest) => {
      latest.replyTo = caller.id;
      const last = caller.messages.at(-1);
      if (last) latest.askedAfter = last.id;
    });
    emitChat(run);
    // The user waits in the asking chat, so what the run needs from them is asked there.
    setRunShownIn(run.id, { chatId: caller.id, botName: bot.name });
    const { done } = await send(
      run.id,
      input.content,
      input.attachments,
      input.mentions,
    );
    // The user knows at once that the bot is on it; the answer takes this message's place.
    ackId = await postBotAnswer(input, name, runChatId, "On it.", false, { pending: true }).catch(
      () => undefined,
    );
    // A run that saved a secret goes on in a turn of its own: its answer is that turn's reply.
    const finished = await afterFollowUps(run.id, await done);
    const reply = finished?.messages.at(-1);
    const answer = !finished
      ? "The run was deleted before it answered."
      : reply?.role === "assistant"
        ? plainReply(reply.content) || "(empty answer)"
        : "(no answer)";
    await postBotAnswer(input, name, runChatId, answer, stillWaiting(input.waiting), { replace: ackId });
    return answer;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const answer = `Could not answer: ${reason}`;
    // Only a run that started went wrong for the bot itself.
    if (runChatId) await addBotProblem(input.botId, answer).catch(() => {});
    await postBotAnswer(input, name, runChatId, answer, stillWaiting(input.waiting), {
      replace: ackId,
    }).catch(() => {});
    return answer;
  } finally {
    if (runChatId) setRunShownIn(runChatId, null);
    if (runChatId) void releaseRunSession(runChatId);
  }
}

function stillWaiting(signal: AbortSignal | undefined): boolean {
  return !!signal && !signal.aborted;
}

/**
 * The ask_bot tool: the chat's agent asks a bot the user named in a message. The bot runs as it
 * does when the user asks it, its answer is posted in the asking chat, and the agent gets it back.
 */
export async function askBotFromChat(
  input: { from?: unknown; bot?: unknown; message?: unknown },
  signal: AbortSignal,
): Promise<{ text: string }> {
  const caller = await callerChat(input.from);
  if (caller.botId && !isBotsOwn(caller)) throw new Error("Only a project chat or a bot's own chat can ask a bot.");
  const wanted = typeof input.bot === "string" ? input.bot.trim().replace(/^@/, "") : "";
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!wanted) throw new Error("Pass the name of the bot to ask.");
  if (!message) throw new Error("Pass the message for the bot.");
  const bots = await listBots();
  const bot =
    bots.find((item) => item.name.trim().toLowerCase() === wanted.toLowerCase()) ??
    bots.find((item) => item.id === wanted);
  if (!bot) {
    const names = bots.map((item) => item.name).join(", ");
    throw new Error(`No bot is named ${wanted}. ${names ? `The bots are: ${names}.` : "There are no bots."}`);
  }
  if (bot.id === caller.botId) throw new Error(`You are ${bot.name}: a bot cannot ask itself.`);
  const answer = await askBot({ botId: bot.id, fromChatId: caller.id, content: message, waiting: signal });
  return { text: `${bot.name} answered:\n\n${answer}` };
}

/**
 * `delivered`: the chat's own agent wrote it, so its next prompt need not bring it. `pending`: the
 * bot's acknowledgement, no answer yet. `replace`: the acknowledgement this answer takes the place
 * of. While it is the chat's last message the answer takes its place and time; after newer messages
 * it is removed and the answer is posted last, so it is not missed up in the history. Returns the
 * id of the message that holds the answer.
 */
async function postBotAnswer(
  input: { botId: string; fromChatId: string; question?: string },
  name: string,
  runChatId: string,
  content: string,
  delivered = false,
  options: { pending?: boolean; replace?: string } = {},
): Promise<string> {
  const question = input.question?.trim();
  const fromBot = {
    botId: input.botId,
    name,
    runChatId,
    ...(question ? { question } : {}),
    ...(delivered ? { delivered } : {}),
    ...(options.pending ? { pending: true } : {}),
  };
  let messageId = id();
  const chat = await mutateChat(input.fromChatId, (latest) => {
    const last = latest.messages.at(-1);
    if (options.replace && last?.id === options.replace && last.fromBot) {
      messageId = last.id;
      last.content = content;
      last.fromBot = fromBot;
      return;
    }
    if (options.replace) {
      latest.messages = latest.messages.filter((message) => message.id !== options.replace || !message.fromBot);
    }
    latest.messages.push({ id: messageId, role: "assistant", content, fromBot, createdAt: now() });
  });
  emitChat(chat);
  return messageId;
}

// Opening the window and a run's answer can ask at the same time; they get the same chat.
const makingBotChats = new Map<string, Promise<Chat>>();

/** The bot's own chat, for the Chat tab of its window. Made the first time, and again if it was deleted. */
export function botChat(botId: string): Promise<Chat> {
  let pending = makingBotChats.get(botId);
  if (!pending) {
    pending = findOrMakeBotChat(botId).finally(() => makingBotChats.delete(botId));
    makingBotChats.set(botId, pending);
  }
  return pending;
}

async function findOrMakeBotChat(botId: string): Promise<Chat> {
  const bot = await getBot(botId);
  const existing = bot.chatId ? await getChat(bot.chatId).catch(() => null) : null;
  if (existing && normalizeChatAgent(existing.agent) === bot.agent) return existing;
  // The bot's agent was changed in Settings. A chat that has not started switches to it; a started
  // one belongs to its agent's session, so it is kept and the bot gets a new chat.
  if (existing && !existing.grokSessionId && existing.messages.length === 0) {
    const switched = await mutateChat(existing.id, (chat) => {
      chat.agent = bot.agent;
    });
    emitChat(switched);
    return switched;
  }
  return makeBotChat(bot);
}

async function makeBotChat(bot: Bot): Promise<Chat> {
  const chat = await createChat("", { botId: bot.id, agent: bot.agent, title: bot.name });
  const saved = await setBotChat(bot.id, chat.id);
  emitChat(chat);
  emit?.({ type: "bot", bot: saved });
  return chat;
}

/** A fresh chat for the bot's Chat tab, as /new does for a project. The old chat is kept. */
export async function newBotChat(botId: string): Promise<Chat> {
  return makeBotChat(await getBot(botId));
}

/** A new message in the bot's own chat: one more unread, and the window and the system are told. */
export async function botMessage(
  botId: string,
  chatId: string,
  text: string,
  source?: string,
): Promise<void> {
  const bot = await addBotUnread(botId);
  emit?.({ type: "bot", bot });
  emit?.({ type: "bot-message", botId, chatId, text, ...(source ? { source } : {}) });
  notifyBot(bot, chatId, text);
}

/** The user has seen the bot's chat. */
export async function markBotRead(botId: string): Promise<Bot> {
  const bot = await clearBotUnread(botId);
  emit?.({ type: "bot", bot });
  return bot;
}

/** `list_projects`, for a bot's own chat: the user's projects. */
export async function listUserProjects(from: unknown): Promise<unknown> {
  const caller = await callerChat(from);
  if (!isBotsOwn(caller)) throw new Error("list_projects is for a bot's own chats.");
  const projects = await listProjects();
  return { projects: projects.map((project) => ({ id: project.id, name: project.name, path: project.path })) };
}

/**
 * The project a bot's own chat names with `project`, by name or id, or null without one. Only a bot's
 * own chat may name a project.
 */
async function projectFor(caller: Chat, value: unknown): Promise<Project | null> {
  if (value === undefined || value === null) return null;
  if (!isBotsOwn(caller)) throw new Error("Only a bot's own chat can pass project.");
  return namedProject(value);
}

/** One of the user's projects, by name or id. */
async function namedProject(value: unknown): Promise<Project> {
  const wanted = typeof value === "string" ? value.trim() : "";
  if (!wanted) throw new Error("Pass the name or id of a project.");
  const projects = await listProjects();
  const project =
    projects.find((item) => item.name.trim().toLowerCase() === wanted.toLowerCase()) ??
    projects.find((item) => item.id === wanted);
  if (!project) {
    const names = projects.map((item) => item.name).join(", ");
    throw new Error(`No project is named ${wanted}. ${names ? `The projects are: ${names}.` : "There are no projects."}`);
  }
  return project;
}

/** Whose chats a tool sees: the caller's, or with `project` that project's ordinary chats. */
async function ownerFor(caller: Chat, project: unknown): Promise<Pick<Chat, "projectId" | "botId">> {
  const named = await projectFor(caller, project);
  return named ? { projectId: named.id, botId: undefined } : caller;
}

export async function listProjectChats(from: unknown, project?: unknown): Promise<unknown> {
  const caller = await callerChat(from);
  const owner = await ownerFor(caller, project);
  const chats = (await listChats("indexed")).filter((chat) => sameOwner(chat, owner));
  return {
    chats: chats.map((chat) => ({
      id: chat.id,
      title: chat.title,
      agent: chatAgentLabel(normalizeChatAgent(chat.agent)),
      model: chat.model,
      workerOf: chat.parentChatId,
      messages: chat.messageCount,
      running: chatRunning(chat.id),
      updatedAt: chat.updatedAt,
      worktreeBranch: chat.worktreeBranch ?? undefined,
      schedule: chat.schedule
        ? {
            cron: chat.schedule.cron,
            nextRunAt: localTime(chat.schedule.nextRunAt),
            lastRunAt: localTime(chat.schedule.lastRunAt),
          }
        : undefined,
      self: chat.id === caller.id || undefined,
    })),
  };
}

/** A chat of `owner`, the caller's project or a project a bot names, by id or (part of) its title. */
async function findProjectChat(owner: Pick<Chat, "projectId" | "botId">, value: unknown): Promise<Chat> {
  const wanted = typeof value === "string" ? value.trim() : "";
  if (!wanted) throw new Error("Pass a chat id or title.");
  const chats = (await listChats("indexed")).filter((chat) => sameOwner(chat, owner));
  const lower = wanted.toLowerCase();
  const match =
    chats.find((chat) => chat.id === wanted) ??
    chats.find((chat) => chat.title.toLowerCase() === lower) ??
    chats.find((chat) => chat.title.toLowerCase().includes(lower));
  if (!match)
    throw new Error(
      `No chat in this project matches “${wanted}”. Use list_chats to see them.`,
    );
  return getChat(match.id);
}

export async function readProjectChat(input: {
  from?: unknown;
  chat?: unknown;
  last?: unknown;
  project?: unknown;
}): Promise<{ text: string }> {
  const caller = await callerChat(input.from);
  const chat = await findProjectChat(await ownerFor(caller, input.project), input.chat);
  const last =
    typeof input.last === "number" && input.last > 0
      ? Math.min(Math.floor(input.last), 200)
      : 20;
  const messages = chat.messages.slice(-last);
  const head = `${chat.title} (${chat.id}) · ${chatAgentLabel(normalizeChatAgent(chat.agent))} · ${chat.messages.length} messages${chatRunning(chat.id) ? " · running" : ""}`;
  const body = messages
    .map((message) => `## ${message.role}\n\n${clip(plainReply(message.content), 8000)}`)
    .join("\n\n");
  const skipped = chat.messages.length - messages.length;
  return {
    text: `${head}${skipped > 0 ? `\n(${skipped} earlier messages left out)` : ""}\n\n${body || "(no messages)"}`,
  };
}

export async function startProjectChat(input: {
  from?: unknown;
  prompt?: unknown;
  agent?: unknown;
  title?: unknown;
  project?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const project = await projectFor(caller, input.project);
  // A bot gives a project a job: an ordinary chat of that project, as if the user opened it.
  const chat = project
    ? await createChat(project.id, {
        title: typeof input.title === "string" && input.title.trim() ? clip(input.title.trim(), 80) : "New chat",
        agent: agentOf(input.agent),
      })
    : await openChat(caller, input, "New chat");
  if (project) emitChat(chat);
  if (prompt) (await send(chat.id, prompt)).done.catch(() => {});
  return {
    chatId: chat.id,
    title: chat.title,
    agent: chatAgentLabel(normalizeChatAgent(chat.agent)),
    ...(project ? { project: project.name } : {}),
    sent: Boolean(prompt),
  };
}

/**
 * Continues the caller's work in a new chat that starts from a handoff file instead of the whole
 * conversation. The new chat works in the same folder, on the same agent, model and mode, and
 * takes the pull request along. The caller stays in the sidebar, pointing at the chat after it.
 */
export async function handoffChat(input: {
  from?: unknown;
  summary?: unknown;
  next?: unknown;
  title?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary)
    throw new Error("summary is empty. The new chat starts with nothing else, so write the handoff there.");
  if ((await runningSubagents(caller.id)) > 0)
    throw new Error("Subagents of this chat are still running. Hand off once they have reported back.");
  const next = typeof input.next === "string" ? input.next.trim() : "";
  const file = await saveHandoff(
    caller.id,
    `# Handoff from "${caller.title}"\n\n${summary}${next ? `\n\n## Next\n\n${next}` : ""}\n`,
  );
  const created = await createChat(caller.projectId, {
    botId: caller.botId,
    title:
      typeof input.title === "string" && input.title.trim()
        ? clip(input.title.trim(), 80)
        : caller.title,
    agent: normalizeChatAgent(caller.agent),
    model: caller.model,
  });
  const chat = await mutateChat(created.id, (latest) => {
    latest.handoffFrom = caller.id;
    latest.mode = caller.mode;
    latest.prePlanMode = caller.prePlanMode;
    latest.conductor = caller.conductor;
    latest.worktreePath = caller.worktreePath;
    latest.worktreeBranch = caller.worktreeBranch;
    latest.pr = caller.pr;
  });
  // One chat is woken for a watched pull request: the one the work goes on in.
  emitChat(
    await mutateChat(caller.id, (latest) => {
      latest.handoffTo = chat.id;
      latest.pr = null;
    }),
  );
  emitChat(chat);
  const opening = handoffOpening({ fromTitle: caller.title, fromId: caller.id, file, summary, next });
  (await send(chat.id, opening)).done.catch(() => {});
  return { chatId: chat.id, title: chat.title, file };
}

/**
 * The agent and model of a worker. The model in Settings wins over the one the caller asked for. A provider
 * model there runs the worker on the app's own agent, unless Claude Code is asked for. Otherwise a worker
 * with a model runs on Claude Code, and a provider chat's worker on that chat's model.
 */
async function workerSetup(
  input: { agent?: unknown; model?: unknown; },
  caller: Chat,
): Promise<{ agent?: ChatAgent; model: string }> {
  const agent = agentOf(input.agent);
  if (agent === "grok" || agent === "codex") return { agent, model: "" };
  const asked = typeof input.model === "string" ? input.model.trim() : "";
  const setting = await getSubagentModel();
  if (setting.startsWith("wb-")) {
    return agent === "claude" ? { agent, model: asked } : { agent: "workbench", model: setting };
  }
  const sameProvider = !agent && !setting && !asked && normalizeChatAgent(caller.agent) === "workbench";
  if (agent === "workbench" || sameProvider) {
    return { agent: "workbench", model: await workbenchModelFor(caller.id) };
  }
  const model = setting || asked;
  return { agent: model ? "claude" : agent, model };
}

/** Send `content` to a worker chat and keep its answer for `waitForDelegate`. */
async function startRun(
  chat: Chat,
  projectPath: string | null | undefined,
  content: string,
): Promise<void> {
  const run: Run = {
    done: Promise.resolve(),
    answer: "",
    error: null,
    finishedAt: null,
  };
  const { done: finished } = await send(chat.id, content);
  run.done = finished
    .then((first) => afterFollowUps(chat.id, first))
    .then((done) => {
      const reply = done?.messages.at(-1);
      run.answer = reply?.role === "assistant" ? plainReply(reply.content) : "";
      if (!done) run.error = "The chat was deleted.";
    })
    .catch((error: unknown) => {
      run.error = error instanceof Error ? error.message : String(error);
    })
    .then(async () => {
      const latest = await getChat(chat.id);
      if (!projectPath || !latest.worktreePath || !latest.worktreeBranch)
        return;
      if (
        await dropWorktreeIfUnchanged(
          projectPath,
          latest.worktreePath,
          latest.worktreeBranch,
        )
      ) {
        const cleared = await mutateChat(chat.id, (next) => {
          next.worktreePath = null;
          next.worktreeBranch = null;
        });
        emit?.({ type: "chat", chatId: chat.id, chat: cleared });
      }
    })
    .catch(() => {
      // the answer still comes back if the worktree cleanup fails
    })
    .finally(() => {
      run.finishedAt = Date.now();
      void releaseRunSession(chat.id);
    });
  pruneRuns();
  runs.set(chat.id, run);
}

type DelegateInput = {
  from?: unknown;
  brief?: unknown;
  agent?: unknown;
  model?: unknown;
  title?: unknown;
  worktree?: unknown;
};

/** The Agent tool calls let through per chat, by id, with when. */
const admittedAgents = new Map<string, Map<string, number>>();

function admittedOf(chatId: string): Map<string, number> {
  let admitted = admittedAgents.get(chatId);
  if (!admitted) admittedAgents.set(chatId, (admitted = new Map()));
  return admitted;
}

/** How many subagents of a chat run now: its workers and the agents Claude Code started in it. */
async function runningSubagents(chatId: string): Promise<number> {
  const workers = (await listChats("indexed")).filter(
    (item) => item.parentChatId === chatId && chatRunning(item.id),
  ).length;
  return (
    workers +
    runningAdmitted(builtinAgents(chatId), admittedOf(chatId), Date.now())
  );
}

/**
 * Answers Claude Code's question before an Agent tool call or a file edit of `chatId`. Refuses a
 * conductor's own edit; refuses an Agent call past the limit in Settings, and drops the model it
 * asked for when Settings fixes one for every subagent.
 */
export async function agentHook(
  chatId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (isFileEditTool(body.tool_name)) {
    // An agent the conductor started does the work, so its edits go through.
    if (!chatId || body.agent_id) return {};
    const chat = await getChat(chatId).catch(() => null);
    // With no workers allowed a conductor could do nothing, so it does the work itself.
    if (!chat?.conductor || (await getMaxSubagents()) < 1) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: CONDUCTOR_EDIT_REFUSED,
      },
    };
  }
  const callId = typeof body.tool_use_id === "string" ? body.tool_use_id : "";
  // An agent of an agent is not in the chat's list, so nothing would say when it ends.
  if (!chatId || !callId || body.agent_id) return {};
  const most = await getMaxSubagents();
  const running = await runningSubagents(chatId);
  if (running >= most) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          most < 1
            ? NO_SUBAGENTS
            : `${running} of your subagents are running, and Settings allows ${most} at the same time. Wait for one to report back, then start this agent again.`,
      },
    };
  }
  admittedOf(chatId).set(callId, Date.now());
  const input =
    body.tool_input && typeof body.tool_input === "object"
      ? (body.tool_input as Record<string, unknown>)
      : {};
  // The model the call names wins over CLAUDE_CODE_SUBAGENT_MODEL, so the one from Settings needs it gone.
  // A provider model in Settings is not one of Claude Code's, so then the call keeps its own.
  const setting = await getSubagentModel();
  if (!("model" in input) || !setting || setting.startsWith("wb-")) return {};
  const { model: _asked, ...rest } = input;
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: rest },
  };
}

// Tasks handed out in the same turn start one after another, so each counts the ones before it.
let delegating: Promise<unknown> = Promise.resolve();

export function delegateTask(input: DelegateInput): Promise<unknown> {
  const started = delegating.then(() => startWorker(input));
  delegating = started.catch(() => undefined);
  return started;
}

async function startWorker(input: DelegateInput): Promise<unknown> {
  const caller = await callerChat(input.from);
  const brief = typeof input.brief === "string" ? input.brief.trim() : "";
  if (!brief) throw new Error("Pass the brief for the other agent.");
  const most = await getMaxSubagents();
  if (most < 1) throw new Error(NO_SUBAGENTS);
  const running = await runningSubagents(caller.id);
  if (running >= most) {
    throw new Error(
      `${running} of your subagents are running, and Settings allows ${most} at the same time. Wait for one to report back, then delegate this task again.`,
    );
  }
  let chat = await openChat(
    caller,
    input,
    `Delegated: ${clip(brief.split("\n")[0], 60)}`,
    await workerSetup(input, caller),
  );
  const project = (await listProjects()).find(
    (item) => item.id === chat.projectId,
  );
  if (input.worktree === true && project?.path) {
    const worktree = await addChatWorktree(project.path, chat.id);
    chat = await mutateChat(chat.id, (latest) => {
      latest.worktreePath = worktree.path;
      latest.worktreeBranch = worktree.branch;
    });
    emit?.({ type: "chat", chatId: chat.id, chat });
  }
  await startRun(chat, project?.path, brief);
  return { chatId: chat.id, title: chat.title, model: chat.model };
}

/** Send a worker the caller delegated to back to its task. It keeps what it knows. */
export async function nudgeWorker(input: {
  from?: unknown;
  chat?: unknown;
  message?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) throw new Error("Pass the message for the worker.");
  const chat = await findProjectChat(caller, input.chat);
  if (chat.parentChatId !== caller.id)
    throw new Error(
      `“${chat.title}” is not a worker of this chat. Only a chat you started with delegate can be nudged.`,
    );
  if (chatRunning(chat.id))
    throw new Error(`“${chat.title}” is still working. Wait for its answer first.`);
  const project = (await listProjects()).find(
    (item) => item.id === chat.projectId,
  );
  await startRun(chat, project?.path, message);
  return { chatId: chat.id, title: chat.title, model: chat.model };
}

/** Wait up to `ms` for a delegated chat; the MCP side polls so no request runs for long. */
export async function waitForDelegate(input: {
  chatId?: unknown;
  ms?: unknown;
}): Promise<unknown> {
  const chatId = typeof input.chatId === "string" ? input.chatId : "";
  const run = runs.get(chatId);
  if (!run) throw new Error("No delegated chat with that id is running.");
  const ms =
    typeof input.ms === "number"
      ? Math.min(Math.max(input.ms, 1000), 120_000)
      : 60_000;
  let timer: NodeJS.Timeout | null = null;
  await Promise.race([
    run.done,
    new Promise((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  if (timer) clearTimeout(timer);
  if (run.finishedAt === null) return { done: false };
  runs.delete(chatId);
  const chat = await getChat(chatId).catch(() => null);
  return {
    done: true,
    answer: run.answer,
    error: run.error ?? undefined,
    worktreeBranch: chat?.worktreeBranch ?? undefined,
  };
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** When a schedule first runs: the next time `cron` comes up, or once `at`. */
function firstRun(cron: string | undefined, at: string | undefined): Date {
  if (Boolean(cron) === Boolean(at))
    throw new Error("Pass either cron (repeating) or at (once).");
  if (cron) {
    const next = nextCronRun(cron, new Date());
    if (!next) throw new Error(`“${cron}” never comes up.`);
    return next;
  }
  const next = new Date(at!);
  if (Number.isNaN(next.getTime()))
    throw new Error(`Cannot read “${at}” as a date and time.`);
  if (next.getTime() < Date.now() - 60_000)
    throw new Error(`${next.toString()} is in the past.`);
  return next;
}

/** A schedule on a bot's page. It runs in a chat of its own, on the bot's agent. */
export async function scheduleBotTask(input: {
  botId?: unknown;
  prompt?: unknown;
  cron?: unknown;
  at?: unknown;
}): Promise<Chat> {
  const bot = await getBot(String(input.botId ?? ""));
  const prompt = optionalText(input.prompt);
  if (!prompt) throw new Error("Write what the bot should do.");
  const cron = optionalText(input.cron);
  const next = firstRun(cron, optionalText(input.at));
  const chat = await createChat("", {
    botId: bot.id,
    title: `Scheduled: ${clip(prompt.split("\n")[0], 50)}`,
    agent: bot.agent,
  });
  const saved = await mutateChat(chat.id, (latest) => {
    latest.schedule = { prompt, cron, nextRunAt: next.toISOString() };
  });
  emitChat(saved);
  return saved;
}

export async function scheduleTask(input: {
  from?: unknown;
  prompt?: unknown;
  cron?: unknown;
  at?: unknown;
  agent?: unknown;
  title?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("Pass the prompt to run.");
  const cron =
    typeof input.cron === "string" && input.cron.trim()
      ? input.cron.trim()
      : undefined;
  const at =
    typeof input.at === "string" && input.at.trim()
      ? input.at.trim()
      : undefined;
  const next = firstRun(cron, at);
  const chat = await openChat(
    caller,
    input,
    `Scheduled: ${clip(prompt.split("\n")[0], 50)}`,
  );
  const nextRunAt = next.toISOString();
  const saved = await mutateChat(chat.id, (latest) => {
    latest.schedule = { prompt, cron, nextRunAt };
  });
  emit?.({ type: "chat", chatId: saved.id, chat: saved });
  return {
    chatId: saved.id,
    title: saved.title,
    cron,
    nextRunAt: next.toString(),
  };
}

/** Every 30 minutes from 08:00 to 18:59, local time. */
const HEARTBEAT_CRON = "*/30 8-18 * * *";

/** The chief of staff's heartbeat, a schedule in a chat of its own. Its prompt is made at each run. */
async function scheduleHeartbeat(bot: Bot): Promise<void> {
  const next = firstRun(HEARTBEAT_CRON, undefined);
  const chat = await createChat("", { botId: bot.id, title: "Heartbeat", agent: bot.agent });
  const saved = await mutateChat(chat.id, (latest) => {
    latest.schedule = { prompt: "", cron: HEARTBEAT_CRON, nextRunAt: next.toISOString(), heartbeat: true };
  });
  emitChat(saved);
}

/**
 * At start, before the first check: the built-in chief of staff is there. A new one starts with its heartbeat
 * on; a later start leaves the heartbeat as the user set it.
 */
export async function ensureChief(): Promise<void> {
  const { bot, created } = await ensureChiefBot(await getDefaultAgent());
  if (!created) return;
  emit?.({ type: "bot", bot });
  await scheduleHeartbeat(bot);
}

/** A bot the app made by itself, for the window's list of bots. */
export function emitBot(bot: Bot): void {
  emit?.({ type: "bot", bot });
}

/** The chief's Heartbeat setting: off stops its heartbeat, and its chat stays; on makes one when there is none. */
export async function setHeartbeat(botId: string, on: boolean): Promise<void> {
  const bot = await getBot(botId);
  if (!bot.chief) throw new Error("Only the chief of staff has a heartbeat.");
  const beats = (await listChats("indexed")).filter((chat) => chat.botId === bot.id && chat.schedule?.heartbeat);
  if (on && beats.length === 0) await scheduleHeartbeat(bot);
  if (!on) for (const chat of beats) await stopSchedule(chat.id);
}

/** A new cron for the heartbeat, from the bot's page. */
export async function setHeartbeatCron(chatId: string, cron: string): Promise<Chat> {
  const text = cron.trim();
  if (!text) throw new Error("Write when the heartbeat runs.");
  const next = firstRun(text, undefined);
  const chat = await mutateChat(chatId, (latest) => {
    if (!latest.schedule?.heartbeat) throw new Error("This chat has no heartbeat.");
    latest.schedule = { ...latest.schedule, cron: text, nextRunAt: next.toISOString() };
  });
  emitChat(chat);
  return chat;
}

/**
 * The heartbeat's prompt, or null when the checklist, the other bots' open work and every bot's problems,
 * the chief's own included, hold no open item.
 */
async function heartbeatPrompt(chief: Bot, now: Date): Promise<string | null> {
  const checklist = await readBotMemoryFile(chief.id, HEARTBEAT_FILE);
  const work: Array<{ name: string; status: string }> = [];
  const problems: Array<{ name: string; file: string; text: string }> = [];
  for (const bot of await listBots()) {
    const text = await readBotMemoryFile(bot.id, PROBLEMS_FILE);
    if (hasOpenItems(text)) problems.push({ name: bot.name, file: join(botMemoryFolder(bot.id), PROBLEMS_FILE), text });
    if (bot.id === chief.id) continue;
    const status = await readBotMemoryFile(bot.id, STATUS_FILE);
    if (hasOpenItems(status)) work.push({ name: bot.name, status });
  }
  if (!hasOpenItems(checklist) && work.length === 0 && problems.length === 0) return null;
  return promptForHeartbeat({ now, checklist, work, problems });
}

export async function stopSchedule(chatId: string): Promise<Chat> {
  const chat = await mutateChat(chatId, (next) => {
    next.schedule = null;
  });
  emit?.({ type: "chat", chatId, chat });
  return chat;
}

export async function cancelProjectSchedule(input: {
  from?: unknown;
  chat?: unknown;
}): Promise<unknown> {
  const chat = await findProjectChat(await callerChat(input.from), input.chat);
  if (!chat.schedule) throw new Error(`“${chat.title}” has no schedule.`);
  await stopSchedule(chat.id);
  return { chatId: chat.id, title: chat.title, cancelled: true };
}

let scheduler: NodeJS.Timeout | null = null;
let checking = false;
let recovered = false;

/** The chat is being deleted, so its run says nothing more. Otherwise the bot's chat could come back after it went. */
export function forgetBotRun(chatId: string): void {
  endBotRun(chatId);
}

/** Where a message from a scheduled run says it came from. */
function runSource(title: string): string {
  return title.replace(/^Scheduled: /, "");
}

/**
 * The bot tells the user something: a message from the bot in its own chat, with a toast, a notice
 * and one more unread. `inChat`: the text is already in `from`, which may be the bot's own chat.
 */
export async function tellFromBot(
  botId: string,
  from: Pick<Chat, "id" | "title">,
  content: string,
  inChat = false,
): Promise<void> {
  const bot = await getBot(botId);
  const chat = await botChat(bot.id);
  const own = chat.id === from.id;
  if (!(own && inChat)) {
    await postBotAnswer({ botId: bot.id, fromChatId: chat.id }, bot.name, from.id, content, own);
  }
  await botMessage(bot.id, chat.id, content, own ? undefined : runSource(from.title));
}

/**
 * The chats where a bot runs unattended and speaks with `notify`: its own, outside any project. A run
 * another chat asked is not one of them: its answer is posted where it was asked.
 */
export function isBotsOwn(chat: Pick<Chat, "botId" | "projectId" | "replyTo">): chat is Pick<Chat, "projectId"> & { botId: string } {
  return Boolean(chat.botId) && !chat.projectId && !chat.replyTo;
}

/** `notify`: the one way a bot's unattended run reaches the user. */
export async function notifyFromBot(input: {
  from?: unknown;
  message?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  if (!isBotsOwn(caller)) {
    throw new Error("notify is for a bot's own chats. Here, your answer is posted where you were asked.");
  }
  const message = optionalText(input.message);
  if (!message) throw new Error("Pass the message for the user.");
  const taken = runningBotRun(caller.id)?.notify;
  if (taken) taken(message);
  else await tellFromBot(caller.botId, caller, message);
  return { sent: true };
}

/** Whether a chat is offered `meeting_chat`: one of the Notetaker's own, while it acts on instructions in a meeting. */
export async function offersMeetingChat(chat: Pick<Chat, "botId" | "projectId" | "replyTo">): Promise<boolean> {
  if (!meetingChat() || !isBotsOwn(chat)) return false;
  return Boolean((await getBot(chat.botId).catch(() => null))?.notetaker);
}

/** `meeting_chat`: the Notetaker posts plain text in the chat of the meeting it is in. */
export async function meetingChatFromBot(input: { from?: unknown; text?: unknown }): Promise<unknown> {
  const caller = await callerChat(input.from);
  if (!isBotsOwn(caller) || !(await getBot(caller.botId)).notetaker) {
    throw new Error("meeting_chat is for the Notetaker's own chats.");
  }
  const say = meetingChat();
  if (!say) throw new Error("No meeting is running where you act on the user's instructions, so there is no meeting chat.");
  await say(meetingChatText(input.text));
  return { sent: true };
}

/** The picture and screen of the Notetaker in the meeting it is in, for the tool `tool` of one of its own chats. */
async function screenForBot(tool: string, from: unknown): Promise<MeetingScreen> {
  const caller = await callerChat(from);
  if (!isBotsOwn(caller) || !(await getBot(caller.botId)).notetaker) {
    throw new Error(`${tool} is for the Notetaker's own chats.`);
  }
  const screen = meetingScreen();
  if (!screen) throw new Error("No meeting is running where you act on the user's instructions, so there is nothing to show it in.");
  return screen;
}

/** `meeting_picture`: another picture on the Notetaker's camera until the meeting ends; no path, the one from Settings. */
export async function meetingPictureFromBot(input: { from?: unknown; path?: unknown }): Promise<unknown> {
  const screen = await screenForBot("meeting_picture", input.from);
  const path = optionalText(input.path) ?? null;
  await screen.setPicture(path);
  return { picture: path ?? "settings" };
}

/** `meeting_share`: the Notetaker shares a file on its screen in the meeting, in place of what it shared. */
export async function meetingShareFromBot(input: { from?: unknown; path?: unknown; page?: unknown }): Promise<unknown> {
  const screen = await screenForBot("meeting_share", input.from);
  const path = optionalText(input.path);
  if (!path) throw new Error("Pass the full path of the file to share.");
  if (input.page !== undefined && (typeof input.page !== "number" || !Number.isInteger(input.page) || input.page < 1)) {
    throw new Error("page is a whole number, 1 or higher.");
  }
  await screen.share(path, input.page);
  return { sharing: path };
}

/** `meeting_stop_share`: the Notetaker stops sharing its screen. */
export async function meetingStopShareFromBot(input: { from?: unknown }): Promise<unknown> {
  await (await screenForBot("meeting_stop_share", input.from)).stopShare();
  return { sharing: false };
}

/**
 * `meeting_leave`: the Notetaker leaves the meeting, and its notes are written as after any meeting. The leave is
 * started, not waited for: the instruction run that calls this goes on, and leaving waits for no instruction run.
 */
export async function meetingLeaveFromBot(input: { from?: unknown }): Promise<unknown> {
  const caller = await callerChat(input.from);
  if (!isBotsOwn(caller) || !(await getBot(caller.botId)).notetaker) {
    throw new Error("meeting_leave is for the Notetaker's own chats.");
  }
  const leave = meetingLeave();
  if (!leave) throw new Error("No meeting is running where you act on the user's instructions, so there is nothing to leave.");
  leave();
  return { leaving: true };
}

/**
 * Whether a chat is offered `join_meeting`: any chat but the Notetaker's own, whose runs read meeting transcripts,
 * which are not the user speaking.
 */
export async function offersJoinMeeting(chat: Pick<Chat, "botId">): Promise<boolean> {
  if (!chat.botId) return true;
  const bot = await getBot(chat.botId).catch(() => null);
  return Boolean(bot && !bot.notetaker);
}

/** `join_meeting`: the Notetaker joins a Teams meeting that is on no calendar now, by its join link, for the user. */
export async function joinMeetingFromChat(input: { from?: unknown; link?: unknown; project?: unknown }): Promise<{ text: string }> {
  const caller = await callerChat(input.from);
  if (!(await offersJoinMeeting(caller))) throw new Error("join_meeting is not for the Notetaker's own chats.");
  const link = optionalText(input.link);
  if (!link) throw new Error("Pass the join link of the Teams meeting.");
  const project = input.project === undefined || input.project === null ? null : await namedProject(input.project);
  await joinMeetingNow({ link, projectId: project?.id ?? null });
  const notes = project ? `the Meetings folder of ${project.name}` : "the Notetaker's own vault";
  return {
    text: `The Notetaker is joining the meeting now. It leaves when the meeting ends or the user leaves, and writes the notes in ${notes}.`,
  };
}

const MAX_FOLLOW_UP_MINUTES = 366 * 24 * 60;

function wakeTime(at: unknown, minutes: unknown): Date {
  const inMinutes = typeof minutes === "number" && Number.isFinite(minutes) ? minutes : undefined;
  const atText = optionalText(at);
  if ((inMinutes === undefined) === !atText) throw new Error("Pass either at or minutes.");
  if (inMinutes === undefined) return firstRun(undefined, atText);
  if (inMinutes < 1 || inMinutes > MAX_FOLLOW_UP_MINUTES) {
    throw new Error("Pass minutes from 1 up to a year.");
  }
  return new Date(Date.now() + inMinutes * 60_000);
}

/** `follow_up`: this chat wakes once, later, in the session it is set from. One per chat; a new one replaces it. */
export async function setFollowUp(input: {
  from?: unknown;
  at?: unknown;
  minutes?: unknown;
  note?: unknown;
}): Promise<unknown> {
  const caller = await callerChat(input.from);
  if (!isBotsOwn(caller)) throw new Error("follow_up is for a bot's own chats.");
  const note = optionalText(input.note);
  if (!note) throw new Error("Pass the note: what to check, and why.");
  const at = wakeTime(input.at, input.minutes);
  const chat = await mutateChat(caller.id, (latest) => {
    latest.wake = { at: at.toISOString(), note, sessionId: latest.grokSessionId ?? null };
  });
  emitChat(chat);
  return { chatId: chat.id, at: at.toString(), replaced: caller.wake ? caller.wake.note : undefined };
}

export async function cancelFollowUp(chatId: string): Promise<Chat> {
  const chat = await mutateChat(chatId, (latest) => {
    latest.wake = null;
  });
  emitChat(chat);
  return chat;
}

/**
 * The run that started at `startedAt` is over: nothing is left to recover at the next start. Its session is let
 * go unless `release` is false, for a next run in the same chat; then the idle sweep closes it.
 */
async function finishUnattended(chatId: string, startedAt: string, release = true): Promise<void> {
  const chat = await mutateChat(chatId, (latest) => {
    // A later run in this chat has marked it since; that one is still going.
    if (latest.unattended?.startedAt === startedAt) latest.unattended = null;
  }).catch(() => null);
  if (chat) emitChat(chat);
  if (release) void releaseRunSession(chatId);
}

/**
 * A run nobody watches is done: its session is let go, so its agent process does not stay until the app
 * quits. A session still busy is closed by the idle sweep later. The next turn loads it again.
 */
async function releaseRunSession(chatId: string): Promise<void> {
  const sessionId = (await getChat(chatId).catch(() => null))?.grokSessionId;
  if (sessionId) await closeSessionIfIdle(sessionId).catch(() => {});
}

/** The session a chat leaves behind is let go, unless the chat is back in it. */
function closeLeftSession(sessionId: string | null | undefined, current: string | null | undefined): void {
  if (sessionId && sessionId !== current) void closeSession(sessionId).catch(() => {});
}

/**
 * A bot's unattended run of `prompt` in a new chat of its own, outside any project, as a scheduled run goes: the
 * bot tells the user with notify. Resolves once the run is done. A run that fails is written in its chat, added to
 * the bot's problems and told from the bot, and then rejects. `folder` is one more folder the Notetaker may use in
 * this run without asking; `onNotify` takes what it says with notify instead of the bot's chat.
 *
 * `resume` makes runs that go on in one chat: the id of the chat an earlier run gave, to run in again while it is
 * still there, or null to start one. Such a chat keeps its session live for its next run, until the idle sweep
 * closes it. Resolves with the chat's id.
 */
export async function runBotTask(
  botId: string,
  title: string,
  prompt: string,
  options: {
    folder?: { path: string; write: boolean };
    onNotify?: (message: string) => void;
    resume?: string | null;
  } = {},
): Promise<string> {
  const bot = await getBot(botId);
  const earlier = options.resume ? await getChat(options.resume).catch(() => null) : null;
  const created =
    (earlier?.botId === bot.id ? earlier : null) ?? (await createChat("", { botId: bot.id, title, agent: bot.agent }));
  const startedAt = new Date().toISOString();
  const chat = await mutateChat(created.id, (latest) => {
    latest.unattended = { kind: "schedule", startedAt };
  });
  emitChat(chat);
  const botRun = startBotRun(chat.id, { botId: bot.id, kind: "schedule", folder: options.folder, notify: options.onNotify });
  // A failed run's session is let go even when its chat was to go on: the next run starts afresh.
  let keep = options.resume !== undefined;
  try {
    const run = await send(chat.id, prompt);
    await run.done;
  } catch (error) {
    keep = false;
    const text = await recordFailedRun(chat.id, "The run failed", error);
    await addBotProblem(bot.id, text).catch(() => {});
    if (endBotRun(chat.id, botRun)) await tellFromBot(bot.id, chat, text).catch(() => {});
    throw error;
  } finally {
    endBotRun(chat.id, botRun);
    await finishUnattended(chat.id, startedAt, !keep);
  }
  return chat.id;
}

/**
 * The chat of a meeting's notes in its project, made once: it opens with what the Notetaker said of the meeting
 * and a link to the note, and goes on as any chat of the project, which gets that opening with its first message.
 */
export async function meetingNotesChat(input: {
  project: Pick<Project, "id" | "path">;
  meeting: { id: string; title: string; start: string };
  note: string;
  summary: string | null;
}): Promise<Chat> {
  const { project, meeting, note } = input;
  const known = (await listChats("indexed")).find(
    (summary) =>
      summary.projectId === project.id && summary.meeting?.id === meeting.id && summary.meeting.start === meeting.start,
  );
  if (known) return getChat(known.id);
  const shown = project.path ? relative(project.path, note).split(sep).join("/") : note;
  const content = [
    input.summary?.trim() || `The Notetaker wrote the notes of ${meeting.title}.`,
    `Meeting note: [${shown}](<${shown}>)`,
  ].join("\n\n");
  const created = await createChat(project.id, {
    title: meeting.title,
    messages: [{ id: id(), role: "assistant", content, createdAt: now() }],
  });
  const chat = await mutateChat(created.id, (latest) => {
    latest.carryOver = true;
    latest.meeting = { id: meeting.id, start: meeting.start, note };
  });
  emitChat(chat);
  return chat;
}

/** Send each due schedule's prompt, and each due follow-up, to its chat. A run missed while the app was closed runs once at start. */
async function runDueSchedules(): Promise<void> {
  if (checking || !sendTurn) return;
  checking = true;
  try {
    if (!recovered) {
      recovered = true;
      await recordInterruptedRuns();
    }
    const now = new Date();
    for (const summary of await listChats("indexed")) {
      // Busy with the last run or the user: try again on the next check.
      if (chatRunning(summary.id)) continue;
      const nextRunAt = summary.schedule?.nextRunAt;
      if (nextRunAt && Date.parse(nextRunAt) <= now.getTime()) await runSchedule(summary, now);
      else if (summary.wake && Date.parse(summary.wake.at) <= now.getTime()) await runFollowUp(summary, now);
    }
  } finally {
    checking = false;
  }
}

async function runSchedule(summary: ChatSummary, now: Date): Promise<void> {
  const schedule = summary.schedule!;
  let next: string | null = null;
  try {
    next = schedule.cron
      ? (nextCronRun(schedule.cron, now)?.toISOString() ?? null)
      : null;
  } catch {
    next = null;
  }
  // A bot's schedule outside a project runs unattended, never in the bot's chat itself.
  const bot = isBotsOwn(summary) ? await getBot(summary.botId).catch(() => null) : null;
  const botId = bot && bot.chatId !== summary.id ? bot.id : null;
  // The user may have started a turn here meanwhile: try again on the next check.
  if (chatRunning(summary.id)) return;
  let prompt = schedule.prompt;
  if (schedule.heartbeat) {
    // Only the chief has a heartbeat.
    if (!bot?.chief) {
      await stopSchedule(summary.id).catch(() => null);
      return;
    }
    const built = await heartbeatPrompt(bot, now);
    // Nothing is open: no turn, and the schedule moves on.
    if (!built) {
      await moveScheduleOn(summary.id, schedule, next, now);
      return;
    }
    prompt = built;
  }
  const startedAt = now.toISOString();
  let leftSession: string | null = null;
  const marked = await mutateChat(summary.id, (latest) => {
    // Each run of a bot starts fresh: what it needs from earlier runs is in its memory.
    if (botId) {
      leftSession = latest.grokSessionId ?? null;
      latest.grokSessionId = null;
    }
    latest.unattended = { kind: "schedule", startedAt };
  }).catch(() => null);
  // Deleted since the list was read.
  if (!marked) return;
  closeLeftSession(leftSession, null);
  const botRun = botId ? startBotRun(summary.id, { botId, kind: "schedule" }) : null;
  let run: { done: Promise<Chat | null> };
  try {
    run = await send(summary.id, prompt);
  } catch {
    if (botRun) endBotRun(summary.id, botRun);
    await finishUnattended(summary.id, startedAt);
    // Not started, so the run is still due: the next check tries again.
    return;
  }
  run.done.then(
    () => {
      if (botRun) endBotRun(summary.id, botRun);
    },
    async (error: unknown) => {
      // Kept in the chat: the run's live error is gone once the window misses it.
      const text = await recordFailedRun(summary.id, "The scheduled run failed", error);
      if (isBotsOwn(summary)) await addBotProblem(summary.botId, text).catch(() => {});
      if (botRun && endBotRun(summary.id, botRun)) await tellFromBot(botRun.botId, summary, text);
    },
  )
    .catch(() => {})
    .finally(() => void finishUnattended(summary.id, startedAt));
  await moveScheduleOn(summary.id, schedule, next, now);
}

/** The run is done or skipped: the schedule moves on to `next`, or ends when there is none. */
async function moveScheduleOn(
  chatId: string,
  schedule: ChatSchedule,
  next: string | null,
  now: Date,
): Promise<void> {
  const chat = await mutateChat(chatId, (latest) => {
    // Changed or cancelled while the run started: leave the user's schedule alone.
    if (latest.schedule?.nextRunAt !== schedule.nextRunAt) return;
    latest.schedule = next
      ? { ...latest.schedule, nextRunAt: next, lastRunAt: now.toISOString() }
      : null;
  }).catch(() => null);
  if (chat) emitChat(chat);
}

async function runFollowUp(summary: ChatSummary, now: Date): Promise<void> {
  const listed = summary.wake!;
  // Only a bot's own chat sets one.
  if (!isBotsOwn(summary)) {
    await cancelFollowUp(summary.id).catch(() => null);
    return;
  }
  // Its bot tells the user the outcome. A bot that is gone takes its chats along, so try again later.
  const bot = await getBot(summary.botId).catch(() => null);
  if (!bot || chatRunning(summary.id)) return;
  const startedAt = now.toISOString();
  let wake: ChatWake | null = null;
  let leftSession: string | null = null;
  const woken = await mutateChat(summary.id, (latest) => {
    // Cancelled or replaced since the list was read.
    if (!latest.wake || latest.wake.at !== listed.at || latest.wake.note !== listed.note) return;
    wake = latest.wake;
    latest.wake = null;
    // Back in the session it was set from, even if a scheduled run has started another since.
    leftSession = latest.grokSessionId ?? null;
    if (wake.sessionId) latest.grokSessionId = wake.sessionId;
    latest.unattended = { kind: "followUp", startedAt };
  }).catch(() => null);
  const due = wake as ChatWake | null;
  if (!woken || !due) return;
  emitChat(woken);
  if (due.sessionId) closeLeftSession(leftSession, due.sessionId);
  const botRun = startBotRun(summary.id, { botId: bot.id, kind: "followUp", note: due.note });
  let run: { done: Promise<Chat | null> };
  try {
    run = await send(summary.id, `Follow-up: ${due.note}`);
  } catch {
    endBotRun(summary.id, botRun);
    // Not started: it stays due, and the next check tries again.
    const kept = await mutateChat(summary.id, (latest) => {
      latest.wake ??= due;
      if (latest.unattended?.startedAt === startedAt) latest.unattended = null;
    }).catch(() => null);
    if (kept) emitChat(kept);
    return;
  }
  run.done.then(
    () => {
      endBotRun(summary.id, botRun);
    },
    async (error: unknown) => {
      const text = await recordFailedRun(summary.id, "The follow-up failed", error);
      await addBotProblem(bot.id, text).catch(() => {});
      if (endBotRun(summary.id, botRun)) await tellFromBot(bot.id, summary, text, true);
    },
  )
    .catch(() => {})
    .finally(() => void finishUnattended(summary.id, startedAt));
}

/** Writes why a run failed in its chat, and gives the text. */
async function recordFailedRun(chatId: string, what: string, error: unknown): Promise<string> {
  const reason = error instanceof Error ? error.message : String(error);
  const content = `${what}: ${reason}`;
  const chat = await mutateChat(chatId, (latest) => {
    latest.messages.push({
      id: id(),
      role: "assistant",
      content,
      createdAt: now(),
    });
  }).catch(() => null);
  if (chat) emitChat(chat);
  return content;
}

/**
 * Runs the app closed during are still marked at the next start. Each says so in its chat, and a bot's
 * run tells the user too, since a run that never finished would otherwise go unnoticed.
 */
async function recordInterruptedRuns(): Promise<void> {
  for (const summary of await listChats("indexed")) {
    const run = summary.unattended;
    if (!run || chatRunning(summary.id)) continue;
    const what = run.kind === "schedule" ? "The scheduled run" : "The follow-up";
    const content = `${what} that started ${new Date(run.startedAt).toLocaleString()} did not finish: Datapad Workbench closed during it.`;
    const chat = await mutateChat(summary.id, (latest) => {
      latest.unattended = null;
      latest.messages.push({ id: id(), role: "assistant", content, createdAt: now() });
    }).catch(() => null);
    if (!chat) continue;
    emitChat(chat);
    if (isBotsOwn(summary)) {
      await tellFromBot(summary.botId, summary, content, true).catch(() => {});
      await addBotProblem(summary.botId, content).catch(() => {});
    }
  }
}

export function startScheduler(): void {
  if (scheduler) return;
  scheduler = setInterval(() => void runDueSchedules().catch(() => {}), 30_000);
  setTimeout(() => void runDueSchedules().catch(() => {}), 5_000);
}
