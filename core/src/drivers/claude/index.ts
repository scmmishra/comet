import { homedir } from "node:os"
import type { Driver, DriverHost, DriverSessionConfig, Emit } from "../../engine/driver"
import { claudeAccount, defaultEfforts, modelOptions } from "./models"
import { claudeCodePath, claudeCodeVersion, NO_CLAUDE_CODE, probe, updateClaudeCode } from "./runtime"
import { ClaudeSession } from "./session"
import { readSkills } from "./skills"
import { claudeThreads } from "./threads"
import { Usage } from "./usage"

const SIGN_IN = "Run `claude` in a terminal to sign in."
const FEATURES = ["steer", "rewind", "restore-files", "native-restore-files", "fork", "rename", "delete", "compact-idle", "mcp", "slash-commands", "structured-output", "background-wake", "stop-subagents"] as const

export function claudeAgent(host: DriverHost, options: { readonly probe?: typeof probe } = {}): Driver {
  const usage = new Usage((reading) => host.publish({ usage: reading }), options.probe)
  let state: "missing" | "signed-out" | "ready" | undefined
  return {
    id: "claude", name: "Claude Code", features: FEATURES, movesThreads: true, drawsVisuals: true,
    threads: claudeThreads(host.presenter), commands: readSkills,
    refreshUsage: async () => { if (state !== "missing" && state !== "signed-out") await usage.refresh() },
    close() {},
    async inspect() {
      if (!(await claudeCodePath().catch(() => undefined))) { state = "missing"; return host.publish({ state: "missing", problem: NO_CLAUDE_CODE }) }
      void claudeCodeVersion().then((version) => host.publish({ version }), () => undefined)
      const answered = await (options.probe ?? probe)(homedir(), async (running) => {
        const { models, account } = await running.initializationResult(), found = claudeAccount(account)
        state = found ? "ready" : "signed-out"
        if (!found) usage.clear()
        host.publish({ state, problem: found ? undefined : SIGN_IN, account: found, models: modelOptions(models) })
        host.publish({ models: modelOptions(models, await defaultEfforts(running, models)) })
        return true
      }, { skipConnectors: true })
      if (!answered) { state = "signed-out"; host.publish({ state: "signed-out", problem: "Claude Code did not answer. Run `claude` in a terminal to see why." }) }
    },
    open: (dir: string, emit: Emit, session: DriverSessionConfig) => new ClaudeSession(dir, emit, {
      ...session, compactIdle: host.compactIdle, onRateLimit: (info) => usage.rateLimit(info),
      onSignedOut: () => { state = "signed-out"; usage.clear(); host.publish({ state: "signed-out", problem: SIGN_IN }) },
    }, { presenter: host.presenter }),
    async update() { await updateClaudeCode(); host.publish({ version: await claudeCodeVersion() }) },
  }
}
