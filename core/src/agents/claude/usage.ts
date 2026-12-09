import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk"
import type { PlanUsage, UsageWindow } from "@comet/protocol"
import { homedir } from "node:os"
import { probe } from "./probe"

/** Plan usage is probed at most this often. Sessions' rate-limit events keep it current in between. */
const PROBE_INTERVAL_MS = 60_000

/** The plan's windows, which Comet shows first, in this order. */
const WINDOWS = [
  { id: "five_hour", label: "Session" },
  { id: "seven_day", label: "This week" },
] as const satisfies readonly Pick<UsageWindow, "id" | "label">[]
/** A model's own weekly window, which can run out while the plan's weekly window has room. Its id is T3 Code's. */
const MODEL_WINDOW = "seven_day_"
/** The month's extra usage, which Comet shows last. */
const EXTRA_USAGE = { id: "extra_usage", label: "Extra usage" } as const
/** A rate-limit event names a model's weekly window by this type. It means the first model the usage read lists, as T3 Code reads it. */
const OVERAGE_INCLUDED = "seven_day_overage_included"

type RateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>

/** The account's plan usage. It reads the same from any folder, so it is read from the home folder. */
export class Usage {
  private usage?: PlanUsage
  private probedAt = 0

  constructor(private readonly publish: (usage: PlanUsage | undefined) => void) {}

  /** Probes again unless a probe ran in the last minute, then reports the reading. */
  async refresh() {
    if (Date.now() - this.probedAt >= PROBE_INTERVAL_MS) {
      this.probedAt = Date.now()
      this.usage = (await probeUsage(homedir())) ?? this.usage
    }
    this.publish(this.usage)
  }

  /** Takes a rate-limit event, which a session receives during a turn. */
  rateLimit(info: SDKRateLimitInfo) {
    this.usage = applyRateLimit(this.usage, info)
    this.publish(this.usage)
  }
}

/**
 * Reads plan usage through the SDK's usage call. The call is marked experimental, so a failure only
 * means no reading. skipBehaviors avoids a scan of local transcripts that only the /usage screen needs.
 */
function probeUsage(dir: string): Promise<PlanUsage | undefined> {
  return probe(dir, async (running) => usageFromResponse(await running.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })), { skipConnectors: true })
}

/** The usage response's percentages are already 0–100. */
export function usageFromResponse(response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">): PlanUsage | undefined {
  const limits = response.rate_limits
  if (!response.rate_limits_available || !limits) return undefined
  const plan = WINDOWS.flatMap(({ id, label }) => {
    const window = limits[id]
    return typeof window?.utilization === "number" ? [usageWindow(id, label, window.utilization, window.resets_at)] : []
  })
  const models = (limits.model_scoped ?? []).flatMap((window) =>
    typeof window.utilization === "number" ? [usageWindow(modelWindowId(window.display_name), `This week · ${window.display_name}`, window.utilization, window.resets_at)] : [],
  )
  const extra = extraUsagePercent(limits.extra_usage)
  return planUsage([...plan, ...models, ...(extra === undefined ? [] : [{ ...EXTRA_USAGE, percent: clamp(extra) }])])
}

/** Updates a reading from a rate-limit event. Its utilization is 0–1. Other limit types are not shown. */
export function applyRateLimit(current: PlanUsage | undefined, info: SDKRateLimitInfo): PlanUsage | undefined {
  const windows = current?.windows ?? []
  const shown = info.rateLimitType === OVERAGE_INCLUDED ? windows.find((window) => window.id.startsWith(MODEL_WINDOW)) : WINDOWS.find((window) => window.id === info.rateLimitType)
  if (!shown || typeof info.utilization !== "number") return current
  const window = usageWindow(shown.id, shown.label, info.utilization * 100, info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : undefined)
  if (windows.some((found) => found.id === window.id)) return planUsage(windows.map((found) => (found.id === window.id ? window : found)))
  return planUsage([...windows, window].sort((a, b) => rank(a.id) - rank(b.id)))
}

const usageWindow = (id: string, label: string, percent: number, resetsAt?: string | null): UsageWindow => ({ id, label, percent: clamp(percent), ...(resetsAt ? { resetsAt } : {}) })

const modelWindowId = (model: string) => `${MODEL_WINDOW}${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`

/** Where a window goes: the plan's windows, then the models', then extra usage. */
function rank(id: string) {
  const plan = WINDOWS.findIndex((window) => window.id === id)
  if (plan >= 0) return plan
  return id === EXTRA_USAGE.id ? WINDOWS.length + 1 : WINDOWS.length
}

/** How much of the month's extra usage is spent. Credits against the limit are exact, and the utilization is the fallback, as T3 Code reads it. */
function extraUsagePercent(extra: RateLimits["extra_usage"]): number | undefined {
  if (!extra?.is_enabled) return undefined
  const { used_credits: used, monthly_limit: limit } = extra
  if (typeof used === "number" && typeof limit === "number" && used >= 0 && limit > 0) return (used / limit) * 100
  return typeof extra.utilization === "number" ? extra.utilization : undefined
}

/** Usage with no window has nothing to show. */
const planUsage = (windows: UsageWindow[]): PlanUsage | undefined => (windows.length ? { windows: windows as [UsageWindow, ...UsageWindow[]] } : undefined)

const clamp = (percent: number) => Math.min(100, Math.max(0, percent))
