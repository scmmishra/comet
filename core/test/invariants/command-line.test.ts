import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseCommandLine } from "../../src/platform/command-line"
import { createRng } from "./prng"

const cwd = mkdtempSync(join(tmpdir(), "comet-command-line-"))
mkdirSync(join(cwd, "repo"))
afterAll(() => rmSync(cwd, { recursive: true, force: true }))

const WORDS = ["-h", "--help", "-v", "--version", "-x", "--bogus", "-", "--", "--force", "--when-idle", "--restart", "--project", "- fix this", "core", "stop", "restart", "plugin", "restore", "fix", "the tests", "/review", "repo", "./repo", "."]
const outcome = (args: string[]) => { try { return parseCommandLine(args, cwd).do } catch { return "refused" } }

test("no line that starts with a dash sends a message or runs a command, and no line that asks for help runs one", () => {
  const rng = createRng(39)
  for (let run = 0; run < 5_000; run++) {
    const rest = Array.from({ length: rng.int(0, 5) }, () => rng.pick(WORDS)), dashed = rng.pick(WORDS.filter((w) => w.startsWith("-")))
    expect({ line: [dashed, ...rest], do: outcome([dashed, ...rest]) }).toEqual({ line: [dashed, ...rest], do: expect.stringMatching(/^(help|version|refused)$/) })
    const asks = ["core", ...rest, rng.pick(["-h", "--help", "-v", "--version"])]
    expect({ line: asks, do: outcome(asks) }).toEqual({ line: asks, do: expect.stringMatching(/^(help|version)$/) })
  }
})
