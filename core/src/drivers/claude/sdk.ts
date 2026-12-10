type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk")

let loaded: Promise<ClaudeSdk> | undefined

/**
 * Lazy-loads the 1.4 MB Claude Agent SDK bundle on first use so core startup
 * and non-Claude sessions do not pay its parse/eval cost before WebSocket bind.
 */
export function claudeSdk(): Promise<ClaudeSdk> {
  return (loaded ??= import("@anthropic-ai/claude-agent-sdk"))
}
