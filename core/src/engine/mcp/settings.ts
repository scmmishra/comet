import type { CoreMessage, McpServerForm, McpServerListing } from "@comet/protocol"
import { spawn } from "../../platform/environment"
import { errorMessage } from "../../platform/errors"
import { signIn, signOut } from "./auth"
import { enableUserMcpServer, isHttpServer, loadMcpConfig, removeUserMcpServer, saveUserMcpServer, targetOf, type McpServerEntry } from "./config"
import { entryOf, formOf } from "./form"
import type { McpGateway } from "./gateway"

type Send = (message: CoreMessage) => void

const firstLine = (text: string) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? ""

export interface McpSettingsOptions {
  readonly open?: (link: string) => void
  readonly fetch?: typeof fetch
}

interface Waiting {
  readonly abort: AbortController
  link?: string
}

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
  const usesUrl = (url: string, except: string) => userServers().some(([name, entry]) => name !== except && isHttpServer(entry) && entry.url === url)

  const listing = async (): Promise<CoreMessage> => {
    try {
      const servers = await Promise.all(
        userServers().map(async ([name, entry]): Promise<McpServerListing> => {
          const enabled = entry.enabled !== false
          const wait = waiting.get(name)
          const state = gateway.stateOf(name, enabled)
          return {
            name,
            form: formOf(entry),
            target: targetOf(entry),
            enabled,
            ...state,
            tools: state.tools.map((tool) => ({ name: tool.name, description: firstLine(tool.description) })),
            signedIn: isHttpServer(entry) ? (await gateway.credentials.get(entry.url)) !== undefined : false,
            signingIn: wait !== undefined,
            ...(wait?.link ? { signInLink: wait.link } : {}),
          }
        }),
      )
      return { type: "mcp.servers", servers }
    } catch (error) {
      return { type: "mcp.servers", servers: [], problem: errorMessage(error) }
    }
  }
  const publish = async () => broadcast(await listing())
  // A server at a URL starts by itself to show whether it works. A command runs in a project's folder, so it waits for a thread or for Start.
  const check = async (name: string) => {
    const entry = loadMcpConfig().mcpServers?.[name]
    if (!entry || entry.enabled === false || !isHttpServer(entry)) return
    await gateway.start(name, entry)
    await publish()
  }
  const run = async (failure: string, change: () => Promise<void> | void) => {
    try {
      await change()
    } catch (error) {
      broadcast({ type: "error", message: failure, detail: errorMessage(error) })
    }
    await publish()
  }
  // Removing a server or changing its URL forgets its sign-in, unless another server uses the same URL.
  const forgetSignIn = async (entry: McpServerEntry | undefined, name: string) => {
    if (entry && isHttpServer(entry) && !usesUrl(entry.url, name)) await signOut(entry.url, gateway.credentials, options.fetch)
  }
  const cancel = (name: string) => {
    waiting.get(name)?.abort.abort()
    waiting.delete(name)
  }

  return {
    list: async (reply: Send) => {
      reply(await listing())
      let names: string[]
      try {
        names = userServers().map(([name]) => name)
      } catch {
        return
      }
      await Promise.all(names.filter((name) => gateway.stateOf(name, true).status !== "connected").map(check))
    },

    save: async (previous: string | undefined, typed: string, form: McpServerForm, reply: Send) => {
      const name = typed.trim()
      let before: McpServerEntry | undefined
      try {
        const entry = entryOf(form)
        before = previous === undefined ? undefined : userServer(previous)
        saveUserMcpServer(previous, name, entry)
        if (previous !== undefined) gateway.forget(previous)
        if (before && isHttpServer(before) && (!isHttpServer(entry) || entry.url !== before.url)) await forgetSignIn(before, name)
      } catch (error) {
        reply({ type: "mcp.server.saved", error: errorMessage(error) })
        return
      }
      reply({ type: "mcp.server.saved" })
      await publish()
      await check(name)
    },

    remove: (name: string) =>
      run(`Comet could not remove ${name}`, async () => {
        const entry = userServer(name)
        cancel(name)
        removeUserMcpServer(name)
        gateway.forget(name)
        await forgetSignIn(entry, name)
      }),

    enable: async (name: string, enabled: boolean) => {
      await run(`Comet could not turn ${name} ${enabled ? "on" : "off"}`, () => {
        enableUserMcpServer(name, enabled)
        if (!enabled) gateway.forget(name)
      })
      if (enabled) await check(name)
    },

    signIn: async (name: string) => {
      if (waiting.has(name)) return
      const wait: Waiting = { abort: new AbortController() }
      try {
        const entry = userServer(name)
        if (!isHttpServer(entry)) throw new Error(`${name} runs as a command, so it has no sign-in.`)
        waiting.set(name, wait)
        await publish()
        await signIn(entry.url, gateway.credentials, {
          signal: wait.abort.signal,
          fetch: options.fetch,
          open: (link) => {
            wait.link = link
            open(link)
            void publish()
          },
        })
        gateway.forget(name)
        broadcast({ type: "notice", message: `Signed in to ${name}.` })
      } catch (error) {
        if (!wait.abort.signal.aborted) broadcast({ type: "error", message: `Comet could not sign in to ${name}`, detail: errorMessage(error) })
      } finally {
        if (waiting.get(name) === wait) waiting.delete(name)
      }
      await publish()
      await check(name)
    },

    cancel: async (name: string) => {
      cancel(name)
      await publish()
    },

    signOut: async (name: string) => {
      await run(`Comet could not sign out of ${name}`, async () => {
        const entry = userServer(name)
        if (!isHttpServer(entry)) return
        cancel(name)
        await signOut(entry.url, gateway.credentials, options.fetch)
        gateway.forget(name)
      })
      await check(name)
    },

    start: (name: string) =>
      run(`Comet could not start ${name}`, async () => {
        const started = gateway.start(name, userServer(name))
        await publish()
        await started
      }),

    close: () => {
      for (const name of [...waiting.keys()]) cancel(name)
    },
  }
}
