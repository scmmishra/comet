import { firstLine } from "../../platform/text"
import { NULL_PRESENTER, THREAD_LIMIT, type DriverThreads, type CometToolPresenter, type Rewound } from "../../engine/driver"
import { historyItems, messageId } from "./history"
import type { CodexThread, CodexTurn } from "./protocol"
import type { AppServer } from "./server"

/** How many turns a page of `thread/turns/list` asks for. A rewind is mostly to a recent message. */
const TURN_PAGE = 20

/** A page of a thread's turns, as `thread/turns/list` gives it. */
interface TurnPage {
  readonly data: readonly CodexTurn[]
  readonly nextCursor?: string | null
}

/**
 * The turn a user message opened, and whether it is the thread's first. Codex keeps the id Comet gave the
 * message, so Comet finds its turn by it. Codex lists the turns page by page, newest first, so a rewind to a
 * recent message reads only the last turns, after T3 Code.
 */
async function turnOf(server: AppServer, threadId: string, message: string) {
  let cursor: string | null | undefined
  do {
    const page: TurnPage = await server.request("thread/turns/list", { threadId, itemsView: "full", sortDirection: "desc", limit: TURN_PAGE, ...(cursor ? { cursor } : {}) })
    const index = page.data.findIndex((turn) => turn.items.some((item) => item.type === "userMessage" && messageId(item) === message))
    if (index >= 0) return { id: page.data[index]!.id, first: !page.nextCursor && index === page.data.length - 1 }
    cursor = page.nextCursor
  } while (cursor)
  throw new Error("Codex has no such message in the thread.")
}

/**
 * Cuts a thread before the turn of `message`, at once. Codex reverts only a thread it has loaded, so `load`
 * loads it first. A rewind to the first message leaves nothing, so the thread is left as it is and not loaded.
 */
export async function revert(server: AppServer, threadId: string, message: string, load: () => Promise<unknown>): Promise<Rewound> {
  const turn = await turnOf(server, threadId, message)
  if (turn.first) return { empty: true }
  await load()
  await server.request("thread/revert", { threadId, beforeTurnId: turn.id })
  return { empty: false }
}

/** The conversations Codex saved, which it keeps in `~/.codex` and lists by project folder. */
export function codexThreads(server: AppServer, presenter: CometToolPresenter = NULL_PRESENTER): DriverThreads {
  /**
   * Lets Codex unload a thread Comet loaded only to change it. A session resumes a thread with Comet's tools
   * in its config, and a resume of a thread that is still loaded keeps the config it loaded with.
   */
  const release = (threadId: string) => server.unsubscribe(threadId)
  const read = async (threadId: string) => (await server.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true })).thread

  return {
    async list(dir) {
      const listed = await server.request<{ data: CodexThread[] }>("thread/list", { cwd: dir, limit: THREAD_LIMIT, sortKey: "updated_at" }).catch(() => ({ data: [] }))
      return listed.data.map((thread) => ({
        id: thread.id,
        title: thread.name ?? firstLine(thread.preview),
        ...(thread.gitInfo?.branch ? { branch: thread.gitInfo.branch } : {}),
        updatedAt: thread.updatedAt * 1000,
      }))
    },

    history: async (dir, threadId) => historyItems(dir, (await read(threadId)).turns, presenter),

    /** Codex reports how full the context is only during a turn, so a thread at rest has no reading until its next reply. */
    context: async () => undefined,

    rename: async (_dir, threadId, title) => void (await server.request("thread/name/set", { threadId, name: title })),

    /** Codex copies the thread through the turn of `messageId`, which it keeps. */
    async fork(_dir, threadId, { title, messageId: message }) {
      const lastTurnId = message ? (await turnOf(server, threadId, message)).id : undefined
      const { thread } = await server.reopen<{ thread: { id: string } }>("thread/fork", { threadId, ...(lastTurnId ? { lastTurnId } : {}), excludeTurns: true })
      await server.request("thread/name/set", { threadId: thread.id, name: title })
      await release(thread.id)
      return thread.id
    },

    delete: async (_dir, threadId) => void (await server.request("thread/delete", { threadId })),

    /** Codex cuts the thread at once, so the session resumes at the end. Comet loads the thread only to cut it, and lets it go after. */
    async rewind(dir, threadId, message): Promise<Rewound> {
      const rewound = await revert(server, threadId, message, () => server.reopen("thread/resume", { threadId, cwd: dir, excludeTurns: true }))
      if (!rewound.empty) await release(threadId)
      return rewound
    },
  }
}
