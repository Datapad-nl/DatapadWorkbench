import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { lastLine, latestTaskLine } from './taskProgress'

describe('lastLine', () => {
  it('drops terminal colour codes from the line it reports', () => {
    const log = 'Signed in\n\x1b[1minbox\x1b[0m Inbox unread \x1b[33m0\x1b[39m total \x1b[33m19074\x1b[39m\n'
    expect(lastLine(log)).toBe('inbox Inbox unread 0 total 19074')
  })

  it('drops title escapes and skips lines that were only codes', () => {
    expect(lastLine('done\n\x1b]0;title\x07\x1b[2K\n')).toBe('done')
  })
})

it('skips blank logs and finds a session again after it moves', async () => {
  const home = await mkdtemp(join(tmpdir(), 'task-progress-'))
  vi.stubEnv('GROK_HOME', home)
  try {
    const project = join(home, 'sessions', 'project')
    const dir = join(project, 'session')
    await mkdir(join(dir, 'terminal'), { recursive: true })
    await writeFile(join(dir, 'summary.json'), '{}')
    await writeFile(join(dir, 'terminal', 'one.log'), 'first\nsecond\n')
    await writeFile(join(dir, 'terminal', 'two.log'), '  \n')
    expect(await latestTaskLine('session', '', 0)).toBe('second')
    await rename(project, join(home, 'sessions', 'moved'))
    expect(await latestTaskLine('session', '', 0)).toBe('second')
    expect(await latestTaskLine('session', '', Date.now() + 10000)).toBeNull()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
