type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk")

let loaded: Promise<ClaudeSdk> | undefined

export function claudeSdk(): Promise<ClaudeSdk> {
  return (loaded ??= import("@anthropic-ai/claude-agent-sdk"))
}
