import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { starter } from '../shared/design'
import { designContext, designRequest, designPdf, validateDesign } from './design'
import { compileDesign } from './designModel'

const state = vi.hoisted(() => ({ dir: '', choice: '' }))
vi.mock('electron', () => ({
  BrowserWindow: class {
    async loadURL(url: string) {
      expect(decodeURIComponent(url)).toContain('Weekly summary')
    }
    webContents = { printToPDF: async () => Buffer.from('%PDF-test') }
    destroy() {}
  },
  app: { getPath: () => state.dir },
  dialog: { showOpenDialog: async () => ({ filePaths: [state.choice] }) }
}))
const design = { source: starter, decisions: 'Keep titles serif.' }
beforeEach(async () => {
  state.dir = await mkdtemp(join(tmpdir(), 'wb-design-'))
})
afterEach(async () => {
  await rm(state.dir, { recursive: true, force: true })
})

it('sends only the selection status when no design is active', async () => {
  expect(await designContext('p', 'one')).toBe('No design system selected.')
})

it('resolves component references, emits standard tokens and escapes report content', async () => {
  const { preview, tokens } = await compileDesign(design, 'Title\n<script>alert(1)</script>')
  expect(preview.components).toContainEqual({ key: 'button-primary', background: '#145958', color: '#ffffff' })
  expect(JSON.stringify(tokens)).toContain('2025.10')
  expect(preview.html).toContain('&lt;script&gt;')
  await expect(
    compileDesign({ ...design, source: starter.replace('{colors.primary}', '{colors.missing}') })
  ).rejects.toThrow()
})

it('applies project context across chats and restores it when an override is cleared', async () => {
  const { id } = await designRequest({ action: 'save', design })
  await designRequest({ action: 'assign', scope: 'project:p', id })
  expect(await designContext('p', 'one')).toContain(design.decisions)
  expect(await designContext('p', 'two')).toContain(starter)
  expect(await designContext('other', 'three')).not.toContain(design.decisions)
  const alt = await designRequest({ action: 'save', design: { ...design, decisions: 'Alternate' } })
  await designRequest({ action: 'assign', scope: 'chat:one', id: alt.id })
  expect(await designContext('p', 'one')).toContain('Alternate')
  await designRequest({ action: 'assign', scope: 'chat:one' })
  expect(await designContext('p', 'one')).toContain(design.decisions)
})

it('transfers files and decisions while keeping local revisions private', async () => {
  const { id } = await designRequest({ action: 'save', design })
  const root = join(state.dir, 'workbench', 'design-systems')
  await writeFile(join(root, id!, 'assets', 'logo.svg'), '<svg/>')
  await designRequest({ action: 'save', id, design: { ...design, decisions: 'Updated' } })
  expect(await readdir(join(root, '.history', id!))).toHaveLength(1)
  state.choice = state.dir
  await designRequest({ action: 'export', id })
  state.choice = join(state.dir, 'design-' + id)
  const copy = await designRequest({ action: 'bundle' })
  expect(copy.design?.decisions).toBe('Updated')
  expect(await readFile(join(root, copy.id!, 'assets', 'logo.svg'), 'utf8')).toBe('<svg/>')
  await expect(designRequest({ action: 'read', id: '../' })).rejects.toThrow()
})

it('uses a bot default for fresh scheduled chats, with chat > bot > project precedence', async () => {
  const bot = await designRequest({ action: 'save', design })
  const project = await designRequest({
    action: 'save',
    design: { source: starter.replace('Harbour', 'Studio'), decisions: 'Project only' }
  })
  await designRequest({ action: 'assign', scope: 'project:p', id: project.id })
  await designRequest({ action: 'assign', scope: 'bot:b', id: bot.id })
  await designRequest({ action: 'assign', scope: 'chat:custom', id: project.id })
  expect(await designContext('p', 'new', 'b')).toContain(design.decisions)
  expect(await designContext('p', 'custom', 'b')).toContain('Project only')
  expect(await designContext('', 'fresh', 'other')).not.toContain(design.decisions)
  const owner = { id: 'scheduled', projectId: '', botId: 'b' }
  expect((await validateDesign(owner, undefined)).name).toBe('Harbour')
  const { signal } = new AbortController()
  const report = await designPdf(owner, 'Weekly summary', 'Revenue', signal)
  expect(report.bytes.toString()).toBe('%PDF-test')
  expect(report.system).toBe('Harbour')
  await designRequest({ action: 'assign', scope: 'bot:b' })
  expect(await designContext('p', 'new', 'b')).toContain('Project only')
  await expect(validateDesign(owner, undefined)).rejects.toThrow()
})
