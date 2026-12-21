import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Meeting } from '../shared/notetaker'
import type { MeetingDeps } from './notetakerRun'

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
const MEETING: Meeting = {
  id: 'm1',
  provider: 'microsoft',
  platform: 'teams',
  joinUrl: 'https://teams.microsoft.com/l/meetup-join/x',
  title: 'Budget review',
  start: new Date(NOW).toISOString(),
  end: new Date(NOW + 30 * 60_000).toISOString(),
  attendees: []
}

let notetaker: typeof import('./notetaker')
let store: typeof import('./notetakerStore')
let instructions: typeof import('./meetingInstructions')
let botDir = ''
let project = ''
let other = ''
let shown: string[] = []

/** The Notetaker in the meeting, acting on instructions, with a stage that logs what it is given to show. */
async function inMeeting(projectId?: string): Promise<() => Promise<void>> {
  await store.updateNotetaker((file) => {
    file.enabled = true
    file.microsoft = { clientId: 'c', tenantId: 't', refreshToken: Buffer.from('token').toString('base64'), name: 'Peter Sinke' }
    file.meetings[MEETING.id] = { skip: false, state: 'recording', ...MEETING, ...(projectId ? { projectId } : {}) }
  }, NOW)
  const live = await notetaker.meetingInstructions(MEETING, '/t.md', async () => {}, {
    setPicture: async (file) => void shown.push(`picture ${file?.name ?? 'settings'}`),
    share: async (file, page) => void shown.push(`share ${file.name} ${file.kind}${page ? ` at ${page}` : ''}`),
    stopShare: async () => void shown.push('stop')
  })
  return () => live!.stop()
}

beforeEach(async () => {
  stub.dir = await realpath(await mkdtemp(join(tmpdir(), 'notetaker-screen-')))
  shown = []
  vi.resetModules()
  notetaker = await import('./notetaker')
  store = await import('./notetakerStore')
  instructions = await import('./meetingInstructions')
  botDir = (await import('./bots')).botFolder(BOT)
  project = join(stub.dir, 'projects', 'budget')
  other = join(stub.dir, 'projects', 'other')
  for (const folder of [botDir, project, other]) await mkdir(folder, { recursive: true })
  await writeFile(join(botDir, 'logo.png'), Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(8)]))
  await writeFile(join(project, 'plan.md'), '# Plan')
  await writeFile(join(other, 'secret.md'), '# Secret')
  const meetings = {
    bot: async () => ({ id: BOT }),
    act: async () => {},
    projects: async () => [
      { id: 'p1', name: 'Budget', path: project },
      { id: 'p2', name: 'Other', path: other }
    ]
  } as unknown as MeetingDeps
  notetaker.registerNotetaker({ onStatus: () => {}, meetings, now: () => NOW })
})

afterEach(async () => {
  notetaker.stopNotetaker()
  await rm(stub.dir, { recursive: true, force: true })
})

describe('the files the Notetaker may show in a meeting', () => {
  it("are those in its own folder and in the folder of the meeting's project", async () => {
    const stop = await inMeeting('p1')
    const screen = instructions.meetingScreen()!
    await screen.setPicture(join(botDir, 'logo.png'))
    await screen.setPicture(null)
    await screen.share(join(project, 'plan.md'), 2)
    await screen.stopShare()
    expect(shown).toEqual(['picture logo.png', 'picture settings', 'share plan.md markdown at 2', 'stop'])
    await stop()
    expect(instructions.meetingScreen()).toBeNull()
  })

  it("are not those of another project, of the user's computer, or behind a symlink out of the folder", async () => {
    const stop = await inMeeting('p1')
    const screen = instructions.meetingScreen()!
    await writeFile(join(stub.dir, 'passwords.md'), 'x')
    await symlink(join(other, 'secret.md'), join(project, 'innocent.md'))
    await symlink(other, join(botDir, 'linked'))
    for (const path of [
      join(other, 'secret.md'),
      join(stub.dir, 'passwords.md'),
      join(project, 'innocent.md'),
      join(botDir, 'linked', 'secret.md'),
      join(project, '..', 'other', 'secret.md')
    ]) {
      await expect(screen.share(path)).rejects.toThrow('outside the folders you may show files from in this meeting')
      await expect(screen.setPicture(path)).rejects.toThrow('outside the folders')
    }
    await expect(screen.setPicture(join(project, 'plan.md'))).rejects.toThrow('only an image')
    expect(shown).toEqual([])
    await stop()
  })

  it("are only those in its own folder when the meeting has no project", async () => {
    const stop = await inMeeting()
    const screen = instructions.meetingScreen()!
    await expect(screen.share(join(project, 'plan.md'))).rejects.toThrow('outside the folders')
    await screen.share(join(botDir, 'logo.png'))
    expect(shown).toEqual(['share logo.png image'])
    await stop()
  })
})
