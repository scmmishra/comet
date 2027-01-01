import type { Query, SDKControlGetUsageResponse, SDKRateLimitInfo, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import type { ContextCategory, ContextCategoryKind, ContextReading, ContextTokenBreakdown, PlanUsage, UsageWindow } from "@comet/protocol"
import { homedir } from "node:os"
import { clampPercent, makePlanUsage, makeTokenBreakdown, nonNegative, resetIsoFromSeconds, UsagePoller } from "../../engine/usage"
import { modelLabel } from "./models"
import { probe } from "./runtime"

const WINDOWS = [{ id: "five_hour", label: "Session" }, { id: "seven_day", label: "This week" }] as const
const MODEL_WINDOW = "seven_day_", EXTRA_USAGE = { id: "extra_usage", label: "Extra usage" } as const
const VALID_KINDS = new Set<ContextCategoryKind>(["used", "buffer", "free", "deferred"])
export type ProbeUsageRun = typeof probe
type UsageReader = () => Promise<{ readonly usage: PlanUsage | undefined } | undefined>

export class Usage {
  private readonly poller: UsagePoller<PlanUsage | undefined>
  private activePending?: SDKRateLimitInfo[]
  constructor(private readonly publish: (usage: PlanUsage | undefined) => void, readProbe: UsageReader | ProbeUsageRun = probe) {
    const fetchReading: UsageReader = readProbe.length === 0 && readProbe !== probe ? (readProbe as UsageReader) : async () => {
      try {
        const res = await (readProbe as ProbeUsageRun)(homedir(), (r) => r.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), { skipConnectors: true })
        return res ? { usage: usageFromResponse(res) } : undefined
      } catch { return undefined }
    }
    this.poller = new UsagePoller(async () => {
      const pending: SDKRateLimitInfo[] = []
      this.activePending = pending
      try {
        const read = await fetchReading()
        let base = read ? read.usage : this.poller.current
        for (const info of pending) base = applyRateLimit(base, info)
        return base
      } finally {
        if (this.activePending === pending) this.activePending = undefined
      }
    }, publish)
  }
  refresh = () => this.poller.refresh()
  rateLimit(info: SDKRateLimitInfo) {
    const next = applyRateLimit(this.poller.current, info)
    if (next === this.poller.current) return
    if (this.activePending) { this.activePending.push(info); this.poller.set(next, { invalidateInflight: false }) }
    else this.poller.set(next)
  }
  clear() {
    this.activePending = undefined
    const hadValue = this.poller.current !== undefined
    this.poller.clear()
    if (hadValue) this.publish(undefined)
  }
}

const usageWindow = (id: string, label: string, percent: number, resetsAt?: string | null): UsageWindow => ({ id, label, percent: clampPercent(percent), ...(resetsAt ? { resetsAt } : {}) })
export function usageFromResponse(response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">): PlanUsage | undefined {
  const limits = response.rate_limits
  if (!response.rate_limits_available || !limits) return undefined
  const plan = WINDOWS.flatMap(({ id, label }) => typeof limits[id]?.utilization === "number" ? [usageWindow(id, label, limits[id]!.utilization, limits[id]!.resets_at)] : [])
  const models = (limits.model_scoped ?? []).flatMap((w) => typeof w.utilization === "number" ? [usageWindow(`${MODEL_WINDOW}${w.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, `This week · ${w.display_name}`, w.utilization, w.resets_at)] : [])
  const extra = limits.extra_usage
  const extraPct = !extra?.is_enabled ? undefined
    : typeof extra.used_credits === "number" && typeof extra.monthly_limit === "number" && extra.used_credits >= 0 && extra.monthly_limit > 0 ? (extra.used_credits / extra.monthly_limit) * 100
    : typeof extra.utilization === "number" ? extra.utilization : undefined
  return makePlanUsage([...plan, ...models, ...(extraPct === undefined ? [] : [{ ...EXTRA_USAGE, percent: clampPercent(extraPct) }])])
}
export function applyRateLimit(current: PlanUsage | undefined, info: SDKRateLimitInfo): PlanUsage | undefined {
  const windows = current?.windows ?? []
  const shown = info.rateLimitType === "seven_day_overage_included" ? windows.find((w) => w.id.startsWith(MODEL_WINDOW)) : WINDOWS.find((w) => w.id === info.rateLimitType)
  if (!shown || typeof info.utilization !== "number") return current
  const next = usageWindow(shown.id, shown.label, info.utilization * 100, resetIsoFromSeconds(info.resetsAt))
  const rank = (id: string) => { const i = WINDOWS.findIndex((w) => w.id === id); return i >= 0 ? i : id === EXTRA_USAGE.id ? WINDOWS.length + 1 : WINDOWS.length }
  return makePlanUsage(windows.some((w) => w.id === next.id) ? windows.map((w) => (w.id === next.id ? next : w)) : [...windows, next].sort((a, b) => rank(a.id) - rank(b.id)))
}
export async function readContext(running: Query, total?: ContextTokenBreakdown): Promise<ContextReading> {
  const { percentage: percent, totalTokens: tokens, maxTokens, model, categories: rawCats, autoCompactThreshold: threshold, isAutoCompactEnabled: autoCompactEnabled, apiUsage: api } = await running.getContextUsage({ detail: "summary" })
  const categories: ContextCategory[] = (Array.isArray(rawCats) ? rawCats : [])
    .filter((c) => c && typeof c.name === "string" && typeof c.tokens === "number" && c.tokens > 0 && VALID_KINDS.has(c.kind as ContextCategoryKind))
    .map((c) => ({ ...(typeof c.id === "string" && c.id ? { id: c.id } : {}), name: c.name, tokens: c.tokens, kind: c.kind as ContextCategoryKind }))
  // Anthropic's API reports uncached input separately from cache reads/writes; normalize to total input.
  const last = api ? makeTokenBreakdown({ inputTokens: nonNegative(api.input_tokens) + nonNegative(api.cache_read_input_tokens) + nonNegative(api.cache_creation_input_tokens), cachedInputTokens: nonNegative(api.cache_read_input_tokens), cacheWriteTokens: nonNegative(api.cache_creation_input_tokens), outputTokens: nonNegative(api.output_tokens) }) : undefined
  return {
    percent, tokens, maxTokens, ...(typeof model === "string" && model ? { model: modelLabel(model) } : {}), ...(categories.length ? { categories } : {}),
    ...(typeof threshold === "number" && threshold > 0 ? { autoCompactThreshold: threshold } : {}),
    ...(typeof autoCompactEnabled === "boolean" ? { autoCompactEnabled } : {}), ...(last ? { last } : {}), ...(total ? { total } : {}),
  }
}
export function sessionTotalFromResult(message: SDKResultMessage): ContextTokenBreakdown | undefined {
  let inputTokens = 0, cachedInputTokens = 0, cacheWriteTokens = 0, outputTokens = 0, reasoningTokens = 0, modelCost = 0
  for (const u of Object.values(message.modelUsage ?? {})) {
    if (!u) continue
    const read = nonNegative(u.cacheReadInputTokens), write = nonNegative(u.cacheCreationInputTokens)
    inputTokens += nonNegative(u.inputTokens) + read + write; cachedInputTokens += read; cacheWriteTokens += write
    outputTokens += nonNegative(u.outputTokens); reasoningTokens += nonNegative(u.thinkingTokens); modelCost += nonNegative(u.costUSD)
  }
  return makeTokenBreakdown({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens, costUsd: nonNegative(message.total_cost_usd) || modelCost })
}
