import type { ViewRequest } from "@comet/plugin/host"
import { panelInstanceId, splitContributionId, type CoreMessage, type DrawnView, type PanelParams, type PluginLayout, type TabInfo, type TabLayout } from "@comet/protocol"
import type { Plugins } from "./plugins"

export interface LayoutStore {
  projectOf(tabId: string): string
  layout(tabId: string): PluginLayout | undefined
  setLayout(tabId: string, layout: PluginLayout): void
  threadKeyOf(tabId: string): string | undefined
  activeTab(): TabInfo | undefined
}

const EMPTY: PluginLayout = { panels: [], hiddenCards: [] }

export class Layouts {
  private sends = new Map<string, number>()
  private brokenCards = new Map<string, Set<string>>()
  private shown = new Map<string, TabLayout>()
  private focused = true

  constructor(
    private readonly plugins: Plugins,
    private readonly store: LayoutStore,
    private readonly broadcast: (message: CoreMessage) => void,
  ) {}

  async send(tabId: string, target: (message: CoreMessage) => void = this.broadcast) {
    const project = this.store.projectOf(tabId)
    const send = (this.sends.get(tabId) ?? 0) + 1
    this.sends.set(tabId, send)
    const saved = this.saved(tabId)
    const offered = await this.plugins.offers(project)
    const on = (list: readonly { id: string }[], id: string) => list.some((found) => found.id === id)
    const view = (kind: ViewRequest["kind"], id: string, params?: PanelParams): ViewRequest => ({
      key: kind === "panel" ? panelInstanceId(id, params) : id,
      kind,
      name: splitContributionId(id).name,
      ...(kind === "panel" ? { params: params ?? {} } : {}),
    })
    const broken = this.brokenCards.get(tabId) ?? new Set<string>()
    const sidebar = saved.sidebar && on(offered.sidebars, saved.sidebar) ? view("sidebar", saved.sidebar) : undefined
    const panels = saved.panels.filter((open) => on(offered.panels, open.panel)).map((open) => view("panel", open.panel, open.params))
    const cards = offered.cards.filter((card) => !saved.hiddenCards.includes(card.id) && !broken.has(card.id)).map((card) => view("card", card.id))
    const views = [...(sidebar ? [sidebar] : []), ...panels, ...cards]
    const results = await this.plugins.show(tabId, project, views, panels.map((panel) => panel.key), this.store.threadKeyOf(tabId))
    if (this.sends.get(tabId) !== send) return

    const drawn = (request: ViewRequest): DrawnView | undefined => {
      const result = results.get(request.key)
      if (!result) return undefined
      if ("root" in result) return { id: request.key, title: result.title, plugin: splitContributionId(request.key).plugin, root: result.root }
      this.broadcast({ type: "error", message: `${request.key} could not be drawn, so it was ${request.kind === "card" ? "left out" : "closed"}`, detail: result.error })
      return undefined
    }
    const shownSidebar = sidebar && drawn(sidebar)
    const layout: TabLayout = {
      ...(shownSidebar ? { sidebar: shownSidebar } : {}),
      panels: panels.flatMap((panel) => drawn(panel) ?? []),
      cards: cards.flatMap((card) => {
        const found = drawn(card)
        if (!found && results.has(card.key)) this.brokenCards.set(tabId, broken.add(card.key))
        return found ?? []
      }),
    }
    const failed = (request: ViewRequest) => {
      const result = results.get(request.key)
      return !!result && "error" in result
    }
    if ((sidebar && failed(sidebar)) || panels.some(failed)) {
      this.store.setLayout(tabId, {
        ...(saved.sidebar && !(sidebar && failed(sidebar)) ? { sidebar: saved.sidebar } : {}),
        panels: saved.panels.filter((open) => !panels.some((panel) => failed(panel) && panel.key === panelInstanceId(open.panel, open.params))),
        hiddenCards: saved.hiddenCards,
      })
    }
    this.shown.set(tabId, layout)
    target({ type: "layout", tabId, layout })
    this.sendVisible()
  }

  windowFocus(focused: boolean) {
    this.focused = focused
    this.sendVisible()
  }

  sendVisible() {
    const tab = this.focused ? this.store.activeTab() : undefined
    const layout = tab && this.shown.get(tab.id)
    if (!tab || !layout) return this.plugins.visible(undefined, [])
    const panel = tab.panelOpen === true ? layout.panels.find((found) => found.id === tab.panelActive) : undefined
    const views = [layout.sidebar, panel, ...layout.cards].filter((view) => view !== undefined)
    this.plugins.visible(tab.id, views.map((view) => view.id))
  }

  async openPanel(tabId: string, panel: string, params: PanelParams = {}) {
    const offered = await this.plugins.find(this.store.projectOf(tabId), "panels", panel)
    const missing = offered.params.filter((name) => params[name] === undefined)
    if (missing.length) throw new Error(`The panel ${panel} needs ${missing.join(", ")}.`)
    const id = panelInstanceId(panel, params)
    const saved = this.saved(tabId)
    if (!saved.panels.some((open) => panelInstanceId(open.panel, open.params) === id)) {
      const replaced = offered.single ? saved.panels.findIndex((open) => open.panel === panel) : -1
      const panels = [...saved.panels]
      panels.splice(replaced < 0 ? panels.length : replaced, replaced < 0 ? 0 : 1, { panel, params })
      this.store.setLayout(tabId, { ...saved, panels })
      await this.send(tabId)
    }
    this.broadcast({ type: "panel.show", tabId, id })
  }

  async closePanel(tabId: string, id: string) {
    const saved = this.saved(tabId)
    this.store.setLayout(tabId, { ...saved, panels: saved.panels.filter((open) => panelInstanceId(open.panel, open.params) !== id) })
    await this.send(tabId)
  }

  async openSetup(tabId: string, setup: string) {
    const { sidebar, panels, hiddenCards } = await this.plugins.find(this.store.projectOf(tabId), "setups", setup)
    this.store.setLayout(tabId, { ...(sidebar ? { sidebar } : {}), panels, hiddenCards })
    await this.send(tabId)
  }

  async resendAll() {
    await Promise.all([...this.sends.keys()].map((tabId) => this.send(tabId)))
  }

  async redrawAll() {
    this.brokenCards.clear()
    await this.resendAll()
  }

  dropTab(tabId: string) {
    this.sends.delete(tabId)
    this.brokenCards.delete(tabId)
    this.shown.delete(tabId)
  }

  private saved(tabId: string): PluginLayout {
    return this.store.layout(tabId) ?? EMPTY
  }
}
