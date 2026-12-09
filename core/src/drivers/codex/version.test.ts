import { expect, test } from "bun:test"
import { checkForUpdate } from "./version"

test("says a newer Codex is on npm, and that Comet does not update it", async () => {
  const asked: string[] = []
  const served = async (url: string) => {
    asked.push(url)
    return Response.json({ name: "@openai/codex", version: "0.168.0" })
  }
  expect(await checkForUpdate("0.167.0", { fetcher: served })).toEqual({ installed: "0.167.0", latest: "0.168.0", updateAvailable: true, updatable: false })
  expect(asked).toEqual(["https://registry.npmjs.org/@openai/codex/latest"])
  expect(await checkForUpdate("0.168.0", { fetcher: served })).toEqual({ installed: "0.168.0", latest: "0.168.0", updateAvailable: false, updatable: false })
})

test("says only what is installed when npm gives no version Comet can compare", async () => {
  const installed = { installed: "0.167.0", updateAvailable: false, updatable: false }
  expect(await checkForUpdate("0.167.0", { fetcher: async () => new Response("", { status: 503 }) })).toEqual(installed)
  expect(await checkForUpdate("0.167.0", { fetcher: async () => Response.json({ version: "0.169.0-alpha.1" }) })).toEqual(installed)
  expect(
    await checkForUpdate("0.167.0", {
      fetcher: async () => {
        throw new Error("offline")
      },
    }),
  ).toEqual(installed)
})
