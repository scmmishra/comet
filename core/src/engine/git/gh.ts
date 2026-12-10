import { spawn } from "../../platform/environment"

/** How long one `gh` invocation may run before Comet stops it. */
export const GH_TIMEOUT_MS = 10_000

/**
 * Runs `gh` in `cwd` with a bounded timeout and optional abort signal.
 * Returns `{ stdout, code, stopped }`, where `stopped` is true when timed out or aborted.
 */
export async function runGh(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly stdout: string; readonly code: number; readonly stopped: boolean }> {
  if (signal?.aborted) return { stdout: "", code: -1, stopped: true }
  const child = spawn(["gh", ...args], { cwd, stdout: "pipe", stderr: "ignore", timeout: GH_TIMEOUT_MS })
  const kill = () => {
    try {
      child.kill()
    } catch {
      // Child already exited.
    }
  }
  if (signal) signal.addEventListener("abort", kill, { once: true })
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { stdout, code, stopped: !!signal?.aborted || child.signalCode !== null }
  } finally {
    if (signal) signal.removeEventListener("abort", kill)
  }
}
