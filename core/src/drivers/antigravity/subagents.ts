import type { ThreadItem } from "@comet/protocol"
import type { Emit } from "../../engine/driver"
import { SubagentTracker } from "../../engine/subagents"
import { extractChildLaunch, type ChildLaunch, type ChildSnapshot, type ChildTranscriptState } from "./children"
import type { ToolCall } from "./protocol"

const DEFAULT_POLL_MS = 2_000

interface RecordedLaunch extends ChildLaunch {
  readonly startedAt: number
}

/**
 * Surfaces Antigravity native subagents and swarm workers through Engine's shared `SubagentTracker`,
 * combining launch metadata from ACP tool calls with disk snapshots and incremental transcript tails.
 */
export class AntigravitySubagents {
  private readonly tracker: SubagentTracker
  private readonly launches = new Map<string, RecordedLaunch>()
  private readonly pending = new Map<string, RecordedLaunch>()
  private readonly transcripts = new Map<string, ChildTranscriptState>()
  private timer: ReturnType<typeof setInterval> | undefined
  private sessionId: string | undefined

  constructor(
    emit: Emit,
    private readonly readChildren: (sessionId: string) => readonly ChildSnapshot[] | undefined,
    private readonly readTranscript: (childId: string, state: ChildTranscriptState) => { readonly items: readonly ThreadItem[]; readonly model?: string },
    private readonly pollMs = DEFAULT_POLL_MS,
  ) {
    this.tracker = new SubagentTracker(emit)
  }

  get running(): boolean {
    return this.tracker.running
  }

  /** Records launch metadata from a subagent/swarm tool call and synchronizes active children. */
  onToolCall(call: ToolCall, sessionId: string, now = Date.now()) {
    const launch = extractChildLaunch(call)
    if (!launch) return
    const queued = this.pending.get(call.toolCallId)
    if (launch.ids.length > 0) {
      if (queued) this.pending.delete(call.toolCallId)
      for (const id of launch.ids) {
        const prior = this.launches.get(id) ?? queued
        const merged: RecordedLaunch = {
          description: launch.description ?? prior?.description,
          type: launch.type ?? prior?.type,
          prompt: launch.prompt ?? prior?.prompt,
          ids: launch.ids,
          startedAt: prior?.startedAt ?? now,
        }
        this.launches.set(id, merged)
        if (!this.tracker.has(id)) {
          this.tracker.open(id, {
            description: merged.description ?? "Subagent",
            type: merged.type,
            background: true,
            prompt: merged.prompt,
            startedAt: merged.startedAt,
          })
        } else {
          this.tracker.update(id, {
            ...(merged.description ? { description: merged.description } : {}),
            ...(merged.type ? { type: merged.type } : {}),
            ...(merged.prompt ? { prompt: merged.prompt } : {}),
          })
        }
      }
    } else {
      this.pending.set(call.toolCallId, {
        description: launch.description ?? queued?.description,
        type: launch.type ?? queued?.type,
        prompt: launch.prompt ?? queued?.prompt,
        ids: launch.ids,
        startedAt: queued?.startedAt ?? now,
      })
    }
    this.sync(sessionId, now)
  }

  /** Syncs child records and incremental transcript items for `sessionId`, updating the background poll timer. */
  sync(sessionId: string, now = Date.now()) {
    this.sessionId = sessionId
    const snapshots = this.readChildren(sessionId)
    if (snapshots) {
      for (const snap of snapshots) {
        const tracked = this.tracker.get(snap.id)
        if (!tracked) {
          const launch = this.claimLaunch(snap)
          this.tracker.open(snap.id, {
            description: snap.description || launch?.description || "Subagent",
            type: snap.type ?? launch?.type,
            background: true,
            prompt: launch?.prompt,
            startedAt: launch?.startedAt ?? now,
          })
        } else if (snap.status === "running" && tracked.status !== "running") {
          this.tracker.reopen(snap.id, {
            description: snap.description,
            ...(snap.type ? { type: snap.type } : {}),
          })
        }
        let cursor = this.transcripts.get(snap.id)
        if (!cursor) {
          cursor = { offset: 0, seq: 0 }
          this.transcripts.set(snap.id, cursor)
        }
        const delta = this.readTranscript(snap.id, cursor)
        if (delta.model && delta.model !== this.tracker.get(snap.id)?.model) {
          this.tracker.update(snap.id, { model: delta.model })
        }
        if (delta.items.length > 0) {
          this.tracker.addItems(snap.id, delta.items, true)
        }
        if (snap.status !== "running" && this.tracker.get(snap.id)?.status === "running") {
          this.tracker.end(snap.id, snap.status, snap.endedAt ?? now, {
            ...(snap.summary !== undefined ? { summary: snap.summary } : {}),
          })
        }
      }
    }
    this.updatePolling()
  }

  /** Stops polling and marks any still-running tracked subagents as stopped. */
  stopRunning(now = Date.now()) {
    this.clearTimer()
    this.sessionId = undefined
    this.pending.clear()
    this.launches.clear()
    this.transcripts.clear()
    this.tracker.stopRunning(now)
  }

  private claimLaunch(snap: ChildSnapshot): RecordedLaunch | undefined {
    const known = this.launches.get(snap.id)
    if (known) return known
    if (!this.pending.size) return undefined
    const entries = [...this.pending.entries()]
    const match =
      entries.find(([, entry]) => (!entry.description || entry.description === snap.description) && (!entry.type || entry.type === snap.type)) ??
      entries[0]
    if (!match) return undefined
    const [callId, picked] = match
    this.pending.delete(callId)
    this.launches.set(snap.id, picked)
    return picked
  }

  private updatePolling() {
    if (!this.tracker.running || !this.sessionId) {
      this.clearTimer()
      return
    }
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.sessionId) this.sync(this.sessionId)
    }, this.pollMs)
    this.timer.unref?.()
  }

  private clearTimer() {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
