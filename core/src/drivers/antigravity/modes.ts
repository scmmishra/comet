import type { PermissionMode } from "@comet/protocol"

// agy has no mode that never asks, and refuses `yolo`.
const MODES: Partial<Record<PermissionMode, string>> = { default: "default", acceptEdits: "accept-edits", auto: "auto" }

export function offeredModes(listed: readonly string[] | undefined): PermissionMode[] {
  const modes = Object.keys(MODES) as PermissionMode[]
  return listed ? modes.filter((mode) => mode === "default" || listed.includes(MODES[mode]!)) : modes
}

export interface ResolvedMode {
  readonly mode: PermissionMode
  readonly id: string
  readonly fellBack: boolean
}

export function resolvedMode(mode: PermissionMode, listed: readonly string[] | undefined): ResolvedMode {
  if (offeredModes(listed).includes(mode)) return { mode, id: MODES[mode]!, fellBack: false }
  return { mode: "default", id: MODES.default!, fellBack: mode !== "default" }
}

export const modeId = (mode: PermissionMode, listed: readonly string[] | undefined) => resolvedMode(mode, listed).id
