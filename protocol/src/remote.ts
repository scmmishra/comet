import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"

// Raw 32-byte Ed25519 keys wrapped in RFC 8410 ASN.1 DER prefixes for node:crypto.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")
const ED25519_KEY_BYTES = 32

export interface DeviceKeypair { readonly publicKey: string; readonly privateKey: string }
export interface ParsedPairingUri { readonly host?: string; readonly ip?: string; readonly port: number; readonly code: string }

export const normalizePairingCode = (code: string): string => code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "")
export const formatRemoteWsUrl = (host: string, port: number): string => `ws://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`

export function decodePublicKeyBytes(publicKeyB64: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/=_-]+$/.test(publicKeyB64)) return undefined
  const bytes = Buffer.from(publicKeyB64, "base64")
  return bytes.length === ED25519_KEY_BYTES ? bytes : undefined
}

export function generateDeviceKeypair(): DeviceKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    publicKey: (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-ED25519_KEY_BYTES).toString("base64"),
    privateKey: (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-ED25519_KEY_BYTES).toString("base64"),
  }
}

const authPayload = (serverId: string, nonce: string) => Buffer.from(`comet-auth-v1\n${serverId}\n${nonce}`, "utf8")
const pairPayload = (serverId: string, nonce: string, code: string) => Buffer.from(`comet-pair-v1\n${serverId}\n${nonce}\n${normalizePairingCode(code)}`, "utf8")

function signMsg(privateKeyB64: string, payload: Buffer): string {
  const raw = decodePublicKeyBytes(privateKeyB64)
  if (!raw) throw new Error("Invalid Ed25519 private key.")
  return sign(null, payload, createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" })).toString("base64")
}

function verifyMsg(publicKeyB64: string, payload: Buffer, signatureB64: string): boolean {
  try {
    const raw = decodePublicKeyBytes(publicKeyB64)
    return raw ? verify(null, payload, createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" }), Buffer.from(signatureB64, "base64")) : false
  } catch { return false }
}

export const signAuthChallenge = (priv: string, serverId: string, nonce: string): string => signMsg(priv, authPayload(serverId, nonce))
export const verifyAuthSignature = (pub: string, serverId: string, nonce: string, sig: string): boolean => verifyMsg(pub, authPayload(serverId, nonce), sig)
export const signPairChallenge = (priv: string, serverId: string, nonce: string, code: string): string => signMsg(priv, pairPayload(serverId, nonce, code))
export const verifyPairSignature = (pub: string, serverId: string, nonce: string, code: string, sig: string): boolean => verifyMsg(pub, pairPayload(serverId, nonce, code), sig)

export function deriveConfirmCode(serverId: string, nonce: string, pairingCode: string, publicKeyB64: string): string {
  const input = `comet-confirm-v1\n${serverId}\n${nonce}\n${normalizePairingCode(pairingCode)}\n${publicKeyB64}`
  const digits = String(createHash("sha256").update(input, "utf8").digest().readUInt32BE(0) % 1_000_000).padStart(6, "0")
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

export function buildPairingUri(options: ParsedPairingUri): string {
  const params = new URLSearchParams()
  if (options.host) params.set("host", options.host)
  if (options.ip) params.set("ip", options.ip)
  params.set("port", String(options.port))
  params.set("code", options.code)
  return `comet://pair?${params.toString()}`
}

export function parsePairingUri(raw: string): ParsedPairingUri {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error("Invalid pairing URI.") }
  if (url.protocol !== "comet:" || url.hostname !== "pair") throw new Error("Not a Comet pairing URI.")
  const port = Number.parseInt(url.searchParams.get("port") ?? "", 10), code = url.searchParams.get("code")?.trim()
  const host = url.searchParams.get("host")?.trim() || undefined, ip = url.searchParams.get("ip")?.trim() || undefined
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !code || (!host && !ip)) {
    throw new Error("Pairing URI is missing required connection fields.")
  }
  return { ...(host ? { host } : {}), ...(ip ? { ip } : {}), port, code }
}
