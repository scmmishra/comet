import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmodSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { cometHome, writeJsonFile } from "../../platform/data-files"
import { spawn } from "../../platform/environment"

const SERVICE = "Comet MCP sign-in key"
const ACCOUNT = "comet"
const KEY_BYTES = 32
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
// Apple's `security` tool keep one access list. `security -i` takes a line of about 4,000
// characters at most, too short for some tokens, so the Keychain holds only a key, and the
// sign-ins sit in a file sealed with it.
export function keychainCredentials(runner: SecurityRunner = runSecurity, path = signInsPath()): CredentialStore {
  let key: Promise<Buffer | undefined> | undefined
  const cache = new Map<string, McpCredentials | undefined>()
  const readKey = () =>
    (key ??= findKey(runner).catch((error) => {
      key = undefined
      throw error
    }))
  // Two sign-ins at once wait on one new key. A new key cannot open what an old one sealed, so it starts the file again.
  const ensureKey = () => {
    const next = readKey().then(async (found) => {
      if (found) return found
      const made = randomBytes(KEY_BYTES)
      await saveKey(runner, made)
      writeSealed(path, {})
      cache.clear()
      return made
    })
    key = next
    return next
  }
  return {
    async get(url) {
      if (cache.has(url)) return cache.get(url)
      const sealed = readSealed(path)[url]
      const found = sealed ? await readKey() : undefined
      const value = sealed && found ? openCredentials(sealed, found, url) : undefined
      cache.set(url, value)
      return value
    },
    async set(url, value) {
      const found = await ensureKey()
      writeSealed(path, { ...readSealed(path), [url]: sealCredentials(value, found, url) })
      cache.set(url, value)
    },
    async delete(url) {
      const sealed = readSealed(path)
      if (url in sealed) {
        delete sealed[url]
        writeSealed(path, sealed)
      }
      cache.set(url, undefined)
    },
  }
}

const signInsPath = () => join(cometHome(), "mcp-sign-ins.json")

interface Sealed {
  readonly iv: string
  readonly tag: string
  readonly data: string
}

async function findKey(runner: SecurityRunner): Promise<Buffer | undefined> {
  const result = await runner(["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"])
  if (result.code === NOT_FOUND) return undefined
  if (result.code !== 0) throw securityError("read", result)
  const found = Buffer.from(result.stdout.trim(), "base64")
  return found.length === KEY_BYTES ? found : undefined
}

// The key goes on stdin, never on argv, where other programs and command-line logs can read it.
// Base64 keeps it printable, so `find-generic-password -w` prints it as text instead of hex.
async function saveKey(runner: SecurityRunner, found: Buffer) {
  const hex = Buffer.from(found.toString("base64")).toString("hex")
  const result = await runner(["-i"], `add-generic-password -U -a "${ACCOUNT}" -s "${SERVICE}" -X "${hex}"\n`)
  if (result.code !== 0) throw securityError("save", result)
}

// The URL is the additional data, so a sign-in sealed for one server does not open for another.
function sealCredentials(value: McpCredentials, found: Buffer, url: string): Sealed {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", found, iv).setAAD(Buffer.from(url))
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }
}

function openCredentials(sealed: Sealed, found: Buffer, url: string): McpCredentials | undefined {
  try {
    const decipher = createDecipheriv("aes-256-gcm", found, Buffer.from(sealed.iv, "base64")).setAAD(Buffer.from(url))
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"))
    return decodeCredentials(Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8"))
  } catch {
    return undefined
  }
}

function readSealed(path: string): Record<string, Sealed> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, Sealed> = {}
  for (const [url, value] of Object.entries(parsed as Record<string, unknown>)) {
    const item = value as Record<string, unknown> | null
    if (item && typeof item.iv === "string" && typeof item.tag === "string" && typeof item.data === "string") out[url] = { iv: item.iv, tag: item.tag, data: item.data }
  }
  return out
}

function writeSealed(path: string, sealed: Record<string, Sealed>) {
  writeJsonFile(path, sealed)
  chmodSync(path, 0o600)
}

function decodeCredentials(stored: string): McpCredentials | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(stored)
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
