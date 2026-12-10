import { spawn } from "../../platform/environment"

const SERVICE = "Comet MCP sign-in"
const SECURITY = "/usr/bin/security"
const NOT_FOUND = 44
export const TOKEN_AUTH = ["none", "client_secret_post", "client_secret_basic"] as const

export type TokenAuth = (typeof TOKEN_AUTH)[number]

export interface McpCredentials {
  readonly clientId: string
  readonly clientSecret?: string
  readonly tokenEndpoint: string
  readonly revocationEndpoint?: string
  readonly tokenAuth?: TokenAuth
  readonly resource: string
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt?: number
}

export interface CredentialStore {
  get(url: string): Promise<McpCredentials | undefined>
  set(url: string, value: McpCredentials): Promise<void>
  delete(url: string): Promise<void>
}

export interface SecurityResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type SecurityRunner = (args: readonly string[], input?: string) => Promise<SecurityResult>

export function memoryCredentials(): CredentialStore {
  const values = new Map<string, McpCredentials>()
  return {
    get: async (url) => values.get(url),
    set: async (url, value) => {
      values.set(url, value)
    },
    delete: async (url) => {
      values.delete(url)
    },
  }
}

// Comet.app is signed ad hoc, so each build is a new code identity. An item the bundled Bun wrote
// itself (Bun.secrets) would ask for the password after every update. Items written through
// Apple's `security` tool keep one access list.
export function keychainCredentials(runner: SecurityRunner = runSecurity): CredentialStore {
  const cache = new Map<string, McpCredentials | undefined>()
  return {
    async get(url) {
      if (cache.has(url)) return cache.get(url)
      const result = await runner(["find-generic-password", "-a", url, "-s", SERVICE, "-w"])
      if (result.code === NOT_FOUND) {
        cache.set(url, undefined)
        return undefined
      }
      if (result.code !== 0) throw securityError("read", result)
      const value = decodeCredentials(result.stdout.trim())
      cache.set(url, value)
      return value
    },
    async set(url, value) {
      const result = await runner(["-i"], addCommand(url, value))
      if (result.code !== 0) throw securityError("save", result)
      cache.set(url, value)
    },
    async delete(url) {
      const result = await runner(["delete-generic-password", "-a", url, "-s", SERVICE])
      if (result.code !== 0 && result.code !== NOT_FOUND) throw securityError("remove", result)
      cache.set(url, undefined)
    },
  }
}

// The secret goes on stdin, never on argv, where other programs can read it. Base64 keeps the
// value printable, so `find-generic-password -w` prints it as text instead of hex.
function addCommand(url: string, value: McpCredentials): string {
  if (/[\0-\x1f\x7f]/.test(url)) throw new Error("An MCP server URL cannot contain control characters.")
  const encoded = Buffer.from(Buffer.from(JSON.stringify(value)).toString("base64")).toString("hex")
  return `add-generic-password -U -a ${quote(url)} -s ${quote(SERVICE)} -X "${encoded}"\n`
}

const quote = (text: string) => `"${text.replace(/[\\"]/g, (char) => `\\${char}`)}"`

function decodeCredentials(stored: string): McpCredentials | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(stored, "base64").toString("utf8"))
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== "object") return undefined
  const value = raw as Record<string, unknown>
  const required = ["clientId", "tokenEndpoint", "resource", "accessToken"] as const
  if (!required.every((key) => typeof value[key] === "string" && value[key])) return undefined
  const optional = ["clientSecret", "revocationEndpoint", "refreshToken"] as const
  if (!optional.every((key) => value[key] === undefined || typeof value[key] === "string")) return undefined
  if (value.expiresAt !== undefined && typeof value.expiresAt !== "number") return undefined
  if (value.tokenAuth !== undefined && !TOKEN_AUTH.includes(value.tokenAuth as never)) return undefined
  return value as unknown as McpCredentials
}

function securityError(action: string, result: SecurityResult) {
  const detail = result.stderr.trim()
  return new Error(`Comet could not ${action} the MCP sign-in in the Keychain${detail ? `: ${detail}` : "."}`)
}

async function runSecurity(args: readonly string[], input?: string): Promise<SecurityResult> {
  const child = spawn([SECURITY, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  if (input) child.stdin.write(input)
  child.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}
