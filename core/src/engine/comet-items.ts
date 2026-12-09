import { SERVER_NAME } from "../tools/mcp"
import { cometToolLabel, cometToolSummary } from "../tools/rows"
import { visualItem } from "../visuals/show"
import type { CometToolPresenter } from "./driver"

/** Engine bridge exposing Comet visual rendering and uniform tool row labels to drivers without coupling them to `tools/` or `visuals/`. */
export const cometToolPresenter: CometToolPresenter = {
  serverName: SERVER_NAME,
  visual: visualItem,
  summary: cometToolSummary,
  label: cometToolLabel,
}
