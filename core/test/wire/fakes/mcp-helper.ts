import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

export interface McpTarget {
  readonly url: string
  readonly authorization: string
}

export type PromptDirective =
  | { readonly kind: "edit"; readonly relPath: string; readonly content: string }
  | { readonly kind: "ask-permission" }
  | { readonly kind: "slow" }
  | { readonly kind: "stream" }
  | { readonly kind: "hold-steer" }
  | { readonly kind: "elicit-comet"; readonly tool?: string }
  | { readonly kind: "fail" }
  | { readonly kind: "call-mcp"; readonly tool: string; readonly args: Record<string, unknown>; readonly abortMs?: number }
  | { readonly kind: "delay"; readonly ms: number; readonly text: string }
  | { readonly kind: "read-prompt" }
  | { readonly kind: "speed" }
  | { readonly kind: "reroute" }
  | { readonly kind: "sign-out" }
  | { readonly kind: "subagent" }
  | { readonly kind: "serve" }
  | { readonly kind: "echo" }

export function parsePromptInput(raw: string): {
  readonly userText: string
  readonly hasContext: boolean
  readonly hasHandoff: boolean
  readonly directive: PromptDirective
} {
  const hasContext = raw.includes("<comet-context>")
  const hasHandoff = raw.includes("<comet-handoff>")
  const userText = raw.replace(/^[\s\S]*<\/comet-(?:context|handoff)>\n*/u, "").trim()

  const editMatch = /^\[edit\s+([^\s=]+)=([\s\S]*)\]$/u.exec(userText)
  if (editMatch) {
    return {
      userText,
      hasContext,
      hasHandoff,
      directive: { kind: "edit", relPath: editMatch[1]!, content: editMatch[2]! },
    }
  }
  if (userText === "[ask-permission]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "ask-permission" } }
  }
  if (userText === "[slow]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "slow" } }
  }
  if (userText === "[stream]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "stream" } }
  }
  if (userText === "[hold-steer]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "hold-steer" } }
  }
  const elicitMatch = /^\[elicit-comet(?:\s+(\S+))?\]$/u.exec(userText)
  if (elicitMatch) {
    return { userText, hasContext, hasHandoff, directive: { kind: "elicit-comet", ...(elicitMatch[1] ? { tool: elicitMatch[1] } : {}) } }
  }
  if (userText === "[read-prompt]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "read-prompt" } }
  }
  if (userText === "[speed]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "speed" } }
  }
  if (userText === "[reroute]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "reroute" } }
  }
  if (userText === "[sign-out]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "sign-out" } }
  }
  if (userText === "[subagent]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "subagent" } }
  }
  if (userText === "[serve]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "serve" } }
  }
  if (userText === "[fail]") {
    return { userText, hasContext, hasHandoff, directive: { kind: "fail" } }
  }
  // `[call-mcp-abort <ms> tool args]` gives up on the call after <ms>, as agy does after 3 minutes.
  const mcpMatch = /^\[call-mcp(?:-abort\s+(\d+))?\s+(\S+)(?:\s+([\s\S]+))?\]$/u.exec(userText)
  if (mcpMatch) {
    const args = mcpMatch[3] ? (JSON.parse(mcpMatch[3]) as Record<string, unknown>) : {}
    return {
      userText,
      hasContext,
      hasHandoff,
      directive: { kind: "call-mcp", tool: mcpMatch[2]!, args, ...(mcpMatch[1] ? { abortMs: Number(mcpMatch[1]) } : {}) },
    }
  }
  const delayMatch = /^\[delay\s+(\d+)\s+([\s\S]+)\]$/u.exec(userText)
  if (delayMatch) return { userText, hasContext, hasHandoff, directive: { kind: "delay", ms: Number(delayMatch[1]), text: delayMatch[2]! } }
  return { userText, hasContext, hasHandoff, directive: { kind: "echo" } }
}

export function loadJsonState<T>(path: string, fallback: () => T): T {
  if (!existsSync(path)) return fallback()
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return fallback()
  }
}

export function saveJsonState(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

export function writeEditFile(cwd: string, relPath: string, content: string): string {
  const full = resolve(cwd, relPath)
  const root = resolve(cwd)
  if (full !== root && !full.startsWith(`${root}/`)) {
    throw new Error(`Refused out-of-tree fake edit: ${relPath}`)
  }
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  return full
}

export async function invokeCometMcp(
  target: McpTarget | undefined,
  tool: string,
  args: Record<string, unknown>,
  abortMs?: number,
): Promise<{ readonly text: string; readonly isError: boolean }> {
  if (!target?.url) {
    return { text: "No Comet MCP endpoint configured", isError: true }
  }
  const rpc = async (id: number, method: string, params?: unknown, signal?: AbortSignal) => {
    const res = await fetch(target.url, {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        "content-type": "application/json",
        authorization: target.authorization,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }),
    })
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}`)
    }
    return (await res.json()) as {
      result?: {
        tools?: { name: string }[]
        content?: { type?: string; text?: string }[]
        isError?: boolean
      }
      error?: { message: string }
    }
  }

  await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "fake-cli", version: "1.0.0" },
  })
  const listed = await rpc(2, "tools/list")
  const names = new Set((listed.result?.tools ?? []).map((entry) => entry.name))
  if (!names.has(tool)) {
    return { text: `Tool ${tool} missing from MCP list`, isError: true }
  }
  const called = await rpc(3, "tools/call", { name: tool, arguments: args }, abortMs ? AbortSignal.timeout(abortMs) : undefined).catch((error: unknown) => {
    if (abortMs && error instanceof DOMException) return undefined
    throw error
  })
  if (!called) return { text: "gave up", isError: true }
  if (called.error) {
    return { text: called.error.message, isError: true }
  }
  const text = (called.result?.content ?? [])
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n")
  return { text, isError: !!called.result?.isError }
}
