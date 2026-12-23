# Datapad Workbench

A multi-agent AI harness and desktop workspace for coding, automation and autonomous bots. Supports local and cloud models.

Work with [Grok Build](https://grok.com/build), [Claude Code](https://claude.com/claude-code) or [Codex](https://openai.com/codex). Connect a local model through LM Studio or use your own API key with a cloud provider.

Run multiple chats side by side, browse files, review Git changes and test your work in the built-in browser. Talk to agents using local voice input. Give each bot its own folder, memory and schedule, and reach it through Telegram.

Not affiliated with, endorsed by, or sponsored by SpaceXAI / xAI, Anthropic or OpenAI. “Grok” and “Grok Build” are their marks, as are “Claude” and “Claude Code”, and “Codex” and “ChatGPT”.

![Datapad Workbench](docs/screenshot.jpg)

## Run

Installers are on [GitHub Releases](https://github.com/Datapad-nl/DatapadWorkbench/releases): a `.dmg` for Apple silicon Macs, an `.exe` for Windows (x64) and an `.AppImage` for Linux (x64). Installed builds check for a new release on start, download it in the background and install it when you quit. The Windows installer is not signed, so SmartScreen asks before it runs. You still need an agent signed in, or an inference provider's API key (step 3 below).

To run from source, `npm run dev` opens a development window:

1. Clone this repository.
2. Install [Node.js 22](https://nodejs.org/).
3. Install at least one agent and sign in:
   - the [Grok Build CLI](https://x.ai/news/grok-build-cli): `grok login` (SuperGrok)
   - [Claude Code](https://claude.com/claude-code): `claude auth login` (Claude Pro or Max)
   - [Codex](https://openai.com/codex): ships with the app; sign in with `npx @openai/codex login` (ChatGPT plan)
   - or no agent at all: add a provider's API key in Settings → Providers, and its models run on the app's own agent
4. `npm install`
5. `npm run dev`

Optional: copy `.env.example` to `.env` and set `XAI_API_KEY` if you want an API key instead of `grok login`.

In development, `WORKBENCH_USER_DATA` points the app at another data folder, so a test copy can run next to the installed app.

Electron 44 does not download its binary during `npm install`. `npm install` and `npm run dev` run `node_modules/electron/install.js` first, which writes `path.txt` and downloads the binary for this platform. That step exits immediately when the binary is already present. On macOS the same script then registers a signed Electron shell at `~/Applications/Datapad Workbench.app` (and tries `/Applications`) so the microphone permission prompt uses this app’s name. That is not a standalone Workbench build — start the app with `npm run dev`. If an installed release is already in `/Applications`, the script leaves it alone.

If `npm run dev` still fails with `Electron uninstall`, the binary is missing. Download it, then start again.

Windows (PowerShell):

```powershell
node node_modules\electron\install.js
npm run dev
```

macOS / Linux:

```sh
node node_modules/electron/install.js
npm run dev
```

Chats are real Grok Build, Claude Code or Codex sessions, or sessions of the app's own agent for a provider's model. Grok Build and Claude Code sessions already on disk for a folder (`~/.grok/sessions`, or under `GROK_HOME` when that is set, and `~/.claude/projects`) show up in that project.

`npm run typecheck` is the compile gate, `npm run lint` runs ESLint, and `npm test` runs the unit tests. CI runs all three. `npm run build` emits the Electron bundle to `out/`. `npm run dist` builds installers for the current platform into `dist/`.

### Release

1. Set `version` in `package.json` and commit.
2. Push a matching tag, like `git tag v0.2.0 && git push origin v0.2.0`.
3. The Release workflow builds on macOS, Windows and Linux and uploads everything to one draft release. Publish the draft; installed apps pick it up from then on.

Each platform is built on its own runner because the bundled Claude Code binary is platform-specific. The Mac build is signed and notarized when these repository secrets are set:

| Secret | Value |
| --- | --- |
| `MAC_CERT_P12_BASE64` | The Developer ID Application certificate and key, exported as `.p12`, then base64 |
| `MAC_CERT_PASSWORD` | The `.p12` password |
| `APPLE_ID` | The Apple ID that notarizes |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password for that Apple ID |
| `APPLE_TEAM_ID` | The team id, like `3FZVG3KWR3` |

Without them the Mac build is unsigned, and macOS will not install its updates.

## Index your code

Workbench uses the [Codegraph](https://github.com/colbymchenry/codegraph) CLI to index a project folder (file count, symbols, orientation card). Install it once on your machine.

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/colbymchenry/codegraph/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/colbymchenry/codegraph/main/install.ps1 | iex
```

Or, if you already have Node: `npm i -g @colbymchenry/codegraph`

Open a new terminal after install so `codegraph` is on your PATH, then restart Workbench. If the binary is not on PATH, set `CODEGRAPH_BIN` in `.env` to its full path.

You do not need `codegraph install` — that wires other agents. Attach a folder to a project; Workbench runs `codegraph init` itself. If the CLI is missing, it will try the install script, then the npm package.

## What works now

**Desktop**

- Native window; size and pane layout persist
- Projects in a sidebar, each with an optional local folder, color, and rename
- Blur a project's name and icon in the sidebar for a screen recording
- Closing the window closes it. Only a small part keeps running in the menu bar: the scheduler, the pull request watcher, the Telegram channel and agents in the middle of a turn. The window comes back when you open it again. The menu bar icon lists the bots with their next run and the chats waiting for an answer, plus Open at Login

**Voice**

- Talk to your agent on this machine. Listening uses a local Whisper model; replies use [Supertonic 3](https://huggingface.co/supertone-oss-archive/supertonic-3), a local neural voice downloaded on first use. In Local mode, microphone audio stays on the computer
- Conversation mode: a live loop — listen, send as you talk, speak replies, interrupt
- Speak replies, send when you stop talking, and keep listening after replies
- With a signed-in Codex subscription, enable Conversation mode in Settings → Voice and select Codex Voice. This uses the bundled Codex app server and your ChatGPT plan, without an API key. Local is the default.
- Codex Voice streams microphone audio to OpenAI and speaks with you directly. Ordinary conversation stays out of the project chat. Explicit actions go to the selected agent with relevant context. OpenAI receives the agent’s result for a spoken update. If the voice connection fails, the session ends. Local mode sends transcribed speech directly to the chat agent.
- Mic, voice, speed, and language in Settings. Language is the one replies are spoken in, or Auto to pick one per reply. Turn on Conversation mode, then use the Local voice or Codex Voice button in chat

**Chats**

- Multiple chats per project, each on Grok, Claude, Codex or a model from an inference provider
- Each chat has its own model and effort (menu next to Ask · Auto · Plan, or `/model` and `/effort`). A started chat can switch to another agent and keeps the conversation
- Concurrent streams: switch tabs without cancelling
- Real Grok Build, Claude Code and Codex sessions — Grok Build and Claude Code sessions already on disk for a folder show up in that project
- Codex runs on your ChatGPT plan sign-in, lists its own models and effort levels, and asks before each tool that changes something
- A provider's model runs on the app's own agent with only the provider's API key: no CLI and no sign-in. That agent reads, writes and edits files, searches, runs commands, fetches pages, uses MCP servers, asks for permission, has plan mode and `/compact`, and hands work to subagents
- A chat's agent session closes after 15 minutes idle and loads again from its transcript with the next message. At most 8 stay open; a session with a running turn or a question waiting on you is never closed
- Search the sidebar by project name, chat title, or anything said in a chat
- A notification and Dock badge when a chat finishes or needs your approval while Workbench is in the background
- Ask / Auto / Plan permission modes, including plan cards you can approve, revise, or abandon
- Isolated git worktrees so concurrent chats on the same repo do not clobber each other: a chat gets one when another chat is already working in the folder, or when you ask for an experiment
- Chats that share a folder ask before editing a file another chat changed and has not committed: wait for that chat, edit anyway, or skip
- Checkpoints and rewind of files plus later messages
- Replies show the time they were posted, and the date too (with the year when it is not this year) for a message from an earlier day; hover for the full date
- Click an image in a chat to see it larger in an overlay
- A `mermaid` block in a reply shows as its diagram
- A file path in a reply, or a Markdown link to a local file, opens as a tab in the browser pane: Markdown rendered, images, PDF and HTML as they are, other text as plain text. Only files inside the chat's project, worktree or bot folder open
- Questions the agent asks during a turn show in the chat, and your answer goes back to it
- A Claude chat shows its subagents and background commands above the composer, and the reply the agent writes when that work ends
- Handoff: when the context passes 60% or 120k tokens, the chat offers to continue in a new chat that starts from a written summary (`/handoff`)
- First-run project briefing, Codegraph index status, and an orientation card

**Panes**

- Thought process: live tool and activity stream
- Browser: in-app webview with tabs; each project and bot keeps its own set, saved across restarts. The agent can drive the selected tab of its own project; pick and annotate a page element; screenshots; YouTube captions; a Developer Tools button; Forget cookies and logins
- Git: branch, ahead/behind, commit graph, diffs, stage / unstage / discard, commit, checkout, new branch, merge a chat’s worktree branch back into the project
- Files: the folder tree of the project, or of the chat's worktree, with each file's Git status and a Changes filter for uncommitted files. A file opens in an editor in place of the chat, with Save (`Cmd/Ctrl+S`), a Markdown preview and syntax highlighting from the languages installed in Settings
- Knowledge: Obsidian-compatible `knowledge/` vault with a graph pane and generated maps; `mermaid` blocks in notes show as diagrams

**Composer**

- Markdown replies, `@file` / folder mentions, pasted screenshots, and attachments of any file type (up to 25 MB; the agent gets a non-image file as a path to read)
- Slash-command palette: `/new`, `/rewind`, `/plan`, `/ask`, `/always-approve`, `/commit`, `/review`, `/model`, `/settings`, `/usage`, `/transcribe`, `/btw`, `/export` (save the chat as Markdown), and more
- The agent’s own commands and skills show in the same palette, such as `/compact` and `/context`. Grok chats also get `/imagine`
- MCP servers for every chat: Settings → MCP (or `/mcps`) takes the usual `mcpServers` JSON, local commands or `http`/`sse` URLs. Search the MCP Registry from there. They load next to the Workbench’s own `browser` and `workbench` servers and each agent’s own MCP config
- Steer a running task, or `/btw` a side question without dropping it. In a Claude chat a steer goes into the running turn, so its subagents keep going

**Agent tools**

Every chat gets the Workbench's `workbench` MCP server next to `browser`:

- `show_visual`: a chart, diagram or mock-up drawn as HTML, shown sandboxed in the chat
- `delegate` and `nudge`: hand a task to a child chat on Grok, Claude, Codex or a provider's model, optionally in its own worktree, wait for its answer, and send it back with a follow-up. Settings caps how many run at once
- `/conduct <job>`: the chat plans, hands each task to a subagent with acceptance criteria, and checks what comes back. A Claude chat with subagents allowed orchestrates them the same way
- `list_chats`, `read_chat` and `start_chat`: look up and open other chats in the same project. A bot, from its own chat, can name a project (`list_projects` shows them) to give that project a job in a new chat and read its answer later
- `schedule_task` and `cancel_schedule`: run a prompt in the project once or on a cron. Each schedule has its own chat in the sidebar with the time to its next run
- `link_pr`, `pr_status` and `unlink_pr`: link a GitHub pull request to the chat, show its checks and review state, and wake the chat when checks finish, a review comes in or it closes. Uses the GitHub CLI (`gh`)
- `request_secret`: the agent asks for an API key or token; you type it in a password field, it is kept encrypted with the system keychain per project, or per bot for a bot's own secrets, and set as an environment variable in the agent's shell. The model never sees the value
- `validate_design` and `export_pdf`: check a DESIGN.md, and save a plain-text report as a PDF in the chat's design system (the built-in Harbour when none is set)

**Bots**

- A Bots section in the sidebar. A bot is an agent of its own with a name, an avatar, instructions, a model, the tools it may use without asking, skills and schedules, and it works in its own folder
- Each bot has its own chat, and its schedules are listed under it in the sidebar. A finished scheduled run posts its answer in the bot's chat
- Type `@` in a chat to ask a bot. A message that starts with `@Name` goes to that bot; a bot named later in a message is asked by the chat's agent with `ask_bot`. A bot asked from a chat answers at once with "On it." and a Working sign, and its answer then takes that message's place. Its permission prompts, questions and secret requests show in the asking chat
- Each bot keeps a memory folder with a `MEMORY.md` index, and all bots share a memory for what every bot should know
- Documents: add PDF, EPUB, text and Markdown files, converted into one Markdown file per chapter with an outline
- Skills of its own, and a pick of MCP servers per bot
- A Grok bot makes images with the image model (`image_gen`, `image_edit`)
- Chief of staff: a bot the app makes, which cannot be deleted. On a heartbeat (every 30 minutes from 08:00 to 18:59 by default) it reads its checklist and the open work each bot keeps in `STATUS.md`, hands due work to the right bot with `ask_bot`, and notifies you only when something needs you. Each bot keeps a `LESSONS.md` in its memory that its sessions start with, and adds a rule there when something goes wrong. What a bot cannot solve itself, and every failed or interrupted run, goes in its `PROBLEMS.md`; the chief reviews those on the heartbeat, writes the lesson in that bot's `LESSONS.md` and removes the entry

**Telegram**

- Settings → Channels connects a Telegram bot: paste its token from @BotFather (kept encrypted with the system keychain), press Pair and send `/pair` with the code to that bot. From then on only that Telegram account is listened to
- A direct message goes to the chief of staff, or to another bot when it starts with `@Name`. Settings chooses which bots and projects are reachable
- Pair a group with Topics turned on and the bot as an admin that may manage topics, and each reachable bot and project gets its own topic. A project's topic runs a chat in that project; `/new` starts a fresh one. A topic made by hand is linked to the bot or project of its name. When Telegram refuses a topic or asks to wait, Settings shows why and the app tries again
- A bot's messages, questions and approvals arrive in Telegram, with buttons to answer. Secrets are only asked for in the app. A reply to a message you typed in the app stays in the app; scheduled runs, heartbeats and a bot's own notices still go to Telegram
- Voice notes are transcribed on this machine, and `/voice on` also sends each reply as a voice memo

**Design systems**

- A Design systems button at the bottom of the sidebar keeps a library of [DESIGN.md](https://github.com/google-labs-code/design.md) systems, each with a `decisions.md` for the reasons behind it. Start from the built-in Harbour, or import a DESIGN.md or a folder. Saving writes `tokens.json` and a report template next to it
- Pick a system for a project, override it for one chat, or set a bot default that the bot's scheduled chats inherit. A chat override wins over the bot default, and that over the project's
- Each ordinary turn sends the selected DESIGN.md, its decisions and the system's folder path to the chat's agent, on whatever model, with a bundled `workbench-design` skill. Slash commands skip this
- Extract asks the active chat to write a DESIGN.md from a URL or file. Report previews a plain-text report in the system's style, and Save PDF saves it. Export folder makes a portable copy to import on another machine. See [docs/design-systems.md](docs/design-systems.md)

**Settings**

- One dialog with sections: Agent, Providers, Subagents, Voice, Memory, Secrets, MCP servers, Channels, Appearance, Languages and About
- Default agent for new chats: Grok, Claude, Codex or a provider
- Short replies: chats you talk to answer briefly, on any agent. Each bot has its own switch on its page
- Grok signs in with `grok login` (SuperGrok), with an optional API-key fallback. Claude uses your `claude auth login`, Codex your `npx @openai/codex login`
- Model and effort picker: Grok 4.6 by default; Claude and Codex chats list the models and effort levels their agent offers
- Providers: add OpenRouter, OpenAI, Anthropic, Ollama or a custom endpoint, with its key and a choice of its models. Those models show in the chat model picker and on the bot page. Keys are kept encrypted with the system keychain
- Languages: search Shiki's catalogue of TextMate grammars, or import a TextMate JSON file, for syntax highlighting in the Files editor
- Subagents: the model for a conductor, the model for every worker, and how many run at once (or None)
- Secrets: the names kept per project or per bot, with delete
- Appearance: built-in themes plus import and export of custom themes, and a chat width (Standard, Wide, Wider or Full)
- Usage snapshot in the status bar, with the Codex plan's 5-hour and weekly limits for a Codex chat

## License

[MIT](LICENSE)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).
