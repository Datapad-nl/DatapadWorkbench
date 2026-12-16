import { BaseWindow, WebContentsView, session, type WebContents } from 'electron'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { MEETING_PICTURE_GET, MEETING_PICTURE_SET } from '../shared/meetingPicture'
import type { Meeting, MeetingPlatform } from '../shared/notetaker'
import { notetakerDir, safeMeetingId } from './notetakerStore'
import {
  readCaptionsScript,
  startCaptions,
  type CaptionLine,
  type Captions,
  type CaptionsPage,
  type CaptionText,
  type CaptionsTable
} from './meetingCaptions'
import { userPresence, type UserPresence } from './meetingInstructions'
import {
  allowsCapture,
  answerCaptureRequests,
  checksCapture,
  meetingStage,
  offerShare,
  openSharePage,
  type MeetingShareTable,
  type MeetingStage
} from './meetingShare'

/**
 * Joins a Teams meeting as a guest in a hidden view and watches it until it ends. The view is parked in an
 * invisible window that is still shown, so the page paints and its audio can be captured. The page is untrusted:
 * sandboxed, every permission request denied, no new windows, and only the platform's own hosts. Its only preload
 * gives it a camera that shows the notetaker's picture (left off when there is none) and a silent microphone, and so
 * no getUserMedia that reaches a real device or a screen.
 */


const PARTITION = 'persist:notetaker-meeting'
const SIZE = { width: 1280, height: 800 }
const POLL_MS = 2000
const WATCH_MS = 5000
/** A page script that does not answer within this counts as nothing found. */
const SCRIPT_MS = 10_000
/** Waiting to be let in gives up after this. */
export const LOBBY_MS = 10 * 60_000
/** Any one step before the lobby, loading included, gives up after this. */
const STEP_MS = 90_000
/** How often one page or dialog is clicked before it counts as stuck. */
const MAX_CLICKS = 6
/** Only participant for this long: the bot leaves. */
export const ALONE_MS = 5 * 60_000
/** The roster is opened for the count no more often than this, when the People button shows no number. */
export const ROSTER_MS = 60_000
/** The roster is read for the user no more often than this. */
export const USER_MS = 30_000
/** The user, seen in the call before, missing from the roster this long and two readings in a row: the bot leaves. */
export const USER_GONE_MS = 60_000
/** This long past the scheduled end the bot leaves. */
export const OVERTIME_MS = 15 * 60_000
/** The call controls gone for this many polls in a row: the bot is out of the call. */
const MISSING_POLLS = 3
const KEEP_FAILURES = 20

// ---- Selectors

/**
 * `css` finds the elements (buttons and inputs by default); `text` must match one of their labels; `checked` their
 * state; `outside` leaves out the elements inside it.
 */
export type Locator = { css?: string; text?: RegExp; checked?: boolean; outside?: string }

const CLICKABLE = 'button, [role=button], a[href], [role=menuitem], [role=link]'
const HEADINGS = 'h1, h2, h3, [role=heading], [role=alert], [role=status], p, span'
/** What people say in a Teams call: the captions and the chat panel (with its compose box, ckeditor). */
const TEAMS_SPOKEN = '[data-tid="closed-caption-renderer-wrapper"], [data-tid="message-pane-layout"]'

/** One platform's pages and controls, each a list of locators tried in order. */
export type PlatformTable = {
  /** The page says the bot cannot join. */
  failed: Locator[]
  /** The bot was taken out of the call. */
  removed: Locator[]
  /** The call is over for the bot. */
  ended: Locator[]
  /** The Leave button: the bot is in the call while it shows. */
  leave: Locator[]
  lobby: Locator[]
  /** Pages and dialogs before the pre-join screen, clicked through when they show. */
  through: { step: JoinStep; locators: Locator[] }[]
  nameInput: Locator[]
  joinNow: Locator[]
  /** The camera switch while it is on. Turned off before joining, unless the camera shows the picture. */
  cameraOff: Locator[]
  /** The microphone switch while it is on. Always turned off before joining. */
  micOff: Locator[]
  /** The audio option to pick before joining, when it is not picked. */
  audio: Locator[]
  /** The element whose text is the number of people in the call, the bot included. */
  participants: Locator[]
  /** The roster, for the count when the People button shows none. */
  roster: RosterTable
  captions: CaptionsTable
  chat: MeetingChatTable
  share: MeetingShareTable
}

/**
 * The roster in the right-side panel, which it shares with the chat: `open` is the toolbar button that toggles it,
 * `total` the element whose text holds the number of people in the call, `attendee` one element per person.
 */
export type RosterTable = { open: Locator[]; total: Locator[]; attendee: Locator[] }

/** The meeting chat: the toolbar button that opens its panel, and the box a message is typed in. */
export type MeetingChatTable = { open: Locator[]; compose: Locator[] }

/**
 * Teams, as an anonymous guest (the "light meetings" page). Verified against a live meeting on Electron 44: the
 * launcher button, the "Continue without audio or video" dialog, the name input, the camera, mic and audio options,
 * Join now, the lobby (calling-lobby-screen), the in-call Leave button (plain text, no data-tid), the People badge
 * (toolbar-item-badge), the screen after leaving (calling-quality-feedback-screen and the Rejoin button), and the
 * captions: More, then the Captions item, and their lines with the speaker's name. Not verified: what shows when
 * the organiser ends the meeting or removes the bot, and every Dutch text. The texts that say the call is over are
 * not looked for in the captions or the chat, where anyone may say them. The chat, verified too: the toolbar's Chat
 * button opens its panel, and text typed in its compose box (ckeditor) and sent with Enter reaches the others.
 * Sharing, seen in a live meeting in a trial apart from this code: one click on the toolbar's Share button asks for
 * the screen at once, with no menu between, and a "Stop sharing" button shows while the bot shares. Not verified
 * here: that Teams takes the share page as that screen.
 */
const TEAMS: PlatformTable = {
  failed: [
    { css: '[data-tid="calling-retry-screen"]' },
    {
      text: /we can.?t find this meeting|sorry, we couldn.?t connect you|this meeting link is (invalid|expired)|you can.?t join this meeting|we kunnen deze vergadering niet vinden|kan (je|u) niet verbinden|(je|u) kunt niet deelnemen aan deze vergadering/i,
      css: HEADINGS
    }
  ],
  removed: [{ text: /you.?ve been removed|someone removed you|(je|u) bent verwijderd/i, css: HEADINGS, outside: TEAMS_SPOKEN }],
  ended: [
    { css: '[data-tid="calling-quality-feedback-screen"]' },
    { css: '[data-tid="anon-meeting-end-screen-rejoin-button"]' },
    {
      text: /the meeting has ended|meeting ended|your call has ended|de vergadering is beëindigd|vergadering beëindigd|(je|uw) gesprek is beëindigd/i,
      css: HEADINGS,
      outside: TEAMS_SPOKEN
    }
  ],
  leave: [
    { css: '[data-tid="hangup-main-btn"]' },
    { css: '#hangup-button' },
    { text: /^(leave|verlaten|hang up|ophangen)$/i, css: CLICKABLE }
  ],
  lobby: [
    { css: '[data-tid="calling-lobby-screen"]' },
    {
      text: /someone (in the meeting )?(should|will) let you in|iemand (in de vergadering )?(laat|zal) (je|u)( zo)? binnen/i,
      css: HEADINGS
    }
  ],
  through: [
    {
      step: 'launcher',
      locators: [{ css: '[data-tid="joinOnWeb"]' }, { text: /^(continue on this browser|doorgaan (in|op) deze browser)$/i, css: CLICKABLE }]
    },
    {
      step: 'devices',
      locators: [
        { text: /^continue without (audio or video|audio|video|mic(rophone)?|camera)/i, css: CLICKABLE },
        { text: /^doorgaan zonder (audio of video|audio|video|microfoon|camera)/i, css: CLICKABLE }
      ]
    }
  ],
  nameInput: [
    { css: 'input[data-tid="prejoin-display-name-input"]' },
    { css: 'input[placeholder*="name" i]' },
    { css: 'input[placeholder*="naam" i]' }
  ],
  joinNow: [{ css: 'button[data-tid="prejoin-join-button"]' }, { text: /^(join now|nu deelnemen)$/i, css: CLICKABLE }],
  cameraOff: [{ css: 'input[data-tid="toggle-video"]', checked: true }],
  micOff: [{ css: 'input[data-tid="toggle-mute"]', checked: true }],
  // "Computer audio", never "Don't use audio": that turns the meeting's sound off too, and there is nothing to record.
  audio: [{ css: 'input[aria-label="Computer audio"]', checked: false }, { css: 'input[aria-label="Computeraudio"]', checked: false }],
  participants: [
    { css: 'button[aria-label="People"] [data-tid="toolbar-item-badge"]' },
    { css: 'button[aria-label="Personen"] [data-tid="toolbar-item-badge"]' },
    { css: 'button[aria-label="Deelnemers"] [data-tid="toolbar-item-badge"]' },
    { css: 'button[aria-label="People"]' }
  ],
  roster: {
    open: [
      { css: '#roster-button' },
      { css: 'button[aria-label="People"]' },
      { css: 'button[aria-label="Personen"]' },
      { css: 'button[aria-label="Deelnemers"]' }
    ],
    total: [{ css: '[data-tid="calling-roster-attendees"] span[aria-label^="In this meeting"]' }],
    attendee: [{ css: '[data-tid="calling-roster-attendees"] [data-tid^="attendeesInMeeting-"]' }]
  },
  captions: {
    more: [{ text: /^(more|meer)$/i, css: 'button' }],
    item: [
      {
        text: /^(live )?(captions|ondertiteling)/i,
        css: '[role=menu][data-tid="callingButtons-showMoreBtn-menu"] [role=menuitem]'
      }
    ],
    container: '[data-tid="closed-caption-renderer-wrapper"]',
    line: '.fui-ChatMessageCompact',
    author: '[data-tid="author"]',
    text: '[data-tid="closed-caption-text"]'
  },
  chat: {
    open: [{ text: /^chat$/i, css: 'button' }],
    compose: [{ css: 'div[data-tid="ckeditor"]' }]
  },
  share: {
    open: [{ text: /^(share|present|delen|scherm delen|presenteren)$/i, css: 'button, [role=button]' }],
    stop: [
      {
        text: /^(stop (sharing|presenting)|stop delen|stoppen met delen|stop met presenteren|stop met delen)/i,
        css: 'button, [role=button], [role=menuitem]'
      }
    ]
  }
}

/** Only Teams is joined: Google Meet does not let the hidden view in. */
export const JOIN_TABLES: Partial<Record<MeetingPlatform, PlatformTable>> = { teams: TEAMS }

// ---- Pure helpers

/** The hosts the meeting page may load in its main frame: the platform's own and its sign-in pages. */
const HOSTS: Partial<Record<MeetingPlatform, string[]>> = {
  teams: ['teams.microsoft.com', 'teams.live.com', 'login.microsoftonline.com', 'login.live.com']
}

/** Whether the meeting page may go to `url`: https on one of the platform's hosts. */
export function allowedMeetingUrl(platform: MeetingPlatform, url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && (HOSTS[platform]?.includes(parsed.hostname.toLowerCase()) ?? false)
  } catch {
    return false
  }
}

/**
 * The name the bot joins under. Teams takes only letters, digits, spaces and - ' . _ @ from a guest, and leaves
 * "Join now" disabled otherwise.
 */
export function guestName(name: string, platform: MeetingPlatform): string {
  const allowed = platform === 'teams' ? name.replace(/[^\p{L}\p{N} \-'._@]/gu, ' ') : name
  return allowed.replace(/\s+/g, ' ').trim() || 'Notetaker'
}

// ---- Driving the page

export type JoinStep = 'load' | 'launcher' | 'devices' | 'name' | 'join' | 'lobby' | 'refused'

const STEP_WORDS: Record<JoinStep, string> = {
  load: 'the meeting page did not load',
  launcher: 'I could not get past the page that asks how to join',
  devices: 'I could not get past the dialog about the camera and microphone',
  name: 'the Join button stayed disabled after I entered my name',
  join: 'the Join button did nothing',
  lobby: 'nobody let me in within 10 minutes',
  refused: 'the meeting page would not let me join'
}

/** A join that failed at a step; the message says which, in plain words. */
export class JoinError extends Error {
  constructor(
    readonly step: JoinStep,
    detail?: string
  ) {
    super(detail ? `${STEP_WORDS[step]} ("${detail}")` : STEP_WORDS[step])
  }
}

export type Hit = { x: number; y: number; text: string; disabled: boolean; checked?: boolean }

/** What the join and watch loops need of the page; a fake in tests. */
export type PageDriver = {
  find(locators: Locator[]): Promise<Hit | null>
  click(hit: Hit): Promise<void>
  type(hit: Hit, text: string): Promise<void>
  /** How many elements the first locator that matches finds; for the roster. */
  count?(locators: Locator[]): Promise<number>
  /** The `data-tid` and text of each element the first locator that matches finds; for the roster's names. */
  attendees?(locators: Locator[]): Promise<{ tid: string; text: string }[]>
}

/** The page as the meeting chat needs it: also a key press, which goes to the element with the focus. */
export type ChatPage = PageDriver & { press(key: 'Enter'): Promise<void> }

export type Clock = { now(): number; sleep(ms: number): Promise<void> }

const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }

/**
 * Runs the platform's steps until the bot is in the call: through the launcher and dialogs, the name, camera and
 * mic off, Join, then the lobby. With `camera` the camera stays on: it shows the picture. Each poll looks at the
 * page as it is, so steps may come in any order or repeat. Throws a JoinError naming the step that failed, or
 * `stopped` when the signal aborts.
 */
export async function runJoinSteps(
  table: PlatformTable,
  page: PageDriver,
  options: { name: string; camera?: boolean; onLobby: () => void; signal?: AbortSignal; clock?: Clock }
): Promise<void> {
  const clock = options.clock ?? realClock
  // Set in enter(), which the compiler does not follow.
  let step = 'load' as JoinStep
  let stepSince = clock.now()
  let lobbySince: number | null = null
  let named = false
  let audioPicked = false
  const clicks = new Map<string, number>()
  const click = async (key: JoinStep | string, hit: Hit, stuck: JoinStep): Promise<void> => {
    const count = (clicks.get(key) ?? 0) + 1
    clicks.set(key, count)
    if (count > MAX_CLICKS) throw new JoinError(stuck)
    await page.click(hit)
  }
  const enter = (next: JoinStep): void => {
    if (next === step) return
    step = next
    stepSince = clock.now()
  }

  for (;;) {
    if (options.signal?.aborted) throw new Error('stopped')
    // The lobby first: it may have a Leave button of its own, and still has the pre-join screen's Join button.
    const lobby = await page.find(table.lobby)
    if (!lobby && (await page.find(table.leave))) return
    if (lobby) {
      if (lobbySince === null) {
        lobbySince = clock.now()
        options.onLobby()
      }
      if (clock.now() - lobbySince >= LOBBY_MS) throw new JoinError('lobby')
      enter('lobby')
      await clock.sleep(POLL_MS)
      continue
    }
    const refused = (await page.find(table.failed)) ?? (await page.find(table.removed)) ?? (await page.find(table.ended))
    if (refused) throw new JoinError('refused', refused.text.slice(0, 120))

    let acted = false
    for (const { step: through, locators } of table.through) {
      const hit = await page.find(locators)
      if (!hit) continue
      enter(through)
      await click(through, hit, through)
      acted = true
      break
    }
    if (!acted) {
      const input = await page.find(table.nameInput)
      const joinNow = await page.find(table.joinNow)
      if (input || joinNow) {
        if (input && !named) {
          await page.type(input, options.name)
          named = true
        }
        const switches = options.camera ? [table.micOff] : [table.cameraOff, table.micOff]
        for (const [index, locators] of switches.entries()) {
          const on = await page.find(locators)
          if (on) await click(`switch-${index}`, on, 'join')
        }
        const audio = audioPicked ? null : await page.find(table.audio)
        if (audio) {
          audioPicked = true
          await page.click(audio)
        }
        const button = await page.find(table.joinNow)
        enter(button && !button.disabled ? 'join' : 'name')
        if (button && !button.disabled) await click('join', button, 'join')
      }
    }
    if (step !== 'lobby' && clock.now() - stepSince >= STEP_MS) throw new JoinError(step)
    await clock.sleep(POLL_MS)
  }
}

export type MeetingEnd = {
  reason: 'ended' | 'removed' | 'alone' | 'user-left' | 'overtime' | 'left' | 'failed'
  /** Which signal said so, for the log. */
  detail?: string
}

/** The number in a participant count's text, as "2" or "2 People". */
export function participantCount(text: string): number | null {
  const match = text.match(/\d+/)
  return match ? Number(match[0]) : null
}

/**
 * Reads the roster with `read`: opens it when it is not open, and puts the panel back as it was (the chat when that
 * was open, else closed). Null when the roster cannot be opened or read.
 */
async function withRoster<T>(table: PlatformTable, page: PageDriver, clock: Clock, read: () => Promise<T | null>): Promise<T | null> {
  const showing = async (): Promise<boolean> => !!((await page.find(table.roster.total)) ?? (await page.find(table.roster.attendee)))
  if (await showing()) return read()
  const chatWasOpen = !!(await page.find(table.chat.compose))
  const open = await page.find(table.roster.open)
  if (!open) return null
  await page.click(open)
  let shown = await showing()
  for (const until = clock.now() + CHAT_WAIT_MS; !shown && clock.now() < until; ) {
    await clock.sleep(CHAT_POLL_MS)
    shown = await showing()
  }
  const result = shown ? await read() : null
  const back = await page.find(chatWasOpen ? table.chat.open : table.roster.open)
  if (back) await page.click(back)
  return result
}

/** The number of people in the call, read from the roster. Null when the roster cannot be opened or read. */
export function readRoster(table: PlatformTable, page: PageDriver, clock: Clock = realClock): Promise<number | null> {
  return withRoster(table, page, clock, async () => {
    const total = await page.find(table.roster.total)
    const counted = total ? participantCount(total.text) : null
    if (counted !== null) return counted
    const people = (await page.count?.(table.roster.attendee)) ?? 0
    return people > 0 ? people : null
  })
}

/**
 * One person in the roster: `name` from the element's `data-tid="attendeesInMeeting-<name>"`, `text` the element's
 * text, each as the page has it. Seen live once, with one attendee, for the attribute only; how Teams marks an
 * unverified guest in either is not known.
 */
export type RosterName = { name: string; text: string }

/** The people in the call, read from the roster. Null when the roster cannot be opened or lists nobody. */
export function readRosterNames(table: PlatformTable, page: PageDriver, clock: Clock = realClock): Promise<RosterName[] | null> {
  const attendees = page.attendees
  if (!attendees) return Promise.resolve(null)
  return withRoster(table, page, clock, async () => {
    const found = await attendees(table.roster.attendee)
    return found.length > 0 ? found.map(({ tid, text }) => ({ name: tid.replace(/^attendeesInMeeting-/, ''), text })) : null
  })
}

/** What the watch knows of the user: seen in this call once, and since when and how many readings in a row missing. */
export type UserWatch = { seen: boolean; missingSince: number | null; misses: number; left: boolean }

export const USER_UNSEEN: UserWatch = { seen: false, missingSince: null, misses: 0, left: false }

/**
 * The watch after one roster reading at `now`. `left` once the user, seen in this call before, has been missing for
 * USER_GONE_MS over two readings or more; seeing them again starts over. An `unknown` reading changes nothing, and
 * a user never seen never counts as gone.
 */
export function watchUser(watch: UserWatch, presence: UserPresence, now: number): UserWatch {
  if (presence === 'present') return { seen: true, missingSince: null, misses: 0, left: false }
  if (presence === 'unknown' || !watch.seen) return watch
  const missingSince = watch.missingSince ?? now
  const misses = watch.misses + 1
  return { seen: true, missingSince, misses, left: misses >= 2 && now - missingSince >= USER_GONE_MS }
}

/**
 * Watches the call until the bot should leave: the meeting ended or the bot was removed, the bot was the only one
 * in it for 5 minutes (when the page shows the count), the user, known by `userNames`, left it, or it ran 15
 * minutes past its scheduled end. Resolves `left` once `isClosed` says the bot left on its own.
 */
export async function watchMeeting(
  table: PlatformTable,
  page: PageDriver,
  options: {
    end: number
    isClosed: () => boolean
    clock?: Clock
    exclusive?: <T>(work: () => Promise<T>) => Promise<T>
    userNames?: string[]
  }
): Promise<MeetingEnd> {
  const clock = options.clock ?? realClock
  const exclusive = options.exclusive ?? (<T>(work: () => Promise<T>) => work())
  const userNames = options.userNames ?? []
  let missing = 0
  let aloneSince: number | null = null
  let rosterAt = -Infinity
  let rosterCount: number | null = null
  let user = USER_UNSEEN
  let userAt = -Infinity
  for (;;) {
    await clock.sleep(WATCH_MS)
    if (options.isClosed()) return { reason: 'left' }
    const removed = await page.find(table.removed)
    if (removed) return { reason: 'removed', detail: `the page said "${removed.text.slice(0, 120)}"` }
    const ended = await page.find(table.ended)
    if (ended) return { reason: 'ended', detail: `the page showed "${ended.text.slice(0, 120)}"` }
    if (await page.find(table.leave)) missing = 0
    else if (++missing >= MISSING_POLLS) return { reason: 'ended', detail: 'the call controls went away' }
    const counter = await page.find(table.participants)
    let count = counter ? participantCount(counter.text) : null
    if (count === null) {
      // No number on the People button: ask the roster, at a calm rate, and keep its answer until the next time.
      if (clock.now() - rosterAt >= ROSTER_MS) {
        rosterAt = clock.now()
        rosterCount = await exclusive(() => readRoster(table, page, clock)).catch(() => null)
      }
      count = rosterCount
    } else {
      rosterAt = -Infinity
      rosterCount = null
    }
    if (count !== null && count <= 1) {
      aloneSince ??= clock.now()
      if (clock.now() - aloneSince >= ALONE_MS) return { reason: 'alone', detail: `the page counted ${count} in the call` }
    } else {
      aloneSince = null
    }
    if (userNames.length > 0 && clock.now() - userAt >= USER_MS) {
      // The roster at a calm rate, after the chat posts and share steps before it, as the roster guard reads it.
      userAt = clock.now()
      const attendees = await exclusive(() => readRosterNames(table, page, clock)).catch(() => null)
      user = watchUser(user, userPresence(attendees, userNames), clock.now())
      if (user.left) return { reason: 'user-left', detail: `the user left, missing from the roster ${user.misses} times in a row` }
    }
    if (clock.now() >= options.end + OVERTIME_MS) return { reason: 'overtime', detail: 'it ran 15 minutes past its end' }
  }
}

/** How long the chat panel may take to show its compose box, and the box to empty after Enter. */
const CHAT_WAIT_MS = 5000
const CHAT_POLL_MS = 500

/**
 * Posts `text` in the meeting chat: opens the chat panel when its compose box is not there, types the text in the
 * box, presses Enter, and checks the box no longer holds the text. Throws when a step does not work.
 */
export async function postMeetingChat(table: MeetingChatTable, page: ChatPage, text: string, clock: Clock = realClock): Promise<void> {
  let box = await page.find(table.compose)
  if (!box) {
    const open = await page.find(table.open)
    if (!open) throw new Error('The meeting has no Chat button the bot can find.')
    await page.click(open)
    for (const until = clock.now() + CHAT_WAIT_MS; !box && clock.now() < until; ) {
      await clock.sleep(CHAT_POLL_MS)
      box = await page.find(table.compose)
    }
    if (!box) throw new Error('The meeting chat did not open.')
  }
  await page.type(box, text)
  await page.press('Enter')
  // An empty box shows its label, as "Type a message", in place of text.
  const typed = text.replace(/\s+/g, ' ').trim().slice(0, 100)
  for (const until = clock.now() + CHAT_WAIT_MS; clock.now() < until; ) {
    await clock.sleep(CHAT_POLL_MS)
    const after = await page.find(table.compose)
    if (after && !after.text.replace(/\s+/g, ' ').includes(typed)) return
  }
  throw new Error('The message stayed in the chat box: it may not have been sent.')
}

// ---- The view

/** Finds the first match of the locators that shows, as its centre and label. Runs in the page's main world. */
const FIND = `(locators) => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0' };
  const labels = (el) => [el.innerText, el.getAttribute('aria-label'), el.value, el.getAttribute('placeholder')].filter(Boolean).map((t) => String(t).trim().replace(/\\s+/g, ' '));
  for (const l of locators) {
    let els = [];
    try { els = [...document.querySelectorAll(l.css || 'button, [role=button], input')]; } catch { continue; }
    const re = l.text ? new RegExp(l.text.source, l.text.flags) : null;
    for (const el of els) {
      // A switch input may be hidden behind its styled parent.
      const box = shown(el) ? el : l.checked !== undefined && el.parentElement && shown(el.parentElement) ? el.parentElement : null;
      if (!box) continue;
      if (l.checked !== undefined && !!el.checked !== l.checked) continue;
      if (re && !labels(el).some((t) => re.test(t))) continue;
      if (l.outside && el.closest(l.outside)) continue;
      const r = box.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: (el.innerText || el.getAttribute('aria-label') || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 200), disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'), checked: el.checked };
    }
  }
  return null;
}`

/** The page script that finds the first match of the locators. */
export function findScript(locators: Locator[]): string {
  const serialised = JSON.stringify(
    locators.map((l) => ({
      css: l.css,
      checked: l.checked,
      outside: l.outside,
      text: l.text ? { source: l.text.source, flags: l.text.flags } : undefined
    }))
  )
  return `(${FIND})(${serialised})`
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    )
  })
}

/** Drives the page as a user would: real mouse events and typed text, so the page sees trusted input. */
function electronDriver(contents: WebContents): ChatPage & CaptionsPage {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const click = async (hit: Hit): Promise<void> => {
    if (contents.isDestroyed()) return
    contents.sendInputEvent({ type: 'mouseMove', x: hit.x, y: hit.y })
    contents.sendInputEvent({ type: 'mouseDown', x: hit.x, y: hit.y, button: 'left', clickCount: 1 })
    contents.sendInputEvent({ type: 'mouseUp', x: hit.x, y: hit.y, button: 'left', clickCount: 1 })
    await pause(400)
  }
  return {
    find: async (locators) => {
      if (contents.isDestroyed()) return null
      try {
        return (await withTimeout(contents.executeJavaScript(findScript(locators)), SCRIPT_MS)) as Hit | null
      } catch {
        // The page is navigating or busy: nothing found this time.
        return null
      }
    },
    click,
    type: async (hit, text) => {
      await click(hit)
      if (contents.isDestroyed()) return
      // Replaces what is there; insertText fires the input events the page listens to.
      await contents.executeJavaScript(`(() => { const el = document.activeElement; if (el && 'select' in el) el.select() })()`)
      await contents.insertText(text)
      await pause(300)
    },
    press: async (key) => {
      if (contents.isDestroyed()) return
      contents.sendInputEvent({ type: 'keyDown', keyCode: key })
      contents.sendInputEvent({ type: 'char', keyCode: '\r' })
      contents.sendInputEvent({ type: 'keyUp', keyCode: key })
      await pause(300)
    },
    count: async (locators) => {
      if (contents.isDestroyed()) return 0
      const css = locators.flatMap((l) => (l.css ? [l.css] : []))
      try {
        return (await withTimeout(
          contents.executeJavaScript(`(${JSON.stringify(css)}).map((c) => document.querySelectorAll(c).length).find((n) => n > 0) ?? 0`),
          SCRIPT_MS
        )) as number
      } catch {
        return 0
      }
    },
    attendees: async (locators) => {
      if (contents.isDestroyed()) return []
      const css = locators.flatMap((l) => (l.css ? [l.css] : []))
      try {
        return (await withTimeout(
          contents.executeJavaScript(
            `((${JSON.stringify(css)}).map((c) => [...document.querySelectorAll(c)]).find((els) => els.length > 0) ?? []).map((el) => ({ tid: el.getAttribute('data-tid') || '', text: (el.innerText || '').trim() }))`
          ),
          SCRIPT_MS
        )) as { tid: string; text: string }[]
      } catch {
        return []
      }
    },
    readCaptions: async (table) => {
      if (contents.isDestroyed()) return null
      try {
        return (await withTimeout(contents.executeJavaScript(readCaptionsScript(table)), SCRIPT_MS)) as CaptionText[] | null
      } catch {
        return null
      }
    }
  }
}

let sessionReady = false
/** Meeting pages whose camera shows the notetaker's picture. */
const pictured = new WeakSet<WebContents>()

/**
 * The meeting's own session: every permission denied but the one to share the bot's own share page, Electron left
 * out of the user agent, Teams' launcher worker blocked.
 */
function meetingSession(): Electron.Session {
  const ses = session.fromPartition(PARTITION)
  if (sessionReady) return ses
  sessionReady = true
  // With a picture the check for media says yes, so the page offers its camera. That only answers the page's
  // question: opening a device always goes through the request handler below, which denies everything. The
  // preload's getUserMedia never calls the real one, and a frame that reached it anyway would be denied there,
  // so the user's own camera and microphone are never opened.
  ses.setPermissionCheckHandler(
    (contents, permission) => (permission === 'media' && contents !== null && pictured.has(contents)) || checksCapture(contents, permission)
  )
  // Camera, microphone, notifications, external protocols (web+msteams:) and the rest. Only the page's request to
  // capture a screen passes, once, right after the bot clicked Share; what it then gets is decided below.
  ses.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowsCapture(contents, permission, details)))
  // The screen the page gets is the bot's share page, or nothing: never a screen or a window of the user's.
  answerCaptureRequests(ses)
  ses.setUserAgent(ses.getUserAgent().replace(/\sElectron\/\S+/, ''))
  // The Teams launcher's service worker answers the way back from "Continue on this browser" with a blank 404.
  ses.webRequest.onBeforeRequest(
    { urls: ['https://teams.microsoft.com/dl/launcher/service-worker.js*', 'https://teams.live.com/dl/launcher/service-worker.js*'] },
    (_details, callback) => callback({ cancel: true })
  )
  return ses
}

/** Saves what the page showed when a step failed, and keeps only the newest screenshots. */
async function saveFailure(contents: WebContents, meetingId: string, step: string): Promise<void> {
  if (contents.isDestroyed()) return
  const dir = notetakerDir('failures')
  await mkdir(dir, { recursive: true })
  const image = await contents.capturePage()
  await writeFile(join(dir, `${safeMeetingId(meetingId)}-${step}.png`), image.toPNG())
  const files = await Promise.all(
    (await readdir(dir))
      .filter((name) => name.endsWith('.png'))
      .map(async (name) => ({ name, at: (await stat(join(dir, name))).mtimeMs }))
  )
  for (const old of files.sort((a, b) => b.at - a.at).slice(KEEP_FAILURES)) await rm(join(dir, old.name), { force: true })
}

export type MeetingSession = {
  /** The meeting view's page, for the recorder. */
  contents: WebContents
  /** Resolves when the bot should leave, or has left. */
  ended: Promise<MeetingEnd>
  /** Clicks Leave where it can, then closes the view and its window, also when the click fails. */
  leave(): Promise<void>
  /** Closes the view and its window at once, as on quit. */
  close(): void
  /** Turns the captions on and hands every line to `onLine` until stopped or closed. Not active when they did not show. */
  captions(onLine: (line: CaptionLine) => void): Promise<Captions>
  /** Posts plain text in the meeting chat, after the posts before it. Rejects when it could not. */
  say(text: string): Promise<void>
  /** The people in the call as the roster lists them, after the page jobs before it; null when it cannot be read. */
  roster?(): Promise<RosterName[] | null>
  /** The bot's camera picture and shared screen, each change after the page jobs before it. */
  screen?: MeetingStage
}

/** The picture PNG as a data URL, or null when it cannot be read: the camera stays off then. */
async function readPicture(path: string): Promise<string | null> {
  try {
    return `data:image/png;base64,${(await readFile(path)).toString('base64')}`
  } catch (error) {
    console.error('Notetaker: could not read the picture', error)
    return null
  }
}

/**
 * Joins the meeting in a hidden view and resolves once the bot is in the call. `picture`, the path of a PNG, is
 * shown as the bot's camera; without it the camera is off. `onState` hears `lobby` while it waits to be let in.
 * Rejects with a JoinError that names the failed step in plain words, after saving a screenshot of the page; the
 * view is closed then.
 */
export async function joinMeeting(
  meeting: Meeting,
  options: {
    displayName: string
    picture?: string
    userNames?: string[]
    onState: (state: 'joining' | 'lobby') => void
    signal?: AbortSignal
  }
): Promise<MeetingSession> {
  const { platform } = meeting
  const table = JOIN_TABLES[platform]
  if (!table || !allowedMeetingUrl(platform, meeting.joinUrl)) throw new JoinError('load', 'not a Teams address')
  const picture = options.picture ? await readPicture(options.picture) : null
  const window = new BaseWindow({
    ...SIZE,
    useContentSize: true,
    show: false,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    opacity: 0
  })
  window.setIgnoreMouseEvents(true)
  if (process.platform === 'darwin') {
    window.setHiddenInMissionControl(true)
    window.excludedFromShownWindowsMenu = true
  }
  // Shown before anything loads: a view that never painted cannot be captured.
  window.showInactive()
  const view = new WebContentsView({
    webPreferences: {
      session: meetingSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // Without it the meeting plays nothing until clicked, and the recording is silent.
      autoplayPolicy: 'no-user-gesture-required',
      // Always, and in every frame, so no frame finds a getUserMedia other than the fake: a legacy getUserMedia for
      // the desktop would otherwise look like the share's own request to capture.
      preload: join(__dirname, '../preload/meetingPicture.js'),
      nodeIntegrationInSubFrames: true
    }
  })
  window.contentView.addChildView(view)
  view.setBounds({ x: 0, y: 0, ...SIZE })
  const contents = view.webContents
  // The picture the camera shows now: the one from Settings, until the bot is told to show another in this meeting.
  let shown = picture
  if (picture) pictured.add(contents)
  // Only this view's preload asks; the page's own scripts cannot reach the channel. Null leaves the camera blank.
  contents.ipc.handle(MEETING_PICTURE_GET, () => shown)
  // The user hears nothing; the recorder still gets the audio.
  contents.setAudioMuted(true)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const guard = (event: Electron.Event, url: string, isMainFrame: boolean): void => {
    if (!isMainFrame || allowedMeetingUrl(platform, url)) return
    console.warn('Notetaker: blocked the meeting page going to', url.slice(0, 120))
    event.preventDefault()
  }
  contents.on('will-navigate', (event) => guard(event, event.url, event.isMainFrame))
  contents.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame))

  let closed = false
  let captions: Captions | null = null
  let stage: ReturnType<typeof meetingStage> | null = null
  let finish: (end: MeetingEnd) => void = () => {}
  const ended = new Promise<MeetingEnd>((resolve) => {
    finish = (end) => {
      if (end.reason !== 'left') console.log(`Notetaker: leaving ${meeting.id}: ${end.reason}${end.detail ? `, ${end.detail}` : ''}`)
      resolve(end)
    }
  })
  contents.on('render-process-gone', (_event, details) => finish({ reason: 'failed', detail: `the meeting page stopped (${details.reason})` }))
  const close = (): void => {
    closed = true
    stage?.close()
    captions?.stop()
    finish({ reason: 'left' })
    if (!contents.isDestroyed()) contents.close()
    if (!window.isDestroyed()) window.destroy()
  }

  const page = electronDriver(contents)
  try {
    options.onState('joining')
    contents.loadURL(meeting.joinUrl).catch(() => undefined)
    await runJoinSteps(table, page, {
      name: guestName(options.displayName, platform),
      camera: picture !== null,
      onLobby: () => options.onState('lobby'),
      signal: options.signal
    })
  } catch (error) {
    if (error instanceof JoinError) {
      await saveFailure(contents, meeting.id, error.step).catch((failure: unknown) => console.error('Notetaker screenshot', failure))
    }
    close()
    throw error
  }

  // One page job at a time that moves the side panel: a chat post, or the roster check of the watch.
  let busy: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = busy.then(work)
    busy = run.catch(() => undefined)
    return run
  }
  void watchMeeting(table, page, { end: Date.parse(meeting.end), isClosed: () => closed, exclusive, userNames: options.userNames }).then(
    finish,
    (error: unknown) => finish({ reason: 'failed', detail: error instanceof Error ? error.message : String(error) })
  )

  let leaving: Promise<void> | null = null
  const live = meetingStage({
    table: table.share,
    page,
    clock: realClock,
    camera: picture
      ? {
          settings: picture,
          show: (dataUrl) => {
            shown = dataUrl
            // Every frame has the preload, and so a camera of its own.
            if (!contents.isDestroyed()) for (const frame of contents.mainFrame.framesInSubtree) frame.send(MEETING_PICTURE_SET, dataUrl)
          }
        }
      : null,
    openPage: openSharePage,
    offer: (sharePage) => offerShare(contents, sharePage?.contents ?? null)
  })
  stage = live
  if (closed) live.close()
  const onStage = <T>(work: () => Promise<T>): Promise<T> =>
    exclusive(() => {
      if (closed || leaving) throw new Error('The bot is not in the meeting any more.')
      return work()
    })

  return {
    contents,
    ended,
    close,
    captions: async (onLine) => {
      captions = await startCaptions(page, table.captions, { onLine, clock: realClock })
      if (closed) captions.stop()
      return captions
    },
    say: (text) =>
      exclusive(() => {
        if (closed || leaving) throw new Error('The bot is not in the meeting any more.')
        return postMeetingChat(table.chat, page, text)
      }),
    roster: () => exclusive(() => (closed || leaving ? Promise.resolve(null) : readRosterNames(table, page))),
    screen: {
      setPicture: (file) => onStage(() => live.setPicture(file)),
      share: (file, pageNumber) => onStage(() => live.share(file, pageNumber)),
      stopShare: () => onStage(() => live.stopShare())
    },
    leave: () => {
      leaving ??= (async () => {
        // The share first: nothing of the bot's stays on screen while it leaves.
        live.close()
        try {
          const button = await page.find(table.leave)
          if (button) {
            await page.click(button)
            await new Promise((resolve) => setTimeout(resolve, 3000))
          }
        } finally {
          close()
        }
      })()
      return leaving
    }
  }
}
