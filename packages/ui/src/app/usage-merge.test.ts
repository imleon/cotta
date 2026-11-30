import { describe, expect, it } from 'vitest'
import { mergeDailyUsage, mergeUsage } from './usage-overview'

const usage = (input: number, cacheRead: number, sessions: number) => ({
  range: '30d' as const,
  timeZone: 'UTC',
  totals: { totalTokens: input + 10, inputTokens: input, outputTokens: 10, cacheReadTokens: cacheRead, cacheHitRate: input ? cacheRead / input : 0, sessions, userMessages: sessions * 2 },
})

const day = (date: string, total: number) => ({ date, uncachedInputTokens: total, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, totalTokens: total })

describe('usage across machines', () => {
  it('adds the totals up and takes the cache hit rate over the sum', () => {
    expect(mergeUsage([usage(100, 50, 1), usage(300, 250, 2)])?.totals).toEqual({
      totalTokens: 420,
      inputTokens: 400,
      outputTokens: 20,
      cacheReadTokens: 300,
      cacheHitRate: 0.75,
      sessions: 3,
      userMessages: 6,
    })
    expect(mergeUsage([])).toBeUndefined()
  })

  it('adds the days up date by date', () => {
    const merged = mergeDailyUsage([
      { days: 2, timeZone: 'UTC', daily: [day('2026-11-29', 1), day('2026-11-30', 2)] },
      { days: 2, timeZone: 'UTC', daily: [day('2026-11-29', 10), day('2026-11-30', 20)] },
    ])
    expect(merged?.daily.map((entry) => [entry.date, entry.totalTokens])).toEqual([
      ['2026-11-29', 11],
      ['2026-11-30', 22],
    ])
  })
})
