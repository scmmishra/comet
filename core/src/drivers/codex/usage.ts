import type { PlanUsage, UsageWindow } from "@comet/protocol"
import { clampPercent, DEFAULT_USAGE_INTERVAL_MS, makePlanUsage, resetIsoFromSeconds, UsagePoller } from "../../engine/usage"
import type { AccountRead, RateLimitSnapshot } from "./protocol"
import type { AppServer } from "./server"

const PLAN_LIMIT = "codex", DAY_MINS = 24 * 60, MONTH_MINS = 30 * DAY_MINS
const NAMED_WINDOWS: Record<number, string> = { 300: "Session", 10080: "This week", [MONTH_MINS]: "This month" }
const MONTHLY_PLANS = new Set(["free", "go"])

export class Usage {
  private snapshot?: RateLimitSnapshot
  private readonly poller: UsagePoller<PlanUsage | undefined>

  constructor(private readonly server: AppServer, publish: (usage: PlanUsage | undefined) => void, intervalMs = DEFAULT_USAGE_INTERVAL_MS) {
    this.poller = new UsagePoller(() => this.read(), publish, intervalMs)
    server.on<{ rateLimits: RateLimitSnapshot }>("account/rateLimits/updated", ({ rateLimits: r }) => {
      if (r.limitId !== null && r.limitId !== PLAN_LIMIT) return
      const p = this.snapshot
      this.snapshot = { limitId: r.limitId ?? p?.limitId ?? null, planType: r.planType ?? p?.planType ?? null, primary: r.primary ?? p?.primary ?? null, secondary: r.secondary ?? p?.secondary ?? null }
      this.poller.set(planUsage(this.snapshot))
    })
  }

  get expired(): boolean {
    const now = Date.now()
    return this.poller.current?.windows.some((w) => w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now) ?? false
  }
  refresh = () => this.poller.refresh()
  clear() { this.snapshot = undefined; if (this.poller.current !== undefined) this.poller.set(undefined) }

  private async read(): Promise<PlanUsage | undefined> {
    const { account, requiresOpenaiAuth } = await this.server.request<AccountRead>("account/read", { refreshToken: false }, { keepAlive: false })
    if (!requiresOpenaiAuth || account?.type !== "chatgpt") return (this.snapshot = undefined)
    const read = await this.server.request<{ rateLimits: RateLimitSnapshot; rateLimitsByLimitId?: Readonly<Record<string, RateLimitSnapshot>> | null }>("account/rateLimits/read", undefined, { keepAlive: false })
    this.snapshot = read.rateLimitsByLimitId?.[PLAN_LIMIT] ?? read.rateLimits
    return planUsage(this.snapshot)
  }
}

export const planUsage = (limits: RateLimitSnapshot): PlanUsage | undefined =>
  makePlanUsage((["primary", "secondary"] as const).flatMap((id): UsageWindow[] => {
    const w = limits[id]
    if (!w) return []
    const mins = id === "primary" && !w.windowDurationMins && MONTHLY_PLANS.has(limits.planType ?? "") ? MONTH_MINS : w.windowDurationMins
    const [count, unit] = !mins ? [0, ""] : mins % DAY_MINS === 0 ? [mins / DAY_MINS, "day"] : [Math.round(mins / 60), "hour"]
    const resetsAt = resetIsoFromSeconds(w.resetsAt)
    return [{ id, label: !mins ? "Usage" : NAMED_WINDOWS[mins] ?? `${count} ${unit}${count === 1 ? "" : "s"}`, percent: clampPercent(w.usedPercent), ...(resetsAt ? { resetsAt } : {}) }]
  }))
