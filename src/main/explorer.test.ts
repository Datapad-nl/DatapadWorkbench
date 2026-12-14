import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editorLanguage, imageMime } from '../shared/explorer'
import { editFile, listFolder, readProjectImage } from './explorer'

let root: string
const scope = { projectId: 'project' }
vi.mock('./store', () => ({
  listProjects: async () => [{ id: scope.projectId, path: root }],
  getChat: async () => ({ ...scope, worktreePath: join(root, 'tree') })
}))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'explorer-'))
  await mkdir(join(root, 'tree'))
  await writeFile(join(root, 'tree', 'example'), 'before')
})
afterEach(async () => { await rm(root, { recursive: true }) })

it('lists and edits the worktree and rejects stale writes', async () => {
  const chat = { ...scope, chatId: 'chat' }
  expect(await listFolder(chat, '')).toEqual([{ name: 'example', directory: false }])
  const original = await editFile(chat, 'example')
  await editFile(chat, 'example', { original, content: 'after' })
  await expect(editFile(chat, 'example', { original, content: 'stale' })).rejects.toThrow('changed')
  expect(await readFile(join(root, 'tree', 'example'), 'utf8')).toBe('after')
})

it('rejects traversal, links and binary content', async () => {
  await expect(listFolder(scope, '..')).rejects.toThrow('Invalid')
  await symlink(root, join(root, 'link'), 'junction')
  await expect(editFile(scope, 'link/tree/example')).rejects.toThrow('Links')
  await writeFile(join(root, 'binary'), Buffer.from([0]))
  await expect(editFile(scope, 'binary')).rejects.toThrow('UTF-8')
})

it('loads image bytes only from the selected folder and supported formats', async () => {
  const bytes = Buffer.from([137, 80, 78, 71, 0])
  await writeFile(join(root, 'tree', 'sample.PNG'), bytes)
  expect(await readProjectImage({ ...scope, chatId: 'chat' }, 'sample.PNG'))
    .toBe('data:image/png;base64,' + bytes.toString('base64'))
  await expect(readProjectImage(scope, '../sample.png')).rejects.toThrow('Invalid')
  await expect(readProjectImage(scope, 'tree/example')).rejects.toThrow('Unsupported')
})

it('chooses a viewer by the last extension', () => {
  expect(imageMime('photo.JPEG')).toBe('image/jpeg')
  expect(imageMime('image.png.txt')).toBeUndefined()
  expect(editorLanguage('README.MD')).toBe('Markdown')
  expect(editorLanguage('view.tsx')).toBe('TypeScript')
  expect(editorLanguage('module.mjs')).toBe('JavaScript')
  expect(editorLanguage('text.txt')).toBeUndefined()
})
