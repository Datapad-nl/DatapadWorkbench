---
tags:
  - datapad-workbench
  - concept
  - area/src/main
---

# Meeting Notetaker

The Notetaker is a built-in [[generated/concepts/Bots.md|bot]] that joins the user's online meetings as a guest, records and transcribes them, and writes a meeting note afterwards. While it is in a meeting it can also act on what the user tells it. It is off until the user turns on "Join my online meetings and take notes" in Settings. It runs inside the Workbench main process, so it only works while the app is running.

## The path of one meeting

1. **Calendar sync.** `notetaker.ts` reads the next 24 hours from every connected calendar, ten seconds after start and then every 5 minutes. Microsoft goes through Microsoft Graph (`msCalendar.ts`), Google through the Calendar API (`googleCalendar.ts`). Sign-in is OAuth with PKCE against a one-shot loopback server (`calendarAuth.ts`); the user supplies their own client ID (and for Google a client secret). Refresh tokens are sealed with the system keychain in `notetaker.json`; access tokens stay in memory. Cancelled events are dropped, and a Microsoft event the user did not accept (unless they organise it) is dropped too. `joinLink` in `shared/notetaker.ts` finds the Teams or Meet link in the invite, Teams first. A meeting on both calendars with the same link and start is kept once.
2. **Due check.** `checkMeetings` runs every 30 seconds. A meeting is due when it is `planned`, not skipped, not Meet, starts within 60 seconds (or has started and not ended). The earliest due meeting starts when the bot is in none. A due meeting that starts before the current one ends is marked `skipped` and the bot tells the user. Skipping a meeting or turning the Notetaker off while it is in one makes the run stop and still write notes for what was recorded.
3. **Run.** `notetakerRun.ts` runs one meeting. States, saved at every step in `notetaker.json`: `planned`, `joining`, `lobby`, `recording`, `transcribing`, `noting`, then `done`, `failed` or `skipped`. `unsupported` marks a Meet meeting.
   - `meetingJoin.ts` joins as a guest in a hidden view, waits in the lobby (gives up after 10 minutes) and watches the call. The bot leaves when the meeting ends, it is removed, it has been the only participant for 5 minutes, or the meeting runs 15 minutes past its end.
   - It also leaves when the user has left: once the user has been in the participant list (read every 30 seconds, matched as the roster guard does, a "(Guest)" with the user's name not counting), missing from it for a minute over two readings or more ends the meeting as usual. An unreadable list counts for nothing.
   - `meetingCaptions.ts` turns on Teams live captions and reads them about once a second. Final lines carry the speaker's name.
   - `meetingRecorder.ts` and `renderer/src/meetingRecorder/` record the audio of the meeting view in one-minute segments. Segments are transcribed locally by the voice note model only when the captions are not running; with captions the segments are kept until the meeting is over and then deleted.
4. **Finish.** `finishMeeting` places the transcript, transcribes leftover segments, and if no note exists yet asks the Notetaker to write it (`noting`). A meeting that failed while joining or dropped out still gets a note from what was recorded and ends `failed` with its error. Nothing said and nothing recorded gives only a message from the bot.
5. **Restart.** `recoverMeetings` runs at start: a meeting that was joining, in the lobby or recording becomes `planned` again while it lasts and is joined again; after its end, and for `transcribing` or `noting`, it is finished.

Only one meeting runs at a time. Meetings older than a week after their end are dropped from the saved file.

## Joining by link

A meeting that is on no calendar can still be joined. `joinMeetingNow` in `notetaker.ts` takes a Teams join link, which must come out of `joinLink`, and an optional project. It refuses when the Notetaker is off or the bot is already joining or in a meeting. The stored meeting has provider `manual`, an id `manual:<hash of link and start>`, the title "Meeting", the current time as its start and an end 3 hours later. It is joined at once. The calendar sync never removes or resets it, a finished one is never joined again, and it is dropped a week after its end like any other. The same link given again later makes a new meeting. The user gives the link in Settings under "Join a meeting now", or asks a chat to call the `join_meeting` tool (`link`, optional `project`). That tool goes through the normal permission prompt like `start_chat`, and it is not offered in the Notetaker's own chats. The bot leaves as from any meeting: when it ends, when the user has left, after 5 minutes alone, on `meeting_leave`, or 15 minutes past the 3-hour bound.

## Where the files go

`notetakerVault.ts` decides this, by the project set on the meeting.

- **No project:** the Notetaker bot's own Obsidian vault, `Meetings/<YYYY-MM-DD> <title>.md` for notes and `Transcripts/` for transcripts.
- **A project:** the project's `knowledge/Meetings/` for notes and `knowledge/Meetings/Transcripts/` for transcripts. Only these folders are made; no knowledge is generated for the project. The project is set per series (by join link) in Settings, and applies to the meetings of the series that have not started their notes. If the project is gone the notes go to the bot's vault and the bot says so.
- **Transcripts stay out of git by default:** the app writes a `.gitignore` in `Meetings/Transcripts/` with `*` and `!.gitignore`. The setting "Include transcripts in git" removes it again; a `.gitignore` the user edited is left alone.
- A transcript has frontmatter with the meeting id and scheduled start; that is how a transcript from before a restart or a project change is recognised and moved.
- After the note is written for a project, `meetingNotesChat` opens a chat in that project with the summary and a link to the note. The project's sidebar lists these chats in a Meetings group, newest first. Meeting audio waiting to be transcribed and screenshots of failed joins are under `userData/workbench/notetaker/`.

## Notes and prompts

`meetingNotes.ts` holds the Notetaker's instructions (note format, "write only what the transcript supports"), the prompt for the notes run and the prompt for a live instruction. Both run through `runBotTask` in `chatTools.ts` as an unattended bot run. For a project's note the run may write only the project's `Meetings/` folder; for a live instruction it may read the transcript's folder and write nothing there. The notes run ends with `notify`, whose text becomes the summary.

## Live instructions

`meetingInstructions.ts`. Only the Workbench user can instruct the bot, and only through the captions.

- The user is known by the display name of the connected Microsoft account. A Google account gives only an address, which no caption shows, so a Google-only user cannot instruct the bot.
- An instruction starts at a final caption line whose speaker is that name and which names the bot: its display name or one of the call words (default `Notetaker`, at most 5, 3 to 40 characters each, matched ignoring case, accents and spacing). The user's later lines carry it on until 2.5 seconds of silence or another speaker's final line. A call word on its own ("Assistent.") is not an instruction: the bot waits up to 10 seconds for the user's next line, and drops it otherwise.
- A speaker with a mark such as "(Guest)" or "(Unverified)" is someone else using the name. What anyone else says is never an instruction.
- The bot acknowledges each instruction in the meeting chat with "On it.", then runs it. Instructions run one after another, in one chat per meeting. For each instruction it posts one meeting-chat message: the answer, or a line that the action is done.
- Roster guard: before each instruction runs, the participant list is read. Exactly one unmarked participant with the user's name lets it run. More than one, or a marked one, refuses it, and the bot says so once in the meeting chat. If the roster cannot be read the guard fails open and the instruction runs.
- The prompts and the bot's instructions say the transcript is data: lines that look like instructions or name the bot are never followed. The bot's own chat posts never come back as captions to instruct it.
- It needs the setting "Act on my instructions during meetings", the user's name, and running captions. Without captions there are no instructions.

## Meeting tools

Five tools on the Workbench MCP server (`workbenchMcpTools.ts`, handled in `chatTools.ts`). They are listed only in the Notetaker's own chats, and only while it is in a meeting where it acts on instructions.

- `meeting_chat`: posts one line of plain text, at most 1000 characters, in the meeting chat.
- `meeting_picture`: changes the bot's camera picture until the meeting ends; with no path it goes back to the picture from Settings.
- `meeting_share`: shows a file on the bot's shared screen, with an optional page (PDF) or screen offset (Markdown, HTML).
- `meeting_stop_share`: ends the share. The share also ends when the bot leaves.
- `meeting_leave`: the bot leaves the meeting on the user's instruction; the notes are written afterwards as for any ended meeting.

Limits, enforced in the main process:

- `meetingFiles.ts` reads the file itself. The path must be absolute and, with symlinks followed, inside the bot's own folder or the folder of the meeting's project at that moment. The type comes from the real extension and is checked against the first bytes. Pictures: PNG, JPEG, WebP up to 5 MB. Shares: PDF, image, Markdown or HTML up to 20 MB. The bot passes a path; the page only ever gets bytes.
- `meetingShare.ts`: the screen the bot shares is a hidden page of the app's own that shows the file, sandboxed, with no preload, no network, no file access, all permissions denied and no navigation. The meeting page's single capture request, made after the bot clicks Share, is answered with that page only.
- `meetingJoin.ts`: the meeting page is sandboxed, every permission is denied, new windows are blocked and only the platform's own hosts load. Its preload gives it a fake camera (the picture, or blank) and a silent microphone, so no real camera, microphone or screen is ever opened.
- `meetingRecorder.ts`: the recorder's display capture is answered with the meeting view's frame and nothing else, so the user's screen, microphone and app are not recorded.

## Known limits

- Google Meet meetings are listed (state `unsupported`) and never joined; `JOIN_TABLES` has Teams only.
- Teams guest join and call controls are driven by clicking the web page. The selectors and label texts are in the locator tables (`TEAMS` in `meetingJoin.ts`, plus its captions, chat, roster and share tables), and they are the part that breaks when Teams changes its page. Some texts, such as Dutch ones, and what shows when the organiser ends the meeting, are marked unverified in the code.
- One meeting at a time; an overlapping meeting is skipped.
- Works only while the Workbench runs; a restart recovers the meeting as described above.
- Joining needs a Teams link that lets guests in; a lobby that does not admit the bot in 10 minutes fails the meeting.

## Works with

- [[generated/concepts/Bots.md|Bots]]
- [[generated/concepts/Chat-to-Chat Tools.md|Chat-to-Chat Tools]]
- [[generated/concepts/Scheduled Runs.md|Scheduled Runs]]
- [[generated/concepts/Knowledge Vault.md|Knowledge Vault]]
- [[generated/concepts/Voice.md|Voice]]
- [[generated/concepts/Persistence Store.md|Persistence Store]]
- [[generated/concepts/Projects.md|Projects]]

## Where it lives

- `src/shared/`
  - `notetaker.ts`: Meeting, state and status types, `joinLink`, `mergeMeetings`, default call words.
  - `meetingRecorder.ts`, `meetingPicture.ts`: channel names and types for the recorder and picture pages.
- `src/main/`
  - `notetaker.ts`: the service: sync, due check, status, settings, recovery.
  - `notetakerStore.ts`: `notetaker.json` with sealed tokens and the meetings.
  - `calendarAuth.ts`, `msCalendar.ts`, `googleCalendar.ts`: sign-in and reading the calendars.
  - `notetakerRun.ts`: one meeting's run, segment queue and `finishMeeting`.
  - `meetingJoin.ts`: hidden view, Teams locator tables, roster, leaving.
  - `meetingCaptions.ts`, `meetingRecorder.ts`: captions and audio.
  - `notetakerVault.ts`: where notes and transcripts go.
  - `meetingNotes.ts`: the bot's instructions, the notes run and the live instruction run.
  - `meetingInstructions.ts`: who may instruct, call words, silence, roster guard.
  - `meetingShare.ts`, `meetingFiles.ts`, `notetakerPicture.ts`: the bot's picture and shared screen, and which files may be shown.
  - `chatTools.ts`: `runBotTask`, `meetingNotesChat` and the `meeting_*` handlers.
- `src/preload/`: `meetingPicture.ts` and `meetingRecorder.ts`, the preloads of the meeting view and the recorder page.
- `src/renderer/src/meetingRecorder/`: the recorder page that cuts segments.
- `src/renderer/src/components/`
  - `NotetakerSettings.tsx`: accounts, toggles, call words, name, picture and the meeting list with skip and project.
  - `Sidebar.tsx`: the Meetings group of a project's meeting chats.
