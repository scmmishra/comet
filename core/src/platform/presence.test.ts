import { expect, test } from "bun:test"
import { isAway, readPresence } from "./presence"

const root = (locked: "Yes" | "No") => `+-o Root  <class IORegistryEntry, id 0x100000100, retain 35>
    {
      "OS Build Version" = "25G83"
      "IOConsoleLocked" = ${locked}
      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes,"kCGSSessionIDKey"=257})
    }
`
const hid = (idleNs: number) => `+-o IOHIDSystem  <class IOHIDSystem, id 0x10000097b, registered, matched, active, busy 0 (106 ms), retain 18>
    {
      "IOClass" = "IOHIDSystem"
      "HIDParameters" = {"HIDMouseKeysOptionToggles"=0,"HIDIdleTime"=5}
      "HIDIdleTime" = ${idleNs}
      "HIDServiceSupport" = Yes
    }
`
const read = (rootText: string, hidText: string) => readPresence(async (args) => (args.includes("Root") ? rootText : hidText))

test("reads the lock and the idle time, and takes 3 minutes without a touch as away", async () => {
  expect(await read(root("No"), hid(1_500_000_000))).toEqual({ locked: false, idleMs: 1500 })
  expect(await read(root("Yes"), hid(7_109_157_157_291))).toEqual({ locked: true, idleMs: 7_109_157.157291 })
  expect(isAway({ locked: false, idleMs: 179_999 })).toBe(false)
  expect(isAway({ locked: false, idleMs: 180_000 })).toBe(true)
  expect(isAway({ locked: true, idleMs: 0 })).toBe(true)
})

test("is unknown, which counts as away, when either value cannot be read", async () => {
  expect(await read("", hid(1))).toBeUndefined()
  expect(await read(root("No"), "ioreg: error")).toBeUndefined()
  expect(await readPresence(async () => { throw new Error("no ioreg") })).toBeUndefined()
  expect(isAway(undefined)).toBe(true)
})
