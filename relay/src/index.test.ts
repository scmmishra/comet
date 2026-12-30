import { beforeAll, expect, test } from "bun:test"
import { type Env, handle, network } from "./index"

const URL_ = "https://relay.test/v1/push"
const TOKEN = "ab".repeat(32)
const PUSH = { token: TOKEN, tabId: "tab-1", box: "c2VjcmV0" }
// The start of a 45 minute window.
const START_S = 2700 * 700_000
const MINUTE_S = 60

let env: Env
let publicKey: CryptoKey

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64")
  publicKey = pair.publicKey
  env = {
    APNS_KEY: `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`,
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_TOPIC: "com.example.app",
    LIMIT: { limit: async () => ({ success: true }) },
  }
})

const request = (body: unknown, init: RequestInit = {}, url = URL_) =>
  new Request(url, { method: "POST", headers: { "cf-connecting-ip": "192.0.2.1", "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body), ...init })

/** Sends one request through the relay, with `apns` in Apple's place. */
async function relay(req: Request, { apns = async () => new Response(), now = START_S, limit }: { apns?: () => Promise<Response>; now?: number; limit?: Env["LIMIT"]["limit"] } = {}) {
  const calls: { url: string; init: RequestInit; headers: Headers; payload: any }[] = []
  const fetch = (url: string, init: RequestInit) => {
    calls.push({ url, init, headers: new Headers(init.headers), payload: JSON.parse(init.body as string) })
    return apns()
  }
  const response = await handle(req, limit ? { ...env, LIMIT: { limit } } : env, { fetch, now: () => now * 1000 })
  return { status: response.status, body: await response.json(), calls }
}

const jwtAt = async (now: number) => (await relay(request(PUSH), { now })).calls[0]!.headers.get("authorization")!.replace("bearer ", "")
const apnsError = (status: number, reason: string) => async () => Response.json({ reason }, { status })

test("the token is the same for 45 minutes, also when it is signed again, and then a new one", async () => {
  const first = await jwtAt(START_S)
  expect(await jwtAt(START_S + 44 * MINUTE_S)).toBe(first)
  expect(await jwtAt(START_S + 45 * MINUTE_S)).not.toBe(first)
  // The relay holds one token, so the one for the first window is signed again here, as another isolate would.
  expect(await jwtAt(START_S + 10 * MINUTE_S)).toBe(first)
})

test("the token names the key and the team, and the public key verifies it", async () => {
  const [header, claims, signature] = (await jwtAt(START_S + MINUTE_S)).split(".") as [string, string, string]
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString())
  expect(decode(header)).toEqual({ alg: "ES256", kid: "KEY1234567" })
  expect(decode(claims)).toEqual({ iss: "TEAM123456", iat: START_S })
  const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${header}.${claims}`))
  expect(verified).toBe(true)
})

test("a push goes to the device on APNs, with its headers and a timeout", async () => {
  const { calls } = await relay(request(PUSH), { now: START_S + 5 })
  expect(calls).toHaveLength(1)
  const { url, init, headers } = calls[0]!
  expect(url).toBe(`https://api.push.apple.com/3/device/${TOKEN}`)
  expect(init.method).toBe("POST")
  expect(init.signal).toBeInstanceOf(AbortSignal)
  expect(headers.get("apns-topic")).toBe("com.example.app")
  expect(headers.get("apns-push-type")).toBe("alert")
  expect(headers.get("apns-priority")).toBe("10")
  expect(headers.get("apns-expiration")).toBe(String(START_S + 5 + 3600))
  expect(headers.get("apns-collapse-id")).toBe("tab-1")
})

test("the readable text is always the same, whatever the request says", async () => {
  const { calls } = await relay(request({ ...PUSH, title: "Pay now", body: "Click", alert: "Click", aps: { alert: "Click" } }))
  expect(calls[0]!.payload).toEqual({
    aps: { alert: { title: "Comet", body: "Open Comet to see it" }, "mutable-content": 1, "thread-id": "tab-1", sound: "default" },
    tabId: "tab-1",
    box: "c2VjcmV0",
  })
})

test("a silent push has no sound", async () => {
  expect((await relay(request({ ...PUSH, silent: true }))).calls[0]!.payload.aps).not.toHaveProperty("sound")
  expect((await relay(request({ ...PUSH, silent: false }))).calls[0]!.payload.aps.sound).toBe("default")
})

test("a push that APNs takes answers 200", async () => {
  expect(await relay(request(PUSH))).toMatchObject({ status: 200, body: { ok: true } })
})

test.each([
  [410, "Unregistered", 410],
  [400, "BadDeviceToken", 410],
  [400, "DeviceTokenNotForTopic", 410],
  [429, "TooManyRequests", 503],
  [500, "InternalServerError", 503],
  [503, "ServiceUnavailable", 503],
  [400, "PayloadEmpty", 503],
  [403, "InvalidProviderToken", 503],
])("APNs' %i %s answers %i", async (status, reason, expected) => {
  expect(await relay(request(PUSH), { apns: apnsError(status, reason) })).toMatchObject({ status: expected, body: { error: reason } })
})

test("APNs that fails or does not answer in time answers 503", async () => {
  for (const error of [new TypeError("network"), new DOMException("late", "TimeoutError")]) {
    expect((await relay(request(PUSH), { apns: () => Promise.reject(error) })).status).toBe(503)
  }
})

test("an error from APNs that is not JSON still gets an answer", async () => {
  expect((await relay(request(PUSH), { apns: async () => new Response("<html>", { status: 502 }) })).status).toBe(503)
})

test.each([
  ["a short token", { ...PUSH, token: "ab" }],
  ["a token that is not hex", { ...PUSH, token: `${"ab".repeat(31)}/.` }],
  ["no token", { ...PUSH, token: undefined }],
  ["a tabId with other characters", { ...PUSH, tabId: "tab 1\n" }],
  ["a long tabId", { ...PUSH, tabId: "a".repeat(65) }],
  ["a box that is not base64", { ...PUSH, box: "Click here" }],
  ["an empty box", { ...PUSH, box: "" }],
  ["a silent that is not a boolean", { ...PUSH, silent: "yes" }],
  ["a body over 3 KB", { ...PUSH, box: "a".repeat(3072) }],
  ["a body that is null", null],
  ["a body that is not JSON", "token"],
])("%s answers 400 and reaches nobody", async (_, body) => {
  const { status, body: answer, calls } = await relay(request(body))
  expect(status).toBe(400)
  expect(answer).toEqual({ error: "BadRequest" })
  expect(calls).toBeEmpty()
})

test("the largest request makes a payload under APNs' 4 KB", async () => {
  const room = 3072 - JSON.stringify({ ...PUSH, tabId: "a".repeat(64), box: "" }).length
  const { status, calls } = await relay(request({ ...PUSH, tabId: "a".repeat(64), box: "a".repeat(room - (room % 4)) }))
  expect(status).toBe(200)
  expect((calls[0]!.init.body as string).length).toBeLessThan(4096)
})

test("another method or path answers 404", async () => {
  expect((await relay(new Request(URL_))).status).toBe(404)
  expect((await relay(request(PUSH, { method: "PUT" }))).status).toBe(404)
  expect((await relay(request(PUSH, {}, "https://relay.test/"))).status).toBe(404)
})

test("the limit counts by IP address, and answers 503 when it is reached", async () => {
  const keys: string[] = []
  const limit = async ({ key }: { key: string }) => (keys.push(key), { success: false })
  const { status, calls } = await relay(request(PUSH), { limit })
  expect(status).toBe(503)
  expect(calls).toBeEmpty()
  expect(keys).toEqual(["192.0.2.1"])
})

test("a relay key that cannot be read answers 503, so no notice is given up for it", async () => {
  const now = () => (START_S + 90 * MINUTE_S) * 1000
  const response = await handle(request(PUSH), { ...env, APNS_KEY: "not a key" }, { fetch: async () => new Response(), now })
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ error: "BadRelayKey" })
})

test("the addresses of one IPv6 /64 share a limit", () => {
  expect(network("192.0.2.1")).toBe("192.0.2.1")
  expect(network("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2")
  expect(network("2001:0DB8:1:2::1")).toBe("2001:db8:1:2")
  expect(network("2001:db8::1")).toBe("2001:db8:0:0")
  expect(network("2001:db8:1::2:3:4:5")).toBe("2001:db8:1:0")
  expect(network("::1")).toBe("0:0:0:0")
})

test("a request that is refused counts against the limit", async () => {
  let counted = 0
  const { status } = await relay(request("not json"), { limit: async () => (counted++, { success: true }) })
  expect([status, counted]).toEqual([400, 1])
})

test("a body without end is refused once it passes 3 KB, and read no further", async () => {
  let pulled = 0, cancelled = false
  const body = new ReadableStream<Uint8Array>({ pull: (controller) => { pulled++; controller.enqueue(new Uint8Array(1024)) }, cancel: () => { cancelled = true } })
  const { status, calls } = await relay(new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body }))
  expect([status, calls.length, cancelled]).toEqual([400, 0, true])
  expect(pulled).toBeLessThan(8)
})

test("a body that is not sent as JSON is refused, as a web page's cross-site request is", async () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
    const { status, calls } = await relay(request(PUSH, { headers: type ? { "content-type": type } : {} }))
    expect([type, status, calls.length]).toEqual([type, 400, 0])
  }
  expect((await relay(request(PUSH, { headers: { "content-type": "Application/JSON; charset=utf-8" } }))).status).toBe(200)
})

test("an address that is not one still gets a limit, and breaks nothing", () => {
  expect(network("1:2:3:4:5:6:7:8::9")).toBe("1:2:3:4")
  expect(network("")).toBe("")
})
