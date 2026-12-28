import type { ViewRequest } from "@comet/plugin/host"
import { panelInstanceId, splitContributionId, type DrawnView, type PanelParams, type PluginLayout, type TabInfo, type TabLayout } from "@comet/protocol"
import type { Send } from "../platform/handlers"
import { SOON_MS, type Plugins } from "./plugins"

export interface LayoutStore {
  projectOf(tabId: string): string; layout(tabId: string): PluginLayout | undefined
  setLayout(tabId: string, layout: PluginLayout): void; threadKeyOf(tabId: string): string | undefined; activeTab(): TabInfo | undefined
}
/** The same target, less the clients that take only whole layouts. */
export type PartialSend = (target: Send) => Send
const EMPTY: PluginLayout = { panels: [], hiddenCards: [] }
const panelId = (open: { readonly panel: string; readonly params: PanelParams }) => panelInstanceId(open.panel, open.params)
const pluginOf = (id: string) => splitContributionId(id).plugin
const viewIds = (views: readonly (DrawnView | undefined)[]) => views.flatMap((v) => (v ? [v.id] : []))
const viewsOf = ({ sidebar, panels, cards }: TabLayout) => [...(sidebar ? [sidebar] : []), ...panels, ...cards]

export class Layouts {
  private sends = new Map<string, number>()
  // Who still waits for a tab's layout. When two sends overlap only the later one draws, so it answers for both.
  private readonly waiting = new Map<string, Set<Send>>()
  private brokenCards = new Map<string, Set<string>>()
  private shown = new Map<string, { readonly project: string; readonly layout: TabLayout }>()
  /** Panels to bring to the front in a tab, once a layout has them. */
  private readonly opening = new Map<string, Set<string>>()
  private readonly clientFocus = new Map<unknown, boolean>()
  // A client in here names the views it shows. One that never did shows the active tab while it has focus.
  private readonly clientVisible = new Map<unknown, { readonly tabId: string; readonly views: readonly string[] } | null>()
  constructor(private readonly plugins: Plugins, private readonly store: LayoutStore, private readonly broadcast: Send, private readonly partial: PartialSend) {}

  /**
   * Sends what is ready soon, then the whole layout again as each late plugin is done, and resolves once none is.
   * The first layout answers those who asked. After one that lacks something, all clients get the next.
   * A client that takes only whole layouts gets the last alone.
   */
  async send(tabId: string, target: Send = this.broadcast): Promise<void> {
    const send = (this.sends.get(tabId) ?? 0) + 1, latest = () => this.sends.get(tabId) === send
    this.sends.set(tabId, send)
    this.waiting.set(tabId, (this.waiting.get(tabId) ?? new Set<Send>()).add(target))
    const project = this.store.projectOf(tabId)
    await Promise.race([Promise.all(this.plugins.offers(project).late.values()), Bun.sleep(SOON_MS)])
    // A plugin undraws all views of a tab when a `show` names another folder. So one for the folder a tab left must never go out, and nothing may wait between here and `show`.
    if (!latest()) return
    const { offered, late } = this.plugins.offers(project), saved = this.store.layout(tabId) ?? EMPTY, broken = this.brokenCards.get(tabId) ?? new Set<string>()
    const on = (list: readonly { id: string }[], id: string) => list.some((f) => f.id === id)
    const view = (kind: ViewRequest["kind"], id: string, params?: PanelParams): ViewRequest => ({ key: kind === "panel" ? panelInstanceId(id, params) : id, kind, name: splitContributionId(id).name, ...(kind === "panel" ? { params: params ?? {} } : {}) })
    const sidebar = saved.sidebar && on(offered.sidebars, saved.sidebar) ? [view("sidebar", saved.sidebar)] : []
    const panels = saved.panels.filter((o) => on(offered.panels, o.panel)).map((o) => view("panel", o.panel, o.params))
    const cards = offered.cards.filter((c) => !saved.hiddenCards.includes(c.id) && !broken.has(c.id)).map((c) => view("card", c.id))
    const asked = this.plugins.show(tabId, project, [...sidebar, ...panels, ...cards], panels.map((p) => p.key), this.store.threadKeyOf(tabId))
    // A view drawn before stays while its plugin is busy. One in another folder is drawn anew.
    const before = this.shown.get(tabId), drawn = new Map(before?.project === project ? viewsOf(before.layout).map((v) => [v.id, v]) : [])
    const unready = new Set([...late.keys(), ...asked.keys()]), draw = (views: readonly ViewRequest[]) => views.flatMap((v) => drawn.get(v.key) ?? [])
    const tell = () => {
      const [side] = draw(sidebar), waits = (id: string) => unready.has(pluginOf(id)) && !drawn.has(id), latePanels = saved.panels.map(panelId).filter(waits)
      this.tell(tabId, project, { ...(side ? { sidebar: side } : {}), panels: draw(panels), cards: draw(cards), ...(saved.sidebar && waits(saved.sidebar) ? { lateSidebar: saved.sidebar } : {}), ...(latePanels.length ? { latePanels } : {}) }, unready.size > 0)
    }
    let told = false
    const answers = [...asked].map(async ([plugin, answer]) => {
      const views = await answer
      if (!latest()) return
      unready.delete(plugin)
      for (const id of drawn.keys()) if (pluginOf(id) === plugin) drawn.delete(id)
      for (const v of views) if ("root" in v) drawn.set(v.key, { id: v.key, title: v.title, plugin, root: v.root }); else this.leaveOut(tabId, v.key, cards.some((c) => c.key === v.key), v.error)
      if (told) tell()
    })
    await Promise.race([Promise.all(answers), Bun.sleep(SOON_MS)])
    if (!latest()) return
    told = true; tell()
    await Promise.all([...answers, ...[...late.values()].map(async (done) => { await done; if (latest()) await this.send(tabId) })])
  }
  private tell(tabId: string, project: string, layout: TabLayout, more: boolean) {
    const waiting = this.waiting.get(tabId) ?? new Set([this.broadcast]), opening = this.opening.get(tabId)
    this.shown.set(tabId, { project, layout })
    if (more) this.waiting.set(tabId, new Set([this.broadcast])); else this.waiting.delete(tabId)
    for (const reply of waiting.has(this.broadcast) ? [this.broadcast] : waiting) (more ? this.partial(reply) : reply)({ type: "layout", tabId, layout })
    for (const id of opening ?? []) if (!layout.latePanels?.includes(id)) { opening!.delete(id); this.broadcast({ type: "panel.show", tabId, id }) }
    this.sendVisible()
  }
  private leaveOut(tabId: string, id: string, card: boolean, why: string) {
    this.broadcast({ type: "error", message: `${id} could not be drawn, so it was ${card ? "left out" : "closed"}`, detail: why })
    if (card) return void this.brokenCards.set(tabId, (this.brokenCards.get(tabId) ?? new Set<string>()).add(id))
    const { sidebar, panels, hiddenCards } = this.store.layout(tabId) ?? EMPTY
    this.store.setLayout(tabId, { ...(sidebar && sidebar !== id ? { sidebar } : {}), panels: panels.filter((o) => panelId(o) !== id), hiddenCards })
  }

  windowFocus(focused: boolean) { this.setClientFocus("default", focused) }
  setClientFocus(client: unknown, focused: boolean) { this.clientFocus.set(client, focused); this.sendVisible() }
  forgetClient(client: unknown) { const focus = this.clientFocus.delete(client), visible = this.clientVisible.delete(client); if (focus || visible) this.sendVisible() }
  setClientVisible(client: unknown, tabId?: string, views: readonly string[] = []) { this.clientVisible.set(client, tabId && views.length ? { tabId, views } : null); this.sendVisible() }
  sendVisible() {
    const tabs: Record<string, Set<string>> = {}
    const add = (tabId: string, ids: readonly string[]) => { for (const id of ids) (tabs[tabId] ??= new Set()).add(id) }
    const follows = (this.clientFocus.size === 0 && this.clientVisible.size === 0) || [...this.clientFocus].some(([client, focused]) => focused && !this.clientVisible.has(client))
    const tab = follows ? this.store.activeTab() : undefined, layout = tab && this.shown.get(tab.id)?.layout
    if (tab && layout) add(tab.id, viewIds([layout.sidebar, tab.panelOpen === true ? layout.panels.find((p) => p.id === tab.panelActive) : undefined, ...layout.cards]))
    for (const [client, seen] of this.clientVisible) {
      const shown = seen && this.clientFocus.get(client) !== false ? this.shown.get(seen.tabId)?.layout : undefined
      if (!seen || !shown) continue
      const ids = new Set(viewIds(viewsOf(shown)))
      add(seen.tabId, seen.views.filter((v) => ids.has(v)))
    }
    this.plugins.visible(Object.fromEntries(Object.entries(tabs).map(([tabId, keys]) => [tabId, [...keys]])))
  }

  async openPanel(tabId: string, panel: string, params: PanelParams = {}) {
    const offered = await this.plugins.find(this.store.projectOf(tabId), "panels", panel), missing = offered.params.filter((n) => params[n] === undefined)
    if (missing.length) throw new Error(`The panel ${panel} needs ${missing.join(", ")}.`)
    const id = panelInstanceId(panel, params), saved = this.store.layout(tabId) ?? EMPTY, open = saved.panels.some((o) => panelId(o) === id)
    if (open && this.shown.get(tabId)?.layout.panels.some((p) => p.id === id)) return this.broadcast({ type: "panel.show", tabId, id })
    this.opening.set(tabId, (this.opening.get(tabId) ?? new Set<string>()).add(id))
    if (open) return this.send(tabId)
    const at = offered.single ? saved.panels.findIndex((o) => o.panel === panel) : -1, panels = [...saved.panels]
    panels.splice(at < 0 ? panels.length : at, at < 0 ? 0 : 1, { panel, params })
    await this.apply(tabId, { ...saved, panels })
  }

  closePanel(tabId: string, id: string) { this.opening.get(tabId)?.delete(id); const s = this.store.layout(tabId) ?? EMPTY; return this.apply(tabId, { ...s, panels: s.panels.filter((o) => panelId(o) !== id) }) }
  async openSetup(tabId: string, setup: string) { const { sidebar, panels, hiddenCards } = await this.plugins.find(this.store.projectOf(tabId), "setups", setup); await this.apply(tabId, { ...(sidebar ? { sidebar } : {}), panels, hiddenCards }) }
  /** Sends a tab's layout again, if a client ever asked for it. */
  async resend(tabId: string) { if (this.sends.has(tabId)) await this.send(tabId) }
  async resendAll() { await Promise.all([...this.sends.keys()].map((id) => this.send(id))) }
  /** Lays out each tab again, now that these plugins start again. What they drew is gone, and their cards that failed get another try. */
  async redrawAll(restarted: readonly string[]) {
    const stays = (id: string) => !restarted.includes(pluginOf(id)), keep = (views: readonly DrawnView[]) => views.filter((v) => stays(v.id))
    for (const cards of this.brokenCards.values()) for (const card of cards) if (!stays(card)) cards.delete(card)
    for (const [tabId, { project, layout: { sidebar, panels, cards } }] of this.shown) this.shown.set(tabId, { project, layout: { ...(sidebar && stays(sidebar.id) ? { sidebar } : {}), panels: keep(panels), cards: keep(cards) } })
    await this.resendAll()
  }
  dropTab(tabId: string) { this.sends.delete(tabId); this.waiting.delete(tabId); this.brokenCards.delete(tabId); this.shown.delete(tabId); this.opening.delete(tabId) }
  private apply(tabId: string, layout: PluginLayout) { this.store.setLayout(tabId, layout); return this.send(tabId) }
}
