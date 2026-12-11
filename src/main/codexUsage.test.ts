import { describe, expect, it, vi } from 'vitest'

vi.mock('./acp', () => ({ fetchCodexQuota: async () => ({}) }))
vi.mock('./codexCli', () => ({ getCodexCliInfo: async () => ({ signedIn: true, subscription: 'plus', email: null }) }))

import { parseCodexQuota } from './codexUsage'

const resets = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

describe('Codex plan limits from quota/status', () => {
  it("shows the codex pool's 5-hour and weekly meters, and leaves the credits out", () => {
    const raw = {
      pools: [
        {
          poolId: 'codex',
          meters: [
            { meterId: 'primary', window: 'PT5H', usedPercent: 12.5, resetsAt: '2026-12-12T15:00:00Z' },
            { meterId: 'secondary', window: 'P7D', usedPercent: 40, resetsAt: '2026-12-16T09:30:00Z' }
          ]
        },
        { poolId: 'credits', meters: [{ meterId: 'balance', usedPercent: 99 }] }
      ]
    }
    expect(parseCodexQuota(raw, 'plus')).toEqual({
      plan: 'plus',
      limits: [
        { label: '5-hour', usedPercent: 12.5, resets: resets('2026-12-12T15:00:00Z') },
        { label: 'Weekly', usedPercent: 40, resets: resets('2026-12-16T09:30:00Z') }
      ]
    })
  })

  it('names other windows by their length, and keeps the percentage between 0 and 100', () => {
    const raw = {
      pools: [
        {
          poolId: 'codex',
          meters: [
            { meterId: 'a', window: 'PT3H', usedPercent: 130 },
            { meterId: 'b', window: 'P30D', usedPercent: -5, resetsAt: 'not a date' },
            { meterId: 'c', usedPercent: 7 },
            { meterId: 'd', window: 'PT5H' }
          ]
        }
      ]
    }
    expect(parseCodexQuota(raw, null).limits).toEqual([
      { label: '3-hour', usedPercent: 100, resets: null },
      { label: '30-day', usedPercent: 0, resets: null },
      { label: 'c', usedPercent: 7, resets: null }
    ])
  })

  it('has no limits without a codex pool or with an answer of another shape', () => {
    expect(parseCodexQuota({ pools: [{ poolId: 'credits', meters: [] }] }, null).limits).toEqual([])
    expect(parseCodexQuota(null, null).limits).toEqual([])
    expect(parseCodexQuota({ pools: 'none' }, null).limits).toEqual([])
  })
})
