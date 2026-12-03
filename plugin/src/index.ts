import type { AgentId, DiffSection, IconName, MessageData, PanelParams, PluginSettingValue, Tint, UiPrimitive, UiPrimitives } from "@comet/protocol"
import type { JSX } from "solid-js"
import { createElement, spread } from "./renderer"

export type { AgentId, DiffSection, IconName, MessageData, PanelParams, PluginSettingValue, Tint }

/**
 * Comet's plugin API. A plugin is a TSX module in `~/.comet/plugins/<name>/index.tsx` whose default
 * export is `definePlugin(setup)`. Comet runs it in the core, in a worker of its own, and draws its views
 * with Comet's own components. A plugin returns data and handlers, never markup.
 *
 * `setup` runs once, for every tab. It registers what the plugin offers. Each view Comet draws gets a
 * context for its own tab, so state made in `setup` is shared by every tab and state made in a view is not.
 */

/** What a run of `ctx.run` runs on, and how it stops. */
export interface RunOptions {
  /** The agent to run on, such as `"claude"`. Absent means the tab's agent. */
  readonly agent?: AgentId
  /** The agent's model, by its value or its name, such as `"sonnet"`. It needs `agent`. Absent means the agent's default. */
  readonly model?: string
  /** The model's effort level, such as `"low"`. Absent means the tab's, on the tab's agent, else the model's default. */
  readonly effort?: string
  /** Stops the run when it aborts. */
  readonly signal?: AbortSignal
}

/** What a view or a command can ask of Comet, for the tab it runs in. */
export interface TabContext {
  /** The folder the tab works in, and its name. */
  readonly project: { readonly path: string; readonly name: string }
  /** Bun's shell, run in the tab's folder. */
  readonly $: typeof Bun.$
  /** Opens a panel instance, named `<plugin>.<panel>`, in the tab, or brings the open one to the front. */
  open(panel: string, params?: PanelParams): void
  /** Whether that panel instance is open in the tab. It updates as panels open and close. */
  isOpen(panel: string, params?: PanelParams): boolean
  /** Opens or resumes the tab's thread for `key`, on the tab's agent. A new thread starts with `prompt`, when given. */
  openThread(thread: { readonly key: string; readonly title?: string; readonly prompt?: string }): void
  /**
   * Runs `prompt` in the tab's folder, on the agent and model `options` name, else the tab's, and resolves
   * with the agent's final reply. With `schema`, a JSON schema, the reply follows it and resolves as its
   * parsed JSON. Only Claude Code and Codex take a schema. No thread shows the run, so it adds nothing to
   * the tab's thread. The agent asks before it edits a file or runs a command that may change something,
   * and Comet declines every request. It may still read files and run commands it treats as read-only,
   * such as `git diff`. It rejects when the run fails, or when `signal` aborts or the tab closes.
   */
  run<T = unknown>(prompt: string, options: RunOptions & { readonly schema: Readonly<Record<string, unknown>> }): Promise<T>
  run(prompt: string, options?: RunOptions): Promise<string>
  /** Shows a short message. */
  toast(message: string): void
}

/** What a view gets: its tab's context, and whether the view is on screen. */
export interface ViewContext extends TabContext {
  /**
   * Whether the view is on screen: its tab is the active tab and Comet has focus. A panel must also be the
   * panel in front, with the view pane open. It updates as that changes, so an effect can start and stop work.
   */
  visible(): boolean
  /**
   * The key of this plugin's thread the tab shows, as the plugin passed it to `openThread`. Undefined
   * while the tab shows another thread. It updates as the tab moves between threads.
   */
  thread(): string | undefined
}

/** What a panel's view gets: its view context, its parameters, and a way to close itself. */
export interface PanelContext<P extends PanelParams = PanelParams> extends ViewContext {
  readonly params: P
  close(): void
}

/** A panel, opened once per set of parameters. `params` names what it needs, such as a conversation's id. */
export interface PanelOptions<P extends PanelParams> {
  readonly title: string | ((params: P) => string)
  readonly params?: readonly (keyof P & string)[]
  /** A tab shows one instance of this panel. Opening another replaces it in place, such as the next conversation. */
  readonly single?: boolean
  readonly view: (ctx: PanelContext<P>) => JSX.Element
}

/** How a turn ended: it finished, it failed, or the user stopped it. */
export type TurnOutcome = "done" | "error" | "interrupted"

/** A turn that ended in a thread the plugin opened. `key` is the key the plugin passed to `openThread`. */
export interface TurnEnd {
  readonly key: string
  readonly tabId: string
  readonly outcome: TurnOutcome
}

/** A layout for a new tab: a sidebar and panels, each named `<plugin>.<name>`. A name that is not on is skipped. */
/** A setup names each view by its full id, such as `support.inbox`, so it can name another plugin's views too. */
export interface SetupOptions {
  readonly title: string
  readonly sidebar?: string
  readonly panels?: readonly (string | { readonly panel: string; readonly params?: PanelParams })[]
  /** Plugin cards the setup leaves out of the card stack. The Space card always shows. */
  readonly hideCards?: readonly string[]
}

/** What `setup` gets: the calls that register what the plugin offers, each under a name unique in the plugin. */
export interface Comet {
  /** The core's environment, such as an API key. */
  readonly env: Readonly<Record<string, string | undefined>>
  /**
   * The settings the plugin's manifest lists, as the user set them in Settings or with `comet plugin set`,
   * else their defaults. `get` is reactive: a view or an effect that reads it runs again when it changes.
   */
  readonly settings: { get(key: string): PluginSettingValue | undefined }
  /** A view for the column beside the thread, such as an inbox. */
  sidebar(name: string, options: { readonly title: string; readonly view: (ctx: ViewContext) => JSX.Element }): void
  panel<P extends PanelParams = PanelParams>(name: string, options: PanelOptions<P>): void
  /** A view for the card stack. A card that draws nothing is left out. */
  card(name: string, options: { readonly title: string; readonly view: (ctx: ViewContext) => JSX.Element }): void
  setup(name: string, options: SetupOptions): void
  /** A palette command. With `input`, the palette asks for text, using it as the placeholder. */
  command(name: string, options: { readonly title: string; readonly input?: string; readonly run: (ctx: TabContext, input?: string) => void }): void
  /**
   * Runs `handler` each time a turn ends in a thread the plugin opened, in any tab. A turn the user
   * stopped and a turn that failed count too. Turns in other threads never reach the plugin.
   */
  onTurnEnd(handler: (turn: TurnEnd) => void | Promise<void>): void
  /** Shows a short message. */
  toast(message: string): void
}

export interface PluginDefinition {
  readonly setup: (comet: Comet) => void
}

export function definePlugin(setup: PluginDefinition["setup"]): PluginDefinition {
  return { setup }
}

/** A primitive: a node of `type` with these props. Comet draws it with its component of that name. */
function primitive<T extends UiPrimitive, C = {}>(type: T) {
  return (props: UiPrimitives[T] & C): JSX.Element => {
    const node = createElement(type)
    spread(node, copiedProps(props as Record<string, unknown>))
    return node as unknown as JSX.Element
  }
}

/**
 * Gives `spread` a copy of each array and object prop. Solid sets a prop again only when its value is a
 * new object. A store changed in place, such as with `reconcile`, keeps its object, so the app would never
 * hear of the change. Copying reads the whole value inside Solid's effect, so the effect follows every
 * part of it. A copy equal to the last one is not sent again.
 */
function copiedProps(props: Record<string, unknown>): Record<string, unknown> {
  const sent = new Map<string, unknown>()
  return new Proxy(props, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      // Children are JSX, which Solid inserts itself.
      if (typeof key !== "string" || key === "children" || key === "ref" || !value || typeof value !== "object") return value
      const copy = copyOf(value)
      if (!sameData(copy, sent.get(key))) sent.set(key, copy)
      return sent.get(key)
    },
  })
}

/** A plain copy of an array or object, made of new arrays and objects all the way down. */
function copyOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyOf)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyOf(entry)]))
  return value
}

/** Whether two copies made by `copyOf` hold the same values. Functions match only themselves. */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((entry, at) => sameData(entry, b[at]))
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
}

type Children = { children?: JSX.Element }

/** One component per primitive in UiPrimitives, so a new primitive must be added here. */
const PRIMITIVES = {
  stack: primitive<"stack", Children>("stack"),
  text: primitive<"text", Children>("text"),
  list: primitive<"list", Children>("list"),
  item: primitive("item"),
  button: primitive("button"),
  textinput: primitive("textinput"),
  messages: primitive("messages"),
  markdown: primitive("markdown"),
  diff: primitive("diff"),
} satisfies { [T in UiPrimitive]: (props: UiPrimitives[T]) => JSX.Element }

export const { stack: Stack, text: Text, list: List, item: Item, button: Button, textinput: TextInput, messages: Messages, markdown: Markdown, diff: Diff } = PRIMITIVES
