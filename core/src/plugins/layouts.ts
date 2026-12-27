import type { ViewRequest } from "@comet/plugin/host"
import { panelInstanceId, splitContributionId, type DrawnView, type PanelParams, type PluginLayout, type TabInfo, type TabLayout } from "@comet/protocol"
import type { Send } from "../platform/handlers"
import type { Plugins } from "./plugins"

export interface LayoutStore {
  projectOf(tabId: string): string; layout(tabId: string): PluginLayout | undefined
  setLayout(tabId: string, layout: PluginLayout): void; threadKeyOf(tabId: string): string | undefined; activeTab(): TabInfo | undefined
}
const EMPTY: PluginLayout = { panels: [], hiddenCards: [] }
const panelId = (open: { readonly panel: string; readonly params: PanelParams }) => panelInstanceId(open.panel, open.params)
const viewIds = (views: readonly (DrawnView | undefined)[]) => views.flatMap((v) => (v ? [v.id] : []))

export class Layouts {
  private sends = new Map<string, number>()
  // Who still waits for a tab's layout. When two sends overlap only the later one draws, so it answers for both.
  private readonly waiting = new Map<string, Set<Send>>()
  private brokenCards = new Map<string, Set<string>>()
  private shown = new Map<string, TabLayout>()
  private readonly clientFocus = new Map<unknown, boolean>()
  // A client in here names the views it shows. One that never did shows the active tab while it has focus.
  private readonly clientVisible = new Map<unknown, { readonly tabId: string; readonly views: readonly string[] } | null>()
  constructor(private readonly plugins: Plugins, private readonly store: LayoutStore, private readonly broadcast: Send) {}

  async send(tabId: string, target: Send = this.broadcast) {
    const project = this.store.projectOf(tabId), send = (this.sends.get(tabId) ?? 0) + 1
    this.sends.set(tabId, send)
    const waiting = this.waiting.get(tabId) ?? new Set<Send>()
    this.waiting.set(tabId, waiting.add(target))
    const saved = this.store.layout(tabId) ?? EMPTY, offered = await this.plugins.offers(project), current = () => this.sends.get(tabId) === send
    if (!current()) return
    const broken = this.brokenCards.get(tabId) ?? new Set<string>()
    const on = (list: readonly { id: string }[], id: string) => list.some((f) => f.id === id)
    const view = (kind: ViewRequest["kind"], id: string, params?: PanelParams): ViewRequest => ({ key: kind === "panel" ? panelInstanceId(id, params) : id, kind, name: splitContributionId(id).name, ...(kind === "panel" ? { params: params ?? {} } : {}) })
    const sidebar = saved.sidebar && on(offered.sidebars, saved.sidebar) ? view("sidebar", saved.sidebar) : undefined
    const panels = saved.panels.filter((o) => on(offered.panels, o.panel)).map((o) => view("panel", o.panel, o.params))
    const cards = offered.cards.filter((c) => !saved.hiddenCards.includes(c.id) && !broken.has(c.id)).map((c) => view("card", c.id))
    const results = await this.plugins.show(tabId, project, [...(sidebar ? [sidebar] : []), ...panels, ...cards], panels.map((p) => p.key), this.store.threadKeyOf(tabId))
    if (!current()) return
    const failed = new Set<string>()
    const draw = (req: ViewRequest): DrawnView | undefined => {
      const res = results.get(req.key)
      if (!res) return undefined
      if ("root" in res) return { id: req.key, title: res.title, plugin: splitContributionId(req.key).plugin, root: res.root }
      failed.add(req.key); this.broadcast({ type: "error", message: `${req.key} could not be drawn, so it was ${req.kind === "card" ? "left out" : "closed"}`, detail: res.error })
      if (req.kind === "card") this.brokenCards.set(tabId, broken.add(req.key))
      return undefined
    }
    const shownSidebar = sidebar && draw(sidebar)
    const layout: TabLayout = { ...(shownSidebar ? { sidebar: shownSidebar } : {}), panels: panels.flatMap((p) => draw(p) ?? []), cards: cards.flatMap((c) => draw(c) ?? []) }
    if ((sidebar && failed.has(sidebar.key)) || panels.some((p) => failed.has(p.key))) {
      this.store.setLayout(tabId, { ...(saved.sidebar && !(sidebar && failed.has(sidebar.key)) ? { sidebar: saved.sidebar } : {}), panels: saved.panels.filter((o) => !failed.has(panelId(o))), hiddenCards: saved.hiddenCards })
    }
    this.shown.set(tabId, layout); this.waiting.delete(tabId)
    for (const reply of waiting.has(this.broadcast) ? [this.broadcast] : waiting) reply({ type: "layout", tabId, layout })
    this.sendVisible()
  }

  windowFocus(focused: boolean) { this.setClientFocus("default", focused) }
  setClientFocus(client: unknown, focused: boolean) { this.clientFocus.set(client, focused); this.sendVisible() }
  forgetClient(client: unknown) { const focus = this.clientFocus.delete(client), visible = this.clientVisible.delete(client); if (focus || visible) this.sendVisible() }
  setClientVisible(client: unknown, tabId?: string, views: readonly string[] = []) { this.clientVisible.set(client, tabId && views.length ? { tabId, views } : null); this.sendVisible() }
  sendVisible() {
    const tabs: Record<string, Set<string>> = {}
    const add = (tabId: string, ids: readonly string[]) => { for (const id of ids) (tabs[tabId] ??= new Set()).add(id) }
    const follows = (this.clientFocus.size === 0 && this.clientVisible.size === 0) || [...this.clientFocus].some(([client, focused]) => focused && !this.clientVisible.has(client))
    const tab = follows ? this.store.activeTab() : undefined, layout = tab && this.shown.get(tab.id)
    if (tab && layout) add(tab.id, viewIds([layout.sidebar, tab.panelOpen === true ? layout.panels.find((p) => p.id === tab.panelActive) : undefined, ...layout.cards]))
    for (const [client, seen] of this.clientVisible) {
      const shown = seen && this.clientFocus.get(client) !== false ? this.shown.get(seen.tabId) : undefined
      if (!seen || !shown) continue
      const ids = new Set(viewIds([shown.sidebar, ...shown.panels, ...shown.cards]))
      add(seen.tabId, seen.views.filter((v) => ids.has(v)))
    }
    this.plugins.visible(Object.fromEntries(Object.entries(tabs).map(([tabId, keys]) => [tabId, [...keys]])))
  }

  async openPanel(tabId: string, panel: string, params: PanelParams = {}) {
    const offered = await this.plugins.find(this.store.projectOf(tabId), "panels", panel), missing = offered.params.filter((n) => params[n] === undefined)
    if (missing.length) throw new Error(`The panel ${panel} needs ${missing.join(", ")}.`)
    const id = panelInstanceId(panel, params), saved = this.store.layout(tabId) ?? EMPTY
    if (!saved.panels.some((o) => panelId(o) === id)) {
      const at = offered.single ? saved.panels.findIndex((o) => o.panel === panel) : -1, panels = [...saved.panels]
      panels.splice(at < 0 ? panels.length : at, at < 0 ? 0 : 1, { panel, params })
      await this.apply(tabId, { ...saved, panels })
    }
    this.broadcast({ type: "panel.show", tabId, id })
  }

  closePanel(tabId: string, id: string) { const s = this.store.layout(tabId) ?? EMPTY; return this.apply(tabId, { ...s, panels: s.panels.filter((o) => panelId(o) !== id) }) }
  async openSetup(tabId: string, setup: string) { const { sidebar, panels, hiddenCards } = await this.plugins.find(this.store.projectOf(tabId), "setups", setup); await this.apply(tabId, { ...(sidebar ? { sidebar } : {}), panels, hiddenCards }) }
  /** Sends a tab's layout again, if a client ever asked for it. */
  async resend(tabId: string) { if (this.sends.has(tabId)) await this.send(tabId) }
  async resendAll() { await Promise.all([...this.sends.keys()].map((id) => this.send(id))) }
  /** Lays out each tab again, now that these plugins start again. Their cards that failed get another try. */
  async redrawAll(restarted: readonly string[]) {
    for (const cards of this.brokenCards.values()) for (const card of cards) if (restarted.includes(splitContributionId(card).plugin)) cards.delete(card)
    await this.resendAll()
  }
  dropTab(tabId: string) { this.sends.delete(tabId); this.waiting.delete(tabId); this.brokenCards.delete(tabId); this.shown.delete(tabId) }
  private apply(tabId: string, layout: PluginLayout) { this.store.setLayout(tabId, layout); return this.send(tabId) }
}
