import { expect, test } from "bun:test"
import { commandLabel, cutOutput, cutSummary, editStep, relativeTo, thought, tool, unfinishedResult } from "./steps"

const done = { output: "", isError: false }

test("labels a thought by its heading or first sentence, and a thought with no text as Thought", () => {
  expect(thought("t", "**Checking the tests**\n\nThe suite runs in Bun.").label).toBe("Checking the tests")
  expect(thought("t", "The user wants a fold. It should match T3.").label).toBe("The user wants a fold.")
  expect(thought("t", "No sentence end here").label).toBe("No sentence end here")
  expect(thought("t").label).toBe("Thought")
})

test("keeps a thought's text trimmed, and no text for a blank thought", () => {
  expect(thought("t", "  Checking.  ")).toEqual({ type: "thinking", id: "t", text: "Checking.", kind: "thought", label: "Checking." })
  // A blank thought has no text key at all, so the thread draws no empty body.
  expect(thought("t", "  \n ")).toStrictEqual({ type: "thinking", id: "t", kind: "thought", label: "Thought" })
})

test("labels a command by the program it runs, past setup, variables and wrappers", () => {
  expect(commandLabel(". /tmp/env.sh; cd /work/comet && python3 - <<'EOF'\nprint(1)\nEOF", done)).toBe("Ran python3")
  expect(commandLabel("CI=1 sudo /usr/local/bin/bun test core", done)).toBe("Ran bun")
  expect(commandLabel("git log --oneline | head -3", done)).toBe("Ran git")
  expect(commandLabel("cd app", done)).toBe("Ran cd")
})

test("says whether a command is running, ran or failed", () => {
  expect(commandLabel("npm test", undefined)).toBe("Running npm")
  expect(commandLabel("npm test", done)).toBe("Ran npm")
  expect(commandLabel("npm test", { output: "1 failed", isError: true })).toBe("Failed npm")
  expect(commandLabel("npm test", unfinishedResult("stopped"))).toBe("Stopped npm")
  expect(commandLabel("npm test", unfinishedResult("failed"))).toBe("Failed npm")
})

test("ends a tool call its turn left unfinished as stopped or failed", () => {
  expect(unfinishedResult("stopped")).toStrictEqual({ output: "The tool call did not finish.", isError: true, stopped: true })
  expect(unfinishedResult("failed")).toStrictEqual({ output: "The tool call did not finish.", isError: true })
})

test("shows a path inside the project relative to it, and any other path whole", () => {
  expect(relativeTo("/work/app", "/work/app/src/a.ts")).toBe("src/a.ts")
  expect(relativeTo("/work/app", "/work/apple/a.ts")).toBe("/work/apple/a.ts")
  expect(relativeTo("/work/app", "/etc/hosts")).toBe("/etc/hosts")
})

test("keeps every label to one line", () => {
  expect(tool({ type: "tool", id: "a", name: "Grep", summary: "a\n  b" }, "search", "Searched a\n  b").label).toBe("Searched a b")
})

test("cuts long tool output between whole characters, so the message that carries it stays valid JSON", () => {
  const output = cutOutput(`${"a".repeat(3999)}${"😀".repeat(10)}`)
  expect(output).toBe(`${"a".repeat(3999)}\n…`)
  expect(JSON.stringify(output)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
  expect(cutOutput("a".repeat(4000))).toBe("a".repeat(4000))
})

test.each([
  ["\x1b[1;32m✓\x1b[0m passed \x1b[38:2::1:2:3mhue\x1b[m", "✓ passed hue"],
  ["\x1b]8;;https://example.com\x1b\\a link\x1b]8;;\x1b\\ and \x1b]0;a title\x07text", "a link and text"],
  ["\x1bP1$r0m\x1b\\after \x1b(Bplain\x1b7\x1b8 \x9b31mred", "after plain red"],
  ["a bell\x07, a backspace\b and an \x1b", "a bell, a backspace and an "],
  ["one\r\ntwo\r\r\n\tthree\r\n", "one\ntwo\n\tthree\n"],
  ["10%\r50%\r100%\ndone\r", "100%\ndone"],
  ["\x1b[2K10%\r\x1b[2K100%\r\x1b[K\nnext", "100%\nnext"],
  ["working\r       \r\n  \n", "working\n  \n"],
  ["no codes, 😀 [31m", "no codes, 😀 [31m"],
  ["", ""],
  // An output that ends inside a code it never finishes loses only the code's start.
  ["cut off \x1b[31", "cut off [31"],
  ["cut off \x1b]0;a title", "cut off ]0;a title"],
])("shows the tool output %j as plain text", (output, plain) => {
  expect(cutOutput(output)).toBe(plain)
})

test("counts only the text it keeps of a tool's output, and reads little more of it", () => {
  expect(cutOutput("\x1b[31mred\x1b[0m".repeat(500))).toBe("red".repeat(500))
  // A bar redrawn for long enough ends the read before the line's last state.
  expect(cutOutput(`${"downloading 1%\r".repeat(100_000)}done`)).toEndWith("\n…")
  const whole = cutOutput("\x1b[31m".repeat(100_000))
  expect(whole).toBe("\n…")
})

test.each(["\x1b[38;5;196m", "\x1b]8;;https://example.com/a\x1b\\", "\x1bPq#0\x1b\\", "\x1b(B"])("cuts %j in half nowhere near a limit", (code) => {
  // Every place the read could end in the code, and the kept text with it.
  for (let pad = 0; pad <= code.length; pad++) {
    const output = cutOutput(`${"a".repeat(pad)}\r${"\x1b[m".repeat(10_000)}${code.repeat(20_000)}`)
    expect(output).toBe(pad ? `${"a".repeat(pad)}\n…` : "\n…")
    expect(cutOutput(`${"a".repeat(4000 - pad)}${code}bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`)).not.toMatch(/[\x1b\x07]|example|38;5/)
  }
})

test.each([
  ["# Check status\ngit status", "git"],
  ["  # One\n\n  # Two\nnpm t", "npm"],
  ["timeout 30 npm test", "npm"],
  ["timeout -k 5 --signal=KILL 30s npm test", "npm"],
  ["sudo -u x npm t", "npm"],
  ["sudo --user x npm t", "npm"],
  ["sudo -E -- npm t", "npm"],
  ["env -i -u HOME FOO=1 npm t", "npm"],
  ["nohup nice -n 5 npm t &", "npm"],
  ["time -p npm t", "npm"],
  ["command -v bun", "bun"],
  ["exec -a name /usr/local/bin/bun x", "bun"],
  ["/usr/bin/env bash run.sh", "bash"],
  ["[ -f x ] && npm t", "npm"],
  ["[[ -f x || -d y ]] && npm t", "npm"],
  ["test -f x || npm t", "npm"],
  ["(cd app && npm t)", "npm"],
  ["cd app && (ls)", "ls"],
  ["{ npm t; }", "npm"],
  ["FOO='a b' npm t", "npm"],
  ['A="x; y" B=$(git rev-parse HEAD) npm t', "npm"],
  ["if [ -f x ]; then npm t; else bun t; fi", "npm"],
  ["if ! npm t; then exit 1; fi", "npm"],
  ["for f in *.ts; do sudo -n tsc $f; done", "tsc"],
  ["while ! curl localhost; do sleep 1; done", "curl"],
])("labels %s by its program", (command, program) => {
  expect(commandLabel(command, done)).toBe(`Ran ${program}`)
})

test.each([
  ["", "a command"],
  ["# only a comment", "#"],
  ["FOO=1", "FOO=1"],
  ["export FOO=1", "export"],
  ["[ -f x ]", "["],
  ["sudo", "sudo"],
  ["find . | xargs -n 1 grep foo", "find"],
  ["xargs -n 1 grep foo", "xargs"],
  ['echo "# not a comment"', "echo"],
  ["grep -E 'a|b' x", "grep"],
  ["cat <<'EOF'\n# heading\nFOO=1\nEOF", "cat"],
  ["./run.sh", "run.sh"],
  ["toString x", "toString"],
])("labels %s as before, when there is nothing to skip or nothing is left", (command, program) => {
  expect(commandLabel(command, done)).toBe(`Ran ${program}`)
})

test("names a change to a file by how it ended, and drops the diff of a change that failed", () => {
  const edits = [{ before: "a", after: "b" }]
  const step = (result?: { output: string; isError: boolean; stopped?: boolean }) => ({ type: "tool" as const, id: "e", name: "Edit", summary: "a.ts", file: "a.ts", edits, ...(result ? { result } : {}) })
  expect(editStep(step(done), "edit", "a.ts")).toMatchObject({ kind: "edit", label: "Edited a.ts", edits })
  expect(editStep(step(), "write", "a.ts")).toMatchObject({ label: "Wrote a.ts", edits })
  const failed = editStep(step({ output: "not found", isError: true }), "write", "a.ts")
  expect(failed).toMatchObject({ label: "Failed to write a.ts", result: { output: "not found", isError: true } })
  // A failed change was never applied.
  expect(failed).not.toHaveProperty("edits")
  // A stopped change did not fail, and may have been applied.
  expect(editStep(step(unfinishedResult("stopped")), "delete", "a.ts")).toMatchObject({ label: "Stopped deleting a.ts", edits })
  expect(editStep(step(unfinishedResult("failed")), "move", "a.ts").label).toBe("Failed to move a.ts")
})

test("caps fallback tool summaries at 200 UTF-16 units with an ellipsis between whole characters", () => {
  const exact = "x".repeat(200)
  expect(cutSummary(exact)).toBe(exact)
  expect(cutSummary("x".repeat(201))).toBe(`${"x".repeat(199)}…`)
  const emoji = cutSummary(`${"a".repeat(198)}😀😀`)
  expect(emoji).toBe(`${"a".repeat(198)}…`)
  expect(emoji.length).toBeLessThanOrEqual(200)
  expect(JSON.stringify(emoji)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
})
