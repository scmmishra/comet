import { rm } from "node:fs/promises"
import { join } from "node:path"
import { APP_DATA, brainFolder, geminiHome } from "./home"

/** What agy names a session: a UUID, so an id never reaches outside its folders. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The suffixes of a session's log, its SQLite database with its sidecars, and the `.meta` older releases wrote. */
const LOG_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]

/**
 * Removes what agy keeps for one session in Comet's Gemini folder, after T3 Code: its log, its `brain`
 * folder and its annotations. T3 Code first checks that the session ran in its folder, since its folder
 * may be shared. Comet's Gemini folder is its own, so every session in it is Comet's. Call it once the
 * session's process has ended.
 */
export async function removeSessionFiles(sessionId: string) {
  if (!SESSION_ID.test(sessionId)) return
  const app = join(geminiHome(), APP_DATA)
  await Promise.all([
    ...LOG_SUFFIXES.map((suffix) => rm(join(app, "conversations", `${sessionId}${suffix}`), { force: true })),
    rm(brainFolder(sessionId), { recursive: true, force: true }),
    rm(join(app, "annotations", `${sessionId}.pbtxt`), { force: true }),
  ])
}
