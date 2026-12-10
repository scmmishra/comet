import type { PlanUsage, UsageWindow } from "@comet/protocol"
import { clampPercent, DEFAULT_USAGE_INTERVAL_MS, makePlanUsage, resetIsoFromSeconds, UsagePoller } from "../../engine/usage"
import type { AccountRead, RateLimitSnapshot, RateLimitWindow } from "./protocol"
import type { AppServer } from "./server"

/** The limit of the plan itself. Codex reports others too, such as one model's. */
const PLAN_LIMIT = "codex"
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const MINUTES_PER_MONTH = 30 * MINUTES_PER_DAY
/** Windows Comet names in words, by their length in minutes. Others are named by their length. */
const NAMED_WINDOWS: Record<number, string> = { 300: "Session", 10080: "This week", [MINUTES_PER_MONTH]: "This month" }
/** Plans whose first window is a month, as T3 Code found. Codex may send that window with no length. */
const MONTHLY_PLANS = new Set(["free", "go"])

/**
 * The account's plan usage. A read asks Codex for its limits, throttled via `UsagePoller`, and Codex's
 * rate-limit updates keep it current between reads. An update may leave a window out, which keeps what Comet last knew of it.
 */
export class Usage {
  private snapshot?: RateLimitSnapshot
  private usage?: PlanUsage
  private readonly poller: UsagePoller<PlanUsage | undefined>

  constructor(
    private readonly server: AppServer,
    private readonly publish: (usage: PlanUsage | undefined) => void,
    intervalMs = DEFAULT_USAGE_INTERVAL_MS,
  ) {
    this.poller = new UsagePoller(
      () => this.read(),
      (usage) => {
        this.usage = usage
        this.publish(usage)
      },
      intervalMs,
    )
    server.on<{ rateLimits: RateLimitSnapshot }>("account/rateLimits/updated", ({ rateLimits }) => this.update(rateLimits))
  }

  /** Reads again unless a read started within the throttle interval, then reports the reading. */
  async refresh() {
    await this.poller.refresh()
  }

  /** Drops cached limits and reading (such as on sign-out) without spamming when already undefined. */
  clear() {
    this.snapshot = undefined
    if (this.usage === undefined) return
    this.poller.set(undefined)
  }

  /**
   * Reads the limits, for a ChatGPT plan that Codex's requests go to. An API key or another model provider
   * has no plan to show, as T3 Code found, so Comet does not ask.
   */
  private async read(): Promise<PlanUsage | undefined> {
    const { account, requiresOpenaiAuth } = await this.server.request<AccountRead>("account/read", { refreshToken: false })
    if (!requiresOpenaiAuth || account?.type !== "chatgpt") {
      this.snapshot = undefined
      return undefined
    }
    const read = await this.server.request<{ rateLimits: RateLimitSnapshot; rateLimitsByLimitId?: Readonly<Record<string, RateLimitSnapshot>> | null }>("account/rateLimits/read")
    this.snapshot = read.rateLimitsByLimitId?.[PLAN_LIMIT] ?? read.rateLimits
    return planUsage(this.snapshot)
  }

  /** Codex sends updates for other limits too, such as one model's. Comet shows only the plan's. An update with no id is the plan's. */
  private update(rateLimits: RateLimitSnapshot) {
    if (rateLimits.limitId !== null && rateLimits.limitId !== PLAN_LIMIT) return
    this.snapshot = mergeLimits(this.snapshot, rateLimits)
    this.poller.set(planUsage(this.snapshot))
  }
}

/** Takes an update into the limits Comet knows. A window the update leaves out keeps its last reading. */
function mergeLimits(current: RateLimitSnapshot | undefined, update: RateLimitSnapshot): RateLimitSnapshot {
  return {
    limitId: update.limitId ?? current?.limitId ?? null,
    planType: update.planType ?? current?.planType ?? null,
    primary: update.primary ?? current?.primary ?? null,
    secondary: update.secondary ?? current?.secondary ?? null,
  }
}

/** Codex's limits as Comet's usage windows. Limits with no window have nothing to show. */
export function planUsage(limits: RateLimitSnapshot): PlanUsage | undefined {
  const windows = (["primary", "secondary"] as const).flatMap((id) => {
    const window = limits[id]
    if (!window) return []
    const monthly = id === "primary" && !window.windowDurationMins && MONTHLY_PLANS.has(limits.planType ?? "")
    return [usageWindow(id, monthly ? { ...window, windowDurationMins: MINUTES_PER_MONTH } : window)]
  })
  return makePlanUsage(windows)
}

function usageWindow(id: string, window: RateLimitWindow): UsageWindow {
  const resetsAt = resetIsoFromSeconds(window.resetsAt)
  return {
    id,
    label: windowLabel(window.windowDurationMins),
    percent: clampPercent(window.usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

/** A window by its length: "Session" for five hours, "This week", else "6 hours" or "2 days". */
function windowLabel(minutes: number | null): string {
  if (!minutes) return "Usage"
  if (NAMED_WINDOWS[minutes]) return NAMED_WINDOWS[minutes]
  if (minutes % MINUTES_PER_DAY === 0) return plural(minutes / MINUTES_PER_DAY, "day")
  return plural(Math.round(minutes / MINUTES_PER_HOUR), "hour")
}

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`
