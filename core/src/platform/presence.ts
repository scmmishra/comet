import { execOutput } from "./environment"

const TIMEOUT_MS = 2_000
export const AWAY_AFTER_MS = 180_000

export interface Presence { readonly locked: boolean; readonly idleMs: number }

const ioreg = async (args: readonly string[]) => (await execOutput(["/usr/sbin/ioreg", ...args], { timeout: TIMEOUT_MS })).stdout

/** Whether the Mac is locked, and how long nobody has touched it. Both come from the kernel, so they need no window server session. */
export async function readPresence(run: (args: readonly string[]) => Promise<string> = ioreg): Promise<Presence | undefined> {
  try {
    const [root, hid] = await Promise.all([run(["-n", "Root", "-d1", "-w0"]), run(["-r", "-c", "IOHIDSystem", "-d1", "-w0"])])
    const locked = /"IOConsoleLocked" = (Yes|No)/.exec(root)?.[1], idleNs = /"HIDIdleTime" = (\d+)/.exec(hid)?.[1]
    return locked && idleNs ? { locked: locked === "Yes", idleMs: Number(idleNs) / 1e6 } : undefined
  } catch { return undefined }
}

export const isAway = (presence: Presence | undefined) => !presence || presence.locked || presence.idleMs >= AWAY_AFTER_MS
