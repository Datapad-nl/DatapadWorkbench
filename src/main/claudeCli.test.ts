import { describe, expect, it, vi } from 'vitest'

const stub = vi.hoisted(() => ({
  replies: [] as string[],
  calls: 0,
  // What `--version` prints for the user's install (CLAUDE_BIN) and for the bundled one; empty is no answer.
  versions: { installed: '', bundled: '' },
  updates: 0,
  onUpdate: () => {}
}))
vi.mock('child_process', () => ({
  execFile: (file: string, args: string[], _opts: unknown, done: (error: Error | null, stdout: string) => void) => {
    if (args[0] === '--version') {
      const out = file === process.env.CLAUDE_BIN ? stub.versions.installed : stub.versions.bundled
      setTimeout(() => done(out ? null : new Error('no answer'), out), 0)
      return
    }
    if (args[0] === 'update') {
      stub.updates += 1
      stub.onUpdate()
      setTimeout(() => done(null, ''), 0)
      return
    }
    stub.calls += 1
    const stdout = stub.replies.shift() ?? ''
    // A timed-out probe is killed with nothing printed.
    setTimeout(() => done(stdout ? null : new Error('timed out'), stdout), 0)
  }
}))

const forked = vi.hoisted(() => ({
  calls: [] as Array<{ script: string; args: string[]; env: NodeJS.ProcessEnv }>,
  posted: [] as Array<string | null>,
  child: null as null | import('events').EventEmitter
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  const { PassThrough } = await import('stream')
  return {
    app: { getAppPath: () => process.cwd() },
    utilityProcess: {
      fork: (script: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        forked.calls.push({ script, args, env: options.env })
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          postMessage: (data: string | null) => forked.posted.push(data),
          kill: () => {
            child.emit('exit', 0)
            return true
          }
        })
        forked.child = child
        return child
      }
    }
  }
})

import { getClaudeCliInfo, startClaudeAdapter } from './claudeCli'

describe('Claude sign-in probe', () => {
  it('asks again after a probe that gave no answer, and keeps a signed-in run off the API key', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    stub.replies = ['', JSON.stringify({ loggedIn: true, subscriptionType: 'max', email: null })]

    expect((await getClaudeCliInfo()).signedIn).toBe(false)
    await startClaudeAdapter()
    expect(stub.calls).toBe(2)
    expect(forked.calls[0].env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(forked.calls[0].env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})

describe('Claude adapter in a utility process', () => {
  it('runs the adapter through the host script and feeds its stdin over the parent port', async () => {
    forked.calls.length = 0
    forked.posted.length = 0
    const proc = await startClaudeAdapter()
    expect(forked.calls[0].script).toMatch(/claude-acp-host\.mjs$/)
    expect(forked.calls[0].args[0]).toMatch(/claude-agent-acp[\\/]dist[\\/]index\.js$/)

    // Input written before the process has started waits for it.
    proc.stdin.write('{"id":1}\n')
    expect(forked.posted).toEqual([])
    forked.child?.emit('spawn')
    expect(forked.posted).toEqual(['{"id":1}\n'])
    await new Promise<void>((resolve) => proc.stdin.end(resolve))
    expect(forked.posted).toEqual(['{"id":1}\n', null])

    const exited = new Promise<void>((resolve) => proc.on('exit', resolve))
    expect(proc.killed).toBe(false)
    expect(proc.kill()).toBe(true)
    await exited
    expect(proc.killed).toBe(true)
    expect(proc.kill()).toBe(false)
  })

  it('kills a process stopped before it started once it starts, and reports a fatal error', async () => {
    const proc = await startClaudeAdapter()
    const child = forked.child as import('events').EventEmitter & { kill: () => boolean }
    let kills = 0
    const kill = child.kill
    child.kill = () => {
      kills += 1
      return kill()
    }
    proc.stdin.write('{"id":1}\n')
    expect(proc.kill()).toBe(true)
    expect(kills).toBe(0)
    forked.posted.length = 0
    child.emit('spawn')
    expect(kills).toBe(1)
    expect(forked.posted).toEqual([])

    const second = await startClaudeAdapter()
    const errors: Error[] = []
    second.on('error', (error) => errors.push(error))
    forked.child?.emit('error', 'FatalError', 'adapter.js:1')
    expect(errors.map((error) => error.message)).toEqual(['FatalError at adapter.js:1'])
  })
})

describe('Claude Code newer than the bundled one', () => {
  const start = async (): Promise<NodeJS.ProcessEnv> => {
    vi.resetModules()
    const { startClaudeAdapter: begin } = await import('./claudeCli')
    forked.calls.length = 0
    await begin()
    return forked.calls[0].env
  }
  const versions = (installed: string, bundled: string): void => {
    stub.versions = { installed, bundled }
  }

  it('is used when its version is newer, compared per number', async () => {
    process.env.CLAUDE_BIN = process.execPath
    delete process.env.CLAUDE_CODE_EXECUTABLE
    versions('2.1.1000 (Claude Code)', '2.1.353 (Claude Code)')
    expect((await start()).CLAUDE_CODE_EXECUTABLE).toBe(process.execPath)
  })

  it('is left unused when older, equal, unanswered or unreadable', async () => {
    process.env.CLAUDE_BIN = process.execPath
    delete process.env.CLAUDE_CODE_EXECUTABLE
    for (const [installed, bundled] of [
      ['2.1.326 (Claude Code)', '2.1.353 (Claude Code)'],
      ['2.1.353 (Claude Code)', '2.1.353 (Claude Code)'],
      ['2.1.9 (Claude Code)', '2.1.10 (Claude Code)'],
      ['', '2.1.353 (Claude Code)'],
      ['2.2.0 (Claude Code)', ''],
      ['not a version', '2.1.353 (Claude Code)']
    ]) {
      versions(installed, bundled)
      expect((await start()).CLAUDE_CODE_EXECUTABLE).toBeUndefined()
    }
  })

  it('is left unused when there is no install, and an executable already named is kept', async () => {
    versions('2.9.0 (Claude Code)', '2.1.353 (Claude Code)')
    process.env.CLAUDE_BIN = '/nonexistent/claude'
    process.env.HOME = '/nonexistent'
    delete process.env.CLAUDE_CODE_EXECUTABLE
    expect((await start()).CLAUDE_CODE_EXECUTABLE).toBeUndefined()

    process.env.CLAUDE_BIN = process.execPath
    process.env.CLAUDE_CODE_EXECUTABLE = '/mine/claude'
    expect((await start()).CLAUDE_CODE_EXECUTABLE).toBe('/mine/claude')
    delete process.env.CLAUDE_CODE_EXECUTABLE
  })
})

describe('Claude Code updates', () => {
  it('runs shortly after start and daily, and tells the app only when the version changed', async () => {
    vi.useFakeTimers()
    process.env.CLAUDE_BIN = process.execPath
    vi.resetModules()
    const { startClaudeUpdates } = await import('./claudeCli')
    stub.updates = 0
    const updated = vi.fn()
    stub.versions = { installed: '2.1.326 (Claude Code)', bundled: '' }
    // The first update installs a newer version; the second finds nothing.
    stub.onUpdate = () => {
      if (stub.updates === 1) stub.versions.installed = '2.1.400 (Claude Code)'
    }
    startClaudeUpdates(updated)
    expect(stub.updates).toBe(0)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(stub.updates).toBe(1)
    expect(updated).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(stub.updates).toBe(2)
    expect(updated).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
    stub.onUpdate = () => {}
  })

  it('does nothing without an install', async () => {
    vi.useFakeTimers()
    process.env.CLAUDE_BIN = '/nonexistent/claude'
    process.env.HOME = '/nonexistent'
    vi.resetModules()
    const { startClaudeUpdates } = await import('./claudeCli')
    stub.updates = 0
    startClaudeUpdates(vi.fn())
    await vi.advanceTimersByTimeAsync(61_000)
    expect(stub.updates).toBe(0)
    vi.useRealTimers()
  })
})
