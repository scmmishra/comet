import { expect, test } from "bun:test"
import { assume, gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"
import { type PtyFrame, decodePtyFrame, encodePtyInput, encodePtyOutput, encodePtyReplay, encodePtyTaken, PTY_INPUT, PTY_OUTPUT, PTY_REPLAY, PTY_TAKEN } from "./pty-frame"

test("round-trips binary PTY output, input, and taken frames", () => {
  const out = encodePtyOutput("term-1", new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x68, 0x69]))
  expect(out[0]).toBe(PTY_OUTPUT)
  expect(decodePtyFrame(out)).toEqual({
    type: "terminal.output",
    id: "term-1",
    data: new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x68, 0x69]),
  })

  const input = encodePtyInput("term-2", "ls -la\r")
  expect(input[0]).toBe(PTY_INPUT)
  expect(decodePtyFrame(input)).toEqual({
    type: "terminal.input",
    id: "term-2",
    data: new TextEncoder().encode("ls -la\r"),
  })

  const taken = encodePtyTaken("term-1", 65_536)
  expect(taken[0]).toBe(PTY_TAKEN)
  expect(decodePtyFrame(taken)).toEqual({ type: "terminal.taken", id: "term-1", bytes: 65_536 })
})

test("round-trips a replay frame apart from live output", () => {
  const replay = encodePtyReplay("term-1", new Uint8Array([0x68, 0x69]))
  expect(replay[0]).toBe(PTY_REPLAY)
  expect(decodePtyFrame(replay)).toEqual({ type: "terminal.replay", id: "term-1", data: new Uint8Array([0x68, 0x69]) })
})

test("rejects malformed binary PTY frames", () => {
  expect(() => decodePtyFrame(new Uint8Array([]))).toThrow()
  expect(() => decodePtyFrame(new Uint8Array([PTY_OUTPUT, 5, 0x61]))).toThrow()
  expect(() => decodePtyFrame(new Uint8Array([PTY_TAKEN, 1, 0x61, 1, 2]))).toThrow()
  expect(() => decodePtyFrame(new Uint8Array([99, 1, 0x61]))).toThrow()
  expect(() => encodePtyOutput("", new Uint8Array([1]))).toThrow()
})

const utf8 = new TextEncoder()
const ids = gen.stringOf(gen.constantFrom("a", "-", "7", "é", "😀", "﻿", "\u0000"), { minLength: 1, maxLength: 90 })
const bytes = gen.bytes({ maxLength: 64 })
const reencode = (frame: PtyFrame) => {
  switch (frame.type) {
    case "terminal.output": return encodePtyOutput(frame.id, frame.data)
    case "terminal.input": return encodePtyInput(frame.id, frame.data)
    case "terminal.replay": return encodePtyReplay(frame.id, frame.data)
    case "terminal.taken": return encodePtyTaken(frame.id, frame.bytes)
  }
}

propTest("every PTY frame decodes to the id and payload it was encoded with", property(ids, bytes, gen.int({ min: 0, max: 0xffff_ffff }), (id, data, taken) => {
  assume(utf8.encode(id).byteLength <= 255)
  expect(decodePtyFrame(encodePtyOutput(id, data))).toEqual({ type: "terminal.output", id, data })
  expect(decodePtyFrame(encodePtyInput(id, data))).toEqual({ type: "terminal.input", id, data })
  expect(decodePtyFrame(encodePtyReplay(id, data))).toEqual({ type: "terminal.replay", id, data })
  expect(decodePtyFrame(encodePtyTaken(id, taken))).toEqual({ type: "terminal.taken", id, bytes: taken })
}))

propTest("a PTY frame id must take 1 to 255 bytes", property(gen.stringOf(gen.constantFrom("a", "é", "😀"), { maxLength: 140 }), (id) => {
  const size = utf8.encode(id).byteLength
  if (size >= 1 && size <= 255) expect(encodePtyOutput(id, new Uint8Array())[1]).toBe(size)
  else expect(() => encodePtyOutput(id, new Uint8Array())).toThrow("Invalid PTY terminal id length")
}))

propTest("any bytes decode to a frame that encodes back to them, or fail with an Error", property(gen.bytes({ maxLength: 40 }), gen.int({ min: 1, max: 5 }), (tail, kind) => {
  const frame = new Uint8Array([kind, ...tail])
  let decoded: PtyFrame
  try {
    decoded = decodePtyFrame(frame)
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return
  }
  expect(reencode(decoded)).toEqual(frame)
}))
