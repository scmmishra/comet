import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { until } from "../../test-support"
import { keychainKey, memoryKey, type KeyStore } from "../keychain"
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

const push = { token: "0f".repeat(32), key: Buffer.alloc(32, 7).toString("base64"), finished: true, phone: false }

function pairedPhone(keys: KeyStore = memoryKey()) {
  const path = join(tempDir, "devices.json"), store = new DeviceStore(path, keys)
  const { id } = store.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey, now: 100 })
  const text = () => readFileSync(path, "utf8"), savedPush = () => JSON.parse(text()).devices[0].push
  const write = (value: unknown) => { const file = JSON.parse(text()); file.devices[0].push = value; writeFileSync(path, JSON.stringify(file)) }
  return { path, keys, store, id, text, savedPush, write }
}

test("saves a push registration sealed, opens it again, and clears and removes it", async () => {
  const { path, keys, store, id, text, savedPush } = pairedPhone()
  expect(text()).not.toContain("push")
  expect(new DeviceStore(path, keys).loadError).toBeUndefined(); expect(new DeviceStore(path, keys).find(id)?.name).toBe("Phone")
  expect(await keys.find()).toBeUndefined()

  store.setPush(id, push)
  expect(store.find(id)?.push).toEqual(push); expect(text()).not.toContain("push")
  await until(() => savedPush())
  expect(Object.keys(savedPush()).sort()).toEqual(["data", "iv", "tag"])
  expect(text()).not.toContain(push.token); expect(text()).not.toContain(push.key); expect(statSync(path).mode & 0o777).toBe(0o600)

  const reloaded = new DeviceStore(path, keys)
  expect(reloaded.find(id)?.push).toBeUndefined()
  reloaded.touchDevice(id); expect(savedPush()).toBeDefined()
  expect(reloaded.renameDevice(id, "Phone")).not.toHaveProperty("push")
  await until(() => !!reloaded.find(id)?.push)
  expect(reloaded.list()[0]?.push).toEqual(push)

  store.setPush(id, undefined)
  expect(store.find(id)?.push).toBeUndefined(); expect(text()).not.toContain("push")
  store.setPush(id, push); expect(savedPush()).toBeDefined()
  store.removeDevice(id); expect(text()).not.toContain("data")
  expect(() => store.setPush(id, push)).toThrow("Device not found.")
})

test("a change made before the key is there wins over the sealed registration", async () => {
  const { path, keys, store, id, savedPush } = pairedPhone()
  store.setPush(id, push)
  await until(() => savedPush())
  const cleared = new DeviceStore(path, keys)
  cleared.setPush(id, undefined)
  await Bun.sleep(5)
  expect(cleared.find(id)?.push).toBeUndefined(); expect(savedPush()).toBeUndefined()

  store.setPush(id, push)
  const again = new DeviceStore(path, keys), next = again.addDevice({ name: "Phone again", publicKey: generateDeviceKeypair().publicKey }).id
  again.setPush(next, push)
  await Bun.sleep(5)
  expect([again.find(id)?.push, again.find(next)?.push]).toEqual([undefined, push])
})

test("seals a registration that an earlier Comet saved in plain text", async () => {
  const { path, keys, id, text, savedPush, write } = pairedPhone()
  write(push)
  const store = new DeviceStore(path, keys)
  expect(store.loadError).toBeUndefined(); expect(store.find(id)?.push).toEqual(push)
  await until(() => !!savedPush().data)
  expect(text()).not.toContain(push.token); expect(text()).not.toContain(push.key)
  const reloaded = new DeviceStore(path, keys)
  await until(() => !!reloaded.find(id)?.push)
  expect(reloaded.find(id)?.push).toEqual(push)
})

test("a Keychain that cannot be read costs the registration, not the device, and the next one tries again", async () => {
  const { path, keys, store, id, text, savedPush, write } = pairedPhone(), logged = spyOn(console, "error").mockImplementation(() => {})
  try {
    store.setPush(id, push)
    await until(() => savedPush())
    let locked = true
    const flaky: KeyStore = { find: async () => { if (locked) throw new Error("locked"); return keys.find() }, make: keys.make }
    const reloaded = new DeviceStore(path, flaky)
    await until(() => logged.mock.calls.length === 1)
    expect(reloaded.loadError).toBeUndefined(); expect(reloaded.find(id)).toMatchObject({ name: "Phone" }); expect(reloaded.find(id)?.push).toBeUndefined()
    reloaded.setPush(id, push)
    await until(() => logged.mock.calls.length === 2)
    expect(reloaded.find(id)?.push).toEqual(push); expect(savedPush()).toBeUndefined()
    locked = false
    reloaded.setPush(id, push)
    await until(() => savedPush())

    locked = true; write(push)
    new DeviceStore(path, flaky)
    await until(() => !savedPush())
    expect(text()).not.toContain(push.key)
    expect(logged.mock.calls).toEqual([["locked"], ["locked"], ["locked"]])
  } finally { logged.mockRestore() }
})

test("a damaged registration, or one sealed for another device or with another key, is dropped and the device stays", async () => {
  const { path, keys, store, id, savedPush, write } = pairedPhone()
  store.setPush(id, push)
  await until(() => savedPush())
  const sealed = savedPush(), cases: [unknown, KeyStore][] = [[{ ...sealed, data: "AAAA" }, keys], [{ ...sealed, tag: "" }, keys], ["junk", keys], [{ ...push, key: "short" }, keys], [sealed, memoryKey()]]
  for (const [value, with_] of cases) {
    write(value)
    const reloaded = new DeviceStore(path, with_)
    await Bun.sleep(5)
    expect(reloaded.loadError).toBeUndefined(); expect(reloaded.find(id)?.name).toBe("Phone"); expect(reloaded.find(id)?.push).toBeUndefined()
  }
  write(sealed)
  const file = JSON.parse(readFileSync(path, "utf8"))
  file.devices[0].id = "other"; writeFileSync(path, JSON.stringify(file))
  const moved = new DeviceStore(path, keys)
  await until(() => !savedPush())
  expect(moved.find("other")?.push).toBeUndefined()
})

test("keeps the key under its own name in the Keychain", async () => {
  const items = new Map<string, string>(), calls: (readonly string[])[] = []
  const keys = keychainKey("Test key", async (args, input) => {
    calls.push(args)
    const added = /-s "([^"]+)" -X "([0-9a-f]+)"/.exec(input ?? "")
    if (added) items.set(added[1]!, Buffer.from(added[2]!, "hex").toString())
    const found = added ? "" : items.get(args[args.indexOf("-s") + 1]!)
    return { code: found === undefined ? 44 : 0, stdout: found ?? "", stderr: "" }
  })
  expect(await keys.find()).toBeUndefined()
  const made = await keys.make()
  expect(await keys.find()).toEqual(made); expect([...items.keys()]).toEqual(["Test key"])
  expect(JSON.stringify(calls)).not.toContain(made.toString("base64"))
})

test("a token belongs to the device that registered it last", () => {
  const store = new DeviceStore(join(tempDir, "devices.json")), add = (name: string) => store.addDevice({ name, publicKey: generateDeviceKeypair().publicKey }).id
  const [old, again, other] = [add("Phone"), add("Phone again"), add("Pad")]
  const pad = { ...push, token: "1e".repeat(32) }
  store.setPush(old, push); store.setPush(other, pad)
  store.setPush(again, { ...push, key: Buffer.alloc(32, 9).toString("base64") })
  expect([store.find(old)?.push, store.find(again)?.push?.token, store.find(other)?.push]).toEqual([undefined, push.token, pad])
})

test("refuses a bad push registration without naming its values, and keeps the last one", () => {
  const store = new DeviceStore(join(tempDir, "devices.json")), { id } = store.addDevice({ name: "Phone", publicKey: generateDeviceKeypair().publicKey })
  store.setPush(id, { ...push, token: "ab".repeat(100) }); store.setPush(id, push)
  for (const bad of [
    { token: "0f".repeat(31) }, { token: "0f".repeat(101) }, { token: "zz".repeat(32) },
    { key: Buffer.alloc(31, 7).toString("base64") }, { key: Buffer.alloc(33, 7).toString("base64") }, { key: `!${push.key}` }, { key: "" },
    { finished: undefined as never }, { phone: "yes" as never },
  ]) expect(() => store.setPush(id, { ...push, ...bad })).toThrow(/^The notification registration is not valid\.$/)
  expect(store.find(id)?.push).toEqual(push)
})
