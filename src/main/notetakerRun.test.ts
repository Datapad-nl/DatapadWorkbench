import { existsSync, readdirSync, readFileSync } from 'fs'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Meeting, MeetingState } from '../shared/notetaker'
import type { CaptionLine, Captions } from './meetingCaptions'
import type { MeetingEnd, MeetingSession } from './meetingJoin'
import type { MeetingDeps, RunDeps } from './notetakerRun'
import type { MeetingPlace } from './notetakerVault'

const stub = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => stub.dir },
  net: { fetch: () => Promise.reject(new Error('No network in tests')) },
  shell: { openExternal: () => Promise.reject(new Error('No browser in tests')) },
  safeStorage: { isEncryptionAvailable: () => false, decryptString: (sealed: Buffer) => sealed.toString() }
}))
vi.mock('./knowledge', () => ({
  VAULT_FOLDER: 'knowledge',
  MEETINGS_FOLDER: 'Meetings',
  registerObsidianVault: async () => {},
  openObsidianVault: async () => {}
}))

const NOW = Date.parse('2026-12-15T09:00:00.000Z')
const BOT = 'bot-1'

let run: typeof import('./notetakerRun')
let notetaker: typeof import('./notetaker')
let store: typeof import('./notetakerStore')
let vault: typeof import('./notetakerVault')
let now = NOW

function meeting(id: string, startMin = 0, endMin = 30): Meeting {
  return {
    id,
    provider: 'microsoft',
    platform: 'teams',
    joinUrl: 'https://teams.microsoft.com/l/meetup-join/x',
    title: `Meeting ${id}`,
    start: new Date(NOW + startMin * 60_000).toISOString(),
    end: new Date(NOW + endMin * 60_000).toISOString(),
    attendees: []
  }
}

/** A meeting the fake joins: it ends when the test says so. */
type FakeCall = {
  meeting: Meeting
  session: MeetingSession
  end(end: MeetingEnd): void
  segment(text: string, index: number, offsetMs: number): void
  /** A line of the live captions, once they are on. */
  caption(speaker: string, text: string, atMs: number, final?: boolean): void
  log: string[]
}

/** Joining, recording, transcribing and the notes, as fakes that log what they were asked. */
function fakes() {
  const fake = {
    log: [] as string[],
    states: [] as string[],
    told: [] as string[],
    calls: [] as FakeCall[],
    /** What the join does; joins straight in by default. */
    join: null as null | ((meeting: Meeting, signal: AbortSignal) => Promise<void>),
    /** Whether the captions come on; off by default, so the recording is transcribed. */
    captions: async (): Promise<boolean> => false,
    /** Transcribed text by segment text; a failure as an Error. */
    transcribe: async (bytes: Buffer): Promise<string> => `said ${bytes.toString()}`,
    /** The segments transcribed, by their text. */
    transcribed: [] as string[],
    heard: [] as CaptionLine[],
    /** A caption line still on screen, which stopping the captions hands on. */
    pending: null as CaptionLine | null,
    notes: async (): Promise<void> => {},
    /** What the recorder does while it stops, as sending its last segment. */
    stopRecording: async (_call: FakeCall): Promise<void> => {},
    /** Where each notes run was asked to read and write. */
    noted: [] as Array<{ transcript: string; place: MeetingPlace }>,
    deps: null as unknown as MeetingDeps
  }
  fake.deps = {
    bot: async () => ({ id: BOT }),
    join: async (item, options) => {
      fake.log.push(`join ${item.id} as ${options.displayName}`)
      await fake.join?.(item, options.signal)
      let finish: (end: MeetingEnd) => void = () => {}
      const call: FakeCall = {
        meeting: item,
        log: fake.log,
        end: (end) => finish(end),
        segment: () => {},
        caption: () => {},
        session: {
          contents: {} as MeetingSession['contents'],
          ended: new Promise<MeetingEnd>((resolve) => (finish = resolve)),
          leave: async () => {
            fake.log.push(`leave ${item.id}`)
          },
          close: () => {
            fake.log.push(`close ${item.id}`)
          },
          say: async (text) => {
            fake.log.push(`say ${text}`)
          },
          captions: async (onLine): Promise<Captions> => {
            if (!(await fake.captions())) return { active: false, stop: () => {} }
            fake.log.push(`captions ${item.id}`)
            call.caption = (speaker, text, atMs, final = true) => onLine({ speaker, text, atMs, final })
            return {
              active: true,
              stop: () => {
                fake.log.push(`stop captions ${item.id}`)
                if (fake.pending) onLine(fake.pending)
              }
            }
          }
        }
      }
      fake.calls.push(call)
      return call.session
    },
    record: async (_contents, options) => {
      const call = fake.calls[fake.calls.length - 1]
      fake.log.push(`record ${call.meeting.id} every ${options.segmentMs}`)
      call.segment = (text, index, offsetMs) => options.onSegment(Buffer.from(text), index, offsetMs)
      return {
        stop: async () => {
          fake.log.push(`stop recording ${call.meeting.id}`)
          await fake.stopRecording(call)
        }
      }
    },
    transcribe: (bytes) => {
      fake.transcribed.push(bytes.toString())
      return fake.transcribe(bytes)
    },
    notes: async (item, transcript, info) => {
      fake.log.push(`notes ${item.id} ${Math.round(info.recordedMs / 60_000)} min`)
      expect(existsSync(transcript)).toBe(true)
      fake.noted.push({ transcript, place: info.place })
      await fake.notes()
    },
    tell: async (text) => {
      fake.told.push(text)
    },
    onCaption: (line) => {
      fake.heard.push(line)
    }
  }
  return fake
}

function runDeps(fake: ReturnType<typeof fakes>): RunDeps {
  return {
    ...fake.deps,
    now: () => now,
    setState: async (id: string, state: MeetingState, error?: string) => {
      fake.states.push(error ? `${id} ${state}: ${error}` : `${id} ${state}`)
    }
  }
}

async function transcriptOf(item: Meeting): Promise<string> {
  return readFileSync(await vault.startTranscript(vault.botPlace(BOT), item), 'utf8')
}

function audioFiles(id: string): string[] {
  const dir = run.audioDir(id)
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

beforeEach(async () => {
  stub.dir = await mkdtemp(join(tmpdir(), 'notetaker-run-'))
  now = NOW
  vi.resetModules()
  run = await import('./notetakerRun')
  notetaker = await import('./notetaker')
  store = await import('./notetakerStore')
  vault = await import('./notetakerVault')
})

afterEach(async () => {
  notetaker.stopNotetaker()
  await rm(stub.dir, { recursive: true, force: true })
})

describe('openSegmentQueue', () => {
  it('transcribes segments in order however long each takes, and deletes their audio', async () => {
    const item = meeting('m1')
    const transcript = await vault.startTranscript(vault.botPlace(BOT), item)
    let slow: (() => void) | null = null
    const queue = await run.openSegmentQueue(item.id, transcript, async (bytes) => {
      if (bytes.toString() === 'one') await new Promise<void>((resolve) => (slow = resolve))
      return bytes.toString()
    })
    queue.add(Buffer.from('one'), 0, 0)
    queue.add(Buffer.from('two'), 1, 60_000)
    await vi.waitFor(() => expect(slow).not.toBeNull())
    expect(audioFiles(item.id)).toEqual(['seg-000-0.webm', 'seg-001-60000.webm'])
    slow!()
    await queue.drain()
    expect(await transcriptOf(item)).toMatch(/\[00:00:00\] one\n\n\[00:01:00\] two\n$/)
    expect(audioFiles(item.id)).toEqual([])
  })

  it('tries a failed segment once more, then notes the gap and keeps its audio', async () => {
    const item = meeting('m1')
    const transcript = await vault.startTranscript(vault.botPlace(BOT), item)
    const tries: Record<string, number> = {}
    const queue = await run.openSegmentQueue(item.id, transcript, async (bytes) => {
      const text = bytes.toString()
      tries[text] = (tries[text] ?? 0) + 1
      if (text === 'flaky' && tries[text] === 1) throw new Error('busy')
      if (text === 'broken') throw new Error('no audio')
      return text
    })
    queue.add(Buffer.from('flaky'), 0, 0)
    queue.add(Buffer.from('broken'), 1, 3_661_000)
    await queue.drain()
    expect(tries).toEqual({ flaky: 2, broken: 2 })
    expect(await transcriptOf(item)).toContain('[00:00:00] flaky\n\n[01:01:01] (this part could not be transcribed)\n')
    expect(audioFiles(item.id)).toEqual(['seg-001-3661000.untranscribed.webm'])
  })

  it('transcribes segments left from before a restart first, and numbers new ones after every file there', async () => {
    const item = meeting('m1')
    const transcript = await vault.startTranscript(vault.botPlace(BOT), item)
    const dir = run.audioDir(item.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'seg-001-60000.webm'), 'second')
    await writeFile(join(dir, 'seg-000-0.webm'), 'first')
    await writeFile(join(dir, 'seg-002-120000.untranscribed.webm'), 'lost')
    const queue = await run.openSegmentQueue(item.id, transcript, async (bytes) => bytes.toString())
    queue.add(Buffer.from('third'), 0, 0)
    await queue.drain()
    expect(await transcriptOf(item)).toMatch(/\] first\n\n\[00:01:00\] second\n\n\[00:00:00\] third\n$/)
    expect(audioFiles(item.id)).toEqual(['seg-002-120000.untranscribed.webm'])
  })
})

describe('runMeeting', () => {
  it('joins, records, leaves when the meeting ends, then transcribes and writes the note', async () => {
    const fake = fakes()
    const item = meeting('m1')
    const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    const call = fake.calls[0]
    call.segment('hello', 0, 0)
    call.segment('bye', 1, 60_000)
    now += 32 * 60_000
    call.end({ reason: 'ended' })
    await active.left
    await active.done
    expect(fake.log).toEqual([
      'join m1 as Notetaker',
      'record m1 every 60000',
      'stop recording m1',
      'leave m1',
      'notes m1 32 min'
    ])
    expect(fake.states).toEqual(['m1 joining', 'm1 recording', 'm1 transcribing', 'm1 noting', 'm1 done'])
    expect(await transcriptOf(item)).toMatch(/\[00:00:00\] said hello\n\n\[00:01:00\] said bye\n$/)
    expect(existsSync(run.audioDir(item.id))).toBe(false)
  })

  it('keeps the last segment the recorder sends while it stops, before leaving a meeting it is alone in', async () => {
    const fake = fakes()
    fake.stopRecording = async (call) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      call.segment('last words', 1, 60_000)
      call.log.push('last segment')
    }
    const item = meeting('m1')
    const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    fake.calls[0].segment('hello', 0, 0)
    now += 6 * 60_000
    fake.calls[0].end({ reason: 'alone', detail: 'the page counted 1 in the call' })
    await active.done
    expect(fake.log.slice(1)).toEqual(['record m1 every 60000', 'stop recording m1', 'last segment', 'leave m1', 'notes m1 6 min'])
    expect(fake.states.at(-1)).toBe('m1 done')
    expect(await transcriptOf(item)).toMatch(/\[00:00:00\] said hello\n\n\[00:01:00\] said last words\n$/)
  })

  it('writes the live captions with their speakers, and deletes the recording without transcribing it', async () => {
    const fake = fakes()
    fake.captions = async () => true
    const item = meeting('m1')
    const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.log).toContain('captions m1'))
    const call = fake.calls[0]
    call.segment('hello', 0, 0)
    call.caption('Peter Sinke', 'Hai goeie', NOW + 4_000, false)
    call.caption('Peter Sinke', 'Hai goeiedag.', NOW + 4_000)
    call.caption('Ann', 'Hoi.', NOW + 65_000)
    call.segment('bye', 1, 60_000)
    await vi.waitFor(() => expect(audioFiles(item.id)).toEqual(['seg-000-0.webm', 'seg-001-60000.webm']))
    now += 2 * 60_000
    call.end({ reason: 'ended' })
    await active.done
    expect(fake.log).toEqual([
      'join m1 as Notetaker',
      'record m1 every 60000',
      'captions m1',
      'stop captions m1',
      'stop recording m1',
      'leave m1',
      'notes m1 2 min'
    ])
    expect(await transcriptOf(item)).toMatch(/\n\[00:04\] \*\*Peter Sinke\*\*: Hai goeiedag\.\n\n\[01:05\] \*\*Ann\*\*: Hoi\.\n$/)
    expect(fake.transcribed).toEqual([])
    expect(existsSync(run.audioDir(item.id))).toBe(false)
    expect(fake.heard.map((line) => [line.speaker, line.text, line.final])).toEqual([
      ['Peter Sinke', 'Hai goeiedag.', true],
      ['Ann', 'Hoi.', true]
    ])
    expect(fake.states.at(-1)).toBe('m1 done')
  })

  it('transcribes the recording when the captions do not come on or fail', async () => {
    for (const how of ['off', 'fail'] as const) {
      const fake = fakes()
      fake.captions = async () => {
        if (how === 'fail') throw new Error('page gone')
        return false
      }
      const item = meeting(how)
      const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
      await vi.waitFor(() => expect(fake.states).toContain(`${how} recording`))
      fake.calls[0].segment('hello', 0, 0)
      fake.calls[0].end({ reason: 'ended' })
      await active.done
      expect(fake.transcribed).toEqual(['hello'])
      expect(await transcriptOf(item)).toMatch(/\[00:00:00\] said hello\n$/)
      expect(fake.heard).toEqual([])
      expect(fake.states.at(-1)).toBe(`${how} done`)
    }
  })

  it('transcribes the saved recording when the captions were on but said nothing', async () => {
    const fake = fakes()
    fake.captions = async () => true
    const item = meeting('m1')
    const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.log).toContain('captions m1'))
    fake.calls[0].segment('hello', 0, 0)
    fake.calls[0].end({ reason: 'ended' })
    await active.done
    expect(fake.transcribed).toEqual(['hello'])
    expect(await transcriptOf(item)).toMatch(/\[00:00:00\] said hello\n$/)
  })

  it('when removed or the meeting is ended for everyone, flushes the captions, stops the recording and writes the notes', async () => {
    for (const reason of ['removed', 'ended'] as const) {
      now = NOW
      const fake = fakes()
      fake.captions = async () => true
      const item = meeting(reason)
      const active = run.runMeeting(item, { displayName: 'Notetaker' }, runDeps(fake))
      await vi.waitFor(() => expect(fake.log).toContain(`captions ${reason}`))
      fake.calls[0].caption('Ann', 'Hoi.', NOW + 5_000)
      fake.pending = { speaker: 'Ann', text: 'Doei.', atMs: NOW + 70_000, final: true }
      now += 2 * 60_000
      fake.calls[0].end({ reason, detail: 'the page said so' })
      await active.done
      expect(fake.log.slice(-4)).toEqual([`stop captions ${reason}`, `stop recording ${reason}`, `leave ${reason}`, `notes ${reason} 2 min`])
      expect(await transcriptOf(item)).toMatch(/\[00:05\] \*\*Ann\*\*: Hoi\.\n\n\[01:10\] \*\*Ann\*\*: Doei\.\n$/)
      expect(fake.states.at(-1)).toBe(`${reason} done`)
      expect(fake.told).toEqual([])
    }
  })

  it('fails with the page quoted when the meeting refuses it', async () => {
    const fake = fakes()
    const { JoinError } = await import('./meetingJoin')
    fake.join = async () => {
      throw new JoinError('refused', "You've been removed from this meeting")
    }
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, runDeps(fake))
    await active.done
    expect(fake.states).toEqual([
      'm1 joining',
      `m1 failed: the meeting page would not let me join ("You've been removed from this meeting")`
    ])
    expect(fake.told).toHaveLength(1)
  })

  it('fails when nobody lets it in, and the bot says why', async () => {
    const fake = fakes()
    const { JoinError } = await import('./meetingJoin')
    fake.join = async () => {
      throw new JoinError('lobby')
    }
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, runDeps(fake))
    await active.done
    expect(fake.states).toEqual(['m1 joining', 'm1 failed: nobody let me in within 10 minutes'])
    expect(fake.told).toEqual(['I could not join Meeting m1: nobody let me in within 10 minutes.'])
    expect(fake.log).toEqual(['join m1 as Notetaker'])
  })

  it('still writes the notes when the meeting page fails after recording', async () => {
    const fake = fakes()
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    fake.calls[0].segment('hello', 0, 0)
    now += 10 * 60_000
    fake.calls[0].end({ reason: 'failed', detail: 'the meeting page stopped (crashed)' })
    await active.done
    expect(fake.log.slice(-3)).toEqual(['stop recording m1', 'leave m1', 'notes m1 10 min'])
    expect(fake.states.at(-1)).toBe('m1 done')
    expect(fake.told[0]).toContain('I dropped out of Meeting m1 after 10 min')
  })

  it('ends failed when the notes run fails', async () => {
    const fake = fakes()
    fake.notes = async () => {
      throw new Error('The agent stopped')
    }
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    fake.calls[0].end({ reason: 'alone' })
    await active.done
    expect(fake.states.at(-1)).toBe('m1 failed: The agent stopped')
  })

  it('leaves when skipped or turned off while recording, and still writes the notes', async () => {
    for (const kind of ['skip', 'off'] as const) {
      const fake = fakes()
      const active = run.runMeeting(meeting(kind), { displayName: 'Notetaker' }, runDeps(fake))
      await vi.waitFor(() => expect(fake.states).toContain(`${kind} recording`))
      fake.calls[0].segment('hello', 0, 0)
      active.stop(kind)
      await active.done
      expect(fake.log.slice(-3)).toEqual([`stop recording ${kind}`, `leave ${kind}`, `notes ${kind} 0 min`])
      expect(fake.states.at(-1)).toBe(`${kind} done`)
    }
  })

  it('gives up joining when skipped or turned off before it got in', async () => {
    for (const [kind, state] of [
      ['skip', 'skipped'],
      ['off', 'planned']
    ] as const) {
      const fake = fakes()
      fake.join = (_item, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))
      const active = run.runMeeting(meeting(kind), { displayName: 'Notetaker' }, runDeps(fake))
      await vi.waitFor(() => expect(fake.states).toContain(`${kind} joining`))
      active.stop(kind)
      await active.done
      expect(fake.states).toEqual([`${kind} joining`, `${kind} ${state}`])
      expect(fake.told).toEqual([])
    }
  })

  it('closes at once on quit and saves nothing more', async () => {
    const fake = fakes()
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, runDeps(fake))
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    active.stop('quit')
    expect(fake.log).toContain('close m1')
    await active.done
    expect(fake.states).toEqual(['m1 joining', 'm1 recording'])
    expect(fake.log).not.toContain('leave m1')
  })
})

describe('runMeeting acting on instructions', () => {
  it('hands every caption line to the instructions, and stops them before it leaves', async () => {
    const fake = fakes()
    fake.captions = async () => true
    const lines: string[] = []
    const started: string[] = []
    const deps: RunDeps = {
      ...runDeps(fake),
      instructions: async (item, transcript, say) => {
        started.push(`${item.id} ${transcript.endsWith('.md')}`)
        await say('hello')
        return {
          line: (line) => lines.push(`${line.speaker}: ${line.text}${line.final ? '' : ' …'}`),
          stop: async () => {
            fake.log.push('stop instructions')
          }
        }
      }
    }
    const item = meeting('m1')
    const active = run.runMeeting(item, { displayName: 'Notetaker' }, deps)
    await vi.waitFor(() => expect(started).toEqual(['m1 true']))
    const call = fake.calls[0]
    call.caption('Peter Sinke', 'Notetaker', NOW + 1_000, false)
    call.caption('Peter Sinke', 'Notetaker, list the actions.', NOW + 1_000)
    call.end({ reason: 'ended' })
    await active.done
    expect(lines).toEqual(['Peter Sinke: Notetaker …', 'Peter Sinke: Notetaker, list the actions.'])
    expect(fake.log.slice(0, 6)).toEqual([
      'join m1 as Notetaker',
      'record m1 every 60000',
      'captions m1',
      'say hello',
      'stop captions m1',
      'stop instructions'
    ])
    expect(fake.log.indexOf('stop instructions')).toBeLessThan(fake.log.indexOf('leave m1'))
  })

  it('leaves when the user tells the bot to, from inside the running instruction, and writes the notes', async () => {
    const live = await import('./meetingInstructions')
    const fake = fakes()
    fake.captions = async () => true
    let asked = false
    const deps: RunDeps = {
      ...runDeps(fake),
      instructions: async (_item, _transcript, say, _stage, _roster, leave) =>
        live.startLiveInstructions({
          userNames: ['Peter Sinke'],
          botName: 'Notetaker',
          say,
          leave,
          run: async () => {
            await live.meetingChat()!('Bye.')
            live.meetingLeave()!()
            asked = true
            // The run that asked goes on after the leave, and the leave does not wait for it.
            await new Promise<void>(() => {})
          }
        })
    }
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, deps)
    await vi.waitFor(() => expect(fake.log).toContain('captions m1'))
    fake.calls[0].caption('Peter Sinke', 'Notetaker, leave the meeting.', NOW + 1_000)
    // Another speaker ends the instruction at once.
    fake.calls[0].caption('Ann Smith', 'Bye.', NOW + 1_500)
    await vi.waitFor(() => expect(asked).toBe(true))
    await active.done
    expect(fake.log).toEqual([
      'join m1 as Notetaker',
      'record m1 every 60000',
      'captions m1',
      'say On it.',
      'say Bye.',
      'stop captions m1',
      'stop recording m1',
      'leave m1',
      'notes m1 0 min'
    ])
    expect(fake.states.at(-1)).toBe('m1 done')
    expect(fake.states).not.toContain('m1 skipped')
    expect(live.meetingLeave()).toBeNull()
  })

  it('does not act on instructions without captions', async () => {
    const fake = fakes()
    let asked = false
    const deps: RunDeps = {
      ...runDeps(fake),
      instructions: async () => {
        asked = true
        return null
      }
    }
    const active = run.runMeeting(meeting('m1'), { displayName: 'Notetaker' }, deps)
    await vi.waitFor(() => expect(fake.states).toContain('m1 recording'))
    fake.calls[0].end({ reason: 'ended' })
    await active.done
    expect(asked).toBe(false)
  })
})

describe('finishMeeting', () => {
  it('does not write a note twice', async () => {
    const fake = fakes()
    const item = meeting('m1')
    const transcript = await vault.startTranscript(vault.botPlace(BOT), item)
    await mkdir(join(stub.dir, 'workbench'), { recursive: true })
    const note = vault.meetingNotePath(vault.botPlace(BOT), transcript)
    await mkdir(join(note, '..'), { recursive: true })
    await writeFile(note, '# Notes')
    await run.finishMeeting(item, runDeps(fake), { recordedMs: 0 })
    expect(fake.log).toEqual([])
    expect(fake.states).toEqual(['m1 transcribing', 'm1 done'])
  })
})

describe('finishMeeting with captions', () => {
  it('deletes the segments left from before a restart without transcribing them', async () => {
    const fake = fakes()
    const item = meeting('m1')
    const transcript = await vault.startTranscript(vault.botPlace(BOT), item)
    await vault.appendCaption(transcript, 5_000, 'Peter Sinke', 'Hai.')
    const dir = run.audioDir(item.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'seg-000-0.webm'), 'left')
    await writeFile(join(dir, 'seg-001-60000.untranscribed.webm'), 'lost')
    await run.finishMeeting(item, runDeps(fake), { recordedMs: 60_000 })
    expect(fake.transcribed).toEqual([])
    expect(audioFiles(item.id)).toEqual(['seg-001-60000.untranscribed.webm'])
    expect(fake.log).toEqual(['notes m1 1 min'])
    expect(await transcriptOf(item)).not.toContain('said left')
  })
})

describe('the notetaker service', () => {
  async function seed(...meetings: Array<Meeting & { state?: MeetingState; error?: string; projectId?: string }>): Promise<void> {
    await store.updateNotetaker((file) => {
      file.enabled = true
      for (const item of meetings) file.meetings[item.id] = { skip: false, state: 'planned', ...item }
    }, now)
  }

  async function stateOf(id: string): Promise<string> {
    const item = (await store.readNotetaker()).meetings[id]
    return item.error ? `${item.state}: ${item.error}` : item.state
  }

  function register(fake: ReturnType<typeof fakes>): void {
    notetaker.registerNotetaker({ onStatus: () => {}, meetings: fake.deps, now: () => now })
  }

  it('joins the meeting about to start, and one that started while the computer slept', async () => {
    for (const startMin of [1, -20]) {
      const fake = fakes()
      register(fake)
      await seed(meeting(`m${startMin}`, startMin, 30))
      await notetaker.checkMeetings()
      await vi.waitFor(() => expect(fake.calls.map((call) => call.meeting.id)).toEqual([`m${startMin}`]))
      fake.calls[0].end({ reason: 'ended' })
      await vi.waitFor(async () => expect(await stateOf(`m${startMin}`)).toBe('done'))
    }
  })

  it('acts on instructions only when that is on and the user is known by name', async () => {
    const fake = fakes()
    const acted: string[] = []
    fake.deps.act = async (_item, _transcript, instruction) => {
      acted.push(instruction)
    }
    register(fake)
    const say = async (): Promise<void> => {}
    // No connected account gives the user's name: nobody can instruct the bot.
    expect(await notetaker.meetingInstructions(meeting('m1'), '/t.md', say)).toBeNull()
    await store.updateNotetaker((file) => {
      file.microsoft = { clientId: 'c', tenantId: 't', refreshToken: Buffer.from('token').toString('base64'), name: 'Peter Sinke' }
    }, now)
    const live = await notetaker.meetingInstructions(meeting('m1'), '/t.md', say)
    expect(live).not.toBeNull()
    await live!.stop()
    expect((await notetaker.setNotetakerActing(false)).actOnInstructions).toBe(false)
    expect(await notetaker.meetingInstructions(meeting('m1'), '/t.md', say)).toBeNull()
    expect((await notetaker.setNotetakerActing(true)).actOnInstructions).toBe(true)
    expect(acted).toEqual([])
    expect((await notetaker.setNotetakerCallWords(['Assistent', 'assistent', ''])).callWords).toEqual(['Assistent'])
    expect((await notetaker.setNotetakerCallWords([])).callWords).toEqual(['Notetaker'])
  })

  it('does not join a Google Meet meeting', async () => {
    const fake = fakes()
    register(fake)
    const meet = { provider: 'google', platform: 'meet', joinUrl: 'https://meet.google.com/abc-defg-hij' } as const
    // Also one saved as planned before Meet was dropped.
    await seed({ ...meeting('meet'), ...meet, state: 'unsupported' }, { ...meeting('old'), ...meet, state: 'planned' })
    await notetaker.checkMeetings()
    expect(fake.calls).toEqual([])
    expect(await stateOf('meet')).toBe('unsupported')
  })

  it('waits for a meeting that is not due yet', async () => {
    const fake = fakes()
    register(fake)
    await seed(meeting('later', 5, 30))
    await notetaker.checkMeetings()
    expect(fake.calls).toEqual([])
  })

  it('skips a meeting that overlaps the one it is in, and says so once', async () => {
    const fake = fakes()
    register(fake)
    await seed(meeting('a', 0, 30), meeting('b', 0, 45))
    await notetaker.checkMeetings()
    await notetaker.checkMeetings()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    expect(fake.calls[0].meeting.id).toBe('a')
    expect(await stateOf('b')).toBe('skipped: Another meeting was being recorded')
    expect(fake.told).toEqual(['I skipped Meeting b: I was recording Meeting a at the time.'])
  })

  it('takes the next meeting once it left the last one', async () => {
    const fake = fakes()
    register(fake)
    await seed(meeting('a', -30, 0.5), meeting('b', 0.5, 30))
    await notetaker.checkMeetings()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    fake.calls[0].end({ reason: 'ended' })
    await vi.waitFor(async () => expect(await stateOf('a')).toBe('done'))
    await notetaker.checkMeetings()
    await vi.waitFor(() => expect(fake.calls.map((call) => call.meeting.id)).toEqual(['a', 'b']))
    expect(fake.told).toEqual([])
  })

  it('leaves the meeting when it is skipped or the notetaker turned off, and writes its notes', async () => {
    for (const how of ['skip', 'off'] as const) {
      const fake = fakes()
      register(fake)
      await seed(meeting(how))
      await notetaker.checkMeetings()
      await vi.waitFor(async () => expect(await stateOf(how)).toBe('recording'))
      fake.calls[0].segment('hello', 0, 0)
      if (how === 'skip') await notetaker.setMeetingSkip(how, true)
      else await notetaker.setNotetakerEnabled(false)
      await vi.waitFor(async () => expect(await stateOf(how)).toBe('done'))
      expect(fake.log).toContain(`leave ${how}`)
      expect(fake.log).toContain(`notes ${how} 0 min`)
      await store.updateNotetaker((file) => {
        file.enabled = true
      })
    }
  })

  it('closes the meeting on quit and leaves its state for the next start', async () => {
    const fake = fakes()
    register(fake)
    await seed(meeting('m1'))
    await notetaker.checkMeetings()
    await vi.waitFor(async () => expect(await stateOf('m1')).toBe('recording'))
    notetaker.stopNotetaker()
    expect(fake.log).toContain('close m1')
    expect(await stateOf('m1')).toBe('recording')
  })

  it("after a restart finishes a project's meeting from its transcript in the project", async () => {
    const fake = fakes()
    const atlas = { id: 'p1', name: 'Atlas', path: join(stub.dir, 'atlas') }
    fake.deps.projects = async () => [atlas]
    register(fake)
    const item = meeting('m1', -60, -10)
    const place = vault.projectPlace(atlas)
    const transcript = await vault.startTranscript(place, item)
    await vault.appendCaption(transcript, 5_000, 'Ann', 'Said before the restart.')
    await seed({ ...item, state: 'transcribing', projectId: 'p1' })
    notetaker.startNotetaker()
    await vi.waitFor(async () => expect(await stateOf('m1')).toBe('done'))
    expect(fake.noted).toEqual([{ transcript, place }])
    expect(readFileSync(transcript, 'utf8')).toContain('**Ann**: Said before the restart.')
    expect(existsSync(join(vault.botPlace(BOT).transcripts, basename(transcript)))).toBe(false)
    expect(fake.told).toEqual([])
  })

  it('brings the transcript along when the project changed after it was started', async () => {
    const fake = fakes()
    const atlas = { id: 'p1', name: 'Atlas', path: join(stub.dir, 'atlas') }
    fake.deps.projects = async () => [atlas]
    register(fake)
    const item = meeting('m1', -60, -10)
    const before = await vault.startTranscript(vault.botPlace(BOT), item)
    await vault.appendCaption(before, 5_000, 'Ann', 'Said before the change.')
    await seed({ ...item, state: 'transcribing', projectId: 'p1' })
    notetaker.startNotetaker()
    await vi.waitFor(async () => expect(await stateOf('m1')).toBe('done'))
    const moved = join(vault.projectPlace(atlas).transcripts, basename(before))
    expect(fake.noted.map((noted) => noted.transcript)).toEqual([moved])
    expect(readFileSync(moved, 'utf8')).toContain('**Ann**: Said before the change.')
    expect(existsSync(before)).toBe(false)
  })

  it("puts a meeting whose project is gone in the Notetaker's vault, and says so", async () => {
    const fake = fakes()
    fake.deps.projects = async () => []
    register(fake)
    const item = meeting('m1', -60, -10)
    await seed({ ...item, state: 'transcribing', projectId: 'deleted' })
    await vault.appendCaption(await vault.startTranscript(vault.botPlace(BOT), item), 5_000, 'Ann', 'Hello.')
    notetaker.startNotetaker()
    await vi.waitFor(async () => expect(await stateOf('m1')).toBe('done'))
    expect(fake.noted).toEqual([
      { transcript: join(vault.botPlace(BOT).transcripts, basename(fake.noted[0].transcript)), place: vault.botPlace(BOT) }
    ])
    expect(fake.told).toEqual(['The project of Meeting m1 is no longer there, so its notes are in my own vault.'])
  })

  it('after a restart joins again a meeting still on, and finishes the rest', async () => {
    const fake = fakes()
    register(fake)
    const done = meeting('noted', -60, -30)
    const transcript = await vault.startTranscript(vault.botPlace(BOT), done)
    await mkdir(join(vault.meetingNotePath(vault.botPlace(BOT), transcript), '..'), { recursive: true })
    await writeFile(vault.meetingNotePath(vault.botPlace(BOT), transcript), '# Notes')
    const leftover = meeting('recording-over', -60, -5)
    await mkdir(run.audioDir(leftover.id), { recursive: true })
    await writeFile(join(run.audioDir(leftover.id), 'seg-000-0.webm'), 'left')
    await seed(
      { ...meeting('joining-on', -5, 30), state: 'joining' },
      { ...meeting('lobby-on', -5, 30), state: 'lobby' },
      { ...meeting('recording-on', -5, 30), state: 'recording' },
      { ...leftover, state: 'recording' },
      { ...meeting('transcribing', -60, -10), state: 'transcribing' },
      { ...meeting('noting', -60, -15), state: 'noting' },
      { ...done, state: 'noting' }
    )
    notetaker.startNotetaker()
    await vi.waitFor(async () => {
      for (const id of ['recording-over', 'transcribing', 'noting', 'noted']) expect(await stateOf(id)).toBe('done')
    })
    expect(fake.log.filter((line) => line.startsWith('notes')).sort()).toEqual([
      'notes noting 45 min',
      'notes recording-over 55 min',
      'notes transcribing 50 min'
    ])
    expect(await transcriptOf(leftover)).toContain('[00:00:00] said left')
    // The meetings still on are planned again; the earliest is joined, the others overlap it.
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    const states = await Promise.all(['joining-on', 'lobby-on', 'recording-on'].map(stateOf))
    expect(states.filter((state) => state.startsWith('skipped'))).toHaveLength(2)
  })
})
