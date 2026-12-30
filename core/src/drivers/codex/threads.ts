import { NULL_PRESENTER, THREAD_LIMIT, type CometToolPresenter, type DriverThreads, type Rewound } from "../../engine/driver"
import { firstLine } from "../../platform/text"
import { historyItems, messageId } from "./history"
import type { CodexThread, CodexTurn } from "./protocol"
import type { AppServer } from "./server"

// A message waits for this read, so a Codex that hangs must not hold it.
const CHANGED_AT_MS = 5_000

async function turnOf(server: AppServer, threadId: string, message: string) {
  let found: { id: string; first: boolean } | undefined
  await server.paginate<CodexTurn>("thread/turns/list", { threadId, itemsView: "full", sortDirection: "desc", limit: 20 }, (page) => {
    const index = page.data.findIndex((t) => t.items.some((i) => i.type === "userMessage" && messageId(i) === message))
    if (index < 0) return false
    found = { id: page.data[index]!.id, first: !page.nextCursor && index === page.data.length - 1 }
    return true
  })
  if (!found) throw new Error("Codex has no such message in the thread.")
  return found
}

export async function revert(server: AppServer, threadId: string, message: string, load: () => Promise<unknown>): Promise<Rewound> {
  const turn = await turnOf(server, threadId, message)
  if (turn.first) return { empty: true }
  await load(); await server.request("thread/revert", { threadId, beforeTurnId: turn.id })
  return { empty: false }
}

export const codexThreads = (server: AppServer, presenter: CometToolPresenter = NULL_PRESENTER): DriverThreads => ({
  // Codex reads the start of its saved sessions for every request, so one request must name all the checkouts.
  async list(checkouts) {
    const found: CodexThread[] = []
    await server.paginate<CodexThread>("thread/list", { cwd: checkouts, limit: THREAD_LIMIT, sortKey: "updated_at" }, (page) => found.push(...page.data) >= THREAD_LIMIT)
    return found.slice(0, THREAD_LIMIT).map((t) => ({ id: t.id, title: t.name ?? firstLine(t.preview), ...(t.gitInfo?.branch ? { branch: t.gitInfo.branch } : {}), dir: t.cwd, updatedAt: t.updatedAt * 1000 }))
  },
  history: async (dir, threadId, withinMs) => historyItems(dir, (await server.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true }, { withinMs })).thread.turns, presenter),
  async changedAt(_dir, threadId) {
    const { updatedAt } = (await server.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: false }, { withinMs: CHANGED_AT_MS })).thread
    // Codex names only the second.
    return { stamp: `${updatedAt}`, at: updatedAt * 1000 + 999 }
  },
  context: async () => undefined,
  rename: async (_dir, threadId, name) => void (await server.request("thread/name/set", { threadId, name })),
  async fork(_dir, threadId, { title, messageId: message }) {
    const lastTurnId = message ? (await turnOf(server, threadId, message)).id : undefined
    const { thread } = await server.reopen<{ thread: { id: string } }>("thread/fork", { threadId, ...(lastTurnId ? { lastTurnId } : {}), excludeTurns: true })
    try { await server.request("thread/name/set", { threadId: thread.id, name: title }) } finally { await server.unsubscribe(thread.id) }
    return thread.id
  },
  delete: async (_dir, threadId) => void (await server.request("thread/delete", { threadId })),
  async rewind(dir, threadId, message) {
    let loaded = false
    try {
      return await revert(server, threadId, message, async () => {
        await server.reopen("thread/resume", { threadId, cwd: dir, excludeTurns: true }, {
          onLate: (r) => { if (r.ok && !server.isOwned(threadId)) void server.unsubscribe(threadId) },
        })
        loaded = true
      })
    } finally {
      if (loaded) await server.unsubscribe(threadId)
    }
  },
})
