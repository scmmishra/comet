import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildPairingUri, codesEqual, decodePublicKeyBytes, defaultRemotePort, deriveConfirmCode, DeviceStore,
  generateChallengeNonce, generateDeviceKeypair, generatePairingCode, parsePairingUri, sanitizeDeviceName,
  signAuthChallenge, signPairChallenge, verifyAuthSignature, verifyPairSignature,
} from "./auth"

let tempDir: string
beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), "comet-remote-auth-")) })
afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

test("signs and verifies Ed25519 auth and pairing challenges", () => {
  const keys = generateDeviceKeypair(), other = generateDeviceKeypair(), serverId = "srv-1", nonce = generateChallengeNonce(), code = generatePairingCode()
  const authSig = signAuthChallenge(keys.privateKey, serverId, nonce)
  for (const [pub, srv, n, ok] of [[keys.publicKey, serverId, nonce, true], [other.publicKey, serverId, nonce, false], [keys.publicKey, "srv-2", nonce, false], [keys.publicKey, serverId, `${nonce}x`, false], ["not-base64!", serverId, nonce, false]] as const) {
    expect(verifyAuthSignature(pub, srv, n, authSig)).toBe(ok)
  }
  const pairSig = signPairChallenge(keys.privateKey, serverId, nonce, code)
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, code.toLowerCase().replace("-", ""), pairSig)).toBe(true)
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, "ZZZZ-ZZZZ", pairSig)).toBe(false)

  const confirmA = deriveConfirmCode(serverId, nonce, code, keys.publicKey)
  expect(confirmA).toMatch(/^\d{3} \d{3}$/)
  expect(confirmA).toBe(deriveConfirmCode(serverId, nonce, code.replace("-", "").toLowerCase(), keys.publicKey))
  expect(deriveConfirmCode(serverId, nonce, code, other.publicKey)).not.toBe(confirmA)
  expect(codesEqual(code, code.toLowerCase().replace("-", ""))).toBe(true)
  expect(codesEqual("", "")).toBe(false)
})

test("builds and parses pairing URIs and default ports", () => {
  const uri = buildPairingUri({ host: "mac.tailnet.ts.net", ip: "100.64.1.2", port: 7420, code: "AB23-CD45" })
  expect(parsePairingUri(uri)).toEqual({ host: "mac.tailnet.ts.net", ip: "100.64.1.2", port: 7420, code: "AB23-CD45" })
  expect(() => parsePairingUri("https://example.com")).toThrow()
  expect(() => parsePairingUri("comet://pair?port=7420")).toThrow()
  expect(defaultRemotePort(undefined, "main")).toBe(7420); expect(defaultRemotePort(undefined, "native")).toBe(7421); expect(defaultRemotePort("9999", "main")).toBe(9999)
})

test("persists devices with 0o600 permissions and isolates corrupt files safely", () => {
  const path = join(tempDir, "devices.json"), store = new DeviceStore(path), keys = generateDeviceKeypair()
  expect(store.enabled).toBe(false); expect(store.list()).toEqual([])
  store.setEnabled(true); store.setStayAwakePluggedIn(true)
  const added = store.addDevice({ name: "My iPhone", publicKey: keys.publicKey, tailscaleNode: "iphone.tailnet.ts.net", now: 1000 })
  expect(statSync(path).mode & 0o777).toBe(0o600)

  const reloaded = new DeviceStore(path)
  expect(reloaded.enabled).toBe(true); expect(reloaded.stayAwakePluggedIn).toBe(true)
  expect(reloaded.list()).toHaveLength(1); expect(reloaded.findByPublicKey(keys.publicKey)?.id).toBe(added.id)
  reloaded.renameDevice(added.id, "Work Phone"); reloaded.touchDevice(added.id, { tailscaleUser: "shivam", now: 2000 })
  expect(new DeviceStore(path).find(added.id)).toMatchObject({ name: "Work Phone", tailscaleUser: "shivam", lastSeenAt: 2000 })
  expect(reloaded.removeDevice(added.id)).toBe(true); expect(reloaded.list()).toEqual([])

  writeFileSync(path, "{corrupt json")
  const broken = new DeviceStore(path)
  expect(broken.enabled).toBe(false); expect(broken.list()).toEqual([]); expect(broken.loadError).toBeDefined(); expect(existsSync(path)).toBe(true)
  broken.setEnabled(false)
  expect(broken.loadError).toBeUndefined(); expect(readdirSync(tempDir).some((f) => f.includes(".corrupt."))).toBe(true)
})

test("enforces cryptographic domain separation, key length bounds, name sanitization, and store boundaries", () => {
  const keys = generateDeviceKeypair(), serverId = "srv-domain", nonce = generateChallengeNonce(), code = "AB23-CD45"
  expect(verifyPairSignature(keys.publicKey, serverId, nonce, code, signAuthChallenge(keys.privateKey, serverId, nonce))).toBe(false)
  expect(verifyAuthSignature(keys.publicKey, serverId, nonce, signPairChallenge(keys.privateKey, serverId, nonce, code))).toBe(false)
  expect(decodePublicKeyBytes(keys.publicKey)?.length).toBe(32)
  for (const bad of [Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), "bad key!"]) expect(decodePublicKeyBytes(bad)).toBeUndefined()
  for (const [a, b, eq] of [["AB23-CD45", "AB23-CD45", true], ["AB23-CD45", "AB23", false], ["AB23", "AB23-CD45", false], ["AB23-CD45", "AB23-CD46", false]] as const) expect(codesEqual(a, b)).toBe(eq)

  expect(sanitizeDeviceName("  \n\t ")).toBe("Remote device"); expect(sanitizeDeviceName("iPhone\n\tPro")).toBe("iPhone Pro"); expect(sanitizeDeviceName("x".repeat(100))).toHaveLength(64)
  for (const [raw, inst, port] of [["0", "main", 0], ["65535", "main", 65535], ["65536", "main", 7420], ["-1", "native", 7421], ["abc", "native", 7421]] as const) expect(defaultRemotePort(raw, inst)).toBe(port)
  for (const badUri of ["not a uri", "comet://pair?host=mac.ts.net&port=7420", "comet://pair?host=mac.ts.net&port=70000&code=AB23-CD45", "comet://pair?port=7420&code=AB23-CD45"]) expect(() => parsePairingUri(badUri)).toThrow()
  expect(parsePairingUri(buildPairingUri({ ip: "100.64.1.9", port: 7420, code: "AB23-CD45" }))).toEqual({ ip: "100.64.1.9", port: 7420, code: "AB23-CD45" })

  const store = new DeviceStore(join(tempDir, "devices-boundary.json")), added = store.addDevice({ name: "Keep", publicKey: keys.publicKey, now: 500 })
  expect(store.renameDevice("missing-id", "New")).toBeUndefined(); expect(store.removeDevice("missing-id")).toBe(false); expect(store.find(added.id)?.name).toBe("Keep")
})

test("keeps memory in sync with disk when saving fails", () => {
  const lockedDir = join(tempDir, "locked")
  mkdirSync(lockedDir)
  const store = new DeviceStore(join(lockedDir, "devices.json")), dev = store.addDevice({ name: "Original", publicKey: generateDeviceKeypair().publicKey, now: 100 })
  store.setEnabled(true)
  chmodSync(lockedDir, 0o500)
  try {
    expect(() => store.setEnabled(false)).toThrow(); expect(store.enabled).toBe(true)
    expect(() => store.addDevice({ name: "Unsaved", publicKey: generateDeviceKeypair().publicKey, now: 200 })).toThrow(); expect(store.list()).toHaveLength(1)
    expect(() => store.renameDevice(dev.id, "Renamed")).toThrow(); expect(store.find(dev.id)?.name).toBe("Original")
    expect(() => store.removeDevice(dev.id)).toThrow(); expect(store.find(dev.id)?.name).toBe("Original")
  } finally { chmodSync(lockedDir, 0o700) }
  expect(store.removeDevice(dev.id)).toBe(true); expect(store.list()).toEqual([])
})

test("saves, clears and removes a device's push registration, and loads a file from before it", () => {
  const path = join(tempDir, "devices.json"), store = new DeviceStore(path), { id } = store.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey, now: 100 })
  expect(readFileSync(path, "utf8")).not.toContain("push")
  expect(new DeviceStore(path).loadError).toBeUndefined(); expect(new DeviceStore(path).find(id)?.name).toBe("Phone")

  const push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: false }
  store.setPush(id, push)
  expect(new DeviceStore(path).find(id)?.push).toEqual(push)
  store.setPush(id, undefined)
  expect(store.find(id)?.push).toBeUndefined(); expect(readFileSync(path, "utf8")).not.toContain("push")

  store.setPush(id, push); store.removeDevice(id)
  expect(readFileSync(path, "utf8")).not.toContain(push.key)
  expect(() => store.setPush(id, push)).toThrow("Device not found.")
})

test("a token belongs to the device that registered it last", () => {
  const store = new DeviceStore(join(tempDir, "devices.json")), add = (name: string) => store.addDevice({ name, publicKey: generateDeviceKeypair().publicKey }).id
  const [old, again, other] = [add("Phone"), add("Phone again"), add("Pad")]
  const push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: false, phone: true }, pad = { ...push, token: "1e".repeat(32), phone: false }
  store.setPush(old, push); store.setPush(other, pad)
  store.setPush(again, { ...push, key: Buffer.alloc(32, 9).toString("base64") })
  expect([store.find(old)?.push, store.find(again)?.push?.token, store.find(other)?.push]).toEqual([undefined, push.token, pad])
})

test("refuses a bad push registration without naming its values, and keeps the last one", () => {
  const store = new DeviceStore(join(tempDir, "devices.json")), { id } = store.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey })
  const push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: true }
  store.setPush(id, { ...push, token: "ab".repeat(100) }); store.setPush(id, push)
  for (const bad of [
    { token: "0f".repeat(31) }, { token: "0f".repeat(101) }, { token: "zz".repeat(32) },
    { key: Buffer.alloc(31, 7).toString("base64") }, { key: Buffer.alloc(33, 7).toString("base64") }, { key: `!${push.key}` }, { key: "" },
    { finished: undefined as never }, { phone: "yes" as never },
  ]) expect(() => store.setPush(id, { ...push, ...bad })).toThrow(/^The notification registration is not valid\.$/)
  expect(store.find(id)?.push).toEqual(push)
})
