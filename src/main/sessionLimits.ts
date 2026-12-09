/**
 * Every live session holds an agent process of its own inside the agent (Claude Code's with its MCP
 * servers), until it is closed. This decides which live sessions to close, and which processes a quit
 * must end after the agent that started them.
 */

export type LiveSession = { id: string; lastActive: number }

export type SessionLimits = {
  /** A session without activity this long is closed. */
  idleMs: number
  /** At most this many live sessions. */
  max: number
  /** Sessions about to be opened or loaded, which need room under `max`. */
  incoming?: number
}

/**
 * The sessions to close at `now`: those idle for `idleMs`, then the least recently used ones until
 * the rest and the incoming fit under `max`. A busy session is never closed: when all are busy, the
 * cap is exceeded rather than work lost.
 */
export function sessionsToClose(
  sessions: LiveSession[],
  busy: ReadonlySet<string>,
  now: number,
  limits: SessionLimits
): string[] {
  const free = sessions.filter((session) => !busy.has(session.id)).sort((a, b) => a.lastActive - b.lastActive)
  const idle = free.filter((session) => now - session.lastActive >= limits.idleMs)
  const over = sessions.length - idle.length + (limits.incoming ?? 0) - limits.max
  const lru = free.filter((session) => !idle.includes(session)).slice(0, Math.max(0, over))
  return [...idle, ...lru].map((session) => session.id)
}

/** The pids below `roots` in `ps -axo pid=,ppid=` output, children before their own children. */
export function descendantPids(psOutput: string, roots: number[]): number[] {
  const children = new Map<number, number[]>()
  for (const line of psOutput.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)/)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const found: number[] = []
  const queue = [...roots]
  while (queue.length > 0) {
    for (const child of children.get(queue.shift() as number) ?? []) {
      if (found.includes(child) || roots.includes(child)) continue
      found.push(child)
      queue.push(child)
    }
  }
  return found
}
