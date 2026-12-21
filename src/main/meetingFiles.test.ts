import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_PICTURE_BYTES, PICTURE_KINDS, SHARE_KINDS, readMeetingFile } from './meetingFiles'

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(16)])
const PDF = Buffer.from('%PDF-1.7\n%%EOF')

let dir = ''
let bot = ''
let project = ''
let outside = ''

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'meeting-files-')))
  bot = join(dir, 'bot')
  project = join(dir, 'project')
  outside = join(dir, 'outside')
  for (const folder of [bot, project, outside]) await mkdir(folder)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const share = (path: unknown, folders = [bot, project]) => readMeetingFile(path, folders, SHARE_KINDS, 1024)

describe('readMeetingFile', () => {
  it('reads a file of a listed type inside one of the folders', async () => {
    await mkdir(join(project, 'docs'))
    await writeFile(join(project, 'docs', 'plan.PDF'), PDF)
    await writeFile(join(bot, 'notes.md'), '# Notes')
    await writeFile(join(bot, 'page.html'), '<p>Hi</p>')
    await writeFile(join(bot, 'logo.png'), PNG)
    expect(await share(join(project, 'docs', 'plan.PDF'))).toEqual({ kind: 'pdf', mime: 'application/pdf', name: 'plan.PDF', bytes: PDF })
    expect((await share(join(bot, 'notes.md'))).kind).toBe('markdown')
    expect((await share(join(bot, 'page.html'))).kind).toBe('html')
    expect((await share(join(bot, 'logo.png'))).kind).toBe('image')
  })

  it('refuses a file outside the folders, also by a path that only looks inside', async () => {
    await writeFile(join(outside, 'secret.md'), 'secret')
    await mkdir(`${project}-other`)
    await writeFile(join(`${project}-other`, 'a.md'), 'x')
    await expect(share(join(outside, 'secret.md'))).rejects.toThrow('outside the folders you may show files from')
    await expect(share(join(project, '..', 'outside', 'secret.md'))).rejects.toThrow('outside the folders')
    await expect(share(join(`${project}-other`, 'a.md'))).rejects.toThrow('outside the folders')
    // A meeting without a project has only the bot's folder.
    await writeFile(join(project, 'a.md'), 'x')
    await expect(share(join(project, 'a.md'), [bot])).rejects.toThrow('outside the folders')
    await expect(share(join(project, 'a.md'), [])).rejects.toThrow('outside the folders')
  })

  it('refuses a symlink in a folder that leads out of it, as a file and as a folder', async () => {
    await writeFile(join(outside, 'secret.md'), 'secret')
    await symlink(join(outside, 'secret.md'), join(project, 'innocent.md'))
    await symlink(outside, join(bot, 'linked'))
    await expect(share(join(project, 'innocent.md'))).rejects.toThrow('outside the folders')
    await expect(share(join(bot, 'linked', 'secret.md'))).rejects.toThrow('outside the folders')
  })

  it('follows a symlink that stays inside, and judges the type by the real file', async () => {
    await writeFile(join(project, 'real.md'), '# Real')
    await symlink(join(project, 'real.md'), join(bot, 'alias.md'))
    expect((await share(join(bot, 'alias.md'))).name).toBe('real.md')
    await writeFile(join(project, 'keys.pem'), 'key')
    await symlink(join(project, 'keys.pem'), join(project, 'keys.md'))
    await expect(share(join(project, 'keys.md'))).rejects.toThrow('cannot be shown here')
  })

  it('refuses other types, files too large, and files that are not what their name says', async () => {
    await writeFile(join(bot, 'data.csv'), 'a,b')
    await writeFile(join(bot, 'noext'), 'x')
    await writeFile(join(bot, 'big.md'), 'x'.repeat(1025))
    await writeFile(join(bot, 'fake.png'), 'not a picture')
    await writeFile(join(bot, 'fake.pdf'), '<html>')
    await writeFile(join(bot, 'deck.pdf'), PDF)
    await expect(share(join(bot, 'data.csv'))).rejects.toThrow('data.csv cannot be shown here: only a PDF, an image')
    await expect(share(join(bot, 'noext'))).rejects.toThrow('cannot be shown here')
    await expect(share(join(bot, 'big.md'))).rejects.toThrow('at most')
    await expect(share(join(bot, 'fake.png'))).rejects.toThrow('not a file of the type its name says')
    await expect(share(join(bot, 'fake.pdf'))).rejects.toThrow('not a file of the type its name says')
    // The picture is an image only.
    await expect(readMeetingFile(join(bot, 'deck.pdf'), [bot], PICTURE_KINDS, MAX_PICTURE_BYTES)).rejects.toThrow(
      'deck.pdf cannot be shown here: only an image (PNG, JPEG or WebP).'
    )
  })

  it('refuses a path that is not full, no file, or a folder', async () => {
    await expect(share('notes.md')).rejects.toThrow('full path')
    await expect(share('')).rejects.toThrow('full path')
    await expect(share(undefined)).rejects.toThrow('full path')
    await expect(share(join(bot, 'gone.md'))).rejects.toThrow('There is no file at')
    await expect(share(bot)).rejects.toThrow('There is no file at')
  })
})
