import { createHash } from 'crypto'
import { net, shell } from 'electron'
import {
  joinLink,
  mergeMeetings,
  type CalendarProvider,
  type Meeting,
  type MeetingState,
  type NotetakerAccount,
  type NotetakerMeeting,
  type NotetakerStatus
} from '../shared/notetaker'
import {
  OAuthError,
  accessToken,
  authorize,
  cancelAuthorize,
  forgetAccessToken,
  rememberAccessToken,
  savedConfig,
  type AuthDeps,
  type Fetch
} from './calendarAuth'
import { botFolder, listBots } from './bots'
import * as googleCalendar from './googleCalendar'
import * as msCalendar from './msCalendar'
import { readNotetaker, seal, unseal, updateNotetaker, type NotetakerFile } from './notetakerStore'
import { picturePath, picturePreview, removePicture, savePicture } from './notetakerPicture'
import {
  finishMeeting,
  runMeeting,
  type Appearance,
  type MeetingDeps,
  type MeetingRun,
  type Placed,
  type RunDeps
} from './notetakerRun'
import { botPlace, preparePlace, projectPlace } from './notetakerVault'
import { cleanCallWords, startLiveInstructions, type LiveInstructions, type MeetingScreen } from './meetingInstructions'
import { MAX_PICTURE_BYTES, MAX_SHARE_BYTES, PICTURE_KINDS, SHARE_KINDS, readMeetingFile } from './meetingFiles'
import type { RosterName } from './meetingJoin'
import type { MeetingStage } from './meetingShare'

/**
 * The meeting notetaker: reads the online meetings of the next day from the user's Microsoft and Google calendars,
 * and every 30 seconds starts the one that is due. notetakerRun.ts takes a meeting from joining to its note.
 */

const PROVIDERS: CalendarProvider[] = ['microsoft', 'google']
const LABELS: Record<CalendarProvider, string> = { microsoft: 'Microsoft', google: 'Google' }
const DAY_MS = 24 * 60 * 60_000
const SYNC_MS = 5 * 60_000
const FIRST_SYNC_MS = 10_000
const EXPIRED = 'The sign-in has expired or was revoked. Connect again.'
const CHECK_MS = 30_000
/** A meeting is joined this long before it starts. */
const DUE_MS = 60_000
const OVERLAP = 'Another meeting was being recorded'
/** A meeting joined by its link has no end on a calendar: this is its end, a bound the bot rarely reaches. */
const MANUAL_MS = 3 * 60 * 60_000
/** The bot is joining or in the meeting. */
const IN_MEETING: MeetingState[] = ['joining', 'lobby', 'recording']

let deps: AuthDeps = {
  fetch: (url, init) => net.fetch(url, init),
  openExternal: (url) => shell.openExternal(url),
  now: () => Date.now()
}
let onStatus: (status: NotetakerStatus) => void = () => {}
let ensureBot: () => Promise<unknown> = async () => {}

const accountErrors: Partial<Record<CalendarProvider, string>> = {}
let lastSync: string | undefined
let syncError: string | undefined
let syncing: Promise<NotetakerStatus> | null = null
/** The latest Connect; an earlier one it replaced says nothing about how it ended. */
let connectCount = 0
let watcher: NodeJS.Timeout | null = null
let firstSync: NodeJS.Timeout | null = null
let meetingDeps: MeetingDeps | null = null
let checker: NodeJS.Timeout | null = null
let checking = false
/** The meeting the bot is in, until it left. */
let active: { meeting: Meeting; run: MeetingRun } | null = null

/**
 * The ipc layer hands over where the status goes, and how the Notetaker bot and its vault are made, which would
 * otherwise pull the chats in here. Tests put a fake network, browser and clock here.
 */
export function registerNotetaker(input: {
  onStatus: (status: NotetakerStatus) => void
  ensureBot?: () => Promise<unknown>
  /** How meetings are joined, recorded, transcribed and noted. Without it no meeting is joined. */
  meetings?: MeetingDeps
  fetch?: Fetch
  openExternal?: (url: string) => Promise<void>
  now?: () => number
}): void {
  onStatus = input.onStatus
  if (input.ensureBot) ensureBot = input.ensureBot
  if (input.meetings) meetingDeps = input.meetings
  deps = {
    fetch: input.fetch ?? deps.fetch,
    openExternal: input.openExternal ?? deps.openExternal,
    now: input.now ?? deps.now
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A meeting the bot has done nothing with: planned, or one it does not join. */
/** The states of a meeting whose occurrence is over. */
const OVER: MeetingState[] = ['done', 'failed', 'skipped']

function notYet(meeting: NotetakerMeeting): boolean {
  return meeting.state === 'planned' || meeting.state === 'unsupported'
}

function isConnected(file: NotetakerFile, provider: CalendarProvider): boolean {
  return Boolean(unseal(file[provider]?.refreshToken))
}

function account(file: NotetakerFile, provider: CalendarProvider): NotetakerAccount {
  const saved = file[provider]
  return {
    provider,
    configured: Boolean(savedConfig(file, provider)),
    connected: isConnected(file, provider),
    email: saved?.email,
    name: provider === 'microsoft' ? file.microsoft?.name : undefined,
    error: accountErrors[provider],
    clientId: saved?.clientId,
    tenantId: provider === 'microsoft' ? file.microsoft?.tenantId : undefined
  }
}

function displayName(file: NotetakerFile): string {
  const name = file.microsoft?.name
  return file.displayName || (name ? `${name}'s Notetaker` : 'Notetaker')
}

function appearance(file: NotetakerFile): Appearance {
  return { displayName: displayName(file), picture: file.pictureAt ? picturePath() : undefined, userNames: userNames(file) }
}

export async function getNotetakerStatus(): Promise<NotetakerStatus> {
  const file = await readNotetaker()
  const now = deps.now()
  const bot = (await listBots()).find((item) => item.notetaker)
  return {
    enabled: file.enabled,
    botId: bot?.id,
    displayName: displayName(file),
    actOnInstructions: file.actOnInstructions,
    callWords: file.callWords,
    transcriptsInGit: file.transcriptsInGit,
    picture: (file.pictureAt && picturePreview(file.pictureAt)) || undefined,
    accounts: PROVIDERS.map((provider) => account(file, provider)),
    meetings: Object.values(file.meetings)
      .filter((meeting) => Date.parse(meeting.end) > now && Date.parse(meeting.start) < now + DAY_MS)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)),
    lastSync,
    syncError
  }
}

async function report(): Promise<NotetakerStatus> {
  const status = await getNotetakerStatus()
  onStatus(status)
  return status
}

function save(change: (file: NotetakerFile) => void): Promise<NotetakerFile> {
  return updateNotetaker(change, deps.now())
}

// ---- Settings

/** Saves the OAuth app's details. An empty Google secret keeps the saved one. Another client signs the account out. */
export async function saveNotetakerAccount(
  provider: CalendarProvider,
  input: { clientId?: unknown; tenantId?: unknown; clientSecret?: unknown }
): Promise<NotetakerStatus> {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const clientId = text(input.clientId)
  if (!clientId) throw new Error('Enter the client ID.')
  if (provider === 'microsoft') {
    const tenantId = text(input.tenantId)
    if (!tenantId) throw new Error('Enter the tenant ID.')
    await save((file) => {
      if (file.microsoft?.clientId !== clientId || file.microsoft.tenantId !== tenantId) file.microsoft = { clientId, tenantId }
    })
  } else {
    const secret = text(input.clientSecret)
    const file = await readNotetaker()
    if (!secret && file.google?.clientId !== clientId) throw new Error('Enter the client secret.')
    const clientSecret = secret ? seal(secret) : file.google!.clientSecret
    await save((next) => {
      if (next.google?.clientId === clientId) next.google.clientSecret = clientSecret
      else next.google = { clientId, clientSecret }
    })
  }
  forgetIfSignedOut(provider, await readNotetaker())
  return report()
}

function forgetIfSignedOut(provider: CalendarProvider, file: NotetakerFile): void {
  if (isConnected(file, provider)) return
  forgetAccessToken(provider)
  delete accountErrors[provider]
}

/** Signs in in the browser. Resolves once it is done or failed; the error shows on the account. */
export async function connectNotetakerAccount(provider: CalendarProvider): Promise<NotetakerStatus> {
  const config = savedConfig(await readNotetaker(), provider)
  if (!config) throw new Error('Save the client details first.')
  const mine = ++connectCount
  delete accountErrors[provider]
  try {
    const tokens = await authorize(config, deps)
    if (!tokens.refreshToken) throw new Error('No refresh token came back, so the notetaker could not stay signed in.')
    const who: { name?: string; email?: string } =
      provider === 'microsoft'
        ? await msCalendar.fetchProfile(tokens.accessToken, deps.fetch)
        : { email: googleCalendar.idTokenEmail(tokens.idToken) }
    const refreshToken = seal(tokens.refreshToken)
    await save((file) => {
      const saved = file[provider]
      if (!saved) return
      saved.refreshToken = refreshToken
      saved.email = who.email
      if (provider === 'microsoft' && file.microsoft) file.microsoft.name = who.name
    })
    rememberAccessToken(provider, tokens)
  } catch (error) {
    if (mine === connectCount) accountErrors[provider] = messageOf(error)
    return report()
  }
  void syncNotetakerCalendars().catch(() => {})
  return report()
}

/** Drops the tokens and the account's planned meetings. The client details stay. */
export async function disconnectNotetakerAccount(provider: CalendarProvider): Promise<NotetakerStatus> {
  forgetAccessToken(provider)
  delete accountErrors[provider]
  await save((file) => {
    const saved = file[provider]
    if (saved) {
      saved.refreshToken = null
      delete saved.email
    }
    if (file.microsoft && provider === 'microsoft') delete file.microsoft.name
    for (const [id, meeting] of Object.entries(file.meetings)) {
      if (meeting.provider === provider && notYet(meeting)) delete file.meetings[id]
    }
  })
  return report()
}

export async function setNotetakerEnabled(enabled: boolean): Promise<NotetakerStatus> {
  await save((file) => {
    file.enabled = enabled
  })
  if (enabled) {
    // Turning it off leaves the bot and its vault.
    await ensureBot()
    void syncNotetakerCalendars().catch(() => {})
  }
  void checkMeetings()
  return report()
}

/** Empty for the default name. */
export async function setNotetakerDisplayName(name: string): Promise<NotetakerStatus> {
  await save((file) => {
    file.displayName = name.trim()
  })
  return report()
}

export async function setNotetakerActing(on: boolean): Promise<NotetakerStatus> {
  await save((file) => {
    file.actOnInstructions = on
  })
  return report()
}

/** The words the user says to address the bot in a meeting; the default for none that qualify. */
export async function setNotetakerCallWords(words: unknown): Promise<NotetakerStatus> {
  await save((file) => {
    file.callWords = cleanCallWords(words)
  })
  return report()
}

/** Whether the transcripts in a project's Meetings/Transcripts/ go to git, for the folders written from now on. */
export async function setNotetakerTranscriptsInGit(on: boolean): Promise<NotetakerStatus> {
  await save((file) => {
    file.transcriptsInGit = on
  })
  return report()
}

/** Saves the image at `source`, a path the main process chose, as the picture the notetaker's camera shows. */
export async function setNotetakerPicture(source: string): Promise<NotetakerStatus> {
  await savePicture(source)
  await save((file) => {
    file.pictureAt = Date.now()
  })
  return report()
}

/** Without a picture the notetaker's camera is off. */
export async function removeNotetakerPicture(): Promise<NotetakerStatus> {
  await save((file) => {
    delete file.pictureAt
  })
  await removePicture()
  return report()
}

export async function setMeetingSkip(id: string, skip: boolean): Promise<NotetakerStatus> {
  if (!(await readNotetaker()).meetings[id]) throw new Error('That meeting is no longer on the calendar.')
  await save((file) => {
    const meeting = file.meetings[id]
    if (meeting) meeting.skip = skip
  })
  void checkMeetings()
  return report()
}

/** Once its notes run started, a meeting's notes stay where they are. */
const NOTED: MeetingState[] = ['noting', 'done', 'failed', 'skipped']

/**
 * The project a meeting's notes are saved with; null for the Notetaker's own vault. Every meeting of its series,
 * the ones with its join link, gets it too, those still to come included, until its notes run started.
 */
export async function setMeetingProject(id: string, projectId: string | null): Promise<NotetakerStatus> {
  const meeting = (await readNotetaker()).meetings[id]
  if (!meeting) throw new Error('That meeting is no longer on the calendar.')
  if (NOTED.includes(meeting.state)) throw new Error('The notes of that meeting are written already.')
  await save((file) => {
    if (projectId) file.seriesProjects[meeting.joinUrl] = projectId
    else delete file.seriesProjects[meeting.joinUrl]
    for (const item of Object.values(file.meetings)) {
      if (item.joinUrl !== meeting.joinUrl || (item.id !== id && (NOTED.includes(item.state) || item.state === 'unsupported'))) continue
      if (projectId) item.projectId = projectId
      else delete item.projectId
    }
  })
  return report()
}

/**
 * Sends the bot into a Teams meeting that is on no calendar, by its join link, now. Refused for any other link,
 * when the Notetaker is off, and while the bot is joining or in a meeting. The meeting ends 3 hours from now at the
 * latest; the bot leaves before that when the meeting ends, the user leaves or tells it to, or it is alone.
 */
export async function joinMeetingNow(input: { link: unknown; projectId?: string | null }): Promise<NotetakerStatus> {
  const found = joinLink(typeof input.link === 'string' ? input.link : '')
  if (!found) throw new Error('That is not a Teams meeting link. Paste the join link of the meeting.')
  if (found.platform !== 'teams') throw new Error('Only Teams meetings can be joined. Google Meet is not supported yet.')
  const file = await readNotetaker()
  if (!file.enabled) throw new Error('The Notetaker is off. Turn on "Join my online meetings and take notes" first.')
  const now = deps.now()
  const busy =
    active?.meeting ??
    Object.values(file.meetings).find(
      (meeting) =>
        IN_MEETING.includes(meeting.state) ||
        // Given just now and not started yet.
        (meeting.provider === 'manual' && meeting.state === 'planned' && !meeting.skip && Date.parse(meeting.end) > now)
    )
  if (busy) throw new Error(`The Notetaker is already in a meeting (${busy.title}). It joins one meeting at a time.`)
  const start = new Date(now).toISOString()
  const id = `manual:${createHash('sha256').update(`${found.joinUrl}|${start}`).digest('hex').slice(0, 16)}`
  const meeting: NotetakerMeeting = {
    id,
    provider: 'manual',
    platform: 'teams',
    joinUrl: found.joinUrl,
    title: 'Meeting',
    start,
    end: new Date(now + MANUAL_MS).toISOString(),
    attendees: [],
    state: 'planned',
    skip: false,
    ...(input.projectId ? { projectId: input.projectId } : {})
  }
  await save((next) => {
    next.meetings[id] = meeting
  })
  // Due at once: started here rather than at the next check.
  await checkMeetings()
  return report()
}

// ---- Meetings, for the part that joins them

/** Planned Teams meetings not skipped that start within `withinMs` or already started and have not ended. None when off. */
export async function dueMeetings(withinMs: number): Promise<NotetakerMeeting[]> {
  const file = await readNotetaker()
  if (!file.enabled) return []
  const now = deps.now()
  return Object.values(file.meetings)
    .filter(
      (meeting) =>
        meeting.state === 'planned' &&
        // Saved before Meet was left out, and not synced since.
        meeting.platform !== 'meet' &&
        !meeting.skip &&
        Date.parse(meeting.start) - withinMs <= now &&
        Date.parse(meeting.end) > now
    )
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
}

export async function setMeetingState(id: string, state: MeetingState, error?: string): Promise<NotetakerStatus> {
  await save((file) => {
    const meeting = file.meetings[id]
    if (!meeting) return
    meeting.state = state
    if (error) meeting.error = error
    else delete meeting.error
  })
  return report()
}

/** The names the user is known by in meetings: the display names of the connected calendar accounts. */
function userNames(file: NotetakerFile): string[] {
  const name = isConnected(file, 'microsoft') ? file.microsoft?.name?.trim() : undefined
  // A Google account gives its address only, which no caption shows.
  return name ? [name] : []
}

/**
 * The bot's picture and shared screen in the meeting, by the path of a file. The file is read here, and only from
 * the Notetaker's own folder or the folder of the project the meeting has at that moment.
 */
function meetingScreen(meeting: Meeting, meetings: MeetingDeps, stage: MeetingStage): MeetingScreen {
  const folders = async (): Promise<string[]> => {
    const project = (await meetingPlace(meeting, meetings)).place.project
    return [botFolder((await meetings.bot()).id), ...(project ? [project.path] : [])]
  }
  return {
    setPicture: async (path) =>
      stage.setPicture(path === null ? null : await readMeetingFile(path, await folders(), PICTURE_KINDS, MAX_PICTURE_BYTES)),
    share: async (path, page) => stage.share(await readMeetingFile(path, await folders(), SHARE_KINDS, MAX_SHARE_BYTES), page),
    stopShare: () => stage.stopShare()
  }
}

/**
 * Starts acting on what the user tells the bot in the meeting, when that is on and the user's name is known: only
 * a line the captions give that name can instruct the bot. With `stage` the bot can also change its picture and
 * share a file there, and with `leave` leave the meeting.
 */
export async function meetingInstructions(
  meeting: Meeting,
  transcript: string,
  say: (text: string) => Promise<void>,
  stage?: MeetingStage,
  roster?: () => Promise<RosterName[] | null>,
  leave?: () => void
): Promise<LiveInstructions | null> {
  const file = await readNotetaker()
  const names = userNames(file)
  const meetings = meetingDeps
  const act = meetings?.act
  if (!file.actOnInstructions || names.length === 0 || !meetings || !act) return null
  return startLiveInstructions({
    userNames: names,
    botName: displayName(file),
    callWords: file.callWords,
    say,
    screen: stage && meetingScreen(meeting, meetings, stage),
    roster,
    leave,
    run: (instruction) => act(meeting, transcript, instruction)
  })
}

/**
 * Where the meeting's notes go, by the project it has in notetaker.json now: that project's knowledge vault, or
 * the Notetaker's own vault without one or when the project is gone.
 */
async function meetingPlace(meeting: Meeting, meetings: MeetingDeps): Promise<Placed> {
  const file = await readNotetaker()
  const projectId = file.meetings[meeting.id]?.projectId
  const own = botPlace((await meetings.bot()).id)
  const places = [
    own,
    ...((await meetings.projects?.()) ?? []).flatMap((project) =>
      project.path ? [projectPlace({ id: project.id, name: project.name, path: project.path })] : []
    )
  ]
  const place = (projectId && places.find((item) => item.project?.id === projectId)) || own
  await preparePlace(place, file.transcriptsInGit)
  return {
    place,
    missing: Boolean(projectId) && place === own,
    elsewhere: places.filter((item) => item !== place).map((item) => item.transcripts)
  }
}

function runDeps(meetings: MeetingDeps): RunDeps {
  return {
    ...meetings,
    now: () => deps.now(),
    setState: setMeetingState,
    instructions: meetingInstructions,
    place: (meeting) => meetingPlace(meeting, meetings)
  }
}

/**
 * Starts the earliest due meeting when the bot is in none. A due meeting that starts before the current one ends
 * is skipped, and the user told. The current meeting is left when it was skipped or the notetaker turned off.
 */
export async function checkMeetings(): Promise<void> {
  if (checking || !meetingDeps) return
  checking = true
  try {
    const file = await readNotetaker()
    if (active) {
      if (!file.enabled) active.run.stop('off')
      else if (file.meetings[active.meeting.id]?.skip) active.run.stop('skip')
    }
    for (const meeting of await dueMeetings(DUE_MS)) {
      if (!active) {
        const run = runMeeting(meeting, appearance(file), runDeps(meetingDeps))
        const current = { meeting, run }
        active = current
        void run.left.then(() => {
          if (active === current) active = null
        })
      } else if (meeting.id !== active.meeting.id && Date.parse(meeting.start) < Date.parse(active.meeting.end)) {
        // The current meeting itself is planned still until its run saved that it is joining.
        await setMeetingState(meeting.id, 'skipped', OVERLAP)
        void meetingDeps
          .tell(`I skipped ${meeting.title}: I was recording ${active.meeting.title} at the time.`)
          .catch((error: unknown) => console.error('Notetaker: could not tell the user', error))
      }
    }
  } catch (error) {
    console.error('Notetaker: checking meetings failed', error)
  } finally {
    checking = false
  }
}

/**
 * After a restart: a meeting the bot was in is planned again while it lasts, so it is joined again; after its end
 * its recording is transcribed and noted. A meeting that was being transcribed or noted is finished.
 */
async function recoverMeetings(meetings: MeetingDeps): Promise<void> {
  const now = deps.now()
  const finish: NotetakerMeeting[] = []
  for (const meeting of Object.values((await readNotetaker()).meetings)) {
    if (meeting.state === 'joining' || meeting.state === 'lobby' || meeting.state === 'recording') {
      if (Date.parse(meeting.end) > now) await setMeetingState(meeting.id, 'planned')
      else finish.push(meeting)
    } else if (meeting.state === 'transcribing' || meeting.state === 'noting') {
      finish.push(meeting)
    }
  }
  void (async () => {
    for (const meeting of finish) {
      const recordedMs = Date.parse(meeting.end) - Date.parse(meeting.start)
      await finishMeeting(meeting, runDeps(meetings), { recordedMs, error: meeting.error })
    }
  })()
}

// ---- Sync

const FETCHERS: Record<
  CalendarProvider,
  (accessToken: string, from: Date, to: Date, fetch: Fetch) => Promise<Meeting[]>
> = {
  microsoft: msCalendar.fetchMeetings,
  google: googleCalendar.fetchMeetings
}

/** Reads the next 24 hours from every connected calendar. A sync already running is joined, not repeated. */
export function syncNotetakerCalendars(): Promise<NotetakerStatus> {
  syncing ??= runSync().finally(() => {
    syncing = null
  })
  return syncing
}

async function runSync(): Promise<NotetakerStatus> {
  const file = await readNotetaker()
  const now = deps.now()
  const lists: Meeting[][] = []
  const synced = new Set<CalendarProvider>()
  const errors: string[] = []
  for (const provider of PROVIDERS) {
    if (!isConnected(file, provider)) continue
    try {
      const token = await accessToken(provider, deps)
      lists.push(await FETCHERS[provider](token, new Date(now), new Date(now + DAY_MS), deps.fetch))
      synced.add(provider)
      delete accountErrors[provider]
    } catch (error) {
      if (error instanceof OAuthError && error.code === 'invalid_grant') accountErrors[provider] = EXPIRED
      else errors.push(`${LABELS[provider]}: ${messageOf(error)}`)
    }
  }
  const found = mergeMeetings(...lists)
  const ids = new Set(found.map((meeting) => meeting.id))
  await save((next) => {
    for (const meeting of found) {
      const known = next.meetings[meeting.id]
      const series = next.seriesProjects[meeting.joinUrl]
      // Moved to after the occurrence that was handled: a new occurrence under the same id.
      const again = known && OVER.includes(known.state) && Date.parse(meeting.start) >= Date.parse(known.end)
      const merged: NotetakerMeeting = known
        ? { ...known, ...meeting, ...(again ? { state: 'planned' as const, error: undefined } : {}) }
        : { ...meeting, state: 'planned', skip: false, ...(series ? { projectId: series } : {}) }
      // Google Meet is not joined; a link changed to Teams is.
      if (merged.state === 'planned' && merged.platform === 'meet') merged.state = 'unsupported'
      else if (merged.state === 'unsupported' && merged.platform !== 'meet') merged.state = 'planned'
      next.meetings[meeting.id] = merged
    }
    for (const [id, meeting] of Object.entries(next.meetings)) {
      // Its calendar no longer lists it in the next day: it was cancelled, declined or moved.
      // A meeting joined by its link is on no calendar.
      if (meeting.provider === 'manual') continue
      if (notYet(meeting) && synced.has(meeting.provider) && !ids.has(id) && Date.parse(meeting.end) > now) {
        delete next.meetings[id]
      }
    }
  })
  lastSync = new Date(now).toISOString()
  syncError = errors.length ? errors.join(' ') : undefined
  return report()
}

async function syncIfOn(): Promise<void> {
  const file = await readNotetaker()
  if (file.enabled && PROVIDERS.some((provider) => isConnected(file, provider))) await syncNotetakerCalendars()
}

export function startNotetaker(): void {
  if (watcher) return
  void readNotetaker()
    .then((file) => (file.enabled ? ensureBot() : undefined))
    .catch((error) => console.error('Notetaker bot not ready', error))
  watcher = setInterval(() => void syncIfOn().catch(() => {}), SYNC_MS)
  firstSync = setTimeout(() => void syncIfOn().catch(() => {}), FIRST_SYNC_MS)
  const meetings = meetingDeps
  if (!meetings) return
  void recoverMeetings(meetings)
    .catch((error: unknown) => console.error('Notetaker: recovering meetings failed', error))
    .then(() => checkMeetings())
  checker = setInterval(() => void checkMeetings(), CHECK_MS)
}

export function stopNotetaker(): void {
  if (watcher) clearInterval(watcher)
  if (firstSync) clearTimeout(firstSync)
  if (checker) clearInterval(checker)
  watcher = null
  firstSync = null
  checker = null
  // Closes the meeting view at once; its state stays for the next start to recover.
  active?.run.stop('quit')
  active = null
  cancelAuthorize()
}
