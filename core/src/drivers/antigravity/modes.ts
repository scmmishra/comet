import type { PermissionMode } from "@comet/protocol"

/**
 * The CLI's mode for each of Comet's that it has: it asks, it accepts edits, or it approves edits and
 * safe commands. It has no mode that never asks, and refuses `yolo`.
 */
const MODES: Partial<Record<PermissionMode, string>> = { default: "default", acceptEdits: "accept-edits", auto: "auto" }

/**
 * The modes Comet offers on Antigravity, of those a session listed. Some Google accounts get no `auto` mode,
 * as T3 Code found. Before any session listed its modes, Comet offers each mode the CLI has.
 */
export function offeredModes(listed: readonly string[] | undefined): PermissionMode[] {
  const modes = Object.keys(MODES) as PermissionMode[]
  return listed ? modes.filter((mode) => mode === "default" || listed.includes(MODES[mode]!)) : modes
}

/** The agent's mode for one of Comet's. A mode the account lacks runs as the one that asks. */
export const modeId = (mode: PermissionMode, listed: readonly string[] | undefined) => (offeredModes(listed).includes(mode) ? MODES[mode]! : MODES.default!)
