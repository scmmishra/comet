import { homedir } from "node:os"
import type { Driver, DriverHost, Emit, DriverSessionConfig } from "../../engine/driver"
import { claudeCodePath, NO_CLAUDE_CODE } from "./executable"
import { claudeAccount, defaultEfforts, modelOptions } from "./models"
import { probe } from "./probe"
import { ClaudeSession } from "./session"
import { claudeThreads } from "./threads"
import { Usage } from "./usage"
import { claudeCodeVersion, updateClaudeCode } from "./version"

const SIGN_IN = "Run `claude` in a terminal to sign in."
const NO_ANSWER = "Claude Code did not answer. Run `claude` in a terminal to see why."

/**
 * Claude Code, run through the Claude Agent SDK. Comet runs the `claude` installed on this Mac, so it
 * uses the account, the plan and the settings Claude Code already has.
 */
export function claudeAgent(host: DriverHost, options: { readonly probe?: typeof probe } = {}): Driver {
  const usage = new Usage((reading) => host.publish({ usage: reading }), options.probe)
  return {
    id: "claude",
    name: "Claude Code",
    features: ["steer", "rewind", "restore-files", "fork", "rename", "delete", "compact-idle", "mcp", "slash-commands", "structured-output", "background-wake", "stop-subagents"],
    builtinCommands: [
      { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Claude Code" },
      { name: "rename", description: "Rename this conversation", argumentHint: "<name>", builtin: true, ownProject: false, group: "Claude Code" },
    ],
    // Claude Code finds a thread's transcript from any worktree of its repo. Its EnterWorktree tool also moves a thread.
    movesThreads: true,
    listsRepoThreads: true,
    drawsVisuals: true,
    nativeRestoreFiles: true,
    threads: claudeThreads(host.presenter),

    /** The models come as soon as the probe starts, then again with each model's default effort, which takes seconds to read. */
    async inspect() {
      if (!(await claudeCodePath().catch(() => undefined))) return host.publish({ state: "missing", problem: NO_CLAUDE_CODE })
      void claudeCodeVersion().then((version) => host.publish({ version }))
      // The account and the models read the same from any folder, so they are read from the home folder.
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
