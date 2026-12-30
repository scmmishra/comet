import { decodePublicKeyBytes, type PushRegistration } from "@comet/protocol"
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import { copyFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { instanceHome, instanceName, writeFileAtomic } from "../data-files"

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
  push: PushSchema.optional(),
})

const StoredConfigSchema = z.object({
  version: z.literal(1),
  serverId: z.string().min(1),
  enabled: z.boolean(),
  stayAwakePluggedIn: z.boolean(),
  devices: z.array(StoredDeviceSchema),
})

export type StoredDevice = Readonly<z.infer<typeof StoredDeviceSchema>>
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

export class DeviceStore {
  private readonly path: string
  private config: StoredConfig
  private corruptError: string | undefined

  constructor(path = join(instanceHome(), "devices.json")) {
    this.path = path
    const loaded = loadConfig(path)
    this.config = loaded.config
    this.corruptError = loaded.error
  }

  get serverId(): string { return this.config.serverId }
  get enabled(): boolean { return this.config.enabled }
  get stayAwakePluggedIn(): boolean { return this.config.stayAwakePluggedIn }
  get loadError(): string | undefined { return this.corruptError }
  list(): readonly StoredDevice[] { return this.config.devices.map((d) => ({ ...d })) }
  find(id: string): StoredDevice | undefined { const d = this.config.devices.find((x) => x.id === id); return d && { ...d } }
  findByPublicKey(publicKey: string): StoredDevice | undefined { const d = this.config.devices.find((x) => x.publicKey === publicKey); return d && { ...d } }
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
      const { push: old, ...rest } = device
      if (device.id === id) return parsed.data ? { ...rest, push: parsed.data } : rest
      return token !== undefined && old?.token === token ? rest : device
    })
    this.commit({ ...this.config, devices })
  }

  private updateDevice(id: string, patch: (prev: StoredDevice) => Partial<StoredDevice>): StoredDevice | undefined {
    const idx = this.config.devices.findIndex((d) => d.id === id)
    if (idx < 0) return undefined
    const prev = this.config.devices[idx]!, updated: StoredDevice = { ...prev, ...patch(prev) }
    const devices = [...this.config.devices]
    devices[idx] = updated
    this.commit({ ...this.config, devices })
    return { ...updated }
  }

  private commit(next: StoredConfig): void {
    if (this.corruptError && existsSync(this.path)) try { copyFileSync(this.path, `${this.path}.corrupt.${Date.now()}.bak`) } catch {}
    writeFileAtomic(this.path, JSON.stringify(next, null, 2), 0o600)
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
