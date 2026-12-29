import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk"
import { NULL_PRESENTER, THREAD_LIMIT, type CometToolPresenter, type DriverThreads, type Rewound } from "../../engine/driver"
import { lastMessage } from "./last-message"
import { claudeSdk, probe } from "./runtime"
import { ThreadMapper } from "./thread"
import { readContext } from "./usage"

export class Transcript {
  private constructor(private readonly messages: readonly SessionMessage[], private readonly prompts: ReadonlySet<string>) {}
  static async read(dir: string, sessionId: string): Promise<Transcript> {
    const messages = (await (await claudeSdk()).getSessionMessages(sessionId, { dir, includeSystemMessages: true })).filter((m) => !m.parent_tool_use_id)
    return new Transcript(messages, new Set(new ThreadMapper(dir).history(messages).flatMap((i) => (i.type === "user" ? [i.id] : []))))
  }
  before(messageId: string): string | undefined {
    let i = this.indexOf(messageId) - 1
    while (i >= 0 && (this.messages[i] as { isQueuedCommand?: boolean }).isQueuedCommand === true) i--
    return this.messages[i]?.uuid
  }
  turnEnd(messageId: string): string | undefined {
    for (let i = this.indexOf(messageId) + 1; i < this.messages.length; i++) if (this.prompts.has(this.messages[i]!.uuid)) return this.messages[i - 1]!.uuid
    return undefined
  }
  private indexOf(messageId: string) {
    const i = this.messages.findIndex((m) => m.uuid === messageId)
    if (i < 0 || !this.prompts.has(messageId)) throw new Error("Comet could not find that message in the thread's transcript.")
    return i
  }
}

export const claudeThreads = (presenter: CometToolPresenter = NULL_PRESENTER): DriverThreads => ({
  // Claude Code finds the threads of every checkout from any one of them.
  list: async ([dir]) => (await (await claudeSdk()).listSessions({ dir: dir!, limit: THREAD_LIMIT }).catch(() => [])).map((s) => ({
    id: s.sessionId, title: s.summary, ...(s.gitBranch ? { branch: s.gitBranch } : {}), ...(s.cwd ? { dir: s.cwd } : {}), updatedAt: s.lastModified,
  })),
  history: async (dir, id) => new ThreadMapper(dir, presenter).history(await (await claudeSdk()).getSessionMessages(id, { dir, includeSystemMessages: true })),
  async changedAt(dir, id) {
    const info = await (await claudeSdk()).getSessionInfo(id, { dir })
    if (!info) return undefined
    const last = await lastMessage(info).catch(() => undefined)
    return last ? { stamp: `${last.offset}:${last.uuid}`, at: last.at } : { stamp: `${info.lastModified}:${info.fileSize}`, at: info.lastModified }
  },
  context: (dir, id) => probe(dir, readContext, { thread: id }),
  rename: async (dir, id, title) => (await claudeSdk()).renameSession(id, title, { dir }),
  async fork(dir, id, { title, messageId }) {
    const [{ forkSession }, end] = await Promise.all([claudeSdk(), messageId ? Transcript.read(dir, id).then((t) => t.turnEnd(messageId)) : Promise.resolve(undefined)])
    return (await forkSession(id, { dir, title, ...(end ? { upToMessageId: end } : {}) })).sessionId
  },
  delete: async (dir, id) => (await claudeSdk()).deleteSession(id, { dir }),
  async rewind(dir, id, messageId): Promise<Rewound> { const resumeAt = (await Transcript.read(dir, id)).before(messageId); return resumeAt ? { empty: false, resumeAt } : { empty: true } },
})
