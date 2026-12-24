import { join, resolve } from "node:path"

const staged = process.env.COMET_TEST_STAGE

/** Runs the core from source, or the compiled one in the folder `scripts/stage-core.sh` wrote. */
export const CORE_COMMAND: readonly string[] = staged
  ? [join(resolve(staged), "bun"), "--aot-program-file", join(resolve(staged), "core", "main.aot")]
  : [process.execPath, resolve(import.meta.dir, "..", "..", "src", "main.ts")]
