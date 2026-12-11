import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { cometHome, fileStamp, parseJson, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { execOutput } from "../../platform/environment"
import { isRecord } from "../../platform/text"

const SERVICE = "Comet MCP sign-in key", ACCOUNT = "comet", KEY_BYTES = 32, CIPHER = "aes-256-gcm"
export const TOKEN_AUTH = ["none", "client_secret_post", "client_secret_basic"] as const
export type TokenAuth = (typeof TOKEN_AUTH)[number]

const SealedSchema = z.object({ iv: z.string(), tag: z.string(), data: z.string() })
type Sealed = z.infer<typeof SealedSchema>
const reqStr = z.string().min(1), optStr = z.string().optional()
const CredentialsSchema = z.object({ clientId: reqStr, clientSecret: optStr, tokenEndpoint: reqStr, revocationEndpoint: optStr, tokenAuth: z.enum(TOKEN_AUTH).optional(), resource: reqStr, accessToken: reqStr, refreshToken: optStr, expiresAt: z.number().optional() })

export type McpCredentials = Readonly<z.infer<typeof CredentialsSchema>>
export type CredentialStore = { get(url: string): Promise<McpCredentials | undefined>; set(url: string, value: McpCredentials): Promise<void>; delete(url: string): Promise<void> }
export type SecurityResult = { readonly code: number; readonly stdout: string; readonly stderr: string }
export type SecurityRunner = (args: readonly string[], input?: string) => Promise<SecurityResult>

export function memoryCredentials(): CredentialStore {
  const values = new Map<string, McpCredentials>()
  return { get: async (url) => values.get(url), set: async (url, value) => void values.set(url, value), delete: async (url) => void values.delete(url) }
}

// Comet.app is signed ad hoc, so each build is a new code identity. An item the bundled Bun wrote
// itself (Bun.secrets) would ask for the password after every update. Items written through
// Apple's `security` tool keep one access list. `security -i` takes a line of about 4,000
// characters at most, too short for some tokens, so the Keychain holds only a key, and the
// sign-ins sit in a file sealed with it.
export function keychainCredentials(runner: SecurityRunner = runSecurity, path = join(cometHome(), "mcp-sign-ins.json")): CredentialStore {
  let key: Promise<Buffer | undefined> | undefined
  let cacheStamp = ""
  const cache = new Map<string, McpCredentials | undefined>()
  const syncCache = () => {
    const now = fileStamp(path)
    if (now !== cacheStamp) { cache.clear(); cacheStamp = now }
  }
  const readKey = () => (key ??= findKey(runner).catch((err) => { key = undefined; throw err }))
  // Two sign-ins at once wait on one new key. A new key cannot open what an old one sealed, so it starts the file again.
  const ensureKey = () => {
    let next!: Promise<Buffer>
    next = readKey().then(async (found) => {
      if (found) return found
      const made = randomBytes(KEY_BYTES)
      await saveKey(runner, made); writeSealed(path, {}); cache.clear(); cacheStamp = fileStamp(path)
      return made
    }).catch((err) => {
      if (key === next) key = undefined
      throw err
    })
    return (key = next), next
  }
  return {
    async get(url) {
      syncCache()
      if (cache.has(url)) return cache.get(url)
      const sealed = readSealed(path)[url], found = sealed ? await readKey() : undefined
      const value = sealed && found ? openCredentials(sealed, found, url) : undefined
      return cache.set(url, value), value
    },
    async set(url, value) {
      const found = await ensureKey()
      syncCache()
      mutateSealed(path, (s) => { s[url] = sealCredentials(value, found, url) })
      cacheStamp = fileStamp(path)
      cache.set(url, value)
    },
    async delete(url) {
      syncCache()
      mutateSealed(path, (s) => (url in s ? void delete s[url] : false))
      cacheStamp = fileStamp(path)
      cache.set(url, undefined)
    },
  }
}

async function findKey(runner: SecurityRunner): Promise<Buffer | undefined> {
  const res = await runner(["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"])
  if (res.code === 44) return undefined
  if (res.code !== 0) throw securityError("read", res)
  const found = b64(res.stdout.trim())
  return found.length === KEY_BYTES ? found : undefined
}

// The key goes on stdin, never on argv, where other programs and command-line logs can read it.
// Base64 keeps it printable, so `find-generic-password -w` prints it as text instead of hex.
async function saveKey(runner: SecurityRunner, found: Buffer) {
  const hex = Buffer.from(found.toString("base64")).toString("hex")
  const res = await runner(["-i"], `add-generic-password -U -a "${ACCOUNT}" -s "${SERVICE}" -X "${hex}"\n`)
  if (res.code !== 0) throw securityError("save", res)
}

// The URL is the additional data, so a sign-in sealed for one server does not open for another.
function sealCredentials(value: McpCredentials, found: Buffer, url: string): Sealed {
  const iv = randomBytes(12), cipher = createCipheriv(CIPHER, found, iv).setAAD(Buffer.from(url))
  return { iv: iv.toString("base64"), data: Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]).toString("base64"), tag: cipher.getAuthTag().toString("base64") }
}

function openCredentials(sealed: Sealed, found: Buffer, url: string): McpCredentials | undefined {
  try {
    const decipher = createDecipheriv(CIPHER, found, b64(sealed.iv)).setAAD(Buffer.from(url)).setAuthTag(b64(sealed.tag))
    return CredentialsSchema.safeParse(parseJson(Buffer.concat([decipher.update(b64(sealed.data)), decipher.final()]).toString("utf8"))).data
  } catch { return undefined }
}

const b64 = (s: string) => Buffer.from(s, "base64")
const readSealed = (path: string): Record<string, Sealed> => {
  const raw = readJsonFile(path)
  return isRecord(raw) ? Object.fromEntries(Object.entries(raw).flatMap(([url, v]) => { const p = SealedSchema.safeParse(v); return p.success ? [[url, p.data]] : [] })) : {}
}
const writeSealed = (path: string, sealed: Record<string, Sealed>) => { writeJsonFile(path, sealed); chmodSync(path, 0o600) }
const mutateSealed = (path: string, mutate: (sealed: Record<string, Sealed>) => boolean | void) => { const s = readSealed(path); if (mutate(s) !== false) writeSealed(path, s) }
const securityError = (action: string, r: SecurityResult) => new Error(`Comet could not ${action} the MCP sign-in in the Keychain${r.stderr.trim() ? `: ${r.stderr.trim()}` : "."}`)

const runSecurity: SecurityRunner = (args, stdin) => execOutput(["/usr/bin/security", ...args], { stdin })
