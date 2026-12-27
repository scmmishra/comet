export interface PromptWrapper { readonly open: string; readonly closeTag: string; readonly close: string }

const wrapper = (name: string): PromptWrapper => ({ open: `<comet-${name}>\n`, closeTag: `</comet-${name}>`, close: `\n</comet-${name}>\n\n` })

/** Every tag Comet puts around text before a message. An agent's history reader keeps a message that starts with one. */
export const WRAPPERS = {
  handoff: wrapper("handoff"),
  context: wrapper("context"),
  task: wrapper("task"),
  // Comet once put a skill's instructions before a message that named it. Threads from then still hold them.
  skill: wrapper("skill"),
} as const

/** The one tag that goes after a message. */
export const OUTPUT_WRAPPER: PromptWrapper = { open: "\n\n<comet-output>\n", closeTag: "</comet-output>", close: "\n</comet-output>" }

export const startsWithWrapper = (text: string) => Object.values(WRAPPERS).some(({ open }) => text.startsWith(open))
