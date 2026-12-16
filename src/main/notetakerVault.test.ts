import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Meeting } from '../shared/notetaker'

const stub = vi.hoisted(() => ({ dir: '', registered: [] as string[] }))
vi.mock('electron', () => ({
  app: { getPath: () => stub.dir },
  shell: { trashItem: () => Promise.reject(new Error('no Trash in tests')) }
}))
// Obsidian's own settings are the user's, so the vault is only noted as registered.
vi.mock('./knowledge', () => ({
  VAULT_FOLDER: 'knowledge',
  MEETINGS_FOLDER: 'Meetings',
  registerObsidianVault: async (vault: string) => {
    stub.registered.push(vault)
  },
  openObsidianVault: async () => {}
}))

import { notetakerVaultPath } from './bots'
import {
  appendCaption,
  appendTranscript,
  TRANSCRIPTS_GITIGNORE,
  botPlace,
  ensureNotetakerVault,
  meetingNoteName,
  meetingNotePath,
  moveTranscript,
  preparePlace,
  projectPlace,
  startTranscript,
  transcriptLink,
  transcriptHasCaptions,
  transcriptHasText
} from './notetakerVault'

/** A meeting starting at a local time, so the names do not depend on the machine's time zone. */
function meeting(id: string, title: string, hour = 9, minute = 30): Meeting {
  const start = new Date(2026, 11, 15, hour, minute)
  return {
    id,
    provider: 'microsoft',
    platform: 'teams',
    joinUrl: 'https://teams.microsoft.com/l/meetup-join/x',
    title,
    start: start.toISOString(),
    end: new Date(start.getTime() + 30 * 60_000).toISOString(),
    attendees: ['Ann Smith', 'bob@contoso.com'],
    organizer: 'ann@contoso.com'
  }
}

beforeEach(() => {
  stub.dir = mkdtempSync(join(tmpdir(), 'wb-vault-'))
  stub.registered = []
})

afterEach(() => {
  rmSync(stub.dir, { recursive: true, force: true })
})

describe('meeting note names', () => {
  it('starts with the local date and makes the title safe for a file name and a wiki-link', () => {
    expect(meetingNoteName(meeting('a', 'Weekly sync'))).toBe('2026-12-15 Weekly sync')
    expect(meetingNoteName(meeting('a', 'Q1: plan / budget [draft] #3 | a*b?"c"<d>^e\\f'))).toBe(
      '2026-12-15 Q1 plan budget draft 3 a b c d e f'
    )
    expect(meetingNoteName(meeting('a', '  tabs\tand\nlines\u0007  '))).toBe('2026-12-15 tabs and lines')
    expect(meetingNoteName(meeting('a', ' :/: '))).toBe('2026-12-15 Meeting')
    expect(meetingNoteName(meeting('a', 'x'.repeat(200)))).toBe(`2026-12-15 ${'x'.repeat(80)}`)
  })

  it('adds the start time for a later attempt', () => {
    expect(meetingNoteName(meeting('a', 'Sync', 14, 5), 1)).toBe('2026-12-15 Sync (14.05)')
    expect(meetingNoteName(meeting('a', 'Sync', 14, 5), 2)).toBe('2026-12-15 Sync (14.05 2)')
  })
})

describe('the vault', () => {
  it('makes its folders, Home.md and Obsidian settings once, and leaves notes that are there alone', async () => {
    const vault = await ensureNotetakerVault('bot-1')
    expect(vault).toBe(notetakerVaultPath('bot-1'))
    expect(readFileSync(join(vault, 'Home.md'), 'utf8')).toContain('Transcripts/')
    expect(JSON.parse(readFileSync(join(vault, '.obsidian', 'app.json'), 'utf8'))).toMatchObject({ newFileFolderPath: 'Meetings' })
    writeFileSync(join(vault, '.obsidian', 'app.json'), '{}')
    writeFileSync(join(vault, 'Home.md'), 'My home')
    writeFileSync(join(vault, 'Meetings', '2026-12-15 Sync.md'), 'My note')

    expect(await ensureNotetakerVault('bot-1')).toBe(vault)
    expect(readFileSync(join(vault, 'Home.md'), 'utf8')).toBe('My home')
    expect(readFileSync(join(vault, '.obsidian', 'app.json'), 'utf8')).toBe('{}')
    expect(readFileSync(join(vault, 'Meetings', '2026-12-15 Sync.md'), 'utf8')).toBe('My note')
    expect(stub.registered).toEqual([vault, vault])
  })
})

describe('transcripts', () => {
  it('starts with the frontmatter and title, and adds each stretch with its offset', async () => {
    const weekly = meeting('microsoft:1', 'Weekly: sync')
    const path = await startTranscript(botPlace('bot-1'), weekly)
    expect(path).toBe(join(notetakerVaultPath('bot-1'), 'Transcripts', '2026-12-15 Weekly sync.md'))
    expect(await transcriptHasText(path)).toBe(false)

    await appendTranscript(path, 65_400, '  Good   morning\neveryone. ')
    await appendTranscript(path, 3_725_000, 'Next item.')
    await appendTranscript(path, 3_800_000, ' \n\t ')
    expect(readFileSync(path, 'utf8')).toBe(
      [
        '---',
        'date: 2026-12-15',
        'title: "Weekly: sync"',
        'platform: teams',
        'meeting_id: "microsoft:1"',
        `scheduled_start: ${weekly.start}`,
        `scheduled_end: ${weekly.end}`,
        'attendees: ["Ann Smith", "bob@contoso.com"]',
        'tags: [transcript]',
        '---',
        '# Weekly: sync',
        '',
        '[00:01:05] Good morning everyone.',
        '',
        '[01:02:05] Next item.',
        ''
      ].join('\n')
    )
    expect(await transcriptHasText(path)).toBe(true)
  })

  it('adds caption lines with minutes and seconds and the speaker in bold', async () => {
    const path = await startTranscript(botPlace('bot-1'), meeting('microsoft:1', 'Sync'))
    await appendTranscript(path, 0, 'From the recording.')
    expect(await transcriptHasCaptions(path)).toBe(false)
    await appendCaption(path, 65_400, ' Peter   Sinke ', 'Links doen het\nnog steeds niet.')
    await appendCaption(path, 3_725_000, '', 'No name shown.')
    await appendCaption(path, 3_800_000, 'Ann', '  ')
    expect(readFileSync(path, 'utf8')).toMatch(
      /\n\[00:00:00\] From the recording\.\n\n\[01:05\] \*\*Peter Sinke\*\*: Links doen het nog steeds niet\.\n\n\[62:05\] No name shown\.\n$/
    )
    expect(await transcriptHasCaptions(path)).toBe(true)

    const captionsOnly = await startTranscript(botPlace('bot-1'), meeting('microsoft:2', 'Captions only'))
    await appendCaption(captionsOnly, 1000, 'Ann', 'Hello.')
    expect(await transcriptHasText(captionsOnly)).toBe(true)
  })

  it('keeps the transcript of the same meeting after a restart', async () => {
    const sync = meeting('microsoft:1', 'Sync')
    const path = await startTranscript(botPlace('bot-1'), sync)
    await appendTranscript(path, 1000, 'Before the restart.')
    expect(await startTranscript(botPlace('bot-1'), sync)).toBe(path)
    expect(readFileSync(path, 'utf8')).toContain('[00:00:01] Before the restart.')
  })

  it('gives a second occurrence of the same meeting its own transcript, and keeps each after a restart', async () => {
    const first = meeting('microsoft:1', 'Sync', 9, 30)
    const second = meeting('microsoft:1', 'Sync', 14, 5)
    const firstPath = await startTranscript(botPlace('bot-1'), first)
    await appendTranscript(firstPath, 1000, 'First.')
    const secondPath = await startTranscript(botPlace('bot-1'), second)
    expect(secondPath).toBe(join(notetakerVaultPath('bot-1'), 'Transcripts', '2026-12-15 Sync (14.05).md'))
    expect(readFileSync(firstPath, 'utf8')).not.toContain('(14.05)')
    expect(readFileSync(secondPath, 'utf8')).not.toContain('First.')
    expect(await startTranscript(botPlace('bot-1'), first)).toBe(firstPath)
    expect(await startTranscript(botPlace('bot-1'), second)).toBe(secondPath)
  })

  it('gives another meeting of the same name on the same day the start time, the same each time', async () => {
    const first = await startTranscript(botPlace('bot-1'), meeting('microsoft:1', 'Sync', 9, 30))
    const later = meeting('google:2', 'Sync', 14, 5)
    const second = await startTranscript(botPlace('bot-1'), later)
    expect(second).toBe(join(notetakerVaultPath('bot-1'), 'Transcripts', '2026-12-15 Sync (14.05).md'))
    expect(await startTranscript(botPlace('bot-1'), later)).toBe(second)
    expect(readFileSync(second, 'utf8')).toContain('meeting_id: "google:2"')
    expect(readFileSync(first, 'utf8')).toContain('meeting_id: "microsoft:1"')
    expect(await startTranscript(botPlace('bot-1'), meeting('google:3', 'Sync', 14, 5))).toBe(
      join(notetakerVaultPath('bot-1'), 'Transcripts', '2026-12-15 Sync (14.05 2).md')
    )
  })
})

describe('where a meeting goes', () => {
  const atlas = (): { id: string; name: string; path: string } => ({ id: 'p1', name: 'Atlas', path: join(stub.dir, 'atlas') })

  it("puts a project's note in its knowledge vault's Meetings/ and the transcript in Meetings/Transcripts/", async () => {
    const place = projectPlace(atlas())
    const transcript = await startTranscript(place, meeting('microsoft:1', 'Sync'))
    expect(transcript).toBe(join(stub.dir, 'atlas', 'knowledge', 'Meetings', 'Transcripts', '2026-12-15 Sync.md'))
    expect(meetingNotePath(place, transcript)).toBe(join(stub.dir, 'atlas', 'knowledge', 'Meetings', '2026-12-15 Sync.md'))
    expect(transcriptLink(place, transcript)).toBe('[[Meetings/Transcripts/2026-12-15 Sync]]')
  })

  it("keeps a meeting without a project in the Notetaker's vault, as before", async () => {
    const place = botPlace('bot-1')
    const transcript = await startTranscript(place, meeting('microsoft:1', 'Sync'))
    expect(transcript).toBe(join(notetakerVaultPath('bot-1'), 'Transcripts', '2026-12-15 Sync.md'))
    expect(meetingNotePath(place, transcript)).toBe(join(notetakerVaultPath('bot-1'), 'Meetings', '2026-12-15 Sync.md'))
    expect(transcriptLink(place, transcript)).toBe('[[Transcripts/2026-12-15 Sync]]')
    expect(place.project).toBeUndefined()
  })

  it('makes only the Meetings folders in a project without a vault, nothing that is generated', async () => {
    mkdirSync(join(stub.dir, 'atlas'))
    await preparePlace(projectPlace(atlas()), false)
    expect(readdirSync(join(stub.dir, 'atlas', 'knowledge'))).toEqual(['Meetings'])
    expect(readdirSync(join(stub.dir, 'atlas', 'knowledge', 'Meetings'))).toEqual(['Transcripts'])
    expect(readdirSync(join(stub.dir, 'atlas', 'knowledge', 'Meetings', 'Transcripts'))).toEqual(['.gitignore'])
  })

  it('ignores the transcripts in git by default, drops that with the setting and puts it back, root .gitignore untouched', async () => {
    mkdirSync(join(stub.dir, 'atlas'))
    writeFileSync(join(stub.dir, 'atlas', '.gitignore'), 'node_modules\n')
    const place = projectPlace(atlas())
    const ignore = join(place.transcripts, '.gitignore')
    await preparePlace(place, false)
    expect(readFileSync(ignore, 'utf8')).toBe(TRANSCRIPTS_GITIGNORE)
    expect(TRANSCRIPTS_GITIGNORE.split('\n').filter((line) => line && !line.startsWith('#'))).toEqual(['*', '!.gitignore'])
    expect(existsSync(join(place.notes, '.gitignore'))).toBe(false)

    await preparePlace(place, true)
    expect(existsSync(ignore)).toBe(false)
    await preparePlace(place, false)
    expect(readFileSync(ignore, 'utf8')).toBe(TRANSCRIPTS_GITIGNORE)
    expect(readFileSync(join(stub.dir, 'atlas', '.gitignore'), 'utf8')).toBe('node_modules\n')

    // One the user wrote is theirs.
    writeFileSync(ignore, '*.tmp\n')
    await preparePlace(place, true)
    expect(readFileSync(ignore, 'utf8')).toBe('*.tmp\n')
  })

  it("writes no .gitignore in the Notetaker's own vault", async () => {
    const place = botPlace('bot-1')
    await preparePlace(place, false)
    expect(existsSync(join(place.transcripts, '.gitignore'))).toBe(false)
  })

  it('brings a transcript over from the folder of an earlier project', async () => {
    const sync = meeting('microsoft:1', 'Sync')
    const before = await startTranscript(botPlace('bot-1'), sync)
    await appendCaption(before, 1000, 'Ann', 'Said before the change.')
    const other = await startTranscript(botPlace('bot-1'), meeting('microsoft:2', 'Other'))
    const place = projectPlace(atlas())
    const transcript = await startTranscript(place, sync)
    await moveTranscript(sync, transcript, [botPlace('bot-1').transcripts])
    expect(readFileSync(transcript, 'utf8')).toContain('**Ann**: Said before the change.')
    expect(existsSync(before)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })
})
