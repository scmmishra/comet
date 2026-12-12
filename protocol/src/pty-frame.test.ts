import { expect, test } from "bun:test"
import { decodePtyFrame, encodePtyInput, encodePtyOutput, encodePtyReplay, encodePtyTaken, PTY_INPUT, PTY_OUTPUT, PTY_REPLAY, PTY_TAKEN } from "./pty-frame"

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

test("keeps a byte-order mark at the start of a terminal id", () => {
  const id = "﻿term"
  expect(decodePtyFrame(encodePtyOutput(id, new Uint8Array([1])))).toEqual({ type: "terminal.output", id, data: new Uint8Array([1]) })
})
