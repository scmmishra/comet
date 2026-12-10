import { NULL_PRESENTER, THREAD_LIMIT, type DriverThreads, type CometToolPresenter, type Rewound } from "../../engine/driver"
import { readContext } from "./context"
import { probe } from "./probe"
import { claudeSdk } from "./sdk"
import { ThreadMapper } from "./thread"
import { Transcript } from "./transcript"

export const claudeThreads = (presenter: CometToolPresenter = NULL_PRESENTER): DriverThreads => ({
  async list(dir) {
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

  async history(dir, threadId) {
    const { getSessionMessages } = await claudeSdk()
    return new ThreadMapper(dir, presenter).history(await getSessionMessages(threadId, { dir, includeSystemMessages: true }))
  },

  context: (dir, threadId) => probe(dir, readContext, { thread: threadId }),

  rename: async (dir, threadId, title) => (await claudeSdk()).renameSession(threadId, title, { dir }),

  async fork(dir, threadId, { title, messageId }) {
    const [{ forkSession }, end] = await Promise.all([
      claudeSdk(),
      messageId ? Transcript.read(dir, threadId).then((t) => t.turnEnd(messageId)) : Promise.resolve(undefined),
    ])
    return (await forkSession(threadId, { dir, title, ...(end ? { upToMessageId: end } : {}) })).sessionId
  },

  delete: async (dir, threadId) => (await claudeSdk()).deleteSession(threadId, { dir }),

  async rewind(dir, threadId, messageId): Promise<Rewound> {
    const resumeAt = (await Transcript.read(dir, threadId)).before(messageId)
    return resumeAt ? { empty: false, resumeAt } : { empty: true }
  },
})
