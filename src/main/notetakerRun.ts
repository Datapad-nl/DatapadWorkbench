import { existsSync } from 'fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'fs/promises'
import { join } from 'path'
import type { Meeting, MeetingState } from '../shared/notetaker'
import type { CaptionLine, Captions } from './meetingCaptions'
import type { LiveInstructions } from './meetingInstructions'
import type { MeetingSession } from './meetingJoin'
import type { Recording } from './meetingRecorder'
import { notetakerDir, safeMeetingId } from './notetakerStore'
import {
  appendCaption,
  appendTranscript,
  botPlace,
  meetingNotePath,
  moveTranscript,
  startTranscript,
  transcriptHasCaptions,
  transcriptHasText,
  type MeetingPlace
} from './notetakerVault'

/**
 * One meeting from joining to its note: join, record in segments, write the live captions or else transcribe each
 * segment as it comes, leave, then the Notetaker writes the note. The state is saved at every step, so a restart
 * picks up where this stopped.
 */

/**
 * One segment per minute: the transcriber's job limit is 10 minutes, and on a slow machine (wasm) a minute of
 * audio is what stays well inside it.
 */
export const SEGMENT_MS = 60_000
export const UNTRANSCRIBED = '(this part could not be transcribed)'

/**
 * How the bot shows in the meeting: its name, and the path of the picture its camera shows, if any. `userNames`, the
 * names the user is known by, lets the bot leave once the user has left the call.
 */
export type Appearance = { displayName: string; picture?: string; userNames?: string[] }

/** What a meeting run needs from outside; fakes in tests. */
export type MeetingDeps = {
  bot(): Promise<{ id: string }>
  join(
    meeting: Meeting,
    options: Appearance & { onState: (state: 'joining' | 'lobby') => void; signal: AbortSignal }
  ): Promise<MeetingSession>
  record(
    contents: MeetingSession['contents'],
    options: { segmentMs: number; onSegment: (bytes: Buffer, index: number, startOffsetMs: number) => void }
  ): Promise<Recording>
  transcribe(bytes: Buffer): Promise<string>
  /** Rejects when the notes run failed; the bot has told the user then. */
  notes(meeting: Meeting, transcriptPath: string, info: { recordedMs: number; place: MeetingPlace }): Promise<void>
  /** A message from the Notetaker bot to the user. */
  tell(text: string): Promise<void>
  /** Hears every final line of the live captions, as it comes. */
  onCaption?(line: CaptionLine): void
  /** Has the Notetaker carry out an instruction the user spoke in the meeting. Rejects when the run failed. */
  act?(meeting: Meeting, transcript: string, instruction: string): Promise<void>
  /** The user's projects, of which a meeting may have one for its notes. */
  projects?(): Promise<Array<{ id: string; name: string; path: string | null }>>
}

/**
 * Where a meeting's note and transcript go, by the project it has now, with its folders made. `missing` when its
 * project is gone, so the Notetaker's vault has it instead; `elsewhere`, the transcript folders it may have been
 * started in under an earlier project.
 */
export type Placed = { place: MeetingPlace; missing?: boolean; elsewhere: string[] }

export type RunDeps = MeetingDeps & {
  now(): number
  setState(id: string, state: MeetingState, error?: string): Promise<unknown>
  /**
   * Starts acting on the user's instructions from the captions, posting in the meeting chat with `say`; null when
   * that is off or the user's name is not known. `leave` ends the meeting run when the user tells the bot to go.
   */
  instructions?(
    meeting: Meeting,
    transcript: string,
    say: (text: string) => Promise<void>,
    stage?: MeetingSession['screen'],
    roster?: MeetingSession['roster'],
    leave?: () => void
  ): Promise<LiveInstructions | null>
  /** Where the meeting goes; without it, the Notetaker's vault. */
  place?(meeting: Meeting): Promise<Placed>
}

/** The meeting's transcript where it goes now, brought over from an earlier project's folder if it was started there. */
async function placeTranscript(meeting: Meeting, deps: RunDeps): Promise<Placed & { transcript: string }> {
  const placed = deps.place ? await deps.place(meeting) : { place: botPlace((await deps.bot()).id), elsewhere: [] }
  const transcript = await startTranscript(placed.place, meeting)
  await moveTranscript(meeting, transcript, placed.elsewhere)
  return { ...placed, transcript }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---- Segments

export type SegmentQueue = {
  /** Saves the segment at once, then transcribes it after the ones before it. */
  add(bytes: Buffer, index: number, startOffsetMs: number): void
  /** Only saves the segment, while the captions make the transcript. */
  save(bytes: Buffer, index: number, startOffsetMs: number): void
  /** Resolves once every segment so far is in the transcript. */
  drain(): Promise<void>
}

const SEGMENT = /^seg-(\d+)-(\d+)\.webm$/

export function audioDir(meetingId: string): string {
  return notetakerDir('audio', safeMeetingId(meetingId))
}

/**
 * The meeting's segments, transcribed in order into the transcript. Each file is named for its place and its
 * offset in the recording, so segments left from before a restart are transcribed first, at their own times,
 * unless the transcript has captions. A segment that fails twice gets a line saying so, and its file is kept beside
 * the others.
 */
export async function openSegmentQueue(
  meetingId: string,
  transcript: string,
  transcribe: (bytes: Buffer) => Promise<string>
): Promise<SegmentQueue> {
  const dir = audioDir(meetingId)
  await mkdir(dir, { recursive: true })
  const names = await readdir(dir)
  const leftovers = names
    .map((name) => name.match(SEGMENT))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({ name: match[0], index: Number(match[1]), offset: Number(match[2]) }))
    .sort((a, b) => a.index - b.index)
  // New segments come after every file there, the kept ones included.
  const base = Math.max(-1, ...names.map((name) => Number(name.match(/^seg-(\d+)-/)?.[1] ?? -1))) + 1

  const transcribeFile = async (name: string, offset: number): Promise<void> => {
    const path = join(dir, name)
    const bytes = await readFile(path)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await appendTranscript(transcript, offset, await transcribe(bytes))
        await rm(path, { force: true })
        return
      } catch (error) {
        console.error(`Notetaker: transcribing ${name} failed`, error)
      }
    }
    await appendTranscript(transcript, offset, UNTRANSCRIBED)
    await rename(path, path.replace(/\.webm$/, '.untranscribed.webm'))
  }
  let chain = Promise.resolve()
  const queue = (name: string, offset: number, written: Promise<unknown> = Promise.resolve()): void => {
    chain = chain
      .then(() => written)
      .then(() => transcribeFile(name, offset))
      .catch((error: unknown) => console.error(`Notetaker: segment ${name} lost`, error))
  }
  // With captions the transcript has what they said; the leftovers go when the meeting is done.
  if (!(await transcriptHasCaptions(transcript))) for (const leftover of leftovers) queue(leftover.name, leftover.offset)
  const nameOf = (index: number, startOffsetMs: number): string =>
    `seg-${String(base + index).padStart(3, '0')}-${Math.round(startOffsetMs)}.webm`
  return {
    add: (bytes, index, startOffsetMs) => {
      const name = nameOf(index, startOffsetMs)
      queue(name, startOffsetMs, writeFile(join(dir, name), bytes))
    },
    save: (bytes, index, startOffsetMs) => {
      const name = nameOf(index, startOffsetMs)
      const written = writeFile(join(dir, name), bytes)
      chain = chain
        .then(() => written)
        .catch((error: unknown) => console.error(`Notetaker: segment ${name} lost`, error))
    },
    drain: () => chain
  }
}

// ---- After the meeting

/** Deletes the meeting's saved segments; the ones that could not be transcribed stay. */
async function deleteSegments(meetingId: string): Promise<void> {
  const dir = audioDir(meetingId)
  const names = await readdir(dir).catch(() => [] as string[])
  for (const name of names) if (SEGMENT.test(name)) await rm(join(dir, name), { force: true })
}

/**
 * Transcribes what is left and has the Notetaker write the note, unless it is there already. A transcript with
 * captions needs no recording: its segments are deleted. `error` is how the meeting went wrong before; the meeting
 * ends failed with it, though its note is still written.
 */
export async function finishMeeting(
  meeting: Meeting,
  deps: RunDeps,
  info: { recordedMs: number; error?: string; queue?: SegmentQueue }
): Promise<void> {
  try {
    await deps.setState(meeting.id, 'transcribing', info.error)
    await info.queue?.drain()
    // The project may have changed since the transcript was started: it goes where the note goes.
    const { place, missing, transcript } = await placeTranscript(meeting, deps)
    if (await transcriptHasCaptions(transcript)) await deleteSegments(meeting.id)
    // Segments only saved, as when the captions said nothing, are transcribed now.
    else await (await openSegmentQueue(meeting.id, transcript, deps.transcribe)).drain()
    await rmdir(audioDir(meeting.id)).catch(() => undefined)
    if (!existsSync(meetingNotePath(place, transcript))) {
      await deps.setState(meeting.id, 'noting', info.error)
      if (missing) {
        await deps
          .tell(`The project of ${meeting.title} is no longer there, so its notes are in my own vault.`)
          .catch((error: unknown) => console.error('Notetaker: could not tell the user', error))
      }
      await deps.notes(meeting, transcript, { recordedMs: info.recordedMs, place })
    }
    await deps.setState(meeting.id, info.error ? 'failed' : 'done', info.error)
  } catch (error) {
    console.error(`Notetaker: notes for ${meeting.id} failed`, error)
    await deps.setState(meeting.id, 'failed', info.error ?? messageOf(error))
  }
}

// ---- The meeting

export type StopKind = 'skip' | 'off' | 'quit' | 'asked'

export type MeetingRun = {
  /** Resolves once the bot is out of the meeting; the next meeting may start then. */
  left: Promise<void>
  /** Resolves once the meeting is done with, its note written or its failure saved. */
  done: Promise<void>
  /**
   * Leaves the meeting early. `skip`, `off` and `asked` (the user told the bot to leave) still write the notes of
   * what was recorded; with nothing recorded the meeting is skipped, or planned again when the notetaker was turned
   * off. `quit` closes the meeting at once and saves nothing more, so the next start recovers it.
   */
  stop(kind: StopKind): void
}

export function runMeeting(meeting: Meeting, appearance: Appearance, deps: RunDeps): MeetingRun {
  const abort = new AbortController()
  let stopped: StopKind | null = null
  let session: MeetingSession | null = null
  let recording: Recording | null = null
  let captions: Captions | null = null
  let interrupt: () => void = () => {}
  const interrupted = new Promise<void>((resolve) => (interrupt = resolve))
  // After a quit nothing is saved: the state stays as it was for the next start to recover.
  const setState = (state: MeetingState, error?: string): Promise<unknown> =>
    stopped === 'quit' ? Promise.resolve() : deps.setState(meeting.id, state, error)
  const tell = (text: string): Promise<void> =>
    deps.tell(text).catch((error: unknown) => console.error('Notetaker: could not tell the user', error))

  let leftDone: () => void = () => {}
  const left = new Promise<void>((resolve) => (leftDone = resolve))

  const attend = async (): Promise<{ queue?: SegmentQueue; recordedMs: number; error?: string }> => {
    let queue: SegmentQueue | undefined
    let transcript: string
    try {
      transcript = (await placeTranscript(meeting, deps)).transcript
      const segments = await openSegmentQueue(meeting.id, transcript, deps.transcribe)
      queue = segments
      await setState('joining')
      session = await deps.join(meeting, {
        ...appearance,
        onState: (state) => void setState(state),
        signal: abort.signal
      })
      if (stopped) return { queue, recordedMs: 0 }
      recording = await deps.record(session.contents, {
        segmentMs: SEGMENT_MS,
        // Until the captions are known to be on, the segments are transcribed.
        onSegment: (bytes, index, offset) => (captions?.active ? segments.save : segments.add)(bytes, index, offset)
      })
    } catch (error) {
      if (stopped) return { queue, recordedMs: 0 }
      const message = messageOf(error)
      console.error(`Notetaker: could not join ${meeting.id}`, error)
      await tell(`I could not join ${meeting.title}: ${message}.`)
      return { queue, recordedMs: 0, error: message }
    }
    const startedAt = deps.now()
    await setState('recording')
    let written = Promise.resolve()
    let live: LiveInstructions | null = null
    const onLine = (line: CaptionLine): void => {
      if (stopped === 'quit') return
      // Only caption lines reach the instructions, so what the bot posts in the meeting chat never comes back as one.
      live?.line(line)
      if (!line.final) return
      written = written
        .then(() => appendCaption(transcript, line.atMs - startedAt, line.speaker, line.text))
        .catch((error: unknown) => console.error('Notetaker: could not write a caption', error))
      deps.onCaption?.(line)
    }
    captions = await session.captions(onLine).catch((error: unknown) => {
      console.error('Notetaker: captions failed', error)
      return null
    })
    if (!captions?.active) console.warn(`Notetaker: no captions in ${meeting.id}; transcribing the recording instead`)
    // Without captions nobody can be heard instructing the bot.
    else if (deps.instructions) {
      const said = session
      live = await deps
        .instructions(meeting, transcript, (text) => said.say(text), said.screen, said.roster, () => stop('asked'))
        .catch((error: unknown) => {
          console.error('Notetaker: could not start acting on instructions', error)
          return null
        })
    }
    const end = await Promise.race([session.ended, interrupted.then(() => null)])
    const recordedMs = deps.now() - startedAt
    if (end?.reason === 'failed') {
      await tell(`I dropped out of ${meeting.title} after ${Math.round(recordedMs / 60_000)} min (${end.detail ?? 'unknown'}). The notes cover what I recorded.`)
    }
    captions?.stop()
    await live?.stop()
    await written
    if (stopped !== 'quit') await recording.stop()
    return { queue, recordedMs }
  }

  const done = (async () => {
    const result = await attend().finally(async () => {
      if (stopped === 'quit') return
      await session?.leave().catch((error: unknown) => console.error('Notetaker: leaving failed', error))
    })
    leftDone()
    if (stopped === 'quit') return
    // Nothing recorded now or before a restart: there is no note to write.
    if (recording === null && !(await textSoFar())) {
      if (result.error) await setState('failed', result.error)
      else if (stopped === 'skip') await setState('skipped')
      else if (stopped === 'off') await setState('planned')
      return
    }
    await finishMeeting(meeting, deps, { recordedMs: result.recordedMs, error: result.error, queue: result.queue })
  })().catch((error: unknown) => {
    leftDone()
    console.error(`Notetaker: ${meeting.id} failed`, error)
  })

  /** Whether the transcript has anything in it, or segments from before a restart wait to go in. */
  async function textSoFar(): Promise<boolean> {
    try {
      if (await transcriptHasText((await placeTranscript(meeting, deps)).transcript)) return true
      return (await readdir(audioDir(meeting.id))).some((name) => SEGMENT.test(name))
    } catch {
      return false
    }
  }

  function stop(kind: StopKind): void {
    if (stopped) return
    stopped = kind
    abort.abort()
    interrupt()
    if (kind !== 'quit') return
    void recording?.stop()
    session?.close()
  }

  return { left, done, stop }
}
