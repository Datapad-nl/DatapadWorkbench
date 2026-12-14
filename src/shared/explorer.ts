import type { GitFile } from './types'

export type ExplorerStatus = { branch: string | null; files: GitFile[] }
export type FileScope = { projectId: string; chatId?: string }
export type FileEntry = { name: string; directory: boolean }
export type FileEdit = { original: string; content: string }

const imageTypes = new Map([
  ['png', 'png'], ['apng', 'apng'], ['jpg', 'jpeg'], ['jpeg', 'jpeg'], ['gif', 'gif'],
  ['webp', 'webp'], ['avif', 'avif'], ['bmp', 'bmp'], ['ico', 'x-icon'], ['svg', 'svg+xml']
])

export function imageMime(path: string): string | undefined {
  const format = imageTypes.get(/\.([^./]+)$/.exec(path)?.[1].toLowerCase() ?? '')
  return format && 'image/' + format
}

export function editorLanguage(path: string) {
  if (/\.(md|markdown|mdown)$/i.test(path)) return 'Markdown'
  if (/\.[cm]?tsx?$/i.test(path)) return 'TypeScript'
  if (/\.[cm]?jsx?$/i.test(path)) return 'JavaScript'
  return undefined
}
