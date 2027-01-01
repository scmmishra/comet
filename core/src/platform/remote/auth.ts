import { decodePublicKeyBytes, type PushRegistration } from "@comet/protocol"
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import { copyFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { instanceHome, instanceName, writeFileAtomic } from "../data-files"
import { errorMessage } from "../errors"
import { memoryKey, openJson, SealedSchema, sealJson, type KeyStore } from "../keychain"

export {
  buildPairingUri, decodePublicKeyBytes, deriveConfirmCode, generateDeviceKeypair, normalizePairingCode,
  parsePairingUri, signAuthChallenge, signPairChallenge, verifyAuthSignature, verifyPairSignature,
  type DeviceKeypair, type ParsedPairingUri,
} from "@comet/protocol"

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

const PUSH_KEY_BYTES = 32

const PushSchema = z.object({
  token: z.string().regex(/^[0-9a-f]{64,200}$/i),
  key: z.base64().refine((key) => Buffer.from(key, "base64").length === PUSH_KEY_BYTES),
  finished: z.boolean(),
  phone: z.boolean(),
})

const StoredDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  publicKey: z.string().min(1),
  tailscaleNode: z.string().min(1).optional(),
  tailscaleUser: z.string().min(1).optional(),
  addedAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative().optional(),
  // A file from before registrations were sealed has one in plain text. A damaged one must not cost the whole file.
  push: z.union([SealedSchema, PushSchema]).optional().catch(undefined),
})

const StoredConfigSchema = z.object({
  version: z.literal(1),
  serverId: z.string().min(1),
  enabled: z.boolean(),
  stayAwakePluggedIn: z.boolean(),
  devices: z.array(StoredDeviceSchema),
})

type SavedDevice = Readonly<z.infer<typeof StoredDeviceSchema>>
export type StoredDevice = Omit<SavedDevice, "push"> & { readonly push?: PushRegistration }
type StoredConfig = Readonly<z.infer<typeof StoredConfigSchema>>

export function defaultRemotePort(rawOverride = process.env.COMET_REMOTE_PORT, instance = instanceName()): number {
  const n = rawOverride !== undefined && /^\d+$/.test(rawOverride.trim()) ? Number.parseInt(rawOverride.trim(), 10) : -1
  return n >= 0 && n <= 65535 ? n : instance === "main" ? 7420 : 7421
}

export function generatePairingCode(): string {
  let raw = ""
  for (let i = 0; i < 8; i++) raw += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]!
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

export function codesEqual(a: string, b: string): boolean {
  const normA = Buffer.from(a.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""), "utf8")
  const normB = Buffer.from(b.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""), "utf8")
  return normA.length > 0 && normA.length === normB.length && timingSafeEqual(normA, normB)
}

export const sanitizeDeviceName = (raw: string, fallback = "Remote device"): string => raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64) || fallback
export const generateChallengeNonce = () => randomBytes(32).toString("base64")

const opened = (push: SavedDevice["push"]) => (push && "token" in push ? push : undefined)
const withPush = ({ push: _, ...device }: SavedDevice, push: SavedDevice["push"]): SavedDevice => (push ? { ...device, push } : device)
const view = (device: SavedDevice) => withPush(device, opened(device.push)) as StoredDevice

function openAll(devices: readonly SavedDevice[], key: Buffer): SavedDevice[] {
  // A phone that paired again may have registered its token while its old row was still sealed.
  const taken = new Set(devices.map((d) => opened(d.push)?.token))
  return devices.map((device) => {
    if (!device.push || "token" in device.push) return device
    const push = PushSchema.safeParse(openJson(device.push, key, device.id)).data
    return withPush(device, push && !taken.has(push.token) ? push : undefined)
  })
}

/**
 * The file holds each push registration sealed, and memory holds it open. The key comes later than the rest of the
 * file. Until then a sealed registration counts as none, and a new one is only in memory.
 */
export class DeviceStore {
  private readonly path: string
  private readonly keys: KeyStore
  private key: Buffer | undefined
  private unlocking = false
  private config: StoredConfig
  private corruptError: string | undefined

  constructor(path = join(instanceHome(), "devices.json"), keys = memoryKey(), private readonly onUnlocked?: () => void) {
    this.path = path
    this.keys = keys
    const loaded = loadConfig(path)
    this.config = loaded.config
    this.corruptError = loaded.error
    if (this.config.devices.some((d) => d.push)) void this.unlock()
  }

  get serverId(): string { return this.config.serverId }
  get enabled(): boolean { return this.config.enabled }
  get stayAwakePluggedIn(): boolean { return this.config.stayAwakePluggedIn }
  get loadError(): string | undefined { return this.corruptError }
  list(): readonly StoredDevice[] { return this.config.devices.map(view) }
  find(id: string): StoredDevice | undefined { const d = this.config.devices.find((x) => x.id === id); return d && view(d) }
  findByPublicKey(publicKey: string): StoredDevice | undefined { const d = this.config.devices.find((x) => x.publicKey === publicKey); return d && view(d) }
  setEnabled(enabled: boolean): void { this.commit({ ...this.config, enabled }) }
  setStayAwakePluggedIn(stayAwakePluggedIn: boolean): void { this.commit({ ...this.config, stayAwakePluggedIn }) }

  addDevice(input: { readonly name: string; readonly publicKey: string; readonly tailscaleNode?: string; readonly tailscaleUser?: string; readonly now?: number }): StoredDevice {
    if (!decodePublicKeyBytes(input.publicKey)) throw new Error("Invalid device public key.")
    if (this.findByPublicKey(input.publicKey)) throw new Error("This device key is already approved.")
    const now = input.now ?? Date.now()
    const device: StoredDevice = {
      id: randomUUID(), name: sanitizeDeviceName(input.name), publicKey: input.publicKey,
      ...(input.tailscaleNode ? { tailscaleNode: input.tailscaleNode } : {}),
      ...(input.tailscaleUser ? { tailscaleUser: input.tailscaleUser } : {}),
      addedAt: now, lastSeenAt: now,
    }
    this.commit({ ...this.config, devices: [...this.config.devices, device] })
    return { ...device }
  }

  renameDevice(id: string, name: string): StoredDevice | undefined {
    const cleaned = sanitizeDeviceName(name, "")
    if (!cleaned) throw new Error("Device name cannot be empty.")
    return this.updateDevice(id, () => ({ name: cleaned }))
  }

  removeDevice(id: string): boolean {
    const devices = this.config.devices.filter((d) => d.id !== id)
    if (devices.length === this.config.devices.length) return false
    this.commit({ ...this.config, devices })
    return true
  }

  touchDevice(id: string, meta?: { readonly tailscaleNode?: string; readonly tailscaleUser?: string; readonly now?: number }): void {
    this.updateDevice(id, () => ({
      lastSeenAt: meta?.now ?? Date.now(),
      ...(meta?.tailscaleNode ? { tailscaleNode: meta.tailscaleNode } : {}),
      ...(meta?.tailscaleUser ? { tailscaleUser: meta.tailscaleUser } : {}),
    }))
  }

  setPush(id: string, push: PushRegistration | undefined): void {
    const parsed = PushSchema.optional().safeParse(push)
    if (!parsed.success) throw new Error("The notification registration is not valid.")
    const token = parsed.data?.token
    if (!this.find(id)) throw new Error("Device not found.")
    // A token names one install of the app. A phone that paired again has a new row, and its old row must not get the same notice with a key the phone has deleted.
    const devices = this.config.devices.map((device) => {
      if (device.id === id) return withPush(device, parsed.data)
      return token !== undefined && opened(device.push)?.token === token ? withPush(device, undefined) : device
    })
    this.commit({ ...this.config, devices })
    if (parsed.data && !this.key) void this.unlock()
  }

  /** Gets the key, opens the saved registrations and saves all of them sealed. Without a key the plain text still leaves the file, and the next registration tries again. */
  private async unlock(): Promise<void> {
    if (this.unlocking) return
    this.unlocking = true
    try { this.key = (await this.keys.find()) ?? (await this.keys.make()) } catch (error) { console.error(errorMessage(error)) }
    this.unlocking = false
    try { this.commit({ ...this.config, devices: this.key ? openAll(this.config.devices, this.key) : this.config.devices }) } catch (error) { console.error(`Comet could not save its paired devices: ${errorMessage(error)}`) }
    if (this.key && this.config.devices.some((d) => d.push)) this.onUnlocked?.()
  }

  private updateDevice(id: string, patch: () => Partial<StoredDevice>): StoredDevice | undefined {
    const idx = this.config.devices.findIndex((d) => d.id === id)
    if (idx < 0) return undefined
    const updated: SavedDevice = { ...this.config.devices[idx]!, ...patch() }
    const devices = [...this.config.devices]
    devices[idx] = updated
    this.commit({ ...this.config, devices })
    return view(updated)
  }

  private commit(next: StoredConfig): void {
    if (this.corruptError && existsSync(this.path)) try { copyFileSync(this.path, `${this.path}.corrupt.${Date.now()}.bak`) } catch {}
    const devices = next.devices.map((d) => withPush(d, d.push && "token" in d.push ? this.key && sealJson(d.push, this.key, d.id) : d.push))
    writeFileAtomic(this.path, JSON.stringify({ ...next, devices }, null, 2), 0o600)
    this.config = next
    this.corruptError = undefined
  }
}

function loadConfig(path: string): { readonly config: StoredConfig; readonly error?: string } {
  const empty = (): StoredConfig => ({ version: 1, serverId: randomUUID(), enabled: false, stayAwakePluggedIn: false, devices: [] })
  if (!existsSync(path)) return { config: empty() }
  try {
    const parsed = StoredConfigSchema.safeParse(JSON.parse(readFileSync(path, "utf8")))
    if (parsed.success) return { config: parsed.data }
  } catch {}
  return { config: empty(), error: "Saved devices configuration could not be read; remote access stays off until updated." }
}
