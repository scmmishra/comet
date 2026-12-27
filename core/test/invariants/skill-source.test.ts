import { expect, test } from "bun:test"
import { splitSkill } from "../../src/engine/skills/library"
import { createRng } from "./prng"

test("a split rebuilds its source, and takes only an @ inside the last part of the path", () => {
  const rng = createRng(68)
  for (let run = 0; run < 5_000; run++) {
    const source = Array.from({ length: rng.int(1, 9) }, () => rng.pick(["@", "/", "/", "ssh://git@", "git@host:", "owner", "repo.git", "#main", ".", "one"])).join("")
    const { from, skill } = splitSkill(source), slash = source.lastIndexOf("/")
    expect(skill === undefined ? from : `${from}@${skill}`).toBe(source)
    if (slash < 0 || !source.slice(slash).includes("@")) expect(skill).toBeUndefined()
    if (skill !== undefined) { expect(skill).toMatch(/^[^/@]+$/); expect(from).toMatch(/[^/]$/) }
  }
})
