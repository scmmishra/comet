import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import type { CoreMessage } from "@comet/protocol"
import { useTempHome } from "../../test-support"
import { McpAuthError, type UpstreamClient } from "./client"
import { mcpConfigPath } from "./config"
import { memoryCredentials } from "./credentials"
import { McpGateway } from "./gateway"
import { mcpSettings } from "./settings"

useTempHome()

const LINEAR = "https://linear.test/mcp"

const client = (): UpstreamClient => ({
  tools: [{ name: "search", description: "", inputSchema: {} }],
  resources: [],
  callTool: async () => ({ text: "" }),
  readResource: async () => "",
  close: () => undefined,
})

// The server asks for a sign-in, publishes no metadata, and takes Comet's code at the 2025-03-26 default endpoints.
function linearAuth() {
  const routes: Record<string, () => Response> = {
    [LINEAR]: () => new Response("", { status: 401 }),
    "https://linear.test/register": () => Response.json({ client_id: "comet-1" }, { status: 201 }),
    "https://linear.test/token": () => Response.json({ access_token: "token-1", token_type: "Bearer" }),
  }
  return (async (input: string | URL | Request) => (routes[String(input).split("?")[0]!] ?? (() => new Response("", { status: 404 })))()) as typeof fetch
}

function setup() {
  const sent: CoreMessage[] = []
  const gateway = new McpGateway({
    autoImport: false,
    credentials: memoryCredentials(),
    connect: async (_entry, _cwd, options) => {
      if (!(await options?.auth?.token())) throw new McpAuthError("MCP server requires authentication (401).")
      return client()
    },
  })
  const browser: string[] = []
  const settings = mcpSettings(gateway, (message) => sent.push(message), {
    fetch: linearAuth(),
    open: (link) => {
      browser.push(link)
      const url = new URL(link)
      const back = new URL(url.searchParams.get("redirect_uri")!)
      back.searchParams.set("code", "code-1")
      back.searchParams.set("state", url.searchParams.get("state")!)
      void globalThis.fetch(back)
    },
  })
  const last = () => [...sent].reverse().find((m): m is Extract<CoreMessage, { type: "mcp.servers" }> => m.type === "mcp.servers")!
  const server = (name: string) => last().servers.find((s) => s.name === name)
  return { sent, gateway, settings, last, server, browser }
}

const replies = () => {
  const got: CoreMessage[] = []
  return { got, reply: (message: CoreMessage) => void got.push(message) }
}

test("Settings lists the user's servers and starts only the ones at a URL", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { linear: { url: LINEAR }, github: { command: "npx", args: ["-y", "gh"], env: { T: "1" } }, off: { url: "https://off.test", enabled: false } } }))
  const { settings, server } = setup()
  const { got, reply } = replies()
  await settings.list(reply)
  const first = got[0] as Extract<CoreMessage, { type: "mcp.servers" }>
  expect(first.servers.map((s) => [s.name, s.status])).toEqual([["github", "not-started"], ["linear", "not-started"], ["off", "disabled"]])
  expect(first.servers[0]).toMatchObject({ form: { kind: "command", command: "npx -y gh", env: "T=1" }, target: "npx -y gh", signedIn: false })
  expect(server("linear")).toMatchObject({ status: "needs-auth", signedIn: false })
  expect(server("github")?.status).toBe("not-started")
})

test("a sign-in opens the browser, keeps the token, and connects the server with it", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { linear: { url: LINEAR } } }))
  const { settings, server, sent, browser } = setup()
  await settings.list(() => undefined)
  expect(server("linear")?.status).toBe("needs-auth")
  await settings.signIn("linear")
  expect(new URL(browser[0]!).origin + new URL(browser[0]!).pathname).toBe("https://linear.test/authorize")
  expect(sent.some((m) => m.type === "mcp.servers" && m.servers[0]?.signingIn && m.servers[0]?.signInLink === browser[0])).toBe(true)
  expect(sent).toContainEqual({ type: "notice", message: "Signed in to linear." })
  expect(server("linear")).toMatchObject({ status: "connected", tools: [{ name: "search", description: "" }], signedIn: true, signingIn: false })

  await settings.signOut("linear")
  expect(server("linear")).toMatchObject({ status: "needs-auth", signedIn: false })
})

test("a cancelled sign-in stops waiting and says nothing went wrong", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { linear: { url: LINEAR } } }))
  const { server, sent, gateway } = setup()
  const settings = mcpSettings(gateway, (message) => sent.push(message), { fetch: linearAuth(), open: () => undefined })
  const signing = settings.signIn("linear")
  await settings.cancel("linear")
  await signing
  expect(server("linear")?.signingIn).toBe(false)
  expect(sent.some((m) => m.type === "error")).toBe(false)
})

test("a command server has no sign-in", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }))
  const { settings, sent } = setup()
  await settings.signIn("github")
  expect(sent).toContainEqual({ type: "error", message: "Comet could not sign in to github", detail: "github runs as a command, so it has no sign-in." })
})

test("a save answers the form, and a bad one leaves the file alone", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }))
  const { settings, server } = setup()
  const { got, reply } = replies()
  await settings.save(undefined, "  linear ", { kind: "url", url: LINEAR, headers: "" }, reply)
  expect(got).toEqual([{ type: "mcp.server.saved" }])
  expect(server("linear")).toMatchObject({ status: "needs-auth", target: LINEAR })

  const before = readFileSync(mcpConfigPath(), "utf8")
  await settings.save("github", "linear", { kind: "command", command: "gh-mcp", env: "" }, reply)
  await settings.save("github", "github", { kind: "command", command: "", env: "" }, reply)
  expect(got.slice(1)).toEqual([
    { type: "mcp.server.saved", error: 'A server named "linear" exists already.' },
    { type: "mcp.server.saved", error: "Type the command that starts the server." },
  ])
  expect(readFileSync(mcpConfigPath(), "utf8")).toBe(before)
})

test("removing a server or moving its URL forgets its sign-in unless another server uses the URL", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { a: { url: LINEAR }, b: { url: LINEAR }, c: { url: "https://c.test/mcp" } } }))
  const { settings, gateway } = setup()
  const signedIn = { clientId: "x", tokenEndpoint: "https://linear.test/token", resource: LINEAR, accessToken: "t" }
  await gateway.credentials.set(LINEAR, signedIn)
  await gateway.credentials.set("https://c.test/mcp", { ...signedIn, resource: "https://c.test/mcp" })
  await settings.remove("a")
  expect(await gateway.credentials.get(LINEAR)).toBeDefined()
  await settings.remove("b")
  expect(await gateway.credentials.get(LINEAR)).toBeUndefined()
  await settings.save("c", "c", { kind: "url", url: "https://c2.test/mcp", headers: "" }, () => undefined)
  expect(await gateway.credentials.get("https://c.test/mcp")).toBeUndefined()
})

test("turning a server off ends its connection, and on starts it again", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { linear: { url: LINEAR } } }))
  const { settings, server, gateway } = setup()
  await gateway.credentials.set(LINEAR, { clientId: "x", tokenEndpoint: "https://linear.test/token", resource: LINEAR, accessToken: "t" })
  await settings.list(() => undefined)
  expect(server("linear")?.status).toBe("connected")
  await settings.enable("linear", false)
  expect(server("linear")?.status).toBe("disabled")
  expect(gateway.stateOf("linear", true).status).toBe("not-started")
  await settings.enable("linear", true)
  expect(server("linear")?.status).toBe("connected")
})

test("Start runs a command server in the home folder and lists the first line of each tool's description", async () => {
  writeFileSync(mcpConfigPath(), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }))
  const sent: CoreMessage[] = []
  const folders: string[] = []
  const gateway = new McpGateway({
    autoImport: false,
    connect: async (_entry, cwd) => {
      folders.push(cwd)
      return { ...client(), tools: [{ name: "search_issues", description: "\n  Searches issues.\nTakes a query.", inputSchema: {} }] }
    },
  })
  const settings = mcpSettings(gateway, (message) => sent.push(message))
  await settings.list(() => undefined)
  expect(folders).toEqual([])
  await settings.start("github")
  const states = sent.flatMap((m) => (m.type === "mcp.servers" ? [m.servers[0]?.status] : []))
  expect(states).toEqual(["pending", "connected"])
  expect(folders).toEqual([homedir()])
  const last = sent.findLast((m) => m.type === "mcp.servers")
  expect(last).toMatchObject({ servers: [{ name: "github", tools: [{ name: "search_issues", description: "Searches issues." }] }] })
})
