import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'fs/promises'
import { basename, join, relative, sep } from 'path'
import type { Meeting } from '../shared/notetaker'
import { notetakerVaultPath } from './bots'
import { MEETINGS_FOLDER, VAULT_FOLDER, registerObsidianVault } from './knowledge'
import { withLock } from './storeIo'

/**
 * The notetaker bot's Obsidian vault: its meeting notes in Meetings/ and the transcripts they come from in
 * Transcripts/. Apart from the projects' knowledge vaults, so nothing here is generated; the knowledge pane shows it on
 * the Notetaker's page. A meeting assigned to a project has its note in the project's knowledge vault instead, in
 * Meetings/, and its transcript in Meetings/Transcripts/.
 */

const MEETINGS = 'Meetings'
const TRANSCRIPTS = 'Transcripts'
const MAX_TITLE = 80

const HOME = `# Meetings

The meeting notes the Notetaker bot writes after each meeting it joined, with the transcripts they come from.

- ${MEETINGS}/: one note per meeting, with its summary, decisions, action items and open questions.
- ${TRANSCRIPTS}/: what was said, from the meeting's live captions with the speakers' names, or from automatic speech
  recognition without them when there were no captions.

Obsidian links no folders, so open them in the file list on the left.
`

/** Obsidian's settings for this vault: new notes and wiki-links as the meeting notes have them. */
const OBSIDIAN_APP = `${JSON.stringify({ newFileLocation: 'folder', newFileFolderPath: MEETINGS, newLinkFormat: 'shortest' }, null, 2)}\n`

/** Writes `contents` unless the file is there already. */
async function writeIfMissing(path: string, contents: string): Promise<void> {
  await writeFile(path, contents, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
}

/** The vault with its folders, its Home.md and Obsidian's settings, known to Obsidian. Leaves what is there alone. */
export async function ensureNotetakerVault(botId: string): Promise<string> {
  const vault = notetakerVaultPath(botId)
  await mkdir(join(vault, MEETINGS), { recursive: true })
  await mkdir(join(vault, TRANSCRIPTS), { recursive: true })
  await writeIfMissing(join(vault, 'Home.md'), HOME)
  await mkdir(join(vault, '.obsidian'), { recursive: true })
  await writeIfMissing(join(vault, '.obsidian', 'app.json'), OBSIDIAN_APP)
  await registerObsidianVault(vault)
  return vault
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** The meeting's title as it can stand in a file name and a wiki-link. */
function safeTitle(title: string): string {
  // eslint-disable-next-line no-control-regex
  const text = title.replace(/[/\\:*?"<>|#^[\]\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return text.slice(0, MAX_TITLE).trim() || 'Meeting'
}

/**
 * `<YYYY-MM-DD> <title>`, by the meeting's local start. A later `attempt`, for when another meeting has that name
 * already, adds the start time: ` (HH.mm)`, then ` (HH.mm 2)` and on.
 */
export function meetingNoteName(meeting: Pick<Meeting, 'title' | 'start'>, attempt = 0): string {
  const start = new Date(meeting.start)
  const name = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} ${safeTitle(meeting.title)}`
  if (attempt === 0) return name
  const time = `${pad(start.getHours())}.${pad(start.getMinutes())}`
  return `${name} (${attempt === 1 ? time : `${time} ${attempt}`})`
}

/** Whether the transcript at `path` is of this occurrence: its frontmatter has the meeting's id and scheduled start. */
async function isTranscriptOf(path: string, meeting: Pick<Meeting, 'id' | 'start'>): Promise<boolean> {
  const text = await readFile(path, 'utf8').catch(() => '')
  const line = text.match(/^meeting_id: (.*)$/m)?.[1]
  const start = text.match(/^scheduled_start: (.*)$/m)?.[1]?.trim()
  if (!line || !start || Date.parse(start) !== Date.parse(meeting.start)) return false
  try {
    return String(JSON.parse(line)) === meeting.id
  } catch {
    return false
  }
}

function transcriptHeader(meeting: Meeting): string {
  const date = meetingNoteName(meeting).slice(0, 10)
  return [
    '---',
    `date: ${date}`,
    `title: ${JSON.stringify(meeting.title)}`,
    `platform: ${meeting.platform}`,
    `meeting_id: ${JSON.stringify(meeting.id)}`,
    `scheduled_start: ${meeting.start}`,
    `scheduled_end: ${meeting.end}`,
    `attendees: [${meeting.attendees.map((attendee) => JSON.stringify(attendee)).join(', ')}]`,
    'tags: [transcript]',
    '---',
    `# ${meeting.title}`,
    ''
  ].join('\n')
}

/** Where a meeting's note and transcript go: the vault, and the folders in it. `project` is set for a project's. */
export type MeetingPlace = {
  vault: string
  notes: string
  transcripts: string
  project?: { id: string; name: string; path: string }
}

/** The Notetaker's own vault, for a meeting with no project. */
export function botPlace(botId: string): MeetingPlace {
  const vault = notetakerVaultPath(botId)
  return { vault, notes: join(vault, MEETINGS), transcripts: join(vault, TRANSCRIPTS) }
}

/** The project's knowledge vault: notes in Meetings/, transcripts in Meetings/Transcripts/. */
export function projectPlace(project: { id: string; name: string; path: string }): MeetingPlace {
  const vault = join(project.path, VAULT_FOLDER)
  const notes = join(vault, MEETINGS_FOLDER)
  return { vault, notes, transcripts: join(notes, TRANSCRIPTS), project: { id: project.id, name: project.name, path: project.path } }
}

/** What the app writes in a project's Meetings/Transcripts/: git ignores the transcripts, and keeps only this file. */
export const TRANSCRIPTS_GITIGNORE =
  '# Written by Datapad Workbench: meeting transcripts stay out of git. "Include transcripts in git" in the Notetaker settings removes this file.\n*\n!.gitignore\n'

/**
 * Makes the place's folders, and nothing else of a project's vault, so no knowledge is generated for it. In a
 * project, Meetings/Transcripts/ gets the .gitignore that leaves the transcripts out of git, or, with `inGit`, loses
 * it again; one the user changed is left as it is.
 */
export async function preparePlace(place: MeetingPlace, inGit: boolean): Promise<void> {
  await mkdir(place.transcripts, { recursive: true })
  await mkdir(place.notes, { recursive: true })
  if (!place.project) return
  const ignore = join(place.transcripts, '.gitignore')
  if (!inGit) await writeIfMissing(ignore, TRANSCRIPTS_GITIGNORE)
  else if ((await readFile(ignore, 'utf8').catch(() => null)) === TRANSCRIPTS_GITIGNORE) await rm(ignore, { force: true })
}

/** The wiki-link to a transcript from a note in the same vault. */
export function transcriptLink(place: MeetingPlace, transcriptPath: string): string {
  const folder = relative(place.vault, place.transcripts).split(sep).join('/')
  return `[[${folder}/${basename(transcriptPath, '.md')}]]`
}

/**
 * Starts the meeting's transcript in the place and gives its full path. A transcript of this occurrence that is there
 * already, from before a restart, is kept. Another meeting's of the same name gets a name with the start time.
 */
export async function startTranscript(place: MeetingPlace, meeting: Meeting): Promise<string> {
  const folder = place.transcripts
  await mkdir(folder, { recursive: true })
  for (let attempt = 0; ; attempt++) {
    const path = join(folder, `${meetingNoteName(meeting, attempt)}.md`)
    const made = await withLock(path, async () => {
      try {
        await writeFile(path, transcriptHeader(meeting), { flag: 'wx' })
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        return isTranscriptOf(path, meeting)
      }
    })
    if (made) return path
  }
}

/** Where the meeting note of a transcript goes: the same name, in the place's notes folder. */
export function meetingNotePath(place: MeetingPlace, transcriptPath: string): string {
  return join(place.notes, basename(transcriptPath))
}

/**
 * Brings the meeting's transcript to `transcript` from one of `folders`, where it was started before its project
 * changed. Leaves it where it is when `transcript` has text already.
 */
export async function moveTranscript(meeting: Meeting, transcript: string, folders: string[]): Promise<void> {
  for (const folder of folders) {
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      const path = join(folder, name)
      if (path === transcript || !name.endsWith('.md') || !(await isTranscriptOf(path, meeting))) continue
      if (await transcriptHasText(transcript)) return
      const text = await readFile(path, 'utf8')
      await withLock(transcript, () => writeFile(transcript, text))
      await rm(path, { force: true })
      return
    }
  }
}

/** `[hh:mm:ss]` from the start of the recording. */
function offset(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `[${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}]`
}

/** Adds what was said in one stretch of the recording, `offsetMs` after its start, as a paragraph. */
export async function appendTranscript(path: string, offsetMs: number, text: string): Promise<void> {
  const spoken = text.replace(/\s+/g, ' ').trim()
  if (!spoken) return
  await withLock(path, () => appendFile(path, `\n${offset(offsetMs)} ${spoken}\n`))
}

/** `[mm:ss]` from the start of the recording; the minutes go past 59. */
function captionOffset(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `[${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}]`
}

/** Adds one line of the live captions, `offsetMs` after the start of the recording, with who said it. */
export async function appendCaption(path: string, offsetMs: number, speaker: string, text: string): Promise<void> {
  const spoken = text.replace(/\s+/g, ' ').trim()
  if (!spoken) return
  const who = speaker.replace(/\s+/g, ' ').trim()
  await withLock(path, () => appendFile(path, `\n${captionOffset(offsetMs)} ${who ? `**${who}**: ` : ''}${spoken}\n`))
}

/** Whether anything was said in the transcript, from captions or speech recognition. */
export async function transcriptHasText(path: string): Promise<boolean> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return /^\[\d{2,}:\d{2}(:\d{2})?\] \S/m.test(text)
}

/** Whether the transcript has lines from the live captions. */
export async function transcriptHasCaptions(path: string): Promise<boolean> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return /^\[\d{2,}:\d{2}\] \S/m.test(text)
}
