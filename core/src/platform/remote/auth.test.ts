import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildPairingUri,
  codesEqual,
  defaultRemotePort,
  deriveConfirmCode,
  DeviceStore,
  generateChallengeNonce,
  generateDeviceKeypair,
  generatePairingCode,
  parsePairingUri,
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
