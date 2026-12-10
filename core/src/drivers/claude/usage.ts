import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk"
import type { PlanUsage, UsageWindow } from "@comet/protocol"
import { homedir } from "node:os"
import { clampPercent, makePlanUsage, resetIsoFromSeconds, UsagePoller } from "../../engine/usage"
import { probe } from "./probe"

const PROBE_INTERVAL_MS = 60_000

const WINDOWS = [
  { id: "five_hour", label: "Session" },
  { id: "seven_day", label: "This week" },
] as const satisfies readonly Pick<UsageWindow, "id" | "label">[]
const MODEL_WINDOW = "seven_day_"
const EXTRA_USAGE = { id: "extra_usage", label: "Extra usage" } as const
const OVERAGE_INCLUDED = "seven_day_overage_included"

type RateLimits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>

export type ProbeUsageRun = typeof probe

export class Usage {
  private usage?: PlanUsage
  private readonly poller: UsagePoller<PlanUsage | undefined>

  constructor(
    private readonly publish: (usage: PlanUsage | undefined) => void,
    readProbe: (() => Promise<{ readonly usage: PlanUsage | undefined } | undefined>) | ProbeUsageRun = probe,
  ) {
    const fetchReading =
      readProbe.length === 0 && readProbe !== probe
        ? (readProbe as () => Promise<{ readonly usage: PlanUsage | undefined } | undefined>)
        : () => probeUsage(homedir(), readProbe as ProbeUsageRun)
    this.poller = new UsagePoller(
      async () => {
        const read = await fetchReading()
        return read ? read.usage : this.usage
      },
      (usage) => {
        this.usage = usage
        this.publish(usage)
      },
      PROBE_INTERVAL_MS,
    )
  }

  async refresh() {
    await this.poller.refresh()
  }

  rateLimit(info: SDKRateLimitInfo) {
    const next = applyRateLimit(this.usage, info)
    if (next === this.usage) return
    this.usage = next
    this.poller.set(next)
  }

  clear() {
    if (this.usage === undefined) return
    this.usage = undefined
    this.poller.set(undefined)
  }
}

async function probeUsage(dir: string, runProbe: ProbeUsageRun = probe): Promise<{ readonly usage: PlanUsage | undefined } | undefined> {
  try {
    const response = await runProbe(dir, (running) => running.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), { skipConnectors: true })
    return response ? { usage: usageFromResponse(response) } : undefined
  } catch {
    return undefined
  }
}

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
  return makePlanUsage([...plan, ...models, ...(extra === undefined ? [] : [{ ...EXTRA_USAGE, percent: clampPercent(extra) }])])
}

export function applyRateLimit(current: PlanUsage | undefined, info: SDKRateLimitInfo): PlanUsage | undefined {
  const windows = current?.windows ?? []
  const shown = info.rateLimitType === OVERAGE_INCLUDED ? windows.find((window) => window.id.startsWith(MODEL_WINDOW)) : WINDOWS.find((window) => window.id === info.rateLimitType)
  if (!shown || typeof info.utilization !== "number") return current
  const window = usageWindow(shown.id, shown.label, info.utilization * 100, resetIsoFromSeconds(info.resetsAt))
  if (windows.some((found) => found.id === window.id)) return makePlanUsage(windows.map((found) => (found.id === window.id ? window : found)))
  return makePlanUsage([...windows, window].sort((a, b) => rank(a.id) - rank(b.id)))
}

const usageWindow = (id: string, label: string, percent: number, resetsAt?: string | null): UsageWindow => ({ id, label, percent: clampPercent(percent), ...(resetsAt ? { resetsAt } : {}) })

const modelWindowId = (model: string) => `${MODEL_WINDOW}${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`

function rank(id: string) {
  const plan = WINDOWS.findIndex((window) => window.id === id)
  if (plan >= 0) return plan
  return id === EXTRA_USAGE.id ? WINDOWS.length + 1 : WINDOWS.length
}

function extraUsagePercent(extra: RateLimits["extra_usage"]): number | undefined {
  if (!extra?.is_enabled) return undefined
  const { used_credits: used, monthly_limit: limit } = extra
  if (typeof used === "number" && typeof limit === "number" && used >= 0 && limit > 0) return (used / limit) * 100
  return typeof extra.utilization === "number" ? extra.utilization : undefined
}
