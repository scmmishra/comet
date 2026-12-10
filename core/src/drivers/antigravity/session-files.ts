import { rm } from "node:fs/promises"
import { join } from "node:path"
import { APP_DATA, brainFolder, geminiHome } from "./home"

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const LOG_SUFFIXES = [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]

export async function removeSessionFiles(sessionId: string) {
  if (!SESSION_ID.test(sessionId)) return
  const app = join(geminiHome(), APP_DATA)
  await Promise.all([
    ...LOG_SUFFIXES.map((suffix) => rm(join(app, "conversations", `${sessionId}${suffix}`), { force: true })),
    rm(brainFolder(sessionId), { recursive: true, force: true }),
    rm(join(app, "annotations", `${sessionId}.pbtxt`), { force: true }),
  ])
}
