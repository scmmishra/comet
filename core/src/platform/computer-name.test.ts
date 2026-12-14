import { expect, test } from "bun:test"
import { hostname } from "node:os"
import { computerName } from "./computer-name"

test("reads the Computer Name with scutil on macOS", () => {
  const ran: string[][] = []
  expect(computerName({ platform: "darwin", run: (command) => { ran.push(command); return "Shivam’s Laptop\n" } })).toBe("Shivam’s Laptop")
  expect(ran).toEqual([["/usr/sbin/scutil", "--get", "ComputerName"]])
})

test("falls back to the hostname when scutil fails, prints nothing or throws", () => {
  expect(computerName({ platform: "darwin", run: () => undefined })).toBe(hostname())
  expect(computerName({ platform: "darwin", run: () => "  \n" })).toBe(hostname())
  expect(computerName({ platform: "darwin", run: () => { throw new Error("no scutil") } })).toBe(hostname())
})

test("uses the hostname outside macOS without running anything", () => {
  expect(computerName({ platform: "linux", run: () => { throw new Error("must not run") } })).toBe(hostname())
})
