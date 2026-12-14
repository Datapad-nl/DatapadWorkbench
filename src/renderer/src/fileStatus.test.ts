import { expect, it } from 'vitest'
import { changeLabel, indexChanges, letter } from './fileStatus'

it('counts changed descendants at each level, once per file', () => {
  const files = [
    { path: 'src/a/test.ts', oldPath: null, staged: 'modified', unstaged: 'modified' },
    { path: 'src/b/test.ts', oldPath: null, staged: null, unstaged: 'untracked' }
  ] as const
  const { byPath, folders } = indexChanges([...files])
  expect(folders.get('src')).toBe(2)
  expect(folders.get('src/a')).toBe(1)
  expect(byPath.get('src/b/test.ts')).toEqual(files[1])
  expect(changeLabel(files[0])).toBe('Staged modified · Unstaged modified')
  expect(letter('untracked')).toBe('?')
  expect(letter('conflict')).toBe('U')
})
