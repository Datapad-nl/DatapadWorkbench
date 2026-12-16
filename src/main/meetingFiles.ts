import { readFile, realpath, stat } from 'fs/promises'
import { basename, extname, isAbsolute, sep } from 'path'

/**
 * The files the Notetaker may show in a meeting, as its camera picture or on its shared screen. The bot names a
 * path; the main process reads the file here, and only when it really is inside one of the folders the meeting
 * gives: the bot's own folder, and the folder of the meeting's project. No Electron here.
 */

export type MeetingFileKind = 'image' | 'pdf' | 'markdown' | 'html'

/** A file read for a meeting: its bytes, never its path. */
export type MeetingFile = { kind: MeetingFileKind; mime: string; name: string; bytes: Buffer }

const TYPES: Record<string, { kind: MeetingFileKind; mime: string }> = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.md': { kind: 'markdown', mime: 'text/markdown' },
  '.markdown': { kind: 'markdown', mime: 'text/markdown' },
  '.html': { kind: 'html', mime: 'text/html' },
  '.htm': { kind: 'html', mime: 'text/html' }
}

const KIND_WORDS: Record<MeetingFileKind, string> = {
  image: 'an image (PNG, JPEG or WebP)',
  pdf: 'a PDF',
  markdown: 'Markdown',
  html: 'HTML'
}

export const PICTURE_KINDS: MeetingFileKind[] = ['image']
export const SHARE_KINDS: MeetingFileKind[] = ['pdf', 'image', 'markdown', 'html']
/** The picture goes to the meeting page whole, so it is kept small. */
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024
export const MAX_SHARE_BYTES = 20 * 1024 * 1024

/** Whether the bytes start as a file of that type does; text files start with anything. */
function looksLike(mime: string, bytes: Buffer): boolean {
  const starts = (text: string, at = 0): boolean => bytes.subarray(at, at + text.length).toString('latin1') === text
  if (mime === 'image/png') return starts('\x89PNG')
  if (mime === 'image/jpeg') return starts('\xff\xd8\xff')
  if (mime === 'image/webp') return starts('RIFF') && starts('WEBP', 8)
  if (mime === 'application/pdf') return bytes.subarray(0, 1024).includes('%PDF-')
  return true
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/**
 * Reads the file at `path` for a meeting. It must be a full path that, with every symlink followed, is a file
 * inside one of `folders`, of one of `kinds` by its real name and its first bytes, and no larger than `maxBytes`.
 * Throws one sentence the bot can act on otherwise.
 */
export async function readMeetingFile(
  path: unknown,
  folders: string[],
  kinds: MeetingFileKind[],
  maxBytes: number
): Promise<MeetingFile> {
  const asked = typeof path === 'string' ? path.trim() : ''
  if (!asked || !isAbsolute(asked)) throw new Error('Pass the full path of the file.')
  const real = await realpath(asked).catch(() => null)
  const info = real ? await stat(real).catch(() => null) : null
  if (!real || !info?.isFile()) throw new Error(`There is no file at ${asked}.`)
  const roots = (await Promise.all(folders.map((folder) => realpath(folder).catch(() => null)))).filter(
    (root): root is string => root !== null
  )
  if (!roots.some((root) => real.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new Error(
      `${asked} is outside the folders you may show files from in this meeting: ${folders.join(' and ')}. Copy it there first, if the user wants it shown.`
    )
  }
  const type = TYPES[extname(real).toLowerCase()]
  if (!type || !kinds.includes(type.kind)) {
    throw new Error(`${basename(asked)} cannot be shown here: only ${kinds.map((kind) => KIND_WORDS[kind]).join(', ')}.`)
  }
  if (info.size > maxBytes) {
    throw new Error(`${basename(asked)} is ${megabytes(info.size)}; at most ${megabytes(maxBytes)} can be shown.`)
  }
  const bytes = await readFile(real)
  // The size again: the file may have grown since it was looked at.
  if (bytes.length > maxBytes || !looksLike(type.mime, bytes)) {
    throw new Error(`${basename(asked)} is not a file of the type its name says, so it cannot be shown.`)
  }
  return { ...type, name: basename(real), bytes }
}
