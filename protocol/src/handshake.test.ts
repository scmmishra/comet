import { expect, test } from "bun:test"
import { MIN_PROTOCOL_VERSION, PROTOCOL_FEATURES, PROTOCOL_VERSION, negotiateProtocol } from "./index"

const range = (min: number, max: number) => ({ min, max })
const tooOld = (clientMax: number, serverMin: number) => `Comet app (protocol v${clientMax}) is too old for the running core (requires v${serverMin}+). Update Comet.`
const tooNew = (clientMin: number, serverMax: number) => `Comet app (requires protocol v${clientMin}+) is newer than the running core (supports up to v${serverMax}). Restart or update the core.`

test("this build speaks protocol 2 with its remote features, and still takes a version 1 client", () => {
  expect(PROTOCOL_VERSION).toBe(2)
  expect(MIN_PROTOCOL_VERSION).toBe(1)
  expect(negotiateProtocol(range(MIN_PROTOCOL_VERSION, PROTOCOL_VERSION), range(1, 1))).toEqual({ ok: true, protocol: 1 })
  expect(PROTOCOL_FEATURES).toEqual(["binary-pty", "remote-assets", "fs-browse", "remote-oauth", "core-control", "terminal-answers", "thread-load", "thread-pages", "send-client-id", "request-done", "project-merge", "project-models", "fork-subagent", "partial-layouts", "delete-retitles", "plan-mode", "terminal-read", "settings-replies", "push"])
})

test("two sides on one version agree on it", () => {
  expect(negotiateProtocol(range(1, 1), range(1, 1))).toEqual({ ok: true, protocol: 1 })
  expect(negotiateProtocol(range(3, 3), range(3, 3))).toEqual({ ok: true, protocol: 3 })
})

test("overlapping ranges agree on the highest version both speak", () => {
  expect(negotiateProtocol(range(1, 1), range(1, 2))).toEqual({ ok: true, protocol: 1 })
  expect(negotiateProtocol(range(1, 2), range(1, 1))).toEqual({ ok: true, protocol: 1 })
  expect(negotiateProtocol(range(2, 3), range(1, 2))).toEqual({ ok: true, protocol: 2 })
  expect(negotiateProtocol(range(1, 2), range(2, 3))).toEqual({ ok: true, protocol: 2 })
  expect(negotiateProtocol(range(1, 5), range(2, 4))).toEqual({ ok: true, protocol: 4 })
})

test("a client whose newest version is the core's oldest still connects", () => {
  expect(negotiateProtocol(range(2, 3), range(1, 2))).toEqual({ ok: true, protocol: 2 })
})

test("a client one version below the core's oldest is too old", () => {
  expect(negotiateProtocol(range(2, 3), range(1, 1))).toEqual({ ok: false, reason: tooOld(1, 2) })
})

test("a client whose oldest version is the core's newest still connects", () => {
  expect(negotiateProtocol(range(1, 2), range(2, 3))).toEqual({ ok: true, protocol: 2 })
})

test("a client one version above the core's newest is too new", () => {
  expect(negotiateProtocol(range(1, 2), range(3, 4))).toEqual({ ok: false, reason: tooNew(3, 2) })
})

test("the reasons name each side's versions", () => {
  expect(negotiateProtocol(range(5, 9), range(1, 3))).toEqual({ ok: false, reason: tooOld(3, 5) })
  expect(negotiateProtocol(range(1, 1), range(99, 99))).toEqual({ ok: false, reason: tooNew(99, 1) })
})

test("refuses a range that is not whole positive versions from low to high", () => {
  const invalid = { ok: false as const, reason: "Invalid protocol version range." }
  for (const bad of [range(2, 1), range(0, 1), range(-1, 1), range(0, 0), range(1.5, 2), range(1, 2.5), range(1, Number.POSITIVE_INFINITY), range(Number.NaN, 1)]) {
    expect(negotiateProtocol(range(1, 3), bad)).toEqual(invalid)
    expect(negotiateProtocol(bad, range(1, 3))).toEqual(invalid)
  }
})
