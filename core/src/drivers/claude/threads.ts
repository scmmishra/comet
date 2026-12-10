import { NULL_PRESENTER, THREAD_LIMIT, type DriverThreads, type CometToolPresenter, type Rewound } from "../../engine/driver"
import { readContext } from "./context"
import { probe } from "./probe"
import { claudeSdk } from "./sdk"
import { ThreadMapper } from "./thread"
import { Transcript } from "./transcript"

/** The conversations Claude Code saved, which it keeps as one transcript per session under the project. */
export const claudeThreads = (presenter: CometToolPresenter = NULL_PRESENTER): DriverThreads => ({
  /** Claude Code lists the threads of every worktree of the folder's repo, each with the folder it started in. */
  async list(dir) {
    // Listing reads only each transcript's head and tail.
    const { listSessions } = await claudeSdk()
    const sessions = await listSessions({ dir, limit: THREAD_LIMIT }).catch(() => [])
    return sessions.map((session) => ({
      id: session.sessionId,
      title: session.summary,
      ...(session.gitBranch ? { branch: session.gitBranch } : {}),
      ...(session.cwd ? { dir: session.cwd } : {}),
      updatedAt: session.lastModified,
    }))
  },

  // System messages mark where Claude Code compacted the thread.
  async history(dir, threadId) {
    const { getSessionMessages } = await claudeSdk()
    return new ThreadMapper(dir, presenter).history(await getSessionMessages(threadId, { dir, includeSystemMessages: true }))
  },

  /**
   * Read by loading the thread in a probe. The probe starts no MCP servers, so their tool definitions are
   * missing from this reading. The next reply's reading replaces it.
   */
  context: (dir, threadId) => probe(dir, readContext, { thread: threadId }),

  /** Claude Code keeps the name in the transcript, so `claude --resume` shows it too. */
  rename: async (dir, threadId, title) => (await claudeSdk()).renameSession(threadId, title, { dir }),

  async fork(dir, threadId, { title, messageId }) {
    const [{ forkSession }, end] = await Promise.all([
      claudeSdk(),
      messageId ? Transcript.read(dir, threadId).then((t) => t.turnEnd(messageId)) : Promise.resolve(undefined),
    ])
    return (await forkSession(threadId, { dir, title, ...(end ? { upToMessageId: end } : {}) })).sessionId
  },

  delete: async (dir, threadId) => (await claudeSdk()).deleteSession(threadId, { dir }),

  /** The transcript keeps the rewound messages until the next turn runs, so the session resumes at the last message it keeps. */
  async rewind(dir, threadId, messageId): Promise<Rewound> {
    const resumeAt = (await Transcript.read(dir, threadId)).before(messageId)
    return resumeAt ? { empty: false, resumeAt } : { empty: true }
  },
})
