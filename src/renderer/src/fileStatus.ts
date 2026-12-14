import type { GitChangeKind, GitFile } from '../../shared/types'

export function letter(kind: GitChangeKind | null): string {
  if (kind === 'conflict') return 'U'
  if (kind === 'untracked') return '?'
  if (kind === 'added') return 'A'
  if (kind === 'deleted') return 'D'
  if (kind === 'renamed') return 'R'
  if (kind === 'copied') return 'C'
  if (kind === 'modified') return 'M'
  return ''
}

export function indexChanges(files: GitFile[]) {
  const byPath = new Map<string, GitFile>()
  const folders = new Map<string, number>()
  for (const file of files) {
    byPath.set(file.path, file)
    for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i + 1)) {
      const folder = file.path.slice(0, i)
      folders.set(folder, (folders.get(folder) ?? 0) + 1)
    }
  }
  return { byPath, folders }
}

export function changeLabel(file: GitFile): string {
  if (file.staged === 'conflict' || file.unstaged === 'conflict') return 'Merge conflict'
  return [
    file.oldPath && 'From ' + file.oldPath,
    file.staged && 'Staged ' + file.staged,
    file.unstaged === 'untracked' ? 'Untracked' : file.unstaged && 'Unstaged ' + file.unstaged
  ].filter(Boolean).join(' · ')
}

export function changeColor(file: GitFile) {
  switch (file.unstaged ?? file.staged) {
    case 'deleted':
    case 'conflict': return 'text-diff-del'
    case 'added':
    case 'untracked':
    case 'copied': return 'text-diff-add'
    default: return 'text-accent'
  }
}
