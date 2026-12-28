import type { PermissionMode } from "@comet/protocol"
import { isRecord } from "../../platform/text"

/** How a file holds a permission mode. Plan is saved as Supervised with a mark, since a Comet from before plan mode reads `plan` as its own default, which can be Auto, or runs it with nobody asked. */
export const modeToFile = <T extends { readonly permissionMode: PermissionMode }>(held: T): T => (held.permissionMode === "plan" ? { ...held, permissionMode: "default", plan: true } : held)
export function modeFromFile<T>(saved: T): T {
  if (!isRecord(saved) || !("plan" in saved)) return saved
  const { plan, ...held } = saved
  return (plan === true && held.permissionMode === "default" ? { ...held, permissionMode: "plan" } : held) as T
}
