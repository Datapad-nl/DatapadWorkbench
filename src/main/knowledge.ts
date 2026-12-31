import { execFile } from 'child_process'
import { createHash, randomBytes } from 'crypto'
import { existsSync, watch, type FSWatcher } from 'fs'
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { basename, dirname, join, relative, resolve, sep } from 'path'
import { BrowserWindow, shell } from 'electron'
import type {
  KnowledgeEdge,
  KnowledgeNode,
  KnowledgeNodeKind,
  KnowledgeNote,
  KnowledgeReason,
  KnowledgeSnapshot,
  Project
} from '../shared/types'
import { askOnce } from './askOnce'
import { reportVaultError } from './activity'
import { listBots, notetakerVaultPath } from './bots'
import { buildOrientation, listIndexedFiles, syncIndex, type IndexedFile } from './codegraph'
import {
  batches,
  featurePrompt,
  featuresSignature,
  firstSentence,
  moduleSignature,
  outline,
  parseFeatures,
  parseSummaries,
  readStored,
  readStoredFeatures,
  storedText,
  summaryPrompt,
  type Feature,
  type ModuleBrief,
  type ModuleSummary,
  type StoredFeatures,
  type StoredSummary
} from './moduleSummaries'
import { listProjects } from './store'
import { writeFileAtomic } from './storeIo'

export const VAULT_FOLDER = 'knowledge'
/** The meeting notes and transcripts the Notetaker writes in a project's vault: neither generated nor read as notes. */
export const MEETINGS_FOLDER = 'Meetings'
/** The transcripts in the Notetaker's own vault, which grow with every caption of a meeting. */
const TRANSCRIPTS_FOLDER = 'Transcripts'

const IGNORE = new Set([
  '.git',
  '.codegraph',
  '.obsidian',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.turbo',
  'coverage',
  'knowledge',
  'design-studies'
])

const RESERVED = new Set(['home', 'overview', 'architecture', 'stack', 'rules'])
const MARK_START = '%% datapad-workbench:start %%'
const MARK_END = '%% datapad-workbench:end %%'
const LEGACY_MARKS = [
  ['%% grok-build-workbench:start %%', '%% grok-build-workbench:end %%'],
  ['%% grokcode:start %%', '%% grokcode:end %%']
]
const WATCH_MS = 400
const MAX_NOTES = 200
const MAX_AREAS = 16
const MAX_CHILDREN = 8
/** Folder notes below the top-level areas, so the area, fixed and user notes still fit in MAX_NOTES. */
const LAYOUT_BUDGET = 120
const SCRIPT_LANGUAGES = new Set(['typescript', 'tsx', 'javascript', 'jsx'])
const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']
const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"](\.{1,2}\/[^'"\n]+)['"]/g
/** Under `generated/`: what the model wrote about each module. A dot file, so Obsidian doesn't list it. */
const SUMMARIES_FILE = '.summaries.json'
// A whole module's outline is a long read, so these allow more than a short prompt would.
const SUMMARY_TIMEOUTS = { apiMs: 120_000, agentMs: 240_000 }

/** How many runs are writing each project's vault. While one is, its watchers skip the runs' own writes. */
const writing = new Map<string, number>()
/**
 * What runs are leaving on disk, by absolute path: a content hash, DIR for a folder, or null for a file
 * they removed. A watcher event during a run whose path doesn't match is an outside edit.
 */
const ownWrites = new Map<string, string | null>()
const DIR = 'dir'
let stopping = false
const jobs = new Map<string, Promise<KnowledgeSnapshot>>()
/** One more run per project, asked for while a run was going. It uses the latest project it was given. */
const queued = new Map<string, { project: Project; job: Promise<KnowledgeSnapshot> }>()
const projectWatchers = new Map<string, FSWatcher>()
const projectWatchPaths = new Map<string, string>()
const vaultWatchers = new Map<string, FSWatcher>()
const pending = new Map<string, ReturnType<typeof setTimeout>>()
/** The project, or the Notetaker bot, whose vault the knowledge pane shows. */
let activeProjectId: string | null = null
/** Summaries the model wrote since the last run, by project id. The next run stores them in the vault. */
const freshSummaries = new Map<string, Map<string, StoredSummary>>()
/** By project id, the signature each module was last sent to the model with, so each change is asked about once. */
const askedSignatures = new Map<string, Map<string, string>>()
/** The features the model wrote since the last run, by project id. The next run stores them in the vault. */
const freshFeatures = new Map<string, StoredFeatures>()
/** By project id, the signature the features were last asked for with, so each change is asked about once. */
const askedFeatures = new Map<string, string>()
/** Projects whose modules or features are being described. */
const describing = new Set<string>()

type Area = { name: string; children: string[] }
type Folder = { folders: string[]; files: string[] }
/**
 * The index's folders and files under the top-level areas, by project path. `noted` holds the modules: the folders
 * the model describes one by one.
 * `loose` holds the areas the index has nothing of, such as docs or images, with what is directly in each.
 */
type Layout = {
  folders: Map<string, Folder>
  files: Map<string, IndexedFile>
  noted: Set<string>
  loose: Map<string, string[]>
}
/** Imports between modules, by importing module then imported one. */
type ModuleLinks = { uses: Map<string, Map<string, number>>; hashes: Map<string, string> }

function posix(path: string): string {
  return path.split(/[\\/]/).join('/')
}

function vaultPath(projectPath: string): string {
  return join(projectPath, VAULT_FOLDER)
}

function emptySnapshot(
  projectId: string | null,
  path: string | null,
  reason: KnowledgeReason,
  error: string | null
): KnowledgeSnapshot {
  return {
    projectId,
    path,
    available: false,
    reason,
    error,
    nodes: [],
    edges: []
  }
}

function emit(snapshot: KnowledgeSnapshot): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('knowledge:snapshot', snapshot)
  }
}

function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|#[\]]+/g, '-').replace(/\s+/g, ' ').trim() || 'untitled'
}

function titleOf(relPath: string, body: string): string {
  const heading = body.match(/^#\s+(.+)$/m)
  if (heading) return heading[1].trim()
  const base = posix(relPath).split('/').pop() ?? relPath
  return base.replace(/\.md$/i, '')
}

function kindOf(relPath: string): KnowledgeNodeKind {
  const path = posix(relPath)
  if (path === 'Home.md') return 'home'
  if (path.startsWith('generated/')) return 'generated'
  return 'note'
}

function parseTags(body: string): string[] {
  const tags = new Set<string>()
  const yaml = body.match(/^---\n([\s\S]*?)\n---/)
  if (yaml) {
    const block = yaml[1].match(/tags:\n((?:\s+-\s+.+\n?)*)/)
    if (block) {
      for (const line of block[1].split('\n')) {
        const name = line.match(/^\s+-\s+(.+)$/)
        if (name) tags.add(name[1].trim())
      }
    }
  }
  for (const match of body.matchAll(/(?:^|\s)#([A-Za-z][\w/-]*)/g)) {
    tags.add(match[1])
  }
  return [...tags]
}

function wikiTargets(body: string): string[] {
  const targets: string[] = []
  for (const match of body.matchAll(/\[\[([^\]\n]+?)\]\]/g)) {
    const raw = match[1].split('|')[0]?.split('#')[0]?.trim() ?? ''
    if (raw) targets.push(raw.replace(/\.md$/i, ''))
  }
  for (const match of body.matchAll(/\[[^\]]+\]\(([^)\s]+\.md)\)/gi)) {
    const raw = match[1].split('#')[0]?.trim() ?? ''
    if (raw) targets.push(decodeURIComponent(raw.replace(/\.md$/i, '')))
  }
  return targets
}

function resolveLink(
  sourceRel: string,
  target: string,
  byPath: Map<string, string>,
  byTitle: Map<string, string[]>
): string | null {
  const normalized = posix(target).replace(/^\.\//, '')
  if (byPath.has(`${normalized}.md`)) return `${normalized}.md`
  if (byPath.has(normalized)) return normalized
  const fromDir = posix(sourceRel).split('/').slice(0, -1).join('/')
  if (fromDir) {
    const nested = posix(join(fromDir, `${normalized}.md`))
    if (byPath.has(nested)) return nested
  }
  const hits = byTitle.get(normalized.toLowerCase())
  if (hits && hits.length === 1) return hits[0]
  return null
}

/** The Markdown files in `vault`, leaving out the top-level folder `skip`. */
async function listMarkdown(vault: string, skip: string | null, rel = ''): Promise<string[]> {
  const dir = rel ? join(vault, rel) : vault
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const child = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (child === skip) continue
      files.push(...(await listMarkdown(vault, skip, child)))
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      files.push(posix(child))
    }
  }
  return files
}

async function readSnapshot(project: Project): Promise<KnowledgeSnapshot> {
  if (!project.path) return emptySnapshot(project.id, null, 'no-folder', null)
  return readVault(project.id, vaultPath(project.path), MEETINGS_FOLDER)
}

/**
 * The Notetaker bot's own vault, by the bot's id: its meeting notes are what the pane shows, so nothing is generated
 * in it and its Meetings/ is read. Null when `id` is no Notetaker's.
 */
async function notetakerVault(id: string): Promise<string | null> {
  const bot = (await listBots()).find((item) => item.id === id && item.notetaker)
  return bot ? notetakerVaultPath(bot.id) : null
}

/** The notes in `vault` and the links between them, as the pane shows them under `id`. */
async function readVault(id: string, vault: string, skip: string | null): Promise<KnowledgeSnapshot> {
  if (!existsSync(vault)) return emptySnapshot(id, vault, 'error', 'Vault is missing')
  const rels = (await listMarkdown(vault, skip)).slice(0, MAX_NOTES)
  const nodes: KnowledgeNode[] = []
  const byPath = new Map<string, string>()
  const byTitle = new Map<string, string[]>()
  const bodies = new Map<string, string>()

  for (const rel of rels) {
    let body = ''
    try {
      body = await readFile(join(vault, rel), 'utf8')
    } catch {
      continue
    }
    const title = titleOf(rel, body)
    byPath.set(rel, rel)
    const key = title.toLowerCase()
    const existing = byTitle.get(key) ?? []
    existing.push(rel)
    byTitle.set(key, existing)
    const base = rel.replace(/\.md$/i, '').split('/').pop() ?? title
    const baseKey = base.toLowerCase()
    if (baseKey !== key) {
      const extra = byTitle.get(baseKey) ?? []
      extra.push(rel)
      byTitle.set(baseKey, extra)
    }
    bodies.set(rel, body)
    nodes.push({
      id: rel,
      title,
      kind: kindOf(rel),
      path: rel,
      tags: parseTags(body)
    })
  }

  const edges: KnowledgeEdge[] = []
  const seen = new Set<string>()
  for (const node of nodes) {
    const body = bodies.get(node.path) ?? ''
    for (const target of wikiTargets(body)) {
      const resolved = resolveLink(node.path, target, byPath, byTitle)
      if (!resolved || resolved === node.path) continue
      const key = `${node.path}->${resolved}`
      if (seen.has(key)) continue
      seen.add(key)
      edges.push({ from: node.path, to: resolved })
    }
  }

  return {
    projectId: id,
    path: vault,
    available: true,
    reason: 'ok',
    error: warnings.get(id) ?? null,
    nodes,
    edges
  }
}

function digest(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex')
}

/** Notes what a run is about to leave at `path`. A run stops here at quit, between writes. */
function claim(path: string, print: string | null): void {
  if (stopping) throw new Error('The app is quitting')
  ownWrites.set(path, print)
}

async function makeDir(path: string): Promise<void> {
  claim(path, DIR)
  await mkdir(path, { recursive: true })
}

async function writeOwn(path: string, contents: string): Promise<void> {
  claim(dirname(path), DIR)
  claim(path, digest(contents))
  await writeFileAtomic(path, contents)
}

/** What `path` holds now, in the form ownWrites records it. */
async function onDisk(path: string): Promise<string | null> {
  try {
    if ((await stat(path)).isDirectory()) return DIR
    return digest(await readFile(path))
  } catch {
    return null
  }
}

/** Whether a watcher event is a run's own write: the path still holds what the run left there. */
async function isOwnEvent(dir: string, filename: string | null): Promise<boolean> {
  // Without a file name the change can't be matched, so it may be an outside one.
  if (filename == null) return false
  const path = join(dir, filename)
  // macOS also reports a change inside the watched folder under the folder's own name.
  // Any outside edit there comes with an event of its own.
  if (filename === basename(dir) && !existsSync(path)) return true
  // writeFileAtomic writes a temp file next to its target first.
  const target = path.replace(/\.\d+\.\d+\.tmp$/, '')
  if (target !== path) return ownWrites.has(target)
  if (!ownWrites.has(path)) return false
  return (await onDisk(path)) === ownWrites.get(path)
}

/** Runs `react` for a watcher event, unless it is the project's running job writing. */
function unlessOwn(projectId: string, dir: string, filename: string | null, react: () => void): void {
  if (!writing.has(projectId)) {
    react()
    return
  }
  void isOwnEvent(dir, filename).then((own) => {
    if (!own) react()
  })
}

async function writeIfMissing(path: string, contents: string): Promise<void> {
  if (existsSync(path)) return
  await writeOwn(path, contents)
}

async function ensureObsidian(vault: string): Promise<void> {
  const dir = join(vault, '.obsidian')
  await makeDir(dir)
  await writeIfMissing(
    join(dir, 'app.json'),
    `${JSON.stringify(
      {
        legacyEditor: false,
        livePreview: true,
        defaultViewMode: 'preview',
        newFileLocation: 'folder',
        newFileFolderPath: 'notes',
        attachmentFolderPath: 'attachments',
        useMarkdownLinks: false,
        newLinkFormat: 'shortest',
        alwaysUpdateLinks: true
      },
      null,
      2
    )}\n`
  )
  await writeIfMissing(
    join(dir, 'appearance.json'),
    `${JSON.stringify({ baseFontSize: 16, theme: 'obsidian', cssTheme: '', accentColor: '' }, null, 2)}\n`
  )
  await writeIfMissing(
    join(dir, 'graph.json'),
    `${JSON.stringify(
      {
        'collapse-filter': false,
        search: '',
        showTags: false,
        showAttachments: false,
        hideUnresolved: false,
        showOrphans: true,
        'collapse-color-groups': false,
        colorGroups: [
          { query: 'path:generated', color: { a: 1, rgb: 12884700 } },
          { query: 'path:notes', color: { a: 1, rgb: 8037060 } },
          { query: 'file:Home.md', color: { a: 1, rgb: 15921906 } }
        ],
        'collapse-display': false,
        showArrow: false,
        textFadeMultiplier: 0,
        nodeSizeMultiplier: 1,
        lineSizeMultiplier: 1,
        'collapse-forces': false,
        centerStrength: 0.46,
        repelStrength: 10,
        linkStrength: 1,
        linkDistance: 250,
        scale: 1,
        close: true
      },
      null,
      2
    )}\n`
  )
  await writeIfMissing(
    join(dir, 'core-plugins.json'),
    `${JSON.stringify(
      {
        'file-explorer': true,
        'global-search': true,
        switcher: true,
        graph: true,
        backlink: true,
        'outgoing-link': true,
        'tag-pane': true,
        'page-preview': true,
        templates: false,
        'note-composer': true,
        'command-palette': true,
        outline: true,
        'word-count': true,
        'open-with-default-app': true,
        'file-recovery': true
      },
      null,
      2
    )}\n`
  )
  await writeIfMissing(join(dir, 'community-plugins.json'), '[]\n')
  await writeIfMissing(
    join(vault, '.gitignore'),
    '.obsidian/workspace.json\n.obsidian/workspace-mobile.json\n.obsidian/cache\n'
  )
}

function generatedNote(title: string, extraTags: string[], body: string): string {
  const tags = ['datapad-workbench', 'generated', ...extraTags]
  return [
    '---',
    'tags:',
    ...tags.map((tag) => `  - ${tag}`),
    'workbench_generated: true',
    '---',
    '',
    `# ${title}`,
    '',
    '> This note is maintained by Datapad Workbench. Add your own writing in `notes/`.',
    '',
    body.trim(),
    ''
  ].join('\n')
}

async function listAreas(root: string): Promise<{ areas: Area[]; files: string[] }> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { areas: [], files: [] }
  }
  const visible = entries
    .filter((entry) => !entry.name.startsWith('.') && !IGNORE.has(entry.name))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
  const areas: Area[] = []
  const files: string[] = []
  for (const entry of visible) {
    if (entry.isDirectory()) {
      if (areas.length >= MAX_AREAS) continue
      let children: string[] = []
      try {
        const nested = await readdir(join(root, entry.name), { withFileTypes: true })
        children = nested
          .filter((item) => !item.name.startsWith('.') && !IGNORE.has(item.name))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
          .slice(0, MAX_CHILDREN)
          .map((item) => item.name + (item.isDirectory() ? '/' : ''))
      } catch {
        children = []
      }
      areas.push({ name: entry.name, children })
    } else {
      files.push(entry.name)
    }
  }
  return { areas, files }
}

function areaFileName(dir: string): string {
  const base = sanitizeName(dir)
  if (RESERVED.has(base.toLowerCase())) return `area-${base}`
  return base
}

function wiki(title: string): string {
  return `[[${title}]]`
}

/** A test is not part of what a module is described from. */
function isTestFile(path: string): boolean {
  return /\.(test|spec)\.[^./]+$/.test(path) || path.split('/').includes('__tests__')
}

function buildLayout(indexed: IndexedFile[], listed: Area[]): Layout {
  const areas = new Set(listed.map((area) => area.name))
  const folders = new Map<string, Folder>()
  const files = new Map<string, IndexedFile>()
  const folderAt = (path: string): Folder => {
    let folder = folders.get(path)
    if (!folder) {
      folder = { folders: [], files: [] }
      folders.set(path, folder)
      const cut = path.lastIndexOf('/')
      if (cut > 0) folderAt(path.slice(0, cut)).folders.push(path)
    }
    return folder
  }
  for (const file of [...indexed].sort((a, b) => a.path.localeCompare(b.path))) {
    const path = posix(file.path)
    const parts = path.split('/')
    // Loose files at the root are listed in Architecture.
    if (parts.length < 2 || !areas.has(parts[0])) continue
    if (parts.some((part) => part.startsWith('.') || IGNORE.has(part))) continue
    const folder = folderAt(parts.slice(0, -1).join('/'))
    if (isTestFile(path)) continue
    folder.files.push(path)
    files.set(path, { ...file, path })
  }
  for (const folder of folders.values()) folder.folders.sort()
  const depth = (path: string): number => path.split('/').length
  const nested = [...folders.keys()]
    .filter((path) => path.includes('/'))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
  // Past the budget, the deepest folders count with the module above them.
  const noted = new Set([...folders.keys()].filter((path) => !path.includes('/')))
  for (const path of nested.slice(0, LAYOUT_BUDGET)) noted.add(path)
  const loose = new Map(
    listed
      .filter((area) => !folders.has(area.name) && area.children.length > 0)
      .map((area) => [area.name, area.children])
  )
  return { folders, files, noted, loose }
}

/** The module a file counts toward: its own folder, or the nearest module above it. */
function moduleOf(path: string, layout: Layout): string {
  let dir = path.slice(0, path.lastIndexOf('/'))
  // Top-level folders are always modules.
  while (!layout.noted.has(dir)) dir = dir.slice(0, dir.lastIndexOf('/'))
  return dir
}

/** The indexed files a JS or TS file imports by relative path. */
function relativeImports(from: string, source: string, layout: Layout): string[] {
  const found = new Set<string>()
  for (const match of source.matchAll(RELATIVE_IMPORT)) {
    const base = posix(join(dirname(from), match[1]))
    // TypeScript imports `./a.js` for `a.ts`.
    const stem = base.replace(/\.(?:[mc]?js|jsx)$/, '')
    const target = [base, ...SCRIPT_EXTENSIONS.flatMap((ext) => [stem + ext, `${base}/index${ext}`])].find(
      (candidate) => candidate !== from && layout.files.has(candidate)
    )
    if (target) found.add(target)
  }
  return [...found]
}

async function readModuleLinks(root: string, layout: Layout): Promise<ModuleLinks> {
  const uses = new Map<string, Map<string, number>>()
  const hashes = new Map<string, string>()
  for (const [area, names] of layout.loose) {
    for (const name of names) {
      if (!/\.(md|txt)$/i.test(name)) continue
      const path = area + '/' + name
      hashes.set(path, digest(await readFile(join(root, path)).catch(() => '')))
    }
  }
  for (const file of layout.files.values()) {
    const source = await readFile(join(root, file.path), 'utf8').catch(() => '')
    hashes.set(file.path, digest(source))
    if (!SCRIPT_LANGUAGES.has(file.language)) continue
    const from = moduleOf(file.path, layout)
    for (const target of relativeImports(file.path, source, layout)) {
      const to = moduleOf(target, layout)
      if (to === from) continue
      const counts = uses.get(from) ?? new Map<string, number>()
      counts.set(to, (counts.get(to) ?? 0) + 1)
      uses.set(from, counts)
    }
  }
  return { uses, hashes }
}

/** Lines of the project's docs about a folder, or failing that about a file directly in it. */
function describedIn(docs: string, path: string): string[] {
  const at = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // The folder itself, maybe with a trailing slash or full stop, but not a path inside it or a longer name.
  const folder = new RegExp(`(?<![\\w./-])${at}/?(?![\\w-]|\\.\\w|/[\\w.-])`)
  const file = new RegExp(`(?<![\\w./-])${at}/[\\w-]+(?:\\.[\\w-]+)+(?![\\w/-])`)
  const lines: string[] = []
  let fenced = false
  for (const line of docs.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced
    else if (!fenced && line.trim()) lines.push(line)
  }
  const aboutFolder = lines.filter((line) => folder.test(line))
  const picked = aboutFolder.length > 0 ? aboutFolder : lines.filter((line) => file.test(line))
  return picked.slice(0, 3).map((line) => line.trim().replace(/^(?:#+|[-*+]|\d+[.)])\s+/, ''))
}

function signatureOf(path: string, layout: Layout, links: ModuleLinks): string {
  const fingerprint = (file: string): string => file + ':' + (links.hashes.get(file) ?? '')
  const loose = layout.loose.get(path)
  if (loose) return moduleSignature(path, loose.map((name) => fingerprint(path + '/' + name)), [])
  const folder = layout.folders.get(path)
  const name = (item: string): string => item.slice(path.length + 1)
  return moduleSignature(path, folder?.files.map(fingerprint) ?? [], folder?.folders.map(name) ?? [])
}

/** What the model is told about a module: the docs on it, what it holds and uses, and an outline of each file. */
async function readBrief(root: string, path: string, layout: Layout, links: ModuleLinks, docs: string): Promise<ModuleBrief> {
  const loose = layout.loose.get(path)
  if (loose) {
    // The index has no outline of these, so the model gets the names, and the first lines of what is written in prose.
    const files = await Promise.all(
      loose
        .filter((name) => !name.endsWith('/'))
        .map(async (name) => ({
          name,
          outline: /\.(?:md|txt)$/i.test(name) ? outline(await readFile(join(root, path, name), 'utf8').catch(() => '')) : []
        }))
    )
    return { path, docs: describedIn(docs, path), folders: loose.filter((name) => name.endsWith('/')), uses: [], files }
  }
  const folder = layout.folders.get(path) ?? { folders: [], files: [] }
  const files = await Promise.all(
    folder.files.map(async (file) => ({
      name: file.slice(path.length + 1),
      outline: outline(await readFile(join(root, file), 'utf8').catch(() => ''))
    }))
  )
  return {
    path,
    docs: describedIn(docs, path),
    folders: folder.folders.map((item) => item.slice(path.length + 1)),
    uses: [...(links.uses.get(path)?.keys() ?? [])],
    files
  }
}

/** Each file a concept can name, with the module it is in. */
function featureFiles(layout: Layout): Map<string, string> {
  return new Map([
    ...[...layout.files.keys()].map((file): [string, string] => [file, moduleOf(file, layout)]),
    ...[...layout.loose].flatMap(([area, children]) => children.map((child): [string, string] => [`${area}/${child}`, area]))
  ])
}

// A startup scan can cover many projects. Run one summary request at a time.
let summaryQueue = Promise.resolve()
function askSummary(project: Project, prompt: string): Promise<string | null> {
  const job = summaryQueue.then(() => stopping ? null : askOnce(project, prompt, SUMMARY_TIMEOUTS))
  summaryQueue = job.then(() => undefined, () => undefined)
  return job
}

const retries = new Map<string, ReturnType<typeof setTimeout>>()
const retried = new Set<string>()
const warnings = new Map<string, string>()
const indexWarning = 'Code index unavailable. Reindex the project to update concepts.'
const watcherWarning = 'Project watcher stopped. Check folder access and rebuild in Knowledge.'

function warn(project: Project, message: string): void {
  if (stopping || warnings.get(project.id) === message) return
  warnings.set(project.id, message)
  reportVaultError(project, message)
  if (activeProjectId === project.id) {
    void readSnapshot(project).then((snapshot) => {
      if (!stopping && activeProjectId === project.id) emit(snapshot)
    })
  }
}

function resetAttempts(id: string): void {
  clearTimeout(retries.get(id))
  retries.delete(id)
  askedSignatures.delete(id)
  askedFeatures.delete(id)
}

function summaryFailed(project: Project): void {
  if (stopping || retries.has(project.id)) return
  const retry = !retried.has(project.id)
  warn(project, retry
    ? 'Incomplete vault summary. Retrying in one minute.'
    : 'Incomplete vault summary. Check model access and choose Rebuild in Knowledge.')
  retries.set(project.id, setTimeout(() => {
    if (describing.has(project.id)) {
      retries.delete(project.id)
      summaryFailed(project)
      return
    }
    resetAttempts(project.id)
    if (!retry || stopping) return
    retried.add(project.id)
    void maintainVaultForProjectId(project.id)
  }, 60_000))
}

/**
 * Has the model say what the project does, as features, from what is written about its modules.
 * Asked again when a module is described again.
 */
function describeFeatures(
  project: Project,
  layout: Layout,
  overview: string | null,
  stored: Map<string, StoredSummary>,
  features: StoredFeatures | null
): void {
  const signature = featuresSignature(stored)
  if (stored.size === 0 || features?.signature === signature || askedFeatures.get(project.id) === signature) return
  askedFeatures.set(project.id, signature)
  describing.add(project.id)
  const known = new Set(featureFiles(layout).keys())
  void askSummary(project, featurePrompt(project.name, overview, stored))
    .then((raw) => {
      const list = raw ? parseFeatures(raw, known) : []
      if (list.length === 0) return summaryFailed(project)
      if (!retries.has(project.id)) {
        retried.delete(project.id)
        if (warnings.get(project.id) !== watcherWarning) warnings.delete(project.id)
      }
      freshFeatures.set(project.id, { signature, list })
      void maintainVaultForProjectId(project.id)
    })
    .catch(() => summaryFailed(project))
    .finally(() => describing.delete(project.id))
}

/**
 * Has the model describe the project's changed modules independently of the Knowledge pane, and
 * once none is left, the project's features. Each batch it answers is stored by the run it starts.
 */
function describeChanged(
  project: Project,
  layout: Layout,
  links: ModuleLinks,
  docs: string,
  overview: string | null,
  stored: Map<string, StoredSummary>,
  features: StoredFeatures | null
): void {
  if (!project.path || stopping || describing.has(project.id)) return
  const root = project.path
  const asked = askedSignatures.get(project.id) ?? new Map<string, string>()
  askedSignatures.set(project.id, asked)
  const signatures = new Map([...layout.noted, ...layout.loose.keys()].map((path) => [path, signatureOf(path, layout, links)]))
  // Avoid duplicate requests while a retry is pending.
  const changed = [...signatures.keys()].filter((path) => {
    const signature = signatures.get(path)
    return stored.get(path)?.signature !== signature && asked.get(path) !== signature
  })
  if (changed.length === 0) {
    if (!retries.has(project.id)) describeFeatures(project, layout, overview, stored, features)
    return
  }
  for (const path of changed) asked.set(path, signatures.get(path) ?? '')
  describing.add(project.id)
  void (async () => {
    const groups = batches(await Promise.all(changed.map((path) => readBrief(root, path, layout, links, docs))))
    for (let index = 0; index < groups.length; index++) {
      if (stopping) return
      const raw = await askSummary(project, summaryPrompt(project.name, overview, groups[index]))
      const described = raw ? parseSummaries(raw, groups[index]) : new Map<string, ModuleSummary>()
      if (stopping) return
      if (described.size < groups[index].length) summaryFailed(project)
      if (described.size === 0) continue
      const fresh = freshSummaries.get(project.id) ?? new Map<string, StoredSummary>()
      for (const [path, summary] of described) fresh.set(path, { ...summary, signature: signatures.get(path) ?? '' })
      freshSummaries.set(project.id, fresh)
      void maintainVaultForProjectId(project.id)
    }
  })()
    .catch(() => summaryFailed(project))
    .finally(() => describing.delete(project.id))
}

/** Where a concept's note lives under `generated/`. */
function featureFile(name: string): string {
  return `concepts/${areaFileName(name)}.md`
}

function featureLink(name: string): string {
  return `[[generated/${featureFile(name)}|${name}]]`
}

/** The tag that says which part of the project a concept is mostly in: the folder, two deep, most of its files are under. */
function areaTag(feature: Feature, files: Map<string, string>): string | null {
  const counts = new Map<string, number>()
  for (const file of feature.files) {
    if (!files.has(file)) continue
    const folder = file.split('/').slice(0, -1).slice(0, 2).join('/')
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0]
  return top ? `area/${top[0].replace(/[^\w/-]+/g, '-')}` : null
}

/**
 * What a concept's note says: how it works, the concepts it works with among `noted`, the ones with a note, and the
 * files behind it under the module each is in.
 */
function featureSections(
  feature: Feature,
  files: Map<string, string>,
  summaries: Map<string, StoredSummary>,
  noted: Set<string>
): string[] | null {
  const byModule = new Map<string, string[]>()
  for (const file of feature.files) {
    const module = files.get(file)
    // A file that has left the project since the concept was written.
    if (module == null) continue
    byModule.set(module, [...(byModule.get(module) ?? []), file.slice(module.length + 1)])
  }
  if (byModule.size === 0) return null
  const related = feature.related.filter((name) => noted.has(name))
  return [
    feature.about,
    '',
    ...(related.length > 0 ? ['## Works with', '', ...related.map((name) => `- ${featureLink(name)}`), ''] : []),
    '## Where it lives',
    '',
    ...[...byModule].flatMap(([module, names]) => [
      `- \`${module}/\`${summaries.has(module) ? `: ${firstSentence(summaries.get(module)!.about)}` : ''}`,
      ...names.map((name) => {
        const does = summaries.get(module)?.files[name]
        return does ? `  - \`${name}\`: ${does}` : `  - \`${name}\``
      })
    ])
  ]
}

async function listUserNotes(vault: string): Promise<string[]> {
  const dir = join(vault, 'notes')
  let entries: Array<{ name: string; isFile: () => boolean }>
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => entry.name.replace(/\.md$/i, ''))
    .sort((a, b) => a.localeCompare(b))
}

function homeGeneratedBlock(
  projectName: string,
  links: { overview: boolean; architecture: boolean; stack: boolean; rules: boolean; concepts: string[] },
  userNotes: string[]
): string {
  const generated = [
    links.overview ? `- ${wiki('Overview')}` : null,
    links.architecture ? `- ${wiki('Architecture')}` : null,
    links.stack ? `- ${wiki('Stack')}` : null,
    links.rules ? `- ${wiki('Rules')}` : null,
  ].filter(Boolean)
  const concepts =
    links.concepts.length > 0
      ? links.concepts
      : ['_None yet. They are written once the project has been read, while the Knowledge pane is open._']
  const notes =
    userNotes.length > 0
      ? userNotes.map((name) => `- ${wiki(name)}`)
      : ['- Add markdown files in `notes/` — they show up here and in the graph.']
  return [
    `A living map of **${projectName}**. Generated notes stay in \`generated/\`; your writing stays in \`notes/\`.`,
    '',
    '## Generated',
    '',
    ...generated,
    '',
    '## Concepts',
    '',
    ...concepts,
    '',
    '## Your notes',
    '',
    ...notes,
    ''
  ].join('\n')
}

async function patchHome(vault: string, projectName: string, block: string): Promise<void> {
  const path = join(vault, 'Home.md')
  const header = [
    '---',
    'tags:',
    '  - map',
    '  - datapad-workbench',
    '---',
    '',
    `# ${projectName}`,
    '',
    'This folder is an [Obsidian](https://obsidian.md) vault. In Obsidian choose **Open folder as vault** and pick this `knowledge` directory.',
    ''
  ].join('\n')
  let current = ''
  try {
    current = await readFile(path, 'utf8')
  } catch {
    current = ''
  }
  const section = `${MARK_START}\n\n${block.trim()}\n\n${MARK_END}\n`
  if (!current) {
    await writeOwn(path, `${header}\n${section}`)
    return
  }
  const bounds = findHomeSection(current)
  if (bounds) {
    const next = syncHomeBranding(
      `${current.slice(0, bounds.start)}${section}${current.slice(bounds.end + bounds.endLen).replace(/^\n/, '')}`,
      projectName
    )
    if (next !== current) await writeOwn(path, next)
    return
  }
  await writeOwn(path, `${syncHomeBranding(current.trimEnd(), projectName)}\n\n${section}`)
}

function findHomeSection(markdown: string): { start: number; end: number; endLen: number } | null {
  for (const [startMark, endMark] of [
    [MARK_START, MARK_END],
    ...LEGACY_MARKS
  ]) {
    const start = markdown.indexOf(startMark)
    const end = markdown.indexOf(endMark)
    if (start >= 0 && end > start) return { start, end, endLen: endMark.length }
  }
  return null
}

function syncHomeBranding(markdown: string, projectName: string): string {
  return markdown
    .replace(/^# .+$/m, `# ${projectName}`)
    .replace(/^(\s+- )(grokcode|grok-build-workbench)$/m, '$1datapad-workbench')
}

async function writeGenerated(vault: string, fileName: string, contents: string): Promise<void> {
  const path = join(vault, 'generated', fileName)
  // An unchanged note keeps its mtime, so Obsidian and other watchers see no churn.
  if ((await readFile(path, 'utf8').catch(() => null)) === contents) return
  // writeFileAtomic makes the folders on the way; writeOwn notes only the last.
  const parts = fileName.split('/')
  for (let i = 0; i < parts.length - 1; i++) claim(join(vault, 'generated', ...parts.slice(0, i)), DIR)
  await writeOwn(path, contents)
}

/** Removes the notes under `generated/` that aren't in `keep`, by path below it, and the folders that leaves empty. */
async function pruneGenerated(vault: string, keep: Set<string>, rel = ''): Promise<void> {
  const dir = join(vault, 'generated', rel)
  let entries: Array<{ name: string; isDirectory: () => boolean }>
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await pruneGenerated(vault, keep, child)
      if ((await readdir(path).catch(() => [entry.name])).length > 0) continue
      claim(path, null)
      await rmdir(path).catch(() => undefined)
    } else if (entry.name.toLowerCase().endsWith('.md') && !keep.has(child)) {
      claim(path, null)
      await rm(path, { force: true })
    }
  }
}

async function ensureStarterNote(vault: string): Promise<void> {
  const dir = join(vault, 'notes')
  await makeDir(dir)
  await makeDir(join(vault, 'attachments'))
  await writeIfMissing(
    join(dir, 'How to use this vault.md'),
    [
      '---',
      'tags:',
      '  - datapad-workbench',
      '---',
      '',
      '# How to use this vault',
      '',
      'This `knowledge` folder is a real Obsidian vault. Open it with **Open folder as vault**.',
      '',
      '- Wiki-links use `[[Square brackets]]`, same as Obsidian.',
      '- Datapad Workbench rewrites files in `generated/` when the project index updates.',
      '- Anything you add under `notes/` is yours and is never overwritten.',
      `- ${wiki('Home')} is the map of content.`,
      `- ${wiki('Overview')} and ${wiki('Architecture')} are the generated base for how this project works.`,
      '',
      'New notes created in Obsidian land in `notes/` by default.',
      ''
    ].join('\n')
  )
}

export async function maintainVault(project: Project): Promise<KnowledgeSnapshot> {
  if (!project.path) return emptySnapshot(project.id, null, 'no-folder', null)
  // A run already going read its inputs before this request. Queue one more instead of dropping it.
  const next = queued.get(project.id)
  if (next) {
    next.project = project
    return next.job
  }
  const running = jobs.get(project.id)
  if (!running) return startMaintain(project)
  const rerun = (): Promise<KnowledgeSnapshot> => {
    const latest = queued.get(project.id)?.project ?? project
    queued.delete(project.id)
    return startMaintain(latest)
  }
  const job = running.then(rerun, rerun)
  queued.set(project.id, { project, job })
  return job
}

function startMaintain(project: Project): Promise<KnowledgeSnapshot> {
  const job = maintainVaultNow(project).finally(() => {
    jobs.delete(project.id)
  })
  jobs.set(project.id, job)
  return job
}

async function maintainVaultNow(project: Project): Promise<KnowledgeSnapshot> {
  if (!project.path) return emptySnapshot(project.id, null, 'no-folder', null)
  const vault = vaultPath(project.path)
  writing.set(project.id, (writing.get(project.id) ?? 0) + 1)
  try {
    await makeDir(vault)
    await ensureObsidian(vault)
    await ensureStarterNote(vault)
    // The counts and tree come from the index, which nothing else keeps up with the files.
    await syncIndex(project)
    const [orientation, listing, userNotes, indexed] = await Promise.all([
      buildOrientation(project),
      listAreas(project.path),
      listUserNotes(vault),
      listIndexedFiles(project)
    ])
    const layout = buildLayout(indexed ?? [], listing.areas)
    const root = project.path
    const links = await readModuleLinks(root, layout)
    const docs = (
      await Promise.all(
        [orientation.rulesFile, 'README.md']
          .filter((name): name is string => name != null)
          .map((name) => readFile(join(root, name), 'utf8').catch(() => ''))
      )
    ).join('\n')
    const keep = new Set<string>()

    const summariesPath = join(vault, 'generated', SUMMARIES_FILE)
    const storedState = await readFile(summariesPath, 'utf8').catch(() => null)
    const summaries = readStored(storedState)
    let features = readStoredFeatures(storedState)
    const fresh = freshSummaries.get(project.id)
    for (const [path, summary] of fresh ?? []) summaries.set(path, summary)
    // Without the index there is no layout to tell a gone module from an unread one.
    if (indexed) {
      for (const path of summaries.keys()) {
        if (!layout.noted.has(path) && !layout.loose.has(path)) summaries.delete(path)
      }
      features = freshFeatures.get(project.id) ?? features
      freshFeatures.delete(project.id)
      if (summaries.size > 0) await writeGenerated(vault, SUMMARIES_FILE, storedText(summaries, features))
      else if (existsSync(summariesPath)) {
        claim(summariesPath, null)
        await rm(summariesPath, { force: true })
      }
      if (fresh) freshSummaries.delete(project.id)
      if (warnings.get(project.id) === indexWarning) warnings.delete(project.id)
      describeChanged(project, layout, links, docs, orientation.summary, summaries, features)
    }

    const files = featureFiles(layout)
    // An unavailable index is not evidence that the files behind a concept were deleted.
    if (!indexed && features) {
      for (const feature of features.list) {
        for (const file of feature.files) files.set(file, posix(dirname(file)))
      }
      warn(project, indexWarning)
    }
    // A concept none of whose files is left in the project gets no note.
    const concepts = (features?.list ?? []).filter((feature) => feature.files.some((file) => files.has(file)))
    const noted = new Set(concepts.map((feature) => feature.name))
    const featureLines: string[] = []
    for (const feature of concepts) {
      const sections = featureSections(feature, files, summaries, noted)
      if (!sections) continue
      const file = featureFile(feature.name)
      const area = areaTag(feature, files)
      await writeGenerated(vault, file, generatedNote(feature.name, ['concept', ...(area ? [area] : [])], sections.join('\n')))
      keep.add(file)
      featureLines.push(`- ${featureLink(feature.name)} — ${firstSentence(feature.about)}`)
    }

    const overviewBits = [
      orientation.summary,
      orientation.stack ? `Stack: ${orientation.stack}.` : null,
      orientation.languages.length ? `Languages: ${orientation.languages.join(', ')}.` : null,
      orientation.fileCount != null ? `${orientation.fileCount} indexed files.` : null,
      orientation.nodeCount != null ? `${orientation.nodeCount} symbols.` : null,
      ...(featureLines.length > 0 ? ['', '## How it works', '', ...featureLines] : []),
      '',
      '## Map',
      '',
      `- ${wiki('Architecture')}`,
      orientation.stack ? `- ${wiki('Stack')}` : null,
      orientation.rulesFile ? `- ${wiki('Rules')}` : null,
      `- ${wiki('Home')}`
    ].filter((line): line is string => line != null)
    await writeGenerated(
      vault,
      'Overview.md',
      generatedNote('Overview', ['overview'], overviewBits.join('\n'))
    )
    keep.add('Overview.md')

    // The folders are described here, in one note: the graph is of the concepts, not of the folders.
    const areaLines = listing.areas.map((area) => {
      const summary = summaries.get(area.name)
      return summary ? `- \`${area.name}/\`: ${firstSentence(summary.about)}` : `- \`${area.name}/\``
    })
    const moduleLines = [...summaries]
      .filter(([path]) => path.includes('/'))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, summary]) => `- \`${path}/\`: ${summary.about}`)

    const rootFiles =
      listing.files.length > 0
        ? listing.files.slice(0, 20).map((name) => `- \`${name}\``).join('\n')
        : '_No loose files at the project root._'
    await writeGenerated(
      vault,
      'Architecture.md',
      generatedNote(
        'Architecture',
        ['architecture'],
        [
          `How **${project.name}** is laid out: its folders and what each is for. How it works is in the concepts ${wiki('Overview')} lists.`,
          '',
          '## Areas',
          '',
          areaLines.length > 0 ? areaLines.join('\n') : '_No source folders yet._',
          '',
          ...(moduleLines.length > 0 ? ['## Modules', '', ...moduleLines, ''] : []),
          '## Root files',
          '',
          rootFiles,
          orientation.tree ? `\n## Tree\n\n\`\`\`\n${orientation.tree}\n\`\`\`\n` : '',
          '',
          `- ${wiki('Overview')}`,
          `- ${wiki('Home')}`
        ].join('\n')
      )
    )
    keep.add('Architecture.md')

    let hasStack = false
    if (orientation.stack) {
      hasStack = true
      await writeGenerated(
        vault,
        'Stack.md',
        generatedNote(
          'Stack',
          ['stack'],
          [
            orientation.stack,
            '',
            orientation.languages.length
              ? `Detected languages: ${orientation.languages.join(', ')}.`
              : '',
            '',
            `- ${wiki('Overview')}`,
            `- ${wiki('Architecture')}`
          ].join('\n')
        )
      )
      keep.add('Stack.md')
    }

    let hasRules = false
    if (orientation.rulesFile) {
      hasRules = true
      await writeGenerated(
        vault,
        'Rules.md',
        generatedNote(
          'Rules',
          ['rules'],
          [
            `Agent rules live in \`${orientation.rulesFile}\` at the project root (outside this vault).`,
            '',
            orientation.summary ?? 'Read that file for the source of truth.',
            '',
            `- ${wiki('Overview')}`,
            `- ${wiki('Home')}`
          ].join('\n')
        )
      )
      keep.add('Rules.md')
    }

    await pruneGenerated(vault, keep)
    await patchHome(
      vault,
      project.name,
      homeGeneratedBlock(
        project.name,
        {
          overview: true,
          architecture: true,
          stack: hasStack,
          rules: hasRules,
          concepts: featureLines
        },
        userNotes
      )
    )
    const snapshot = await readSnapshot(project)
    if (activeProjectId === project.id) emit(snapshot)
    return snapshot
  } catch (error) {
    if (!stopping) reportVaultError(project, 'Vault update failed. Check project access and rebuild in Knowledge.')
    const snapshot = emptySnapshot(
      project.id,
      vault,
      'error',
      error instanceof Error ? error.message : 'Could not update the knowledge vault'
    )
    if (activeProjectId === project.id) emit(snapshot)
    return snapshot
  } finally {
    setTimeout(() => {
      const count = (writing.get(project.id) ?? 1) - 1
      if (count > 0) {
        writing.set(project.id, count)
        return
      }
      writing.delete(project.id)
      for (const path of ownWrites.keys()) {
        if (path === vault || path.startsWith(vault + sep)) ownWrites.delete(path)
      }
    }, 500)
  }
}

export async function getKnowledgeSnapshot(projectId: string): Promise<KnowledgeSnapshot> {
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  if (!project) {
    const vault = await notetakerVault(projectId)
    return vault ? readVault(projectId, vault, null) : emptySnapshot(projectId, null, 'error', 'Project not found')
  }
  if (!project.path) return emptySnapshot(project.id, null, 'no-folder', null)
  const vault = vaultPath(project.path)
  if (!existsSync(join(vault, 'Home.md'))) return maintainVault(project)
  return readSnapshot(project)
}

export async function rebuildKnowledge(projectId: string): Promise<KnowledgeSnapshot> {
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  // The Notetaker's vault is only read again: nothing is generated in it.
  if (!project) return getKnowledgeSnapshot(projectId)
  resetAttempts(projectId)
  retried.delete(projectId)
  warnings.delete(projectId)
  watchProjectRoot(project)
  return maintainVault(project)
}

/** The vault the pane shows under `id`: a project's, or the Notetaker's own. Null when there is none. */
async function vaultOf(id: string): Promise<string | null> {
  const project = (await listProjects()).find((item) => item.id === id)
  if (project) return project.path ? vaultPath(project.path) : null
  return notetakerVault(id)
}

export async function getKnowledgeNote(projectId: string, relPath: string): Promise<KnowledgeNote | null> {
  const found = await vaultOf(projectId)
  if (!found) return null
  const vault = resolve(found)
  const abs = resolve(vault, relPath)
  const prefix = vault.endsWith(sep) ? vault : vault + sep
  if (abs !== vault && !abs.startsWith(prefix)) return null
  if (posix(relative(vault, abs)).split('/').includes('.obsidian')) return null
  try {
    const info = await stat(abs)
    if (!info.isFile()) return null
    const body = await readFile(abs, 'utf8')
    const path = posix(relative(vault, abs))
    return { path, title: titleOf(path, body), body }
  } catch {
    return null
  }
}

function obsidianConfigPath(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library/Application Support/obsidian/obsidian.json')
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || homedir(), 'obsidian', 'obsidian.json')
  }
  return join(homedir(), '.config/obsidian/obsidian.json')
}

function runMacOpen(args: string[]): Promise<boolean> {
  return new Promise((resolveResult) => {
    execFile('open', args, (error) => resolveResult(!error))
  })
}

export async function registerObsidianVault(vault: string): Promise<void> {
  const configPath = obsidianConfigPath()
  type VaultsFile = {
    vaults?: Record<string, { path: string; ts: number; open?: boolean }>
    cli?: boolean
  }
  let data: VaultsFile = { vaults: {} }
  try {
    data = JSON.parse(await readFile(configPath, 'utf8')) as VaultsFile
  } catch {
    /* first run or missing config */
  }
  data.vaults ??= {}
  const resolved = resolve(vault)
  for (const entry of Object.values(data.vaults)) {
    if (resolve(entry.path) === resolved) {
      entry.ts = Date.now()
      await mkdir(join(configPath, '..'), { recursive: true })
      await writeFile(configPath, JSON.stringify(data), 'utf8')
      return
    }
  }
  data.vaults[randomBytes(8).toString('hex')] = { path: resolved, ts: Date.now() }
  await mkdir(join(configPath, '..'), { recursive: true })
  await writeFile(configPath, JSON.stringify(data), 'utf8')
}

export async function openKnowledgeVault(projectId: string): Promise<boolean> {
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  if (!project) {
    const vault = await notetakerVault(projectId)
    if (!vault || !existsSync(vault)) return false
    await openObsidianVault(vault)
    return true
  }
  if (!project.path) return false
  const vault = vaultPath(project.path)
  if (!existsSync(join(vault, 'Home.md'))) await maintainVault(project)
  await openObsidianVault(vault)
  return true
}

/** Opens the vault in Obsidian, at its Home.md where the app cannot be started with the folder. */
export async function openObsidianVault(vault: string): Promise<void> {
  await registerObsidianVault(vault)
  if (process.platform === 'darwin' && (await runMacOpen(['-a', 'Obsidian', vault]))) return
  const home = join(vault, 'Home.md')
  await shell.openExternal(`obsidian://open?path=${encodeURIComponent(home)}`)
}

export async function revealKnowledgeVault(projectId: string): Promise<boolean> {
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  if (!project) {
    const vault = await notetakerVault(projectId)
    return vault !== null && existsSync(vault) && !(await shell.openPath(vault))
  }
  if (!project.path) return false
  const vault = vaultPath(project.path)
  if (!existsSync(vault)) await maintainVault(project)
  const error = await shell.openPath(vault)
  return !error
}

export async function maintainVaultForProjectId(projectId: string): Promise<void> {
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  if (!project?.path) return
  await maintainVault(project)
}

function schedule(projectId: string, fn: () => void): void {
  const existing = pending.get(projectId)
  if (existing) clearTimeout(existing)
  pending.set(
    projectId,
    setTimeout(() => {
      pending.delete(projectId)
      fn()
    }, WATCH_MS)
  )
}

/** A change under a folder the vault doesn't describe: dependencies, builds, the vault itself, or a dot folder. */
function skippedPath(filename: string | null): boolean {
  if (filename == null) return false
  return posix(filename)
    .split('/')
    .some((part) => part.startsWith('.') || IGNORE.has(part))
}

function watchProjectRoot(project: Project): void {
  if (!project.path) return
  if (projectWatchers.has(project.id) && projectWatchPaths.get(project.id) === project.path) return
  const existing = projectWatchers.get(project.id)
  if (existing) {
    existing.close()
    projectWatchers.delete(project.id)
  }
  const root = project.path
  try {
    const watcher = watch(root, { persistent: false, recursive: true }, (_event, filename) => {
      if (skippedPath(filename)) return
      unlessOwn(project.id, root, filename, () =>
        schedule(project.id, () => {
          // By id, so a rename since this watcher started is picked up.
          void maintainVaultForProjectId(project.id)
        })
      )
    })
    watcher.on('error', () => {
      watcher.close()
      if (projectWatchers.get(project.id) !== watcher) return
      projectWatchers.delete(project.id)
      projectWatchPaths.delete(project.id)
      warn(project, watcherWarning)
    })
    projectWatchers.set(project.id, watcher)
    projectWatchPaths.set(project.id, project.path)
    if (warnings.get(project.id) === watcherWarning) warnings.delete(project.id)
  } catch {
    warn(project, watcherWarning)
  }
}

/**
 * Sends the vault's snapshot again when a note in it changes, while the pane shows it under `id`. A change under the
 * top-level folder `quiet` is left out: a transcript there grows with every caption of a meeting.
 */
function watchVault(id: string, vault: string, quiet: string, read: () => Promise<KnowledgeSnapshot>): void {
  const existing = vaultWatchers.get(id)
  if (existing) {
    existing.close()
    vaultWatchers.delete(id)
  }
  if (!existsSync(vault)) return
  try {
    const watcher = watch(vault, { persistent: false, recursive: true }, (_event, filename) => {
      if (filename && posix(String(filename)).split('/')[0] === quiet) return
      unlessOwn(id, vault, filename, () =>
        schedule(`vault:${id}`, () => {
          void read().then((snapshot) => {
            if (activeProjectId === id) emit(snapshot)
          })
        })
      )
    })
    watcher.on('error', () => {
      watcher.close()
      if (vaultWatchers.get(id) === watcher) vaultWatchers.delete(id)
    })
    vaultWatchers.set(id, watcher)
  } catch {
    /* watch unavailable */
  }
}

export async function syncKnowledgeWatchers(): Promise<void> {
  const projects = await listProjects()
  // The Notetaker's vault watcher stays with the projects'.
  const notetakers = (await listBots()).filter((bot) => bot.notetaker).map((bot) => bot.id)
  const wanted = new Set([...projects.map((project) => project.id), ...notetakers])
  for (const [id, watcher] of projectWatchers) {
    if (wanted.has(id)) continue
    watcher.close()
    projectWatchers.delete(id)
    projectWatchPaths.delete(id)
  }
  for (const [id, watcher] of vaultWatchers) {
    if (wanted.has(id)) continue
    watcher.close()
    vaultWatchers.delete(id)
  }
  for (const [key, timer] of pending) {
    if (wanted.has(key.replace(/^vault:/, ''))) continue
    clearTimeout(timer)
    pending.delete(key)
  }
  for (const project of projects) {
    if (!project.path) continue
    watchProjectRoot(project)
    const vault = vaultPath(project.path)
    void maintainVault(project).then(() => {
      // The active vault moves with its project's folder.
      if (activeProjectId === project.id) watchVault(project.id, vault, MEETINGS_FOLDER, () => readSnapshot(project))
    })
  }
}

export async function setKnowledgeActiveProject(projectId: string | null): Promise<void> {
  for (const watcher of vaultWatchers.values()) watcher.close()
  vaultWatchers.clear()
  activeProjectId = projectId
  if (!projectId) return
  const projects = await listProjects()
  const project = projects.find((item) => item.id === projectId)
  if (!project) {
    const vault = await notetakerVault(projectId)
    if (!vault || activeProjectId !== projectId) return
    const read = (): Promise<KnowledgeSnapshot> => readVault(projectId, vault, null)
    watchVault(projectId, vault, TRANSCRIPTS_FOLDER, read)
    const snapshot = await read()
    if (activeProjectId === projectId) emit(snapshot)
    return
  }
  if (!project.path) return
  if (!existsSync(vaultPath(project.path))) await maintainVault(project)
  // Check for changes missed by the filesystem watcher.
  else void maintainVault(project)
  // Another project became active while this one was loading.
  if (activeProjectId !== projectId) return
  watchVault(project.id, vaultPath(project.path), MEETINGS_FOLDER, () => readSnapshot(project))
  const snapshot = await readSnapshot(project)
  if (activeProjectId === projectId) emit(snapshot)
}

export function stopKnowledgeWatchers(): void {
  for (const watcher of projectWatchers.values()) watcher.close()
  for (const watcher of vaultWatchers.values()) watcher.close()
  projectWatchers.clear()
  projectWatchPaths.clear()
  vaultWatchers.clear()
  for (const timer of pending.values()) clearTimeout(timer)
  pending.clear()
  activeProjectId = null
}

/** At quit. A running job stops before its next write, and a queued or new one fails at its first. */
export function stopKnowledgeJobs(): void {
  stopping = true
  for (const timer of retries.values()) clearTimeout(timer)
  retries.clear()
}

/** Settles once no job is running or queued, so nothing writes to a vault any more. */
export async function knowledgeJobsSettled(): Promise<void> {
  while (jobs.size > 0 || queued.size > 0) {
    await Promise.allSettled([...jobs.values(), ...[...queued.values()].map((next) => next.job)])
  }
}
