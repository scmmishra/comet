// Goes in Comet.app as core/core/src/main.ts, where the core started before it was compiled. launchd reads a
// job only when it loads it, so a job loaded by an older Comet still starts that file once after the update.
import { join } from "node:path"

const program = join(import.meta.dir, "../../main.aot")
process.execve!(process.execPath, [process.execPath, "--aot-program-file", program, ...process.argv.slice(2)], process.env as Record<string, string>)
