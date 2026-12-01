import { expect, test } from "bun:test"
import { commandLabel, cutOutput, thought, tool } from "./steps"

const done = { output: "", isError: false }

test("labels a thought by its heading or first sentence, and a thought with no text as Thought", () => {
  expect(thought("t", "**Checking the tests**\n\nThe suite runs in Bun.").label).toBe("Checking the tests")
  expect(thought("t", "The user wants a fold. It should match T3.").label).toBe("The user wants a fold.")
  expect(thought("t", "No sentence end here").label).toBe("No sentence end here")
  expect(thought("t").label).toBe("Thought")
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
})

test("keeps every label to one line", () => {
  expect(tool({ type: "tool", id: "a", name: "Grep", summary: "a\n  b" }, "search", "Searched a\n  b").label).toBe("Searched a b")
})

test("cuts long tool output between whole characters, so the message that carries it stays valid JSON", () => {
  const output = cutOutput(`${"a".repeat(3999)}${"😀".repeat(10)}`)
  expect(output).toBe(`${"a".repeat(3999)}\n…`)
  expect(JSON.stringify(output)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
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
])("labels %s as before, when there is nothing to skip or nothing is left", (command, program) => {
  expect(commandLabel(command, done)).toBe(`Ran ${program}`)
})
