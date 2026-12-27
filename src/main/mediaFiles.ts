import { existsSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join, normalize, sep } from 'path'
import { fileURLToPath } from 'url'
import { mediaExtension } from '../shared/media'
import { localLinkSrc } from '../shared/fileView'

function inside(root: string, target: string): boolean {
  const base = root.endsWith(sep) ? root : root + sep
  return target === root || target.startsWith(base)
}

function real(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

export function codexImageRoot(
  sessionId: string,
  home = process.env.CODEX_HOME || join(homedir(), '.codex')
): string | null {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) return null
  const base = real(home)
  if (!base) return null
  const dir = join(base, 'generated_images', sessionId)
  // Neither the generated_images directory nor its session folder may redirect to another root.
  return real(dir) === dir ? dir : null
}

function candidatesFor(roots: string[], src: string): string[] {
  if (src.startsWith('file:')) {
    try {
      return [fileURLToPath(src)]
    } catch {
      return []
    }
  }
  if (src === '~' || src.startsWith('~/')) {
    return [join(homedir(), src.slice(2))]
  }
  if (isAbsolute(src)) return [src]
  const rel = src.replace(/^\.\//, '')
  return roots.map((root) => join(root, rel))
}

/**
 * The real file `src` names inside one of `roots`, and the root it is in, when `accept` takes it. A path,
 * encoded or symlinked, that ends outside every root resolves to nothing, as does a directory.
 */
export function resolveRootFile(
  roots: string[],
  rawSrc: string,
  accept: (file: string) => boolean = () => true
): { root: string; file: string } | null {
  const src = rawSrc.trim()
  if (!src || src.length > 4096 || /^(https?:|data:|blob:)/i.test(src)) return null
  const realRoots = roots.map((root) => real(root)).filter((root): root is string => Boolean(root))
  if (realRoots.length === 0) return null
  for (const candidate of candidatesFor(realRoots, src)) {
    const normalized = normalize(candidate)
    if (!existsSync(normalized)) continue
    try {
      if (!statSync(normalized).isFile()) continue
    } catch {
      continue
    }
    const target = real(normalized)
    if (!target || !accept(target)) continue
    const root = realRoots.find((item) => inside(item, target))
    if (!root) continue
    return { root, file: target }
  }
  return null
}

export function resolveMediaFile(roots: string[], rawSrc: string): string | null {
  const src = localLinkSrc(rawSrc) ?? rawSrc
  return resolveRootFile(roots, src, (file) => Boolean(mediaExtension(file)))?.file ?? null
}
