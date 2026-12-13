import { app, BrowserWindow, dialog, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { join, basename } from 'node:path'
import { readFile, writeFile, mkdir, readdir, lstat, cp, rename } from 'node:fs/promises'
import type { Design, DesignRequest, DesignResult } from '../shared/design'
import designSkill from '../../resources/skills/workbench-design/SKILL.md?raw'
import { starter } from '../shared/design'
import { compileDesign } from './designModel'

const root = () => join(app.getPath('userData'), 'workbench', 'design-systems')
const valid = (id: string) => /^[a-f0-9-]{36}$/.test(id)
function folder(id: string) {
  if (!valid(id)) throw Error('Invalid design ID')
  return join(root(), id)
}
async function read(path: string, fallback?: string) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 600000) throw Error('Expected a small text file')
    return await readFile(path, 'utf8')
  } catch (e) {
    if (fallback !== undefined && (e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw e
  }
}
async function atomic(path: string, text: string) {
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, text, { flag: 'wx' })
  await rename(tmp, path)
}
async function load(dir: string): Promise<Design> {
  if (!(await lstat(dir)).isDirectory()) throw Error('Missing design folder')
  return { source: await read(join(dir, 'DESIGN.md')), decisions: await read(join(dir, 'decisions.md'), '') }
}
const index = () => join(root(), 'assignments.json')
async function assignments(): Promise<Record<string, string>> {
  return JSON.parse(await read(index(), '{}'))
}

type Owner = { id: string; projectId?: string; botId?: string }

async function selectedDesign({ id, projectId, botId }: Owner) {
  const map = await assignments()
  const key = map['chat:' + id] || (botId && map['bot:' + botId]) || (projectId && map['project:' + projectId])
  if (!key) return
  const dir = folder(key)
  return { dir, design: await load(dir) }
}

export async function designContext(projectId: string | undefined, id: string, botId?: string) {
  try {
    const current = await selectedDesign({ id, projectId, botId })
    if (!current) return designSkill + '\nNo design system selected.'
    const { dir, design } = current
    return [
      designSkill,
      'Current design reference for visual work and documents only. Supersedes older design selections.',
      dir,
      design.source,
      design.decisions,
      'End design reference.'
    ].join('\n')
  } catch {
    return designSkill + '\nThe assigned design is unavailable. Report this for design work.'
  }
}

async function renderPdf(html: string) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, javascript: false, nodeIntegration: false }
  })
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    return await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true })
  } finally {
    win.destroy()
  }
}

export async function validateDesign(owner: Owner, source: unknown) {
  if (source !== undefined && typeof source !== 'string') throw Error('Expected DESIGN.md text')
  const design = typeof source === 'string' ? { source, decisions: '' } : (await selectedDesign(owner))?.design
  if (!design) throw Error('Select a system or supply DESIGN.md text.')
  const { preview } = await compileDesign(design)
  return { name: preview.name, warnings: preview.issues }
}

export async function designPdf(owner: Owner, title: unknown, body: unknown, signal: AbortSignal) {
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 200 ||
    /[\r\n]/.test(title) ||
    typeof body !== 'string' ||
    !body.trim()
  )
    throw Error('Provide a single-line title up to 200 characters and a plain-text body.')
  const current = await selectedDesign(owner)
  const { preview } = await compileDesign(current?.design ?? { source: starter, decisions: '' }, title + '\n' + body)
  signal.throwIfAborted()
  const bytes = await renderPdf(preview.html)
  signal.throwIfAborted()
  return { bytes, system: preview.name, warnings: preview.issues }
}

async function copyBundle(from: string, to: string) {
  await cp(from, to, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (path) => {
      if (path !== from && basename(path).startsWith('.')) return false
      const info = await lstat(path)
      return info.isDirectory() || info.isFile()
    }
  })
}

export async function designRequest(r: DesignRequest): Promise<DesignResult> {
  await mkdir(root(), { recursive: true })
  if (r.action === 'list') {
    const items: NonNullable<DesignResult['items']> = []
    for (const entry of await readdir(root(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !valid(entry.name)) continue
      try {
        const design = await load(folder(entry.name))
        items.push({ id: entry.name, name: (await compileDesign(design)).preview.name })
      } catch {
        items.push({ id: entry.name, name: 'Needs repair • ' + entry.name.slice(0, 6) })
      }
    }
    return { items, assignments: await assignments() }
  }
  if (r.action === 'assign' && r.scope?.match(/^(project|chat|bot):.+/)) {
    if (r.id) await load(folder(r.id))
    const map = await assignments()
    if (r.id) map[r.scope] = r.id
    else delete map[r.scope]
    await atomic(index(), JSON.stringify(map))
    return {}
  }
  const id = r.id || randomUUID()
  const dir = folder(id)
  if (r.action === 'read') return { id, design: await load(dir) }
  if (r.action === 'folder') {
    await load(dir)
    await shell.openPath(dir)
    return {}
  }
  if (r.action === 'export') {
    await load(dir)
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (!result.canceled) await copyBundle(dir, join(result.filePaths[0], 'design-' + id))
    return {}
  }
  let design = r.design
  let bundle = ''
  if (r.action === 'import') {
    const choice = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'DESIGN.md', extensions: ['md'] }]
    })
    if (choice.canceled) return {}
    design = { source: await read(choice.filePaths[0]), decisions: '' }
  }
  if (r.action === 'bundle') {
    const choice = await dialog.showOpenDialog({
      title: 'Choose a design system folder',
      properties: ['openDirectory']
    })
    if (choice.canceled) return {}
    bundle = choice.filePaths[0]
    design = await load(bundle)
  }
  if (!design) throw Error('Missing design')
  const { preview, tokens } = await compileDesign(design, r.document)
  if (r.action === 'preview') return { preview }
  if (r.action === 'pdf') {
    const save = await dialog.showSaveDialog({
      defaultPath: 'Report.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (save.canceled || !save.filePath) return {}
    await writeFile(save.filePath, await renderPdf(preview.html))
    return {}
  }
  if (!['save', 'import', 'bundle'].includes(r.action)) throw Error('Unknown design action')
  if (bundle) await copyBundle(bundle, dir)
  else if (!r.id) await mkdir(dir)
  else {
    const previous = await load(dir)
    if (previous.source !== design.source || previous.decisions !== design.decisions) {
      // Keep local recovery copies outside the exported folder.
      const history = join(root(), '.history', id, new Date().toISOString().replaceAll(':', '-'))
      await mkdir(history, { recursive: true })
      await atomic(join(history, 'DESIGN.md'), previous.source)
      await atomic(join(history, 'decisions.md'), previous.decisions)
    }
  }
  for (const sub of ['assets', 'fonts', 'examples', 'components', 'templates'])
    await mkdir(join(dir, sub), { recursive: true })
  // A standalone example for other tools, never the user's report text.
  const example = await compileDesign(design, '{{title}}\n{{body}}')
  await atomic(join(dir, 'report.template.html'), example.preview.html)
  await atomic(join(dir, 'tokens.json'), JSON.stringify(tokens, null, 2))
  await atomic(join(dir, 'decisions.md'), design.decisions)
  await atomic(join(dir, 'DESIGN.md'), design.source)
  return { id, design, preview }
}
