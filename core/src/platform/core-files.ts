import { dirname, join, resolve } from "node:path"

export const COMPILED = Bun.isStandaloneExecutable
// The modules of a compiled core have no folder on disk. `scripts/stage-core.sh` puts the files it reads in `core`, beside the Bun that runs it.
export const CORE_ROOT = COMPILED ? join(dirname(process.execPath), "core") : resolve(import.meta.dir, "../../..")
export const PLUGIN_PACKAGE = join(CORE_ROOT, "plugin")
/** The file the core runs from: its program when compiled, else its entry module. */
export const CORE_PROGRAM = COMPILED ? join(CORE_ROOT, "main.aot") : join(CORE_ROOT, "core/src/main.ts")
/** What Bun takes to run the core. */
export const CORE_ARGS: readonly string[] = COMPILED ? ["--aot-program-file", CORE_PROGRAM] : [CORE_PROGRAM]
/** The Comet.app that carries this core, if one does. */
export const appFolder = (coreRoot = CORE_ROOT) => coreRoot.match(/^(.*\.app)\/Contents\/Resources\/core$/)?.[1]
