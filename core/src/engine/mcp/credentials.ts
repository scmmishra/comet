import { chmodSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { cometHome, fileStamp, readJsonFile, writeJsonFile } from "../../platform/data-files"
import { keychainKey, openJson, SealedSchema, sealJson, type Sealed, type SecurityRunner } from "../../platform/keychain"
import { isRecord } from "../../platform/text"

const SERVICE = "Comet MCP sign-in key"
export const TOKEN_AUTH = ["none", "client_secret_post", "client_secret_basic"] as const
export type TokenAuth = (typeof TOKEN_AUTH)[number]

const reqStr = z.string().min(1), optStr = z.string().optional()
const CredentialsSchema = z.object({ clientId: reqStr, clientSecret: optStr, tokenEndpoint: reqStr, revocationEndpoint: optStr, tokenAuth: z.enum(TOKEN_AUTH).optional(), resource: reqStr, accessToken: reqStr, refreshToken: optStr, expiresAt: z.number().optional() })

export type McpCredentials = Readonly<z.infer<typeof CredentialsSchema>>
export type CredentialStore = { get(url: string): Promise<McpCredentials | undefined>; set(url: string, value: McpCredentials): Promise<void>; delete(url: string): Promise<void> }

export function memoryCredentials(): CredentialStore {
  const values = new Map<string, McpCredentials>()
  return { get: async (url) => values.get(url), set: async (url, value) => void values.set(url, value), delete: async (url) => void values.delete(url) }
}

// The sign-ins sit in a file, sealed with a key that the Keychain holds.
export function keychainCredentials(runner?: SecurityRunner, path = join(cometHome(), "mcp-sign-ins.json")): CredentialStore {
  const keychain = keychainKey(SERVICE, runner)
  let key: Promise<Buffer | undefined> | undefined
  let cacheStamp = ""
  const cache = new Map<string, McpCredentials | undefined>()
  const syncCache = () => {
    const now = fileStamp(path)
    if (now !== cacheStamp) { cache.clear(); cacheStamp = now }
  }
  const readKey = () => (key ??= keychain.find().catch((err) => { key = undefined; throw err }))
  // Two sign-ins at once wait on one new key. A new key cannot open what an old one sealed, so it starts the file again.
  const ensureKey = () => {
    let next!: Promise<Buffer>
    next = readKey().then(async (found) => {
      if (found) return found
      const made = await keychain.make()
      writeSealed(path, {}); cache.clear(); cacheStamp = fileStamp(path)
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
      const value = sealed && found ? CredentialsSchema.safeParse(openJson(sealed, found, url)).data : undefined
      return cache.set(url, value), value
    },
    async set(url, value) {
      const found = await ensureKey()
      syncCache()
      mutateSealed(path, (s) => { s[url] = sealJson(value, found, url) })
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

const readSealed = (path: string): Record<string, Sealed> => {
  const raw = readJsonFile(path)
  return isRecord(raw) ? Object.fromEntries(Object.entries(raw).flatMap(([url, v]) => { const p = SealedSchema.safeParse(v); return p.success ? [[url, p.data]] : [] })) : {}
}
const writeSealed = (path: string, sealed: Record<string, Sealed>) => { writeJsonFile(path, sealed); chmodSync(path, 0o600) }
const mutateSealed = (path: string, mutate: (sealed: Record<string, Sealed>) => boolean | void) => { const s = readSealed(path); if (mutate(s) !== false) writeSealed(path, s) }
