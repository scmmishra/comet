import { expect, spyOn, test } from "bun:test"
import type { PushRegistration } from "@comet/protocol"
import type { Presence } from "../platform/presence"
import fixture from "./push-box.fixture.json"
import { Pusher, seal, textFor, type Notice, type NoticeKind } from "./push"

const SECOND = 1000, MINUTE = 60 * SECOND
const LOCKED: Presence = { locked: true, idleMs: 0 }, AT_THE_MAC: Presence = { locked: false, idleMs: 0 }
const KEY = Buffer.alloc(32, 7).toString("base64")
const phone: PushRegistration = { token: "0f".repeat(32), key: KEY, finished: false, phone: true }
const pad: PushRegistration = { ...phone, token: "1e".repeat(32), phone: false }
const notice = (kind: NoticeKind = "approval", id = "r1"): Notice => ({ id, tabId: `tab-${id}`, kind, thread: "Fix the checkout race", project: "storefront", due: true })

async function openBox({ key, tabId, box }: { key: string; tabId: string; box: string }) {
  const bytes = Buffer.from(box, "base64"), aes = await crypto.subtle.importKey("raw", Buffer.from(key, "base64"), "AES-GCM", false, ["decrypt"])
  const text = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: new TextEncoder().encode(tabId) }, aes, bytes.subarray(12))
  return JSON.parse(new TextDecoder().decode(text))
}

interface Sent { readonly token: string; readonly tabId: string; readonly box: string; readonly silent?: boolean }

function open(devices: Record<string, PushRegistration | undefined> = { phone }) {
  const world = {
    now: 0, presence: LOCKED as Presence | undefined, asked: 0, notices: [notice()], devices, sent: [] as Sent[], changes: 0,
    answer: (): Response | Promise<Response> => Response.json({ ok: true }),
  }
  const pusher = new Pusher({
    url: "http://relay.test/v1/push", now: () => world.now, notices: () => world.notices,
    presence: async () => (world.asked++, world.presence), changed: () => world.changes++,
    devices: () => Object.entries(world.devices).map(([id, push]) => ({ id, push })), dropPush: (id) => { world.devices[id] = undefined },
    fetcher: async (_, init) => { world.sent.push(JSON.parse(String(init.body))); return world.answer() },
  })
  const tick = async (after = 0) => { world.now += after; const before = world.sent.length; await pusher.tick(); return world.sent.slice(before) }
  return { world, pusher, tick }
}
const sounds = (sent: readonly Sent[]) => sent.map(({ token, silent }) => [token === phone.token ? "phone" : "pad", !silent])

test("names what happened, then the project, with the thread below, and cuts both", () => {
  expect((["approval", "question", "failed", "finished"] as const).map((kind) => textFor(notice(kind)).title)).toEqual(["Approval needed · storefront", "Question for you · storefront", "Stopped on an error · storefront", "Finished · storefront"])
  expect(textFor(notice()).body).toBe("Fix the checkout race")
  const long = textFor({ ...notice(), project: "p".repeat(300), thread: "😀".repeat(300) })
  expect([long.title.length, long.body.length]).toEqual([100, 200])
  expect(long.body.isWellFormed()).toBe(true)
})

test("a message from the agent has its own title and text, and goes to every device", async () => {
  const { world, pusher, tick } = open({ phone, pad })
  world.notices = [{ ...notice("message"), message: "The tests pass." }]
  expect(textFor(world.notices[0]!)).toEqual({ title: "From your agent · storefront", body: "The tests pass." })
  expect(pusher.holding()).toBe(true)
  expect(sounds(await tick())).toEqual([["phone", true], ["pad", false]])
  expect(pusher.holding()).toBe(false)
})

test("opens the saved box that the iOS tests open too", async () => {
  const { title, body } = fixture
  expect(await openBox(fixture)).toEqual({ title, body })
})

test("a request holds the text only in its box, which opens only with its own tab id, and each box is new", async () => {
  const { world, tick } = open()
  const [sent] = await tick()
  expect(Object.keys(sent!)).toEqual(["token", "tabId", "box"])
  expect(JSON.stringify(sent)).not.toMatch(/checkout|storefront|Approval/)
  expect(await openBox({ key: KEY, tabId: "tab-r1", box: sent!.box })).toEqual(textFor(world.notices[0]!))
  await expect(openBox({ key: KEY, tabId: "tab-r2", box: sent!.box })).rejects.toThrow()
  expect(await seal(KEY, "tab-r1", textFor(world.notices[0]!))).not.toBe(sent!.box)
})

test("sends each notice once, as soon as the Mac is locked, untouched for 3 minutes or cannot be read", async () => {
  for (const away of [LOCKED, { locked: false, idleMs: 3 * MINUTE }, undefined]) {
    const { world, tick } = open()
    world.presence = { locked: false, idleMs: 3 * MINUTE - 1 }
    expect(await tick()).toEqual([])
    world.presence = away
    expect(await tick(5 * SECOND)).toHaveLength(1)
    for (let i = 0; i < 100; i++) expect(await tick(5 * SECOND)).toEqual([])
  }
})

test("a user who is back before a retry gets nothing", async () => {
  const { world, tick } = open()
  world.answer = () => new Response(null, { status: 503 })
  await tick()
  world.presence = AT_THE_MAC
  expect(await tick(MINUTE)).toEqual([])
})

test("reads the presence only with a notice to send", async () => {
  const { world, tick } = open()
  world.notices = []
  await tick()
  world.notices = [{ ...notice(), due: false }]
  await tick()
  world.notices = [notice()]; world.devices = { phone: undefined }
  await tick()
  expect(world.asked).toBe(0)
  expect(world.changes).toBe(3)
})

test("a device makes a sound at most once in 2 minutes", async () => {
  const { world, tick } = open()
  world.notices = [notice("approval", "r1"), notice("question", "r2")]
  expect(sounds(await tick())).toEqual([["phone", true], ["phone", false]])
  world.notices = [notice("approval", "r3")]
  expect(sounds(await tick(2 * MINUTE - 1))).toEqual([["phone", false]])
  world.notices = [notice("approval", "r4")]
  expect(sounds(await tick(1))).toEqual([["phone", true]])
})

test("an iPad is silent beside an iPhone that gets pushes, and rings without one", async () => {
  expect(sounds(await open({ pad, phone }).tick())).toEqual([["phone", true], ["pad", false]])
  expect(sounds(await open({ pad, phone: undefined }).tick())).toEqual([["pad", true]])
})

test("an iPad rings for a finished turn that the iPhone did not ask for", async () => {
  const { world, tick } = open({ phone, pad: { ...pad, finished: true } })
  world.notices = [notice("finished")]
  expect(sounds(await tick())).toEqual([["pad", true]])
})

test("a finished turn goes only to a device that asked for it, and a failed one to each", async () => {
  const { world, pusher, tick } = open({ phone, pad: { ...pad, finished: true } })
  world.notices = [notice("finished", "t1"), notice("failed", "t2")]
  expect((await tick()).map(({ token, tabId }) => [token === phone.token ? "phone" : "pad", tabId])).toEqual([["phone", "tab-t2"], ["pad", "tab-t1"], ["pad", "tab-t2"]])
  world.devices = { phone }; world.notices = [notice("finished", "t3")]
  expect(pusher.holding()).toBe(false)
  expect(await tick()).toEqual([])
})

test("an iPad rings when its iPhone's token turns out to be dead", async () => {
  const { world, tick } = open({ pad, phone })
  world.answer = () => new Response(null, { status: world.sent.at(-1)!.token === phone.token ? 410 : 200 })
  expect(sounds(await tick())).toEqual([["phone", true], ["pad", true]])
})

test("a device that registers again, or remote access turned off and on, hears of no notice twice", async () => {
  const { world, tick } = open()
  expect(await tick()).toHaveLength(1)
  world.devices = { phone: undefined }
  expect(await tick(5 * SECOND)).toEqual([])
  world.devices = { phone }
  expect(await tick(5 * SECOND)).toEqual([])
  world.devices = {}
  expect(await tick(5 * SECOND)).toEqual([])
  world.devices = { phone }
  expect(await tick(5 * SECOND)).toEqual([])
  world.notices = []; await tick(5 * SECOND)
  world.notices = [notice()]
  expect(await tick(5 * SECOND)).toHaveLength(1)
})

test("a device removed, or a request answered, while a tick sends gets nothing more", async () => {
  const { world, tick } = open({ phone, pad })
  world.notices = [notice("approval", "r1"), notice("approval", "r2")]
  world.answer = () => { delete world.devices.pad; world.notices = [world.notices[0]!]; return new Response() }
  expect((await tick()).map(({ token, tabId }) => [token === phone.token ? "phone" : "pad", tabId])).toEqual([["phone", "tab-r1"]])
})

test("a tick that still sends makes the next one wait", async () => {
  const { world, tick } = open(), relay = Promise.withResolvers<Response>()
  world.answer = () => relay.promise
  const first = tick()
  while (!world.sent.length) await Bun.sleep(0)
  expect(await tick(5 * SECOND)).toEqual([])
  expect(world.changes).toBe(1)
  relay.resolve(new Response())
  await first
  expect(await tick(MINUTE)).toEqual([])
  expect(world.sent).toHaveLength(1)
})

test("a dead token goes, unless the device sent a new one meanwhile", async () => {
  const { world, tick } = open()
  world.answer = () => new Response(null, { status: 410 })
  await tick()
  expect(world.devices).toEqual({ phone: undefined })
  const renewed = { ...phone, token: "2d".repeat(32) }
  world.devices = { phone }; world.answer = () => { world.devices = { phone: renewed }; return new Response(null, { status: 410 }) }
  await tick(MINUTE)
  expect(world.devices).toEqual({ phone: renewed })
})

test("tries again after 30 seconds if the relay is busy, fails or does not answer, and then rings", async () => {
  for (const answer of [() => new Response(null, { status: 503 }), () => new Response(null, { status: 500 }), () => Promise.reject(new DOMException("late", "TimeoutError"))]) {
    const { world, tick } = open()
    world.answer = answer
    expect(await tick()).toHaveLength(1)
    world.answer = () => new Response()
    expect(await tick(30 * SECOND - 1)).toEqual([])
    expect(sounds(await tick(1))).toEqual([["phone", true]])
    expect(await tick(MINUTE)).toEqual([])
  }
})

test("a request the relay refuses is not sent again, and the log says no more than the status", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {})
  try {
    const { world, tick } = open()
    world.answer = () => new Response("why", { status: 400 })
    await tick()
    expect(await tick(MINUTE)).toEqual([])
    expect(log.mock.calls).toEqual([["Comet's push relay refused a notification with status 400."]])
  } finally { log.mockRestore() }
})

test("holds the Mac awake for the end of a turn until each device was told or the notice is gone, and never for a request", async () => {
  const { world, pusher, tick } = open()
  expect(pusher.holding()).toBe(false)
  world.notices = [notice("failed", "t1")]; world.presence = AT_THE_MAC
  expect(pusher.holding()).toBe(true)
  await tick()
  expect(pusher.holding()).toBe(true)
  world.presence = LOCKED; world.answer = () => new Response(null, { status: 503 })
  await tick()
  expect(pusher.holding()).toBe(true)
  world.answer = () => new Response()
  await tick(MINUTE)
  expect(pusher.holding()).toBe(false)
  world.notices = [notice("failed", "t2")]
  expect(pusher.holding()).toBe(true)
  world.notices = []
  expect(pusher.holding()).toBe(false)
  expect(world.changes).toBe(3)
})

test("tells that the hold may have changed also when a tick fails", async () => {
  const { world, pusher } = open()
  world.answer = () => { throw new Error("no network") }
  await pusher.tick()
  spyOn(world.notices, "map").mockImplementation(() => { throw new Error("gone") })
  await expect(pusher.tick()).rejects.toThrow("gone")
  expect(world.changes).toBe(2)
})

test("a notice that waits for a while and is due again is not sent twice, and one that is gone is forgotten", async () => {
  const { world, tick } = open()
  expect(await tick()).toHaveLength(1)
  world.notices = [{ ...notice(), due: false }]
  await tick(MINUTE)
  world.notices = [notice()]
  expect(await tick(MINUTE)).toEqual([])
  world.notices = []
  await tick()
  world.notices = [notice()]
  expect(await tick()).toHaveLength(1)
})

test("arms no timer when idle or without paired devices, wakes promptly for a new notice, and backs off while at the Mac", async () => {
  const world = {
    now: 0, presence: AT_THE_MAC as Presence | undefined, asked: 0, notices: [] as Notice[],
    devices: {} as Record<string, PushRegistration | undefined>, sent: [] as Sent[], changes: 0,
    answer: (): Response | Promise<Response> => Response.json({ ok: true }),
  }
  const pusher = new Pusher({
    url: "http://relay.test/v1/push", now: () => world.now, notices: () => world.notices,
    presence: async () => (world.asked++, world.presence), changed: () => world.changes++,
    devices: () => Object.entries(world.devices).map(([id, push]) => ({ id, push })),
    dropPush: (id) => { world.devices[id] = undefined },
    fetcher: async (_, init) => { world.sent.push(JSON.parse(String(init.body))); return world.answer() },
    tickMs: 15, atMacPollMs: 100,
  })
  const arm = spyOn(pusher as unknown as { arm(ms: number): void }, "arm")
  try {
    pusher.start()
    expect(arm).not.toHaveBeenCalled()

    world.notices = [notice("failed", "f1")]
    pusher.wake()
    expect(arm).not.toHaveBeenCalled()

    world.devices = { phone }
    pusher.wake()
    expect(arm).toHaveBeenCalledTimes(1)
    expect(arm.mock.calls[0]?.[0]).toBe(0)
    await Bun.sleep(20)
    expect(world.asked).toBe(1)
    expect(arm).toHaveBeenCalledTimes(2)
    expect(arm.mock.calls[1]?.[0]).toBe(100)

    // Repeated wake() for the same notice must not reset at-Mac backoff.
    world.now += 40
    pusher.wake()
    expect(arm.mock.calls[2]?.[0]).toBe(60)

    // A brand-new notice bypasses the older notice's at-Mac backoff and checks presence right away.
    world.notices = [notice("failed", "f1"), notice("message", "m2")]
    pusher.wake()
    expect(arm.mock.calls[3]?.[0]).toBe(0)
    world.presence = LOCKED
    await Bun.sleep(20)
    expect(world.sent).toHaveLength(2)

    // Once every notice is delivered, no further timer is armed.
    const callsAfterDone = arm.mock.calls.length
    pusher.wake()
    expect(arm).toHaveBeenCalledTimes(callsAfterDone)

    // Near idle threshold, wait shrinks to remaining idle time (clamped to tickMs).
    world.notices = [notice("failed", "f3")]
    world.presence = { locked: false, idleMs: 180_000 - 40 }
    pusher.wake()
    await Bun.sleep(20)
    expect(arm.mock.calls.at(-1)?.[0]).toBe(40)
  } finally {
    pusher.stop()
    arm.mockRestore()
  }
})

test("schedules retry backoff after a relay failure without intermediate ticks", async () => {
  const world = {
    now: 0, notices: [notice("approval", "r1")], sent: 0,
    answer: (): Response => new Response(null, { status: 503 }),
  }
  const pusher = new Pusher({
    url: "http://relay.test/v1/push", now: () => world.now, notices: () => world.notices,
    presence: async () => LOCKED, changed: () => {},
    devices: () => [{ id: "phone", push: phone }], dropPush: () => {},
    fetcher: async () => { world.sent++; return world.answer() },
  })
  const arm = spyOn(pusher as unknown as { arm(ms: number): void }, "arm")
  try {
    pusher.start()
    await pusher.tick()
    expect(world.sent).toBe(1)
    expect(arm.mock.calls.at(-1)?.[0]).toBe(30_000)
  } finally {
    pusher.stop()
    arm.mockRestore()
  }
})

test("wake across transient empty notices keeps delivered marks and does not duplicate-push", async () => {
  const world = {
    notices: [notice("finished", "t1")],
    sent: [] as Sent[],
  }
  const pusher = new Pusher({
    url: "http://relay.test/v1/push",
    notices: () => world.notices,
    presence: async () => LOCKED,
    changed: () => {},
    devices: () => [{ id: "phone", push: { ...phone, finished: true } }],
    dropPush: () => {},
    fetcher: async (_, init) => { world.sent.push(JSON.parse(String(init.body))); return new Response() },
    tickMs: 15,
    atMacPollMs: 50,
  })
  try {
    pusher.start()
    await pusher.tick()
    expect(world.sent).toHaveLength(1)

    world.notices = []
    pusher.wake()
    world.notices = [notice("finished", "t1")]
    pusher.wake()
    await Bun.sleep(25)
    await pusher.tick()
    expect(world.sent).toHaveLength(1)
  } finally {
    pusher.stop()
  }
})

test("caps at-Mac presence polling at tickMs while an approval or question notice is pending", async () => {
  const world = {
    now: 0,
    presence: AT_THE_MAC as Presence | undefined,
    notices: [notice("approval", "a1")] as Notice[],
  }
  const pusher = new Pusher({
    url: "http://relay.test/v1/push",
    now: () => world.now,
    notices: () => world.notices,
    presence: async () => world.presence,
    changed: () => {},
    devices: () => [{ id: "phone", push: phone }],
    dropPush: () => {},
    fetcher: async () => new Response(),
    tickMs: 15,
    atMacPollMs: 100,
  })
  const arm = spyOn(pusher as unknown as { arm(ms: number): void }, "arm")
  try {
    pusher.start()
    await pusher.tick()
    expect(arm.mock.calls.at(-1)?.[0]).toBe(15)

    world.notices = [notice("question", "q1")]
    await pusher.tick()
    expect(arm.mock.calls.at(-1)?.[0]).toBe(15)

    world.notices = [notice("failed", "f1")]
    await pusher.tick()
    expect(arm.mock.calls.at(-1)?.[0]).toBe(100)

    world.notices = [notice("failed", "f1"), notice("approval", "a2")]
    await pusher.tick()
    expect(arm.mock.calls.at(-1)?.[0]).toBe(15)
  } finally {
    pusher.stop()
    arm.mockRestore()
  }
})
