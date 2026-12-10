import { homedir } from "node:os"
import type { Driver, DriverHost, Emit, DriverSessionConfig } from "../../engine/driver"
import { claudeCodePath, NO_CLAUDE_CODE } from "./executable"
import { claudeAccount, defaultEfforts, modelOptions } from "./models"
import { probe } from "./probe"
import { ClaudeSession } from "./session"
import { readSkills } from "./skills"
import { claudeThreads } from "./threads"
import { Usage } from "./usage"
import { claudeCodeVersion, updateClaudeCode } from "./version"

const SIGN_IN = "Run `claude` in a terminal to sign in."
const NO_ANSWER = "Claude Code did not answer. Run `claude` in a terminal to see why."

export function claudeAgent(host: DriverHost, options: { readonly probe?: typeof probe } = {}): Driver {
  const usage = new Usage((reading) => host.publish({ usage: reading }), options.probe)
  return {
    id: "claude",
    name: "Claude Code",
    features: ["steer", "rewind", "restore-files", "native-restore-files", "fork", "rename", "delete", "compact-idle", "mcp", "slash-commands", "structured-output", "background-wake", "stop-subagents"],
    movesThreads: true,
    listsRepoThreads: true,
    drawsVisuals: true,
    threads: claudeThreads(host.presenter),
    commands: readSkills,

    async inspect() {
      if (!(await claudeCodePath().catch(() => undefined))) return host.publish({ state: "missing", problem: NO_CLAUDE_CODE })
      void claudeCodeVersion().then((version) => host.publish({ version }))
      const answered = await (options.probe ?? probe)(homedir(), async (running) => {
        const { models, account } = await running.initializationResult()
        const found = claudeAccount(account)
        if (!found) usage.clear()
        host.publish({ state: found ? "ready" : "signed-out", problem: found ? undefined : SIGN_IN, account: found, models: modelOptions(models) })
        host.publish({ models: modelOptions(models, await defaultEfforts(running, models)) })
        return true
      }, { skipConnectors: true })
      if (!answered) host.publish({ state: "signed-out", problem: NO_ANSWER })
    },

    refreshUsage: () => usage.refresh(),

    open: (dir: string, emit: Emit, options: DriverSessionConfig) =>
      new ClaudeSession(
        dir,
        emit,
        {
          ...options,
          onRateLimit: (info) => usage.rateLimit(info),
          onSignedOut: () => {
            usage.clear()
            host.publish({ state: "signed-out", problem: SIGN_IN })
          },
          compactIdle: host.compactIdle,
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        host.presenter,
      ),

    async update() {
      await updateClaudeCode()
      host.publish({ version: await claudeCodeVersion() })
    },

    close() {},
  }
}
