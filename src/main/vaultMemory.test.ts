import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Chat, Project } from '../shared/types'
import { rememberTurn, vaultContext } from './vaultMemory'

const stub = vi.hoisted(() => ({ ask: vi.fn(), error: vi.fn() }))
vi.mock('./acp', () => ({ promptIsolated: stub.ask }))
vi.mock('./activity', () => ({ reportVaultError: stub.error }))
vi.mock('./store', () => ({ workbenchModelFor: async () => 'wb-test-model' }))
vi.mock('./secrets', () => ({
  secretScopes: () => ['p'],
  secretEnv: async () => ({ EXAMPLE: 'private-test-value' })
}))

let root: string
let vault: string
let project: Project
const chat = { projectId: 'p', id: 'c', agent: 'codex' } as Chat
const fact = 'Project files use the Aurora parser.'

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-memory-'))
  vault = join(root, 'knowledge')
  project = { id: 'p', name: 'Demo', path: root } as Project
  stub.ask.mockReset().mockResolvedValue(JSON.stringify({ fact }))
  stub.error.mockReset()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('refreshes excerpts on each request and excludes meetings and credentials', async () => {
  const concepts = join(vault, 'generated', 'concepts')
  await mkdir(concepts, { recursive: true })
  await mkdir(join(vault, 'Meetings'))
  await writeFile(join(vault, 'Meetings', 'Aurora.md'), 'Aurora meeting transcript')
  const note = join(concepts, 'Aurora.md')
  await writeFile(note, 'Aurora version one\nAurora private-test-value\nAurora password: invalid')
  const first = await vaultContext(project, chat, 'what uses Aurora?')
  expect(first).toContain('version one')
  expect(first).not.toMatch(/transcript|private-test-value|password/)
  await writeFile(note, 'Aurora version two')
  expect(await vaultContext(project, chat, 'Aurora')).toContain('version two')
})

it('deduplicates parallel captures and retrieves the fact without saving chat text', async () => {
  await Promise.all([1, 2].map(() => rememberTurn(project, chat, 'raw question', 'raw answer')))
  const text = await readFile(join(vault, 'notes', 'Project learnings.md'), 'utf8')
  expect(text.split(fact)).toHaveLength(2)
  expect(text).not.toContain('raw')
  expect(await vaultContext(project, chat, 'Aurora')).toContain(fact)
  expect(stub.ask.mock.calls[0][5]).toMatchObject({ agent: 'codex', tools: false })
})

it('skips sensitive exchanges, bots, empty findings and unsafe outputs', async () => {
  await rememberTurn(project, chat, 'private-test-value', 'answer')
  await rememberTurn(project, { ...chat, botId: 'b' }, 'request', 'answer')
  expect(stub.ask).not.toHaveBeenCalled()
  for (const value of [null, 'private-test-value', 'password: example', '![embed](file)', 'one\ntwo']) {
    stub.ask.mockResolvedValueOnce(JSON.stringify({ fact: value }))
    await rememberTurn(project, chat, 'request', 'answer')
  }
  expect(await readdir(root)).toEqual([])
})

it('reports failures and preserves user notes and symlink targets', async () => {
  const notes = join(vault, 'notes')
  await mkdir(notes, { recursive: true })
  const file = join(notes, 'Project learnings.md')
  await writeFile(file, 'User content')
  await rememberTurn(project, chat, 'request', 'reply')
  expect(await readFile(file, 'utf8')).toBe('User content')
  await rm(file)
  await symlink(join(root, 'outside'), file)
  await rememberTurn(project, chat, 'request', 'reply')
  stub.ask.mockRejectedValueOnce(new Error('offline'))
  await rememberTurn(project, chat, 'request', 'reply')
  expect(stub.error).toHaveBeenCalledTimes(3)
  expect(await readdir(root)).toEqual(['knowledge'])
})
