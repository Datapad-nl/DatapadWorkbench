import { app, safeStorage } from 'electron'
import { join } from 'path'
import { DEFAULT_CALL_WORDS, type NotetakerMeeting } from '../shared/notetaker'
import { readJsonFile, withLock, writeFileAtomic } from './storeIo'

/** The notetaker's settings, accounts and meetings. Secrets are sealed with the system keychain. */
export type NotetakerFile = {
  enabled: boolean
  /** Empty for the default name. */
  displayName: string
  /** Whether the bot acts on what the user tells it during a meeting. */
  actOnInstructions: boolean
  /** The words the user says to address the bot in a meeting. */
  callWords: string[]
  /** Whether project transcripts go to git: without it, Meetings/Transcripts/ gets a .gitignore that ignores them. */
  transcriptsInGit: boolean
  /** The project a recurring meeting's notes go to, by its join link, which every occurrence shares. */
  seriesProjects: Record<string, string>
  /** When the picture (notetakerPicture.ts) was set; absent without one. */
  pictureAt?: number
  microsoft?: { clientId: string; tenantId: string; refreshToken?: string | null; email?: string; name?: string }
  google?: { clientId: string; clientSecret: string; refreshToken?: string | null; email?: string }
  meetings: Record<string, NotetakerMeeting>
}

/** Meetings that ended longer ago than this are dropped on save. */
const KEEP_MS = 7 * 24 * 60 * 60_000

let loaded: Promise<NotetakerFile> | null = null

function notetakerPath(): string {
  return join(app.getPath('userData'), 'workbench', 'notetaker.json')
}

/** The notetaker's working files: meeting audio waiting to be transcribed, and screenshots of failed joins. */
export function notetakerDir(...parts: string[]): string {
  return join(app.getPath('userData'), 'workbench', 'notetaker', ...parts)
}

/** A meeting id as it can stand in a file name. */
export function safeMeetingId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

export function readNotetaker(): Promise<NotetakerFile> {
  loaded ??= readJsonFile<Partial<NotetakerFile>>(notetakerPath(), {}).then(
    (saved) => ({
      ...saved,
      enabled: saved.enabled ?? false,
      displayName: saved.displayName ?? '',
      actOnInstructions: saved.actOnInstructions ?? true,
      callWords: saved.callWords ?? [...DEFAULT_CALL_WORDS],
      transcriptsInGit: saved.transcriptsInGit ?? false,
      seriesProjects: saved.seriesProjects ?? {},
      meetings: saved.meetings ?? {}
    }),
    (error: unknown) => {
      loaded = null
      throw error
    }
  )
  return loaded
}

export async function updateNotetaker(change: (file: NotetakerFile) => void, now = Date.now()): Promise<NotetakerFile> {
  const file = await readNotetaker()
  await withLock(notetakerPath(), async () => {
    change(file)
    for (const [id, meeting] of Object.entries(file.meetings)) {
      if (Date.parse(meeting.end) < now - KEEP_MS) delete file.meetings[id]
    }
    await writeFileAtomic(notetakerPath(), JSON.stringify(file, null, 2))
  })
  return file
}

export function seal(value: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('The system keychain is not available to encrypt the secret.')
  return safeStorage.encryptString(value).toString('base64')
}

export function unseal(sealed: string | null | undefined): string | null {
  if (!sealed) return null
  try {
    return safeStorage.decryptString(Buffer.from(sealed, 'base64'))
  } catch {
    // Sealed under another keychain entry, e.g. after the app was reinstalled.
    return null
  }
}
