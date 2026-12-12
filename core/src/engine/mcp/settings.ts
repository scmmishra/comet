import type { CoreMessage, McpServerForm, McpServerListing } from "@comet/protocol"
import { spawn } from "../../platform/environment"
import { errorMessage } from "../../platform/errors"
import { firstLine } from "../../platform/text"
import { signIn, signOut } from "./auth"
import { enableUserMcpServer, isHttpServer, loadMcpConfig, removeUserMcpServer, saveUserMcpServer, targetOf, type McpServerEntry } from "./config"
import { entryOf, formOf } from "./form"
import type { McpGateway } from "./gateway"

type Send = (message: CoreMessage) => void
// `code` is set when the client catches the browser's answer and sends it back with `completeSignIn`.
type Waiting = { readonly abort: AbortController; link?: string; state?: string; readonly code?: PromiseWithResolvers<string>; readonly owner?: Send }
export type McpSettingsOptions = { readonly open?: (link: string) => void; readonly fetch?: typeof fetch }

// Settings changes the servers in `~/.comet/mcp.json`. A project's own servers and its switches stay with the project.
export function mcpSettings(gateway: McpGateway, broadcast: Send, options: McpSettingsOptions = {}) {
  const open = options.open ?? ((link: string) => void spawn(["open", link], { stdout: "ignore", stderr: "ignore" }))
  const waiting = new Map<string, Waiting>()
  const userServers = (): [string, McpServerEntry][] => Object.entries(loadMcpConfig().mcpServers ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const userServer = (name: string): McpServerEntry => {
    const entry = loadMcpConfig().mcpServers?.[name]
    if (!entry) throw new Error(`Comet has no MCP server named "${name}".`)
    return entry
  }
  const listing = async (viewer?: Send): Promise<Extract<CoreMessage, { type: "mcp.servers" }>> => {
    try {
      const servers = await Promise.all(
        userServers().map(async ([name, entry]): Promise<McpServerListing> => {
          const enabled = entry.enabled !== false, wait = waiting.get(name), state = gateway.stateOf(name, enabled)
          const showLink = wait?.link && (!wait.owner || wait.owner === viewer)
          return {
            name, form: formOf(entry), target: targetOf(entry), enabled, ...state,
            tools: state.tools.map((t) => ({ name: t.name, description: firstLine(t.description) })),
            signedIn: isHttpServer(entry) ? (await gateway.credentials.get(entry.url)) !== undefined : false,
            signingIn: wait !== undefined,
            ...(showLink ? { signInLink: wait.link } : {}),
          }
        }),
      )
      return { type: "mcp.servers", servers }
    } catch (error) { return { type: "mcp.servers", servers: [], problem: errorMessage(error) } }
  }
  const publish = async () => {
    broadcast(await listing())
    const owners = new Set<Send>()
    for (const wait of waiting.values()) if (wait.owner && wait.link) owners.add(wait.owner)
    for (const owner of owners) owner(await listing(owner))
  }
  // A server at a URL starts by itself to show whether it works. A command runs in a project's folder, so it waits for a thread or for Start.
  const check = async (name: string) => {
    const entry = loadMcpConfig().mcpServers?.[name]
    if (entry && entry.enabled !== false && isHttpServer(entry)) { await gateway.start(name, entry); await publish() }
  }
  const run = async (failure: string, change: () => Promise<void> | void) => {
    try { await change() } catch (error) { broadcast({ type: "error", message: failure, detail: errorMessage(error) }) }
    await publish()
  }
  // Removing a server or changing its URL forgets its sign-in, unless another server uses the same URL.
  const forgetSignIn = async (entry: McpServerEntry | undefined, except: string) => {
    if (entry && isHttpServer(entry) && !userServers().some(([n, e]) => n !== except && isHttpServer(e) && e.url === entry.url)) await signOut(entry.url, gateway.credentials, options.fetch)
  }
  const cancel = (name: string) => { waiting.get(name)?.abort.abort(); waiting.delete(name) }

  return {
    list: async (reply: Send) => {
      const msg = await listing(reply)
      reply(msg)
      if (!msg.problem) await Promise.all(msg.servers.filter((s) => s.enabled && s.status !== "connected").map((s) => check(s.name)))
    },
    save: async (previous: string | undefined, typed: string, form: McpServerForm, reply: Send) => {
      const name = typed.trim()
      try {
        const entry = entryOf(form), before = previous === undefined ? undefined : userServer(previous)
        saveUserMcpServer(previous, name, entry)
        if (previous !== undefined) gateway.forget(previous)
        if (before && isHttpServer(before) && (!isHttpServer(entry) || entry.url !== before.url)) await forgetSignIn(before, name)
      } catch (error) { return reply({ type: "mcp.server.saved", error: errorMessage(error) }) }
      reply({ type: "mcp.server.saved" })
      await publish()
      await check(name)
    },
    remove: (name: string) => run(`Comet could not remove ${name}`, async () => {
      const entry = userServer(name)
      cancel(name); removeUserMcpServer(name); gateway.forget(name); await forgetSignIn(entry, name)
    }),
    enable: async (name: string, enabled: boolean) => {
      await run(`Comet could not turn ${name} ${enabled ? "on" : "off"}`, () => { enableUserMcpServer(name, enabled); if (!enabled) gateway.forget(name) })
      if (enabled) await check(name)
    },
    signIn: async (name: string, redirectUri?: string, owner?: Send) => {
      if (waiting.has(name)) return
      const code = redirectUri === undefined ? undefined : Promise.withResolvers<string>()
      code?.promise.catch(() => undefined)
      const wait: Waiting = { abort: new AbortController(), ...(code ? { code, ...(owner ? { owner } : {}) } : {}) }
      try {
        const entry = userServer(name)
        if (!isHttpServer(entry)) throw new Error(`${name} runs as a command, so it has no sign-in.`)
        waiting.set(name, wait); await publish()
        // With a client redirect, the client opens the link in a browser on its own machine.
        const client = code ? { redirectUri, code: code.promise, onState: (state: string) => { wait.state = state } } : {}
        await signIn(entry.url, gateway.credentials, { signal: wait.abort.signal, fetch: options.fetch, ...client, open: (link) => { wait.link = link; if (!code) open(link); void publish() } })
        gateway.forget(name); broadcast({ type: "notice", message: `Signed in to ${name}.` })
      } catch (error) { if (!wait.abort.signal.aborted) broadcast({ type: "error", message: `Comet could not sign in to ${name}`, detail: errorMessage(error) }) }
      finally { if (waiting.get(name) === wait) waiting.delete(name) }
      await publish(); await check(name)
    },
    // A wrong state leaves the sign-in waiting, so a stale or forged answer cannot end it.
    completeSignIn: (name: string, state: string, code?: string, error?: string) => {
      const wait = waiting.get(name)
      if (!wait?.code) return
      if (wait.state === undefined || wait.state !== state) throw new Error("The sign-in answer did not match Comet's request.")
      if (error) wait.code.reject(new Error(error))
      else if (code) wait.code.resolve(code)
      else wait.code.reject(new Error("The sign-in answer had no authorization code."))
    },
    cancel: async (name: string) => { cancel(name); await publish() },
    signOut: async (name: string) => {
      await run(`Comet could not sign out of ${name}`, async () => {
        const entry = userServer(name)
        if (!isHttpServer(entry)) return
        cancel(name); await signOut(entry.url, gateway.credentials, options.fetch); gateway.forget(name)
      })
      await check(name)
    },
    start: (name: string) => run(`Comet could not start ${name}`, async () => { const started = gateway.start(name, userServer(name)); await publish(); await started }),
    forgetClient: (client: Send) => {
      let dropped = false
      for (const [name, wait] of [...waiting.entries()]) {
        if (wait.owner === client) { cancel(name); dropped = true }
      }
      if (dropped) void publish()
    },
    close: () => { for (const name of [...waiting.keys()]) cancel(name) },
  }
}
