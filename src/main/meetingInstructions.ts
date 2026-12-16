import { DEFAULT_CALL_WORDS } from '../shared/notetaker'
import type { CaptionLine } from './meetingCaptions'
import type { RosterName } from './meetingJoin'

/**
 * What the user tells the Notetaker during a meeting. Only the user instructs it: a caption line by one of the
 * names the user is known by that names the bot starts an instruction, and the user's next lines carry it on until
 * they are silent or someone else speaks. What anyone else says is what was said in the meeting, never an
 * instruction. No Electron here, and the clock is passed in, so tests drive it line by line.
 */

/** The user silent for this long: the instruction is complete. */
export const SILENCE_MS = 2500
/** How long after a lone call word the user may still give the instruction; after that it is dropped. */
export const CALL_WAIT_MS = 10_000
/** How often an open instruction is checked for silence. */
const TICK_MS = 1000
/** The longest message the bot posts in the meeting chat. */
export const MAX_MEETING_CHAT = 1000
/** How much of an instruction the failure notice quotes. */
const QUOTE_CHARS = 200

/** Lower case, without diacritics, with every run of anything but letters and digits one space. */
function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Whether the caption speaker is the user: the same as one of `names` but for case, diacritics and spacing. A
 * speaker the meeting marks, as "Peter Sinke (Guest)" or "(Unverified)", is someone else using the user's name.
 */
export function isUserSpeaker(speaker: string, names: string[]): boolean {
  const trimmed = speaker.trim()
  if (/\([^()]*\)$/.test(trimmed)) return false
  const folded = fold(trimmed)
  return folded !== '' && names.some((name) => fold(name) === folded)
}

/** A name without the parenthesised mark at its end, as "(Guest)", and whether it had one. */
function splitMark(name: string): { base: string; marked: boolean } {
  const match = name.trim().match(/^(.*?)\s*\([^()]*\)$/)
  return match ? { base: match[1], marked: true } : { base: name.trim(), marked: false }
}

/**
 * The attendees that carry one of the user's names (a marked name counts by its base, in the attribute or in any
 * line of the text), each as whether it is marked: a marked one is someone else, the bot itself among them.
 */
function userMatches(attendees: RosterName[] | null, names: string[]): boolean[] {
  const users = new Set(names.map(fold).filter(Boolean))
  return (attendees ?? []).flatMap((attendee) => {
    const parts = [attendee.name, ...attendee.text.split('\n')].map(splitMark)
    return parts.some((part) => users.has(fold(part.base))) ? [parts.some((part) => part.marked)] : []
  })
}

/**
 * Whether the roster lets an instruction in the user's name run. The attendees that carry one of the user's names
 * decide: exactly one, unmarked, is `run`; more than one, or a marked one, is `refuse`. `unknown` when the roster
 * could not be read or shows the user under no name the captions use.
 */
export function rosterVerdict(attendees: RosterName[] | null, names: string[]): 'run' | 'refuse' | 'unknown' {
  const matches = userMatches(attendees, names)
  if (matches.length === 0) return 'unknown'
  return matches.length === 1 && !matches[0] ? 'run' : 'refuse'
}

export type UserPresence = 'present' | 'absent' | 'unknown'

/**
 * Whether the user is in the call by the roster: `present` when an unmarked attendee carries one of their names,
 * matched as `rosterVerdict` does; a marked one, as the bot joined under the user's name as a guest, does not count.
 * `unknown` when the roster could not be read or lists nobody.
 */
export function userPresence(attendees: RosterName[] | null, names: string[]): UserPresence {
  if (!attendees || attendees.length === 0) return 'unknown'
  return userMatches(attendees, names).some((marked) => !marked) ? 'present' : 'absent'
}

export const IMPOSTOR_NOTICE =
  'Notetaker: I do not act on spoken instructions in this meeting, because more than one participant, or an unverified participant, carries the name of the person I work for.'

/** A name's letters as a pattern, where the captions may have split it anywhere: "note taker". */
function nameLetters(name: string): string | null {
  const letters = [...fold(name).replace(/ /g, '')]
  return letters.length < 2 ? null : letters.join(' ?')
}

/** A name as a pattern for whole words. */
function namePattern(name: string): RegExp | null {
  const letters = nameLetters(name)
  return letters ? new RegExp(`(^| )${letters}( |$)`, 'u') : null
}

const MAX_CALL_WORDS = 5
const MAX_CALL_WORD_CHARS = 40
const MIN_CALL_WORD_LETTERS = 3

/**
 * The call words the user typed, cleaned: trimmed, without empty ones, duplicates (whatever the case or diacritics),
 * words under 3 letters or over 40 characters, and past the first 5. Nothing left gives the default.
 */
export function cleanCallWords(words: unknown): string[] {
  const seen = new Set<string>()
  const clean: string[] = []
  for (const word of Array.isArray(words) ? words : []) {
    if (typeof word !== 'string') continue
    const trimmed = word.trim()
    const folded = fold(trimmed).replace(/ /g, '')
    if (trimmed.length > MAX_CALL_WORD_CHARS || folded.length < MIN_CALL_WORD_LETTERS || seen.has(folded)) continue
    seen.add(folded)
    clean.push(trimmed)
  }
  return clean.length > 0 ? clean.slice(0, MAX_CALL_WORDS) : [...DEFAULT_CALL_WORDS]
}

/** Whether the text names the bot: by its display name, or by one of the call words. */
export function addressesBot(text: string, botName: string, callWords: string[] = DEFAULT_CALL_WORDS): boolean {
  const folded = fold(text)
  return [botName, ...callWords].some((name) => namePattern(name)?.test(folded) ?? false)
}

/** Words that only greet the bot, which say nothing on their own. */
const FILLER = new Set(['ok', 'oke', 'okay', 'hey', 'he', 'hallo', 'hi'])

/** Whether the text says more than the bot's name, its call words and a greeting: "OK, assistent." says nothing. */
function hasContent(text: string, botName: string, callWords: string[] = DEFAULT_CALL_WORDS): boolean {
  let folded = fold(text)
  for (const name of [botName, ...callWords]) {
    const letters = nameLetters(name)
    if (letters) folded = folded.replace(new RegExp(`(?<=^| )${letters}(?= |$)`, 'gu'), ' ')
  }
  return folded.split(' ').some((word) => word !== '' && !FILLER.has(word))
}

export type InstructionDetector = {
  /** A caption line, final or still growing, heard at `now`. Gives the instruction it completes, if any. */
  line(line: CaptionLine, now: number): string | null
  /** Gives the open instruction once the user has been silent for `silenceMs`. */
  tick(now: number): string | null
  /** Gives the open instruction, as when the captions stop. */
  flush(): string | null
}

/**
 * Finds the user's instructions in the captions. An instruction is a final line by the user that names the bot,
 * and the user's final lines after it, until the user is silent for `silenceMs` or another speaker's line is final.
 * A line by the user still growing only shows the user is still speaking. Lines by anyone else never start, carry
 * on or change an instruction. A call word with nothing else waits for the user's next line, up to `CALL_WAIT_MS`
 * after it; with still nothing said, it is dropped.
 */
export function detectInstructions(options: {
  userNames: string[]
  botName: string
  callWords?: string[]
  silenceMs?: number
}): InstructionDetector {
  const silenceMs = options.silenceMs ?? SILENCE_MS
  let open: { lines: string[]; lastAt: number; startedAt: number; content: boolean } | null = null
  const close = (): string | null => {
    const text = open?.content ? open.lines.join(' ').trim() : null
    open = null
    return text || null
  }
  const tick = (now: number): string | null => {
    if (!open) return null
    if (open.content) return now - open.lastAt >= silenceMs ? close() : null
    if (now - open.startedAt >= CALL_WAIT_MS) open = null
    return null
  }
  const said = (lines: string[]): boolean => hasContent(lines.join(' '), options.botName, options.callWords)
  return {
    line: (line, now) => {
      const done = tick(now)
      if (!isUserSpeaker(line.speaker, options.userNames)) return line.final && open ? close() : done
      if (open) {
        open.lastAt = now
        if (line.final && line.text.trim()) {
          open.lines.push(line.text.trim())
          open.content ||= said(open.lines)
        }
      } else if (line.final && addressesBot(line.text, options.botName, options.callWords)) {
        const lines = [line.text.trim()]
        open = { lines, lastAt: now, startedAt: now, content: said(lines) }
      }
      return done
    },
    tick,
    flush: close
  }
}

/** A message for the meeting chat: plain text on one line. Throws when it is empty or too long. */
export function meetingChatText(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!text) throw new Error('Pass the text to post in the meeting chat.')
  if (text.length > MAX_MEETING_CHAT) {
    throw new Error(
      `The text has ${text.length} characters; the meeting chat takes at most ${MAX_MEETING_CHAT}. Say it shorter, or put the rest in a note in your vault.`
    )
  }
  return text
}

function quote(instruction: string): string {
  return instruction.length > QUOTE_CHARS ? `${instruction.slice(0, QUOTE_CHARS - 1)}…` : instruction
}

/** What the meeting chat hears at once for each instruction; the bot's own message follows when it is done. */
export const ACKNOWLEDGEMENT = 'On it.'

export function failureNotice(instruction: string): string {
  return `Notetaker: I could not finish "${quote(instruction)}". The details are in Workbench.`
}

// ---- The meeting the bot is in

type Say = (text: string) => Promise<void>

/** How the bot posts in the chat of the meeting it is in, while it acts on the user's instructions there. */
let liveChat: Say | null = null

/** Posts in the meeting chat; null when the bot is in no meeting or does not act on instructions in it. */
export function meetingChat(): Say | null {
  return liveChat
}

/** The bot's camera picture and shared screen in a meeting, by the path of the file to show. */
export type MeetingScreen = {
  /** Null shows the picture from Settings again. */
  setPicture(path: string | null): Promise<void>
  share(path: string, page?: number): Promise<void>
  stopShare(): Promise<void>
}

let liveScreen: MeetingScreen | null = null

/** The picture and screen of the bot in the meeting it is in; null wherever `meetingChat` is. */
export function meetingScreen(): MeetingScreen | null {
  return liveChat ? liveScreen : null
}

let liveLeave: (() => void) | null = null

/**
 * Has the bot leave the meeting it is in, and its notes written as after any meeting; null wherever `meetingChat`
 * is. Leaving starts at once and waits for no instruction run, so the run that asked for it can call it.
 */
export function meetingLeave(): (() => void) | null {
  return liveChat ? liveLeave : null
}

export type LiveInstructions = {
  /** Every caption line, final or not, as it comes. */
  line(line: CaptionLine): void
  /** Stops listening. An instruction still open is taken; resolves once its acknowledgement is posted. */
  stop(): Promise<void>
}

/**
 * Acts on the user's instructions during a meeting. Each one is acknowledged in the meeting chat at once, then run
 * after the ones before it; a run that fails gets one line in the meeting chat (the bot's own chat has the details).
 * The meeting chat, the bot's picture and screen, and leaving the meeting are open to its tools until stopped.
 */
export function startLiveInstructions(options: {
  userNames: string[]
  botName: string
  callWords?: string[]
  say: Say
  screen?: MeetingScreen
  /** Leaves the meeting, at the user's word. */
  leave?: () => void
  /** The people in the call, read before each instruction runs, so nobody else using the user's name instructs the bot. */
  roster?: () => Promise<RosterName[] | null>
  run(instruction: string): Promise<void>
  now?: () => number
}): LiveInstructions {
  const now = options.now ?? Date.now
  const detector = detectInstructions({
    userNames: options.userNames,
    botName: options.botName,
    callWords: options.callWords
  })
  const say = (text: string): Promise<void> =>
    options.say(text).catch((error: unknown) => console.error('Notetaker: could not post in the meeting chat', error))
  let acks: Promise<unknown> = Promise.resolve()
  let chain: Promise<void> = Promise.resolve()
  let noticed = false
  let warned = false
  const allowed = async (): Promise<boolean> => {
    if (!options.roster) return true
    const verdict = rosterVerdict(await options.roster().catch(() => null), options.userNames)
    if (verdict === 'refuse') {
      if (!noticed) await say(IMPOSTOR_NOTICE)
      noticed = true
      return false
    }
    // Fail-open: a roster the bot cannot read must not take the user's instructions away, so they run as before.
    if (verdict === 'unknown' && !warned) {
      warned = true
      console.warn('Notetaker: could not tell from the roster that the speaker is the only one with the user\'s name; acting on instructions anyway')
    }
    return true
  }
  const take = (instruction: string | null): void => {
    if (!instruction) return
    const acked = say(ACKNOWLEDGEMENT)
    acks = Promise.all([acks, acked])
    chain = chain
      .then(() => acked)
      .then(allowed)
      .then((ok) => (ok ? options.run(instruction) : undefined))
      .catch(async (error: unknown) => {
        console.error('Notetaker: an instruction failed', error)
        await say(failureNotice(instruction))
      })
  }
  const timer = setInterval(() => take(detector.tick(now())), TICK_MS)
  const chat: Say = (text) => options.say(text)
  liveChat = chat
  liveScreen = options.screen ?? null
  liveLeave = options.leave ?? null
  let stopped = false
  return {
    line: (line) => {
      if (!stopped) take(detector.line(line, now()))
    },
    stop: async () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      take(detector.flush())
      if (liveChat === chat) {
        liveChat = null
        liveScreen = null
        liveLeave = null
      }
      await acks
    }
  }
}
