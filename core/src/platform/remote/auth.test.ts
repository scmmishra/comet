import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildPairingUri,
  codesEqual,
  decodePublicKeyBytes,
  defaultRemotePort,
  deriveConfirmCode,
  DeviceStore,
  generateChallengeNonce,
  generateDeviceKeypair,
  generatePairingCode,
  parsePairingUri,
  sanitizeDeviceName,
  signAuthChallenge,
  signPairChallenge,
  verifyAuthSignature,
  verifyPairSignature,
} from "./auth"

let tempDir: string
beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "comet-remote-auth-")) })
afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

test("signs and verifies Ed25519 auth and pairing challenges", () => {
  const keys = generateDeviceKeypair()
  const other = generateDeviceKeypair()
  const serverId = "srv-1"
  const nonce = generateChallengeNonce()
  const code = generatePairingCode()

  const authSig = signAuthChallenge(keys.privateKey, serverId, nonce)
  expect(verifyAuthSignature(keys.publicKey, serverId, nonce, authSig)).toBe(true)
  expect(verifyAuthSignature(other.publicKey, serverId, nonce, authSig)).toBe(false)
  expect(verifyAuthSignature(keys.publicKey, "srv-2", nonce, authSig)).toBe(false)
  expect(verifyAuthSignature(keys.publicKey, serverId, `${nonce}x`, authSig)).toBe(false)
  expect(verifyAuthSignature("not-base64!", serverId, nonce, authSig)).toBe(false)

  const pairSig = signPairChallenge(keys.privateKey, serverId, nonce, code)
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, code.toLowerCase().replace("-", ""), pairSig)).toBe(true)
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, "ZZZZ-ZZZZ", pairSig)).toBe(false)

  const confirmA = deriveConfirmCode(serverId, nonce, code, keys.publicKey)
  const confirmB = deriveConfirmCode(serverId, nonce, code.replace("-", "").toLowerCase(), keys.publicKey)
  expect(confirmA).toMatch(/^\d{3} \d{3}$/)
  expect(confirmA).toBe(confirmB)
  expect(deriveConfirmCode(serverId, nonce, code, other.publicKey)).not.toBe(confirmA)

  expect(codesEqual(code, code.toLowerCase().replace("-", ""))).toBe(true)
  expect(codesEqual("", "")).toBe(false)
})

test("builds and parses pairing URIs and default ports", () => {
  const uri = buildPairingUri({ host: "mac.tailnet.ts.net", ip: "100.64.1.2", port: 7420, code: "AB23-CD45" })
  expect(parsePairingUri(uri)).toEqual({ host: "mac.tailnet.ts.net", ip: "100.64.1.2", port: 7420, code: "AB23-CD45" })
  expect(() => parsePairingUri("https://example.com")).toThrow()
  expect(() => parsePairingUri("comet://pair?port=7420")).toThrow()

  expect(defaultRemotePort(undefined, "main")).toBe(7420)
  expect(defaultRemotePort(undefined, "native")).toBe(7421)
  expect(defaultRemotePort("9999", "main")).toBe(9999)
})

test("persists devices with 0o600 permissions and isolates corrupt files safely", () => {
  const path = join(tempDir, "devices.json")
  const store = new DeviceStore(path)
  expect(store.enabled).toBe(false)
  expect(store.list()).toEqual([])

  const keys = generateDeviceKeypair()
  store.setEnabled(true)
  store.setStayAwakePluggedIn(true)
  const added = store.addDevice({ name: "My iPhone", publicKey: keys.publicKey, tailscaleNode: "iphone.tailnet.ts.net", now: 1000 })
  expect(statSync(path).mode & 0o777).toBe(0o600)

  const reloaded = new DeviceStore(path)
  expect(reloaded.enabled).toBe(true)
  expect(reloaded.stayAwakePluggedIn).toBe(true)
  expect(reloaded.list()).toHaveLength(1)
  expect(reloaded.findByPublicKey(keys.publicKey)?.id).toBe(added.id)

  reloaded.renameDevice(added.id, "Work Phone")
  reloaded.touchDevice(added.id, { tailscaleUser: "shivam", now: 2000 })
  expect(new DeviceStore(path).find(added.id)).toMatchObject({ name: "Work Phone", tailscaleUser: "shivam", lastSeenAt: 2000 })
  expect(reloaded.removeDevice(added.id)).toBe(true)
  expect(reloaded.list()).toEqual([])

  writeFileSync(path, "{corrupt json")
  const broken = new DeviceStore(path)
  expect(broken.enabled).toBe(false)
  expect(broken.list()).toEqual([])
  expect(broken.loadError).toBeDefined()
  expect(existsSync(path)).toBe(true)
  // First explicit mutation backs up the corrupt file before writing clean state.
  broken.setEnabled(false)
  expect(broken.loadError).toBeUndefined()
  expect(readdirSync(tempDir).some((f) => f.includes(".corrupt."))).toBe(true)
})

test("enforces cryptographic domain separation, key length bounds, name sanitization, and store boundaries", () => {
  const keys = generateDeviceKeypair()
  const serverId = "srv-domain"
  const nonce = generateChallengeNonce()
  const code = "AB23-CD45"

  // Domain separation: auth signature cannot pass pair check and pair signature cannot pass auth check.
  const authSig = signAuthChallenge(keys.privateKey, serverId, nonce)
  const pairSig = signPairChallenge(keys.privateKey, serverId, nonce, code)
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, code, authSig)).toBe(false)
  expect(verifyAuthSignature(keys.publicKey, serverId, nonce, pairSig)).toBe(false)

  // Key decoding rejects wrong byte lengths and non-base64 characters.
  expect(decodePublicKeyBytes(keys.publicKey)?.length).toBe(32)
  expect(decodePublicKeyBytes(Buffer.alloc(31).toString("base64"))).toBeUndefined()
  expect(decodePublicKeyBytes(Buffer.alloc(33).toString("base64"))).toBeUndefined()
  expect(decodePublicKeyBytes("bad key!")).toBeUndefined()

  // Pairing code equality rejects prefix/substring mismatches and handles hyphen/case normalization.
  expect(codesEqual("AB23-CD45", "AB23-CD45")).toBe(true)
  expect(codesEqual("AB23-CD45", "AB23")).toBe(false)
  expect(codesEqual("AB23", "AB23-CD45")).toBe(false)
  expect(codesEqual("AB23-CD45", "AB23-CD46")).toBe(false)

  // Device name sanitization collapses tabs/newlines, caps to 64 chars, and falls back when empty.
  expect(sanitizeDeviceName("  \n\t ")).toBe("Remote device")
  expect(sanitizeDeviceName("iPhone\n\tPro")).toBe("iPhone Pro")
  expect(sanitizeDeviceName("x".repeat(100))).toHaveLength(64)

  // Default remote port validation covers boundaries and rejects out-of-range/non-numeric strings.
  expect(defaultRemotePort("0", "main")).toBe(0)
  expect(defaultRemotePort("65535", "main")).toBe(65535)
  expect(defaultRemotePort("65536", "main")).toBe(7420)
  expect(defaultRemotePort("-1", "native")).toBe(7421)
  expect(defaultRemotePort("abc", "native")).toBe(7421)

  // Pairing URI validation rejects missing fields and out-of-range ports.
  expect(() => parsePairingUri("not a uri")).toThrow()
  expect(() => parsePairingUri("comet://pair?host=mac.ts.net&port=7420")).toThrow()
  expect(() => parsePairingUri("comet://pair?host=mac.ts.net&port=70000&code=AB23-CD45")).toThrow()
  expect(() => parsePairingUri("comet://pair?port=7420&code=AB23-CD45")).toThrow()
  expect(parsePairingUri(buildPairingUri({ ip: "100.64.1.9", port: 7420, code: "AB23-CD45" }))).toEqual({
    ip: "100.64.1.9",
    port: 7420,
    code: "AB23-CD45",
  })

  // DeviceStore rename/remove return false for unknown ids without mutating existing entries.
  const store = new DeviceStore(join(tempDir, "devices-boundary.json"))
  const added = store.addDevice({ name: "Keep", publicKey: keys.publicKey, now: 500 })
  expect(store.renameDevice("missing-id", "New")).toBeUndefined()
  expect(store.removeDevice("missing-id")).toBe(false)
  expect(store.find(added.id)?.name).toBe("Keep")
})

test("keeps memory in sync with disk when saving fails", () => {
  const lockedDir = join(tempDir, "locked")
  mkdirSync(lockedDir)
  const filePath = join(lockedDir, "devices.json")
  const store = new DeviceStore(filePath)
  const keys = generateDeviceKeypair()
  const dev = store.addDevice({ name: "Original", publicKey: keys.publicKey, now: 100 })
  store.setEnabled(true)

  chmodSync(lockedDir, 0o500)
  try {
    expect(() => store.setEnabled(false)).toThrow()
    expect(store.enabled).toBe(true)

    const second = generateDeviceKeypair()
    expect(() => store.addDevice({ name: "Unsaved", publicKey: second.publicKey, now: 200 })).toThrow()
    expect(store.list()).toHaveLength(1)

    expect(() => store.renameDevice(dev.id, "Renamed")).toThrow()
    expect(store.find(dev.id)?.name).toBe("Original")

    expect(() => store.removeDevice(dev.id)).toThrow()
    expect(store.find(dev.id)?.name).toBe("Original")
  } finally {
    chmodSync(lockedDir, 0o700)
  }

  // Once writable again, the original state can be updated cleanly.
  expect(store.removeDevice(dev.id)).toBe(true)
  expect(store.list()).toEqual([])
})
