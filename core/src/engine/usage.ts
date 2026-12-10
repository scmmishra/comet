import type { ContextTokenBreakdown, PlanUsage, UsageWindow } from "@comet/protocol"

export const DEFAULT_USAGE_INTERVAL_MS = 60_000

export const clampPercent = (percent: number): number => Math.min(100, Math.max(0, percent))

export const nonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0

export function makeTokenBreakdown(fields: {
  readonly inputTokens: number
  readonly cachedInputTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens: number
  readonly reasoningTokens?: number
  readonly costUsd?: number
}): ContextTokenBreakdown | undefined {
  const inputTokens = nonNegative(fields.inputTokens)
  const cachedInputTokens = Math.min(nonNegative(fields.cachedInputTokens), inputTokens)
  const cacheWriteTokens = nonNegative(fields.cacheWriteTokens)
  const outputTokens = nonNegative(fields.outputTokens)
  const reasoningTokens = nonNegative(fields.reasoningTokens)
  const costUsd = nonNegative(fields.costUsd)
  if (inputTokens === 0 && outputTokens === 0 && costUsd === 0) return undefined
  return {
    inputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(costUsd > 0 ? { costUsd } : {}),
  }
}

export const makePlanUsage = (windows: readonly UsageWindow[]): PlanUsage | undefined =>
  windows.length ? { windows: windows as [UsageWindow, ...UsageWindow[]] } : undefined

export const resetIsoFromSeconds = (epochSeconds: number | null | undefined): string | undefined =>
  typeof epochSeconds === "number" && epochSeconds > 0 ? new Date(epochSeconds * 1000).toISOString() : undefined

export class UsagePoller<T> {
  private lastStartedAt: number | undefined
  private hasValue = false
  private value!: T
  private inflight: Promise<T> | undefined

  constructor(
    private readonly fetchValue: () => Promise<T>,
    private readonly onValue: (value: T) => void,
    private readonly intervalMs = DEFAULT_USAGE_INTERVAL_MS,
  ) {}

  async refresh(): Promise<void> {
    if (this.inflight) {
      await this.inflight
      if (this.hasValue) this.onValue(this.value)
      return
    }
    const now = Date.now()
    if (this.lastStartedAt === undefined || now - this.lastStartedAt >= this.intervalMs) {
      this.lastStartedAt = now
      this.inflight = this.fetchValue().finally(() => {
        this.inflight = undefined
      })
      const next = await this.inflight
      this.value = next
      this.hasValue = true
    }
    if (this.hasValue) this.onValue(this.value)
  }

  set(value: T) {
    this.value = value
    this.hasValue = true
    this.onValue(value)
  }
}
