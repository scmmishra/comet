import { expect, test } from "bun:test"
import { firstLine, textEnd, textStart } from "./text"

const HALF_PAIR = /\\ud[89a-f][0-9a-f]{2}/i

test("cuts the start of a text between whole characters, so its JSON holds no half of a surrogate pair", () => {
  const text = `${"a".repeat(9)}😀b`
  expect(textStart(text, 10)).toBe("a".repeat(9))
  expect(textStart(text, 11)).toBe(`${"a".repeat(9)}😀`)
  expect(textStart(text, 20)).toBe(text)
  expect(textStart(text, text.length)).toBe(text)
  expect(JSON.stringify(textStart("😀".repeat(50), 41))).not.toMatch(HALF_PAIR)
})

test("keeps an emoji made of several code points whole, and cuts a longer cluster between code points", () => {
  const family = "👩‍👩‍👧"
  expect(textStart(`ab${family}c`, 2 + family.length - 1)).toBe("ab")
  const accented = `${"a".repeat(40)}e${"\u0301".repeat(80)}`
  expect(textStart(accented, 60)).toBe("a".repeat(40))
  expect(textStart(accented, 100)).toBe(accented.slice(0, 100))
  const people = `👩${"\u200d👩".repeat(20)}`
  for (const limit of [40, 41, 42]) expect(textStart(people, limit).isWellFormed()).toBe(true)
  const struck = `e${"\u{101FD}".repeat(40)}`
  expect(textStart(struck, 40)).toBe(struck.slice(0, 39))
  expect(textStart(struck, 41)).toBe(struck.slice(0, 41))
})

test("keeps nothing of a short text cut inside its first character", () => {
  expect(textStart("👩‍👩‍👧", 5)).toBe("")
})

test("cuts the end of a text on a whole code point", () => {
  const text = `a😀${"b".repeat(9)}`
  expect(textEnd(text, 10)).toBe("b".repeat(9))
  expect(textEnd(text, 11)).toBe(`😀${"b".repeat(9)}`)
  expect(textEnd(text, 20)).toBe(text)
  expect(textEnd(`a\u{10000}bbb`, 4)).toBe("bbb")
  expect(textEnd(`a\u{103FF}bbb`, 4)).toBe("bbb")
  expect(textEnd("aＡbc", 3)).toBe("Ａbc")
})

test("reads the first line of a text, trimmed", () => {
  expect(firstLine("\n  Fix the build  \nIt fails on main.")).toBe("Fix the build")
})

test("pairs a run of flags from its start when the cut lands inside it", () => {
  const flags = `🇺${"🇺🇸".repeat(8)}`
  expect(textStart(flags, 33)).toBe(flags.slice(0, 32))
  expect(textStart(`ab${"🇺🇸".repeat(30)}`, 37)).toBe(`ab${"🇺🇸".repeat(8)}`)
})
