import type { Stats } from 'fs'
import { access, open, readFile, readdir, stat } from 'fs/promises'
import { homedir } from 'os'
import { isAbsolute, join, resolve } from 'path'
import { grokHome } from './sessions'

const TAIL_BYTES = 12_000

const sessionDirs = new Map<string, string>()

async function findSession(id: string): Promise<string | null> {
  const root = join(grokHome(), 'sessions')
  const key = join(root, id)
  const cached = sessionDirs.get(key)
  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)
  const valid = async (dir: string): Promise<boolean> =>
    (await exists(join(dir, 'summary.json'))) || exists(join(dir, 'plan.md'))
  if (cached && await valid(cached)) return cached
  sessionDirs.delete(key)
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name, id)
    if (!await valid(dir)) continue
    if (sessionDirs.size >= 256) sessionDirs.clear()
    sessionDirs.set(key, dir)
    return dir
  }
  return null
}

async function sessionCwd(dir: string): Promise<string | null> {
  try {
    const summary = JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8')) as {
      info?: { cwd?: unknown }
      cwd?: unknown
    }
    const cwd = summary.info?.cwd ?? summary.cwd
    return typeof cwd === 'string' && cwd.trim() ? cwd : null
  } catch {
    return null
  }
}

function expand(path: string, cwd: string | null): string | null {
  const trimmed = path.trim().replace(/[;,]+$/, '')
  if (!trimmed || trimmed === '/dev/null' || trimmed.startsWith('&')) return null
  const home = trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed
  if (isAbsolute(home)) return home
  if (!cwd) return null
  return resolve(cwd, home)
}

/** Files a shell command is writing, from redirects, tee, or a tool output-file tag. */
export function outputPathsFromText(text: string, cwd: string | null): string[] {
  const found: string[] = []
  const add = (raw: string | undefined): void => {
    if (!raw) return
    const path = expand(raw, cwd)
    if (!path || found.includes(path)) return
    found.push(path)
  }
  const redirect = /(?:^|[\s;|&])(?:\d)?>>?\s*(?:"([^"]+)"|'([^']+)'|(\S+))/g
  for (const match of text.matchAll(redirect)) add(match[1] || match[2] || match[3])
  const tee = /\btee(?:\s+-a)?\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g
  for (const match of text.matchAll(tee)) add(match[1] || match[2] || match[3])
  const tagged = /<output-file>([^<]+)<\/output-file>/g
  for (const match of text.matchAll(tagged)) add(match[1])
  return found
}

/** Terminal colour and cursor codes, which a log keeps but the chat cannot show. */
// eslint-disable-next-line no-control-regex -- matching escape codes is the point
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g

export function lastLine(text: string): string | null {
  const lines = text
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length > 0 ? lines[lines.length - 1]! : null
}

async function newestLine(paths: string[], since: number): Promise<string | null> {
  const candidates: { path: string; info: Stats }[] = []
  for (const path of new Set(paths)) {
    const info = await stat(path).catch(() => null)
    if (info?.isFile() && info.size && info.mtimeMs >= since) candidates.push({ path, info })
  }
  // Prefer later candidates on ties, as before. Stop after the first usable tail.
  candidates.reverse().sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)
  for (const { path, info } of candidates) {
    const file = await open(path, 'r').catch(() => null)
    if (!file) continue
    try {
      const length = Math.min(TAIL_BYTES, info.size)
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, info.size - length)
      const line = lastLine(buffer.toString('utf8', 0, bytesRead))
      if (line) return line
    } catch {
      // Logs may disappear during a poll.
    } finally {
      await file.close()
    }
  }
  return null
}

async function terminalLogs(dir: string): Promise<string[]> {
  const folder = join(dir, 'terminal')
  const logs: string[] = []
  try {
    for (const name of await readdir(folder)) {
      if (name.endsWith('.log')) logs.push(join(folder, name))
    }
  } catch {
    return logs
  }
  return logs
}

async function childSessionDirs(dir: string): Promise<string[]> {
  const folder = join(dir, 'subagents')
  const dirs: string[] = []
  let names: string[] = []
  try {
    names = await readdir(folder)
  } catch {
    return dirs
  }
  for (const name of names) {
    try {
      const meta = JSON.parse(await readFile(join(folder, name, 'meta.json'), 'utf8')) as {
        status?: unknown
        child_session_id?: unknown
      }
      if (meta.status === 'completed' || meta.status === 'failed' || meta.status === 'cancelled') continue
      const id = typeof meta.child_session_id === 'string' ? meta.child_session_id : name
      const child = await findSession(id)
      if (child) dirs.push(child)
    } catch {
      // not a subagent folder
    }
  }
  return dirs
}

/**
 * Latest line written by a running task since `since` (ms).
 * Looks at this session's terminal logs, live subagent sessions, and files
 * the running command redirects or tees into.
 */
export async function latestTaskLine(sessionId: string | null, hints: string, since: number): Promise<string | null> {
  if (!sessionId) return null
  const dir = await findSession(sessionId)
  if (!dir) return null
  const paths: string[] = []
  for (const session of [dir, ...await childSessionDirs(dir)]) {
    paths.push(...await terminalLogs(session))
  }
  paths.push(...outputPathsFromText(hints, await sessionCwd(dir)))
  return newestLine(paths, since)
}
