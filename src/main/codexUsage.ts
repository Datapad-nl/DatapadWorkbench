import type { ClaudeUsage } from '../shared/types'
import { fetchCodexQuota } from './acp'
import { getCodexCliInfo } from './codexCli'

const TTL_MS = 60_000
const RETRY_MS = 30_000

let cached: { at: number; usage: ClaudeUsage } | null = null
let inflight: Promise<ClaudeUsage> | null = null
let failed: { at: number; error: unknown } | null = null

/** A meter's window as the usage rows name it: `PT5H` is the 5-hour limit, `P7D` the weekly one. */
function windowLabel(window: unknown, meterId: string): string {
  if (window === 'PT5H') return '5-hour'
  if (window === 'P7D') return 'Weekly'
  const hours = typeof window === 'string' ? window.match(/^PT(\d+)H$/)?.[1] : undefined
  if (hours) return `${hours}-hour`
  const days = typeof window === 'string' ? window.match(/^P(\d+)D$/)?.[1] : undefined
  if (days) return `${days}-day`
  return meterId
}

function resetsLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return null
  return at.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/**
 * Plan limits from the Codex adapter's `quota/status`: the meters of the `codex` pool, which
 * are the plan's 5-hour and weekly limits. The credits pool is left out.
 */
export function parseCodexQuota(raw: unknown, plan: string | null): ClaudeUsage {
  const pools = raw && typeof raw === 'object' ? (raw as { pools?: unknown }).pools : null
  const pool = Array.isArray(pools)
    ? (pools as Array<{ poolId?: unknown; meters?: unknown }>).find((item) => item?.poolId === 'codex')
    : undefined
  const meters = Array.isArray(pool?.meters) ? (pool.meters as Array<Record<string, unknown>>) : []
  const limits: ClaudeUsage['limits'] = meters.flatMap((meter) => {
    const used = meter?.usedPercent
    if (typeof used !== 'number' || !Number.isFinite(used)) return []
    const meterId = typeof meter.meterId === 'string' ? meter.meterId : 'Limit'
    return [
      {
        label: windowLabel(meter.window, meterId),
        usedPercent: Math.min(100, Math.max(0, used)),
        resets: resetsLabel(meter.resetsAt)
      }
    ]
  })
  return { plan, limits }
}

export async function fetchCodexUsage(): Promise<ClaudeUsage> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.usage
  if (inflight) return inflight
  // After a failure, wait before asking again. Until then, the last good value stands in.
  if (failed && Date.now() - failed.at < RETRY_MS) {
    if (cached) return cached.usage
    throw failed.error
  }
  inflight = Promise.all([fetchCodexQuota(), getCodexCliInfo().catch(() => null)])
    .then(([raw, info]) => {
      const usage = parseCodexQuota(raw, info?.subscription ?? null)
      if (usage.limits.length === 0) throw new Error('Codex did not report plan limits.')
      cached = { at: Date.now(), usage }
      failed = null
      return usage
    })
    .catch((error: unknown) => {
      failed = { at: Date.now(), error }
      if (cached) return cached.usage
      throw error
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}
