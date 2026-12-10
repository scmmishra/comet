import type { PlanUsage, UsageWindow } from "@comet/protocol"
import { homedir } from "node:os"
import { spawn } from "../../platform/environment"
import type { DriverReading } from "../../engine/driver"
import { clampPercent, makePlanUsage, UsagePoller } from "../../engine/usage"
import { isNewer } from "../../platform/versions"
import { environment, resolveRuntime } from "./runtime"

const USAGE_VERSION = "1.5.22"
const READ_INTERVAL_MS = 60_000
const READ_TIMEOUT_MS = 30_000
const WINDOWS: Record<string, string> = { "5h": "Session", weekly: "This week" }
const ORDER = Object.keys(WINDOWS)
const SIGNED_OUT = /please sign in/i
const NO_USAGE_COMMAND = /unexpected argument "usage"/

interface UsageOutput {
  readonly status?: string
  readonly command?: { readonly name?: string; readonly data?: { readonly groups?: readonly UsageGroup[] } }
}
interface UsageGroup {
  readonly name?: string
  readonly buckets?: readonly UsageBucket[]
}
interface UsageBucket {
  readonly id: string
  readonly name?: string
  readonly window?: string
  readonly remaining_fraction?: number
  readonly reset_time?: string
}

const SIGN_IN_FOR_USAGE = "Sign in to Antigravity to see your plan usage."
const READ_FAILED = "agy could not read your plan usage."
const tooOld = (version?: string) => `Plan usage needs agy ${USAGE_VERSION} or newer${version ? `, and this one is ${version}` : ""}.`

interface Reading {
  readonly usage: PlanUsage | undefined
  readonly problem?: string
}

export class Usage {
  private reading: Reading = { usage: undefined }
  private readonly poller: UsagePoller<Reading>

  constructor(private readonly publish: (reading: DriverReading) => void) {
    this.poller = new UsagePoller(
      async () => {
        const read = await readUsage()
        if (read) this.reading = read
        else if (!this.reading.usage) this.reading = { usage: undefined, problem: READ_FAILED }
        return this.reading
      },
      (reading) => this.publish({ usage: reading.usage, usageProblem: reading.problem }),
      READ_INTERVAL_MS,
    )
  }

  async refresh() {
    await this.poller.refresh()
  }
}

async function readUsage(): Promise<Reading | undefined> {
  const runtime = resolveRuntime()
  if (!runtime) return { usage: undefined }
  if (runtime.version && isNewer(USAGE_VERSION, runtime.version)) return { usage: undefined, problem: tooOld(runtime.version) }
  try {
    const child = spawn([runtime.command, "usage", "--json"], { cwd: homedir(), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: READ_TIMEOUT_MS, env: environment() })
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (code === 0) return usageFromOutput(output)
    if (SIGNED_OUT.test(errors)) return { usage: undefined, problem: SIGN_IN_FOR_USAGE }
    if (NO_USAGE_COMMAND.test(errors)) return { usage: undefined, problem: tooOld() }
    return undefined
  } catch {
    return undefined
  }
}

export function usageFromOutput(output: string): Reading | undefined {
  let parsed: UsageOutput
  try {
    parsed = JSON.parse(output) as UsageOutput
  } catch {
    return undefined
  }
  const groups = parsed.command?.data?.groups
  if (parsed.status !== "SUCCESS" || parsed.command?.name !== "usage" || !Array.isArray(groups)) return undefined
  const windows = groups.flatMap((group) => [...(group.buckets ?? [])].sort(byWindow).flatMap((bucket) => usageWindow(group, bucket)))
  return { usage: makePlanUsage(windows) }
}

function usageWindow(group: UsageGroup, bucket: UsageBucket): UsageWindow[] {
  const remaining = bucket.remaining_fraction
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return []
  const window = WINDOWS[bucket.window ?? ""] ?? (bucket.name?.trim() || "Usage")
  const resetsAt = Date.parse(bucket.reset_time ?? "")
  return [
    {
      id: bucket.id,
      label: group.name?.trim() ? `${group.name.trim()} · ${window}` : window,
      percent: clampPercent((1 - remaining) * 100),
      ...(resetsAt > 0 ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
    },
  ]
}

function byWindow(a: UsageBucket, b: UsageBucket) {
  const rank = (bucket: UsageBucket) => {
    const index = ORDER.indexOf(bucket.window ?? "")
    return index < 0 ? ORDER.length : index
  }
  return rank(a) - rank(b)
}
