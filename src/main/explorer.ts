import { randomUUID } from 'crypto'
import { chmod, lstat, readFile, readdir, realpath, rename, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { imageMime, type FileEdit, type FileEntry, type FileScope } from '../shared/explorer'
import { getChat, listProjects } from './store'
import { withLock } from './storeIo'

async function resolveEntry(scope: FileScope, path: string) {
  const project = (await listProjects()).find(p => p.id === scope.projectId)
  if (!project?.path) throw new Error('Select a project folder.')
  const chat = scope.chatId ? await getChat(scope.chatId) : null
  if (chat && chat.projectId !== project.id) throw new Error('Project changed.')
  let target = await realpath(chat?.worktreePath || project.path)
  for (const part of path ? path.split('/') : []) {
    if (!part || part === '.' || part === '..' || part === '.git' || /[\\:]/.test(part)) {
      throw new Error('Invalid project path.')
    }
    target = join(target, part)
    if ((await lstat(target)).isSymbolicLink()) throw new Error('Links are unsupported.')
  }
  return target
}

export async function listFolder(scope: FileScope, path: string): Promise<FileEntry[]> {
  const entries = await readdir(await resolveEntry(scope, path), { withFileTypes: true })
  return entries.filter(e => e.name !== '.git' && (e.isFile() || e.isDirectory()))
    .map(e => ({ name: e.name, directory: e.isDirectory() }))
    .sort((a,b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
}

export async function readProjectImage(scope: FileScope, path: string): Promise<string> {
  const mime = imageMime(path)
  if (!mime) throw new Error('Unsupported image type.')
  const target = await resolveEntry(scope, path)
  const stat = await lstat(target)
  if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('Open an image up to 20 MB.')
  return 'data:' + mime + ';base64,' + (await readFile(target)).toString('base64')
}

const limit = 2 * 1024 * 1024

export async function editFile(scope: FileScope, path: string, edit?: FileEdit): Promise<string> {
  const target = await resolveEntry(scope, path)
  return withLock(target, async () => {
    const stat = await lstat(target)
    if (!stat.isFile() || stat.size > limit) throw new Error('Open a text file up to 2 MB.')
    const bytes = await readFile(target)
    const original = bytes.toString('utf8')
    if (bytes.includes(0) || !bytes.equals(Buffer.from(original))) throw new Error('Only UTF-8 text is supported.')
    if (!edit) return original
    if (original !== edit.original) throw new Error('File changed on disk. Copy your edits before reopening.')
    if (Buffer.byteLength(edit.content) > limit) throw new Error('File exceeds 2 MB.')
    const temp = join(dirname(target), '.workbench-' + randomUUID())
    await writeFile(temp, edit.content, { flag: 'wx', mode: 0o600 })
    try {
      await chmod(temp, stat.mode & 0o777)
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }
    return edit.content
  })
}
