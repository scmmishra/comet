import { open, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk"
import { configDir } from "./runtime"

interface StoredRecord {
  readonly type?: string; readonly subtype?: string; readonly uuid?: string; readonly parentUuid?: string | null
  readonly timestamp?: string; readonly attachment?: { readonly type?: string }
}
export interface LastMessage { readonly uuid: string; readonly at: number; /** Where its line starts in the file, in bytes. */ readonly offset: number }

const FIRST_BLOCK = 64 * 1024
const GROWTH = 8
const NEWLINE = 10

/**
 * The last message of a transcript, read from the end of its file. What Claude Code writes after it, such as its costs as it exits, changes no history. Undefined if the end leaves
 * any doubt about what `getSessionMessages` would return, so the caller must then take every change of the file for a new message.
 */
export async function lastMessage(info: Pick<SDKSessionInfo, "sessionId" | "fileSize" | "lastModified">): Promise<LastMessage | undefined> {
  const { fileSize } = info, path = await transcriptPath(info)
  if (!path || !fileSize) return undefined
  const file = await open(path)
  try {
    for (let size = Math.min(FIRST_BLOCK, fileSize); ; size = Math.min(size * GROWTH, fileSize)) {
      const block = Buffer.allocUnsafe(size), start = fileSize - size
      if ((await file.read(block, 0, size, start)).bytesRead < size) return undefined
      const found = lastIn(block, start)
      if (found !== "earlier") return found
      if (!start) return undefined
    }
  } finally { await file.close() }
}

// The SDK does not name the file, which may be under another worktree of the repo. A session's id is its own, and the size and time tell that it is the file the SDK read.
async function transcriptPath({ sessionId, fileSize, lastModified }: Pick<SDKSessionInfo, "sessionId" | "fileSize" | "lastModified">) {
  const projects = join(configDir(), "projects")
  const paths = await Promise.all((await readdir(projects)).map(async (folder) => {
    const path = join(projects, folder, `${sessionId}.jsonl`), found = await stat(path).catch(() => undefined)
    return found?.size === fileSize && found?.mtime.getTime() === Math.trunc(lastModified) ? [path] : []
  }))
  return paths.flat()[0]
}

function lastIn(block: Buffer, start: number): LastMessage | "earlier" | undefined {
  const after = new Set<string>(), parents: string[] = []
  for (let end = block.length; end > 0; ) {
    const newline = block.lastIndexOf(NEWLINE, end - 1)
    if (newline < 0 && start) return "earlier"
    const line = block.toString("utf8", newline + 1, end).trim(), offset = start + newline + 1
    end = newline
    if (!line) continue
    let record: StoredRecord
    // A line that does not parse may be a message that Claude Code is still writing.
    try { record = JSON.parse(line) } catch { return undefined }
    const { type, uuid, parentUuid, timestamp } = record
    // These say whether a steer above them was taken, and a compaction moves the messages above it.
    if (type === "queue-operation" || record.attachment?.type === "queued_command" || record.subtype === "compact_boundary") return undefined
    const isMessage = type === "user" || type === "assistant"
    if (!isMessage && type !== "system" && type !== "attachment" && type !== "progress") continue
    if (!uuid) return undefined
    if (!isMessage) { after.add(uuid); if (parentUuid) parents.push(parentUuid); continue }
    const at = Date.parse(timestamp ?? "")
    // A record that follows another message can put the thread back on that message's branch.
    return Number.isNaN(at) || parents.some((parent) => parent !== uuid && !after.has(parent)) ? undefined : { uuid, at, offset }
  }
  return "earlier"
}
