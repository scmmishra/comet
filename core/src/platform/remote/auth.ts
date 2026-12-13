import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto"
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { instanceHome, instanceName, writeFileAtomic } from "../data-files"

// Raw 32-byte Ed25519 keys wrapped in RFC 8410 ASN.1 DER prefixes for node:crypto.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")
const ED25519_KEY_BYTES = 32
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const DEFAULT_MAIN_PORT = 7420
const DEFAULT_DEV_PORT = 7421

export interface DeviceKeypair {
  readonly publicKey: string
  readonly privateKey: string
}

export interface StoredDevice {
  readonly id: string
  readonly name: string
  readonly publicKey: string
  readonly tailscaleNode?: string
  readonly tailscaleUser?: string
  readonly addedAt: number
  readonly lastSeenAt?: number
}

interface StoredConfig {
  readonly version: 1
  readonly serverId: string
  readonly enabled: boolean
  readonly stayAwakePluggedIn: boolean
  readonly devices: StoredDevice[]
}

const StoredDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  publicKey: z.string().min(1),
  tailscaleNode: z.string().min(1).optional(),
  tailscaleUser: z.string().min(1).optional(),
  addedAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative().optional(),
})

const StoredConfigSchema = z.object({
  version: z.literal(1),
  serverId: z.string().min(1),
  enabled: z.boolean(),
  stayAwakePluggedIn: z.boolean(),
  devices: z.array(StoredDeviceSchema),
})

export function defaultRemotePort(rawOverride = process.env.COMET_REMOTE_PORT, instance = instanceName()): number {
  if (rawOverride !== undefined && /^\d+$/.test(rawOverride.trim())) {
    const parsed = Number.parseInt(rawOverride.trim(), 10)
    if (parsed >= 0 && parsed <= 65535) return parsed
  }
  return instance === "main" ? DEFAULT_MAIN_PORT : DEFAULT_DEV_PORT
}

export function decodePublicKeyBytes(publicKeyB64: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/=_-]+$/.test(publicKeyB64)) return undefined
  const bytes = Buffer.from(publicKeyB64, "base64")
  return bytes.length === ED25519_KEY_BYTES ? bytes : undefined
}

function importPublicKey(publicKeyB64: string) {
  const raw = decodePublicKeyBytes(publicKeyB64)
  if (!raw) return undefined
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" })
}

function importPrivateKey(privateKeyB64: string) {
  const raw = decodePublicKeyBytes(privateKeyB64)
  if (!raw) throw new Error("Invalid Ed25519 private key.")
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" })
}

export function generateDeviceKeypair(): DeviceKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer
  return {
    publicKey: spki.subarray(-ED25519_KEY_BYTES).toString("base64"),
    privateKey: pkcs8.subarray(-ED25519_KEY_BYTES).toString("base64"),
  }
}

export const normalizePairingCode = (code: string): string => code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "")

export function generatePairingCode(): string {
  let raw = ""
  for (let i = 0; i < 8; i++) raw += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]!
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

export function codesEqual(a: string, b: string): boolean {
  const normA = Buffer.from(normalizePairingCode(a), "utf8")
  const normB = Buffer.from(normalizePairingCode(b), "utf8")
  if (normA.length === 0 || normA.length !== normB.length) return false
  return timingSafeEqual(normA, normB)
}

const authPayload = (serverId: string, nonce: string) => Buffer.from(`comet-auth-v1\n${serverId}\n${nonce}`, "utf8")
const pairPayload = (serverId: string, nonce: string, pairingCode: string) =>
  Buffer.from(`comet-pair-v1\n${serverId}\n${nonce}\n${normalizePairingCode(pairingCode)}`, "utf8")

export function signAuthChallenge(privateKeyB64: string, serverId: string, nonce: string): string {
  return sign(null, authPayload(serverId, nonce), importPrivateKey(privateKeyB64)).toString("base64")
}

export function verifyAuthSignature(publicKeyB64: string, serverId: string, nonce: string, signatureB64: string): boolean {
  try {
    const key = importPublicKey(publicKeyB64)
    if (!key) return false
    return verify(null, authPayload(serverId, nonce), key, Buffer.from(signatureB64, "base64"))
  } catch {
    return false
  }
}

export function signPairChallenge(privateKeyB64: string, serverId: string, nonce: string, pairingCode: string): string {
  return sign(null, pairPayload(serverId, nonce, pairingCode), importPrivateKey(privateKeyB64)).toString("base64")
}

export function verifyPairSignature(
  publicKeyB64: string,
  serverId: string,
  nonce: string,
  pairingCode: string,
  signatureB64: string,
): boolean {
  try {
    const key = importPublicKey(publicKeyB64)
    if (!key) return false
    return verify(null, pairPayload(serverId, nonce, pairingCode), key, Buffer.from(signatureB64, "base64"))
  } catch {
    return false
  }
}

export function deriveConfirmCode(serverId: string, nonce: string, pairingCode: string, publicKeyB64: string): string {
  const input = `comet-confirm-v1\n${serverId}\n${nonce}\n${normalizePairingCode(pairingCode)}\n${publicKeyB64}`
  const digest = createHash("sha256").update(input, "utf8").digest()
  const value = digest.readUInt32BE(0) % 1_000_000
  const digits = String(value).padStart(6, "0")
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

export function sanitizeDeviceName(raw: string, fallback = "Remote device"): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64)
  return cleaned || fallback
}

export function buildPairingUri(options: {
  readonly host?: string
  readonly ip?: string
  readonly port: number
  readonly code: string
}): string {
  const params = new URLSearchParams()
  if (options.host) params.set("host", options.host)
  if (options.ip) params.set("ip", options.ip)
  params.set("port", String(options.port))
  params.set("code", options.code)
  return `comet://pair?${params.toString()}`
}

export interface ParsedPairingUri {
  readonly host?: string
  readonly ip?: string
  readonly port: number
  readonly code: string
}

export function parsePairingUri(raw: string): ParsedPairingUri {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error("Invalid pairing URI.")
  }
  if (url.protocol !== "comet:" || url.hostname !== "pair") throw new Error("Not a Comet pairing URI.")
  const port = Number.parseInt(url.searchParams.get("port") ?? "", 10)
  const code = url.searchParams.get("code")?.trim()
  const host = url.searchParams.get("host")?.trim() || undefined
  const ip = url.searchParams.get("ip")?.trim() || undefined
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !code || (!host && !ip)) {
    throw new Error("Pairing URI is missing required connection fields.")
  }
  return { ...(host ? { host } : {}), ...(ip ? { ip } : {}), port, code }
}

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
  find(id: string): StoredDevice | undefined {
    const found = this.config.devices.find((d) => d.id === id)
    return found ? { ...found } : undefined
  }
  findByPublicKey(publicKey: string): StoredDevice | undefined {
    const found = this.config.devices.find((d) => d.publicKey === publicKey)
    return found ? { ...found } : undefined
  }

  setEnabled(enabled: boolean): void {
    this.config = { ...this.config, enabled }
    this.save()
  }

  setStayAwakePluggedIn(stayAwakePluggedIn: boolean): void {
    this.config = { ...this.config, stayAwakePluggedIn }
    this.save()
  }

  addDevice(input: {
    readonly name: string
    readonly publicKey: string
    readonly tailscaleNode?: string
    readonly tailscaleUser?: string
    readonly now?: number
  }): StoredDevice {
    if (!decodePublicKeyBytes(input.publicKey)) throw new Error("Invalid device public key.")
    if (this.findByPublicKey(input.publicKey)) throw new Error("This device key is already approved.")
    const now = input.now ?? Date.now()
    const device: StoredDevice = {
      id: randomUUID(),
      name: sanitizeDeviceName(input.name),
      publicKey: input.publicKey,
      ...(input.tailscaleNode ? { tailscaleNode: input.tailscaleNode } : {}),
      ...(input.tailscaleUser ? { tailscaleUser: input.tailscaleUser } : {}),
      addedAt: now,
      lastSeenAt: now,
    }
    this.config = { ...this.config, devices: [...this.config.devices, device] }
    this.save()
    return { ...device }
  }

  renameDevice(id: string, name: string): StoredDevice | undefined {
    const cleaned = sanitizeDeviceName(name, "")
    if (!cleaned) throw new Error("Device name cannot be empty.")
    const idx = this.config.devices.findIndex((d) => d.id === id)
    if (idx < 0) return undefined
    const updated: StoredDevice = { ...this.config.devices[idx]!, name: cleaned }
    const devices = [...this.config.devices]
    devices[idx] = updated
    this.config = { ...this.config, devices }
    this.save()
    return { ...updated }
  }

  removeDevice(id: string): boolean {
    const next = this.config.devices.filter((d) => d.id !== id)
    if (next.length === this.config.devices.length) return false
    this.config = { ...this.config, devices: next }
    this.save()
    return true
  }

  touchDevice(id: string, meta?: { readonly tailscaleNode?: string; readonly tailscaleUser?: string; readonly now?: number }): void {
    const idx = this.config.devices.findIndex((d) => d.id === id)
    if (idx < 0) return
    const prev = this.config.devices[idx]!
    const next: StoredDevice = {
      ...prev,
      lastSeenAt: meta?.now ?? Date.now(),
      ...(meta?.tailscaleNode ? { tailscaleNode: meta.tailscaleNode } : {}),
      ...(meta?.tailscaleUser ? { tailscaleUser: meta.tailscaleUser } : {}),
    }
    const devices = [...this.config.devices]
    devices[idx] = next
    this.config = { ...this.config, devices }
    this.save()
  }

  private save(): void {
    if (this.corruptError && existsSync(this.path)) {
      try { copyFileSync(this.path, `${this.path}.corrupt.${Date.now()}.bak`) } catch {}
    }
    writeFileAtomic(this.path, JSON.stringify(this.config, null, 2))
    chmodSync(this.path, 0o600)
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
  return {
    config: empty(),
    error: "Saved devices configuration could not be read; remote access stays off until updated.",
  }
}
