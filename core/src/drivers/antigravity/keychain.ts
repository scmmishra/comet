import { spawn } from "../../platform/environment"

const SECURITY = "/usr/bin/security"
const SIGN_IN_ITEM = ["-s", "gemini", "-a", "antigravity"]
const FOUND = 0

// Ask only whether the item exists, never for the token, so the keychain shows no prompt.
export async function hasSignIn(): Promise<boolean> {
  try {
    const found = spawn([SECURITY, "find-generic-password", ...SIGN_IN_ITEM], { stdout: "ignore", stderr: "ignore" })
    return (await found.exited) === FOUND
  } catch {
    return false
  }
}
