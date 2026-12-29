import { join, resolve } from "node:path"

const staged = process.env.COMET_TEST_STAGE

/** Runs the core from source, or the compiled one in the folder `scripts/stage-core.sh` wrote. */
export const CORE_COMMAND: readonly string[] = staged
  ? [join(resolve(staged), "bun"), "--aot-program-file", join(resolve(staged), "core", "main.aot")]
  : [process.execPath, resolve(import.meta.dir, "..", "..", "src", "main.ts")]

/** As COMET_RELEASE_URL, it keeps a compiled core from asking GitHub for the latest release. */
export const NO_RELEASES = ""
/** As COMET_PUSH_URL, it keeps a compiled core from sending notifications. */
export const NO_PUSH = ""
