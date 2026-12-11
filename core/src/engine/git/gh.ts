import { execOutput } from "../../platform/environment"

export const GH_TIMEOUT_MS = 10_000
export async function runGh(cwd: string, args: readonly string[], signal?: AbortSignal) {
  if (signal?.aborted) return { stdout: "", code: -1, stopped: true }
  const { stdout, code, timedOut } = await execOutput(["gh", ...args], { cwd, timeout: GH_TIMEOUT_MS, signal })
  return { stdout, code, stopped: !!signal?.aborted || timedOut }
}
