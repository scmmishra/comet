use crate::agents::{self, mark, state_label};
use crate::icons;
use crate::motion;
use crate::models::{self, effort_label, option_label, permission, permission_for, permission_modes, runs_fast};
use crate::protocol::{AgentInfo, AgentState, ClientMessage, ModelOption, PROJECT_MODELS, TabInfo};
use crate::shell::Comet;
use crate::theme;
use crate::workspace::Place;
use rune::{El, col, el, icon, row, text};
use rune_kit::{ButtonVariant, Keybind, KeybindVariant, Kit, Menu, MenuItem, Placement, SegmentedControl, popover};
use rune_theme_opencode::icons as ic;

const WIDTH: f32 = 580.0;
const RAIL_WIDTH: f32 = 52.0;
const EFFORT_WIDTH: f32 = 168.0;
const HEIGHT: f32 = 340.0;
const ROW_HEIGHT: f32 = 36.0;
const RAIL_BUTTON: f32 = 36.0;
const RAIL_MARK: f32 = 18.0;
const NOT_READY: f32 = 0.45;

#[derive(Default)]
pub struct Picker {
    open: bool,
    viewing: Option<String>,
    show_older: bool,
    modes_open: bool,
}

impl Comet {
    // The models as the project's own config runs them, else the agent's own list.
    fn models_in(&self, project: &str, agent: &str) -> &[ModelOption] {
        let own = self.projects.get(project).and_then(|p| p.models.get(agent)?.as_deref());
        own.or_else(|| Some(&self.account.agent(agent)?.models)).unwrap_or_default()
    }

    pub fn model_in(&self, project: &str, agent: &str, value: &str) -> Option<&ModelOption> {
        self.models_in(project, agent).iter().find(|m| m.value == value)
    }

    pub fn ask_models(&mut self, project: String) {
        if self.core_has(PROJECT_MODELS) {
            self.tell(ClientMessage::ProjectGet { project, part: "models".into() });
        }
    }

    fn model_option(&self, tab: &TabInfo) -> Option<&ModelOption> {
        self.model_in(&tab.project, &tab.agent, &tab.model)
    }

    fn viewed_agent<'a>(&'a self, tab: &'a TabInfo) -> &'a str {
        self.picker.viewing.as_deref().unwrap_or(&tab.agent)
    }

    fn pick_model(&mut self, tab: &str, agent: &str, value: &str) {
        let Some(info) = self.workspace.tab(tab).cloned() else { return };
        let Some(option) = self.model_in(&info.project, agent, value).cloned() else { return };
        let moving = self.tab_agent(tab) != agent;
        if moving && self.can_stop(tab) {
            return;
        }
        let mut info = if moving { self.on_agent(info, agent) } else { info };
        info.effort = models::effort_for(&option, info.effort.as_deref());
        info.fast = info.fast.filter(|_| option.fast);
        info.permission_mode = permission_for(Some(&option), &info.permission_mode);
        info.model = option.value.clone();
        self.edit(|w| w.change_tab(tab, |t| *t = info));
    }

    pub fn digits_pick_models(&self) -> bool {
        self.picker.open
    }

    pub fn pick_model_by_number(&mut self, index: usize) -> bool {
        if !self.digits_pick_models() {
            return false;
        }
        let Some(tab) = self.workspace.active_tab().cloned() else { return false };
        let agent = self.viewed_agent(&tab).to_owned();
        let Some(value) = self.models_in(&tab.project, &agent).iter().filter(|o| !o.older).nth(index).map(|o| o.value.clone()) else { return false };
        self.pick_model(&tab.id, &agent, &value);
        true
    }

    fn new_tab_on(&mut self, agent: &str) {
        if let Some(project) = self.workspace.active_tab().map(|t| t.project.clone()) {
            let tab = self.on_agent(self.new_tab(project), agent);
            self.edit(|w| w.insert(Place::Next, tab));
        }
        self.picker = Picker::default();
    }

    pub fn view_agent(&mut self, agent: &str) {
        self.picker.viewing = Some(agent.to_owned());
        self.picker.show_older = false;
    }

    pub fn toggle_picker(&mut self) {
        let opening = !self.picker.open;
        let tab = self.workspace.active_tab();
        let older = tab.and_then(|t| self.model_option(t)).is_some_and(|o| o.older);
        // The user may have changed the project's config since the last read.
        if let Some(project) = tab.filter(|_| opening).map(|t| t.project.clone()) {
            self.ask_models(project);
        }
        self.picker = Picker { open: opening, viewing: None, show_older: opening && older, modes_open: false };
    }
}

pub fn model_picker(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let selected = s.model_option(tab);
    let ran = s.threads.get(&tab.id).and_then(|t| t.model.clone());
    let name = selected.map(|o| option_label(o).to_owned()).or(ran).unwrap_or_else(|| s.agent_name(&tab.agent).to_owned());
    let effort = tab.effort.clone().or_else(|| selected.and_then(|o| o.default_effort.clone()));
    let faint = |words: String| text(words).font(crate::theme::text(13.0)).color(k.c.text_faint);
    let trigger = row()
        .key("model-picker")
        .min_w(0.0)
        .shrink()
        .h(32.0)
        .gap(8.0)
        .items_center()
        .px(8.0)
        .radius(8.0)
        .hover(k.c.hover)
        .fill(if s.picker.open { k.c.hover } else { rune::Color::TRANSPARENT })
        .role("button")
        .label(format!("{} model", s.agent_name(&tab.agent)))
        .expanded(s.picker.open)
        .on_press(|s: &mut Comet| s.toggle_picker())
        .child(agent_mark(&tab.agent, runs_fast(selected, tab.fast), k))
        .child(text(name).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().min_w(0.0).shrink())
        .children(effort.map(|e| faint(effort_label(&e))))
        .children((tab.permission_mode != "default").then(|| row().gap(8.0).child(faint("·".into())).child(faint(permission(&tab.permission_mode).0.to_owned()))))
        .child(icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_faint));
    if !s.picker.open {
        return trigger;
    }
    let mut menus = Vec::new();
    let body = popover_body(s, tab, selected, k, &mut menus).role("dialog").label("Agent, model and effort");
    let picker = crate::ui::popover(k, body).modal(true, |s: &mut Comet| s.picker = Picker::default());
    layer.push(popover::anchored(k, picker, "model-picker", Placement::TopEnd, 8.0));
    layer.extend(menus);
    trigger
}

fn agent_mark(agent: &str, fast: bool, k: &Kit) -> El {
    let bolt = fast.then(|| icon(&icons::BOLT_FILLED, 13.0).color(theme::fast(k.dark)).absolute(10.0, 5.0));
    el().size(16.0, 16.0).child(el().key(format!("mark-{agent}")).absolute(0.0, 0.0).transition_motion(motion::SWAP, motion::SWAP).child(mark(agent, 16.0, k))).children(bolt)
}

fn popover_body(s: &Comet, tab: &TabInfo, selected: Option<&ModelOption>, k: &Kit, layer: &mut Vec<El>) -> El {
    let viewed = s.viewed_agent(tab);
    let own = viewed == tab.agent;
    let columns = row().w_full().grow(1.0).min_h(0.0).child(rail(s, tab, viewed, k)).child(model_column(s, tab, viewed, k)).child(effort_column(tab, selected.filter(|_| own), own, k));

    let speed = selected.filter(|o| o.fast).map(|_| {
        let id = tab.id.clone();
        SegmentedControl::new(&["Standard", "Fast"], Some(usize::from(runs_fast(selected, tab.fast))))
            .label("Speed")
            .icon(1, &icons::BOLT)
            .fit()
            .on_pick(move |s: &mut Comet, i, _| s.edit(|w| w.change_tab(&id, |t| t.fast = Some(i == 1))))
            .build(k)
    });
    let hands_off = !own && s.threads.shown(&tab.id) && s.account.agent(viewed).is_some_and(lists_models) && !s.can_stop(&tab.id);
    let footer = row()
        .w_full()
        .items_center()
        .padding(6.0)
        .pt(7.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_muted)
        .child(speed.unwrap_or_else(el))
        .child(row().grow(1.0))
        .child(permission_menu(s, tab, selected, k, layer));
    col().w(WIDTH).h(HEIGHT).child(columns).child(handoff_strip(s, tab, viewed, hands_off, k)).child(footer)
}

/// Says before the pick what a pick on another agent does to a started thread.
fn handoff_strip(s: &Comet, tab: &TabInfo, viewed: &str, shown: bool, k: &Kit) -> El {
    let words = format!("{} gets a transcript of this thread.", s.agent_name(viewed));
    let strip = row()
        .key("handoff-strip")
        .w_full()
        .gap(8.0)
        .items_center()
        .px(14.0)
        .py(8.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_muted)
        .child(mark(&tab.agent, icons::SIZE, k))
        .child(icon(&ic::ARROW_RIGHT, icons::SIZE).color(k.c.text_faint))
        .child(mark(viewed, icons::SIZE, k))
        .child(text(words).font(crate::theme::text(12.0)).color(k.c.text_muted).truncate());
    col().key("handoff-strip-place").w_full().animated_height_auto(shown, crate::approvals::TRAVEL).children(shown.then_some(strip))
}

fn rail(s: &Comet, tab: &TabInfo, viewed: &str, k: &Kit) -> El {
    let button = |id: &str, name: &str, state: AgentState| {
        let on = id == viewed;
        let ready = state == AgentState::Ready;
        let pick = id.to_owned();
        let dot = (!ready).then(|| el().absolute(RAIL_BUTTON - 11.0, RAIL_BUTTON - 11.0).size(6.0, 6.0).radius(3.0).fill(if state == AgentState::Checking { k.c.text_faint } else { k.c.warning.fg }));
        row()
            .key(format!("agent-{id}"))
            .size(RAIL_BUTTON, RAIL_BUTTON)
            .center()
            .radius(8.0)
            .fill(if on { k.c.layer_03 } else { rune::Color::TRANSPARENT })
            .hover(k.c.hover)
            .role("tab")
            .checked(on)
            .label(name.to_owned())
            .help(if ready { name.to_owned() } else { format!("{name} · {}", state_label(state)) })
            .help_side(rune::Side::Right)
            .on_press(move |s: &mut Comet| s.view_agent(&pick))
            .child(mark(id, RAIL_MARK, k).opacity(if ready || on { 1.0 } else { NOT_READY }))
            .children(dot)
    };
    let buttons: Vec<El> = if s.account.agents.is_empty() {
        vec![button(&tab.agent, agents::fallback_name(&tab.agent), AgentState::Checking)]
    } else {
        s.account.agents.iter().map(|a| button(&a.id, &a.name, a.state)).collect()
    };
    let settings = row()
        .key("agent-settings")
        .size(RAIL_BUTTON, RAIL_BUTTON)
        .center()
        .radius(8.0)
        .hover(k.c.hover)
        .role("button")
        .label("Agent settings")
        .help("Agent settings")
        .help_side(rune::Side::Right)
        .on_press(|s: &mut Comet| {
            s.picker = Picker::default();
            s.open_settings("providers");
        })
        .child(icon(&ic::SETTINGS_GEAR, icons::SIZE).color(k.c.text_faint));
    col()
        .w(RAIL_WIDTH)
        .h_full()
        .items_center()
        .py(8.0)
        .gap(4.0)
        .border_sides([0.0, 1.0, 0.0, 0.0], k.c.border_muted)
        .role("tablist")
        .label("Agents")
        .children(buttons)
        .child(col().grow(1.0))
        .child(settings)
}

fn heading(k: &Kit, words: String, aside: Option<String>) -> El {
    let faint = |w: String| text(w).font(crate::theme::text(12.0)).color(k.c.text_faint);
    row().w_full().h(36.0).items_center().px(14.0).pt(6.0).gap(8.0).child(faint(words).grow(1.0)).children(aside.map(|a| faint(a).truncate()))
}

/// Whether the picker lists the agent's models to pick from. An agent that updates keeps its models.
fn lists_models(agent: &AgentInfo) -> bool {
    agent.state == AgentState::Ready || !agent.models.is_empty()
}

fn model_column(s: &Comet, tab: &TabInfo, viewed: &str, k: &Kit) -> El {
    let agent = s.account.agent(viewed);
    let name = s.agent_name(viewed).to_owned();
    let plan = agent.and_then(|a| a.account.as_ref()?.plan.as_deref()).map(|p| format!("{} plan", agents::capitalized(p)));
    let content = match agent {
        Some(agent) if lists_models(agent) => model_list(s, tab, agent, k),
        Some(agent) => not_ready(agent, k),
        None => col().w_full().padding(6.0).child(row().px(10.0).py(8.0).child(text("Loading models…").font(crate::theme::text(13.0)).color(k.c.text_faint))),
    };
    col().grow(1.0).min_w(0.0).h_full().child(heading(k, name, plan)).child(content)
}

fn model_list(s: &Comet, tab: &TabInfo, agent: &AgentInfo, k: &Kit) -> El {
    let locked = agent.id != tab.agent && s.can_stop(&tab.id);
    let models = s.models_in(&tab.project, &agent.id);
    let recent: Vec<&ModelOption> = models.iter().filter(|o| !o.older).collect();
    let shown: Vec<&ModelOption> = if s.picker.show_older { models.iter().collect() } else { recent.clone() };
    let check = || icon(&ic::CHECK, 15.0).color(k.c.text_base);
    let rows = shown.iter().map(|option| {
        let picked = agent.id == tab.agent && option.value == tab.model;
        let shortcut = recent.iter().position(|a| a.value == option.value).filter(|_| !locked).and_then(crate::workspace::tab_number).map(|n| n.to_string());
        let (id, on, value) = (tab.id.clone(), agent.id.clone(), option.value.clone());
        let ink = if locked { k.c.text_faint } else { k.c.text_base };
        let line = row()
            .key(format!("model-{}-{}", agent.id, option.value))
            .h(ROW_HEIGHT)
            .w_full()
            .gap(10.0)
            .items_center()
            .px(10.0)
            .radius(7.0)
            .role("button")
            .disabled(locked)
            .child(text(option.label.clone()).font(crate::theme::text(13.0)).color(ink))
            .child(text(subtitle(option)).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate().grow(1.0))
            .children(picked.then(check))
            .children(shortcut.map(|n| Keybind::new(&["⌘", n.as_str()]).variant(KeybindVariant::Ghost).build(k)));
        if locked { line } else { line.hover(k.c.hover).on_press(move |s: &mut Comet| s.pick_model(&id, &on, &value)) }
    });
    let older = (!s.picker.show_older && models.len() > recent.len()).then(|| {
        row().key("show-older").h(ROW_HEIGHT).items_center().px(10.0).radius(7.0).hover(k.c.hover).role("button").on_press(|s: &mut Comet| s.picker.show_older = true).child(text("Show older models").font(crate::theme::text(13.0)).color(k.c.text_faint))
    });
    let loading = models.is_empty().then(|| row().px(10.0).py(8.0).child(text("Loading models…").font(crate::theme::text(13.0)).color(k.c.text_faint)));
    let list = col().w_full().gap(1.0).padding(6.0).children(loading).children(rows).children(older);
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .children(locked.then(|| other_agent_notice(s, tab, agent, k)))
        .child(col().w_full().shrink().min_h(0.0).scroll(rune::ScrollSpec { stick_bottom: false }).child(list))
}

pub fn subtitle(option: &ModelOption) -> String {
    match (&option.runs, option.description.is_empty()) {
        (Some(runs), true) => runs.clone(),
        // Claude Code's own description of its default entry already starts with the model it runs.
        (Some(runs), false) if option.description.starts_with(runs.as_str()) => option.description.clone(),
        (Some(runs), false) => format!("{runs} · {}", option.description),
        (None, _) => option.description.clone(),
    }
}

fn other_agent_notice(s: &Comet, tab: &TabInfo, agent: &AgentInfo, k: &Kit) -> El {
    let on = agent.id.clone();
    let working = if s.busy(&tab.id) { format!("{} is working on this thread. Stop it", s.agent_name(&tab.agent)) } else { "Subagents are working on this thread. Stop them".to_owned() };
    let words = format!("{working} to hand the thread to {}.", agent.name);
    col()
        .w_full()
        .px(6.0)
        .pt(2.0)
        .child(
            col()
                .w_full()
                .gap(10.0)
                .padding(10.0)
                .radius(7.0)
                .fill(k.c.layer_01)
                .child(text(words).font(crate::theme::text(12.0).lh(18.0)).color(k.c.text_muted).wrap())
                .child(row().child(crate::theme::small_button(format!("New tab on {}", agent.name)).variant(ButtonVariant::Outline).on_press(move |s: &mut Comet| s.new_tab_on(&on)).build(k))),
        )
}

fn not_ready(agent: &AgentInfo, k: &Kit) -> El {
    let actions = agents::setup_actions(agent, format!("Install {}", agent.name), k);
    col()
        .w_full()
        .grow(1.0)
        .center()
        .gap(12.0)
        .px(28.0)
        .child(mark(&agent.id, 28.0, k).opacity(NOT_READY))
        .child(text(agents::state_sentence(agent)).font(crate::theme::medium(13.0)).color(k.c.text_base))
        .children(agents::setup_hint(agent).map(|hint| text(hint).font(crate::theme::text(12.0).lh(18.0)).color(k.c.text_muted).wrap().align(rune::Align::Center)))
        .children((!actions.is_empty()).then(|| row().gap(8.0).children(actions)))
}

fn effort_column(tab: &TabInfo, selected: Option<&ModelOption>, own: bool, k: &Kit) -> El {
    let note = |words: &str| col().px(14.0).py(8.0).child(text(words.to_owned()).font(crate::theme::text(12.0).lh(18.0)).color(k.c.text_faint).wrap());
    let check = || icon(&ic::CHECK, 15.0).color(k.c.text_base);
    let efforts = match selected.filter(|o| !o.efforts.is_empty()) {
        None if !own => note("Pick a model to set its effort."),
        None => note("This model has no effort levels."),
        Some(option) => col().w_full().gap(1.0).padding(6.0).children(std::iter::once(None).chain(option.efforts.iter().map(Some)).map(|effort| {
            let picked = effort.cloned() == tab.effort;
            let words = effort.map_or_else(|| "Default".to_owned(), |e| effort_label(e));
            let default = effort.is_none().then(|| option.default_effort.as_deref().map(effort_label)).flatten();
            let (id, value) = (tab.id.clone(), effort.cloned());
            row()
                .key(format!("effort-{}", effort.map_or("default", |e| e.as_str())))
                .h(ROW_HEIGHT)
                .w_full()
                .items_center()
                .px(10.0)
                .radius(7.0)
                .hover(k.c.hover)
                .role("button")
                .on_press(move |s: &mut Comet| {
                    let value = value.clone();
                    s.edit(|w| w.change_tab(&id, |t| t.effort = value));
                })
                .child(row().grow(1.0).gap(6.0).child(text(words).font(crate::theme::text(13.0)).color(if picked { k.c.text_base } else { k.c.text_muted })).children(default.map(|d| text(d).font(crate::theme::text(13.0)).color(k.c.text_faint))))
                .children(picked.then(check))
        })),
    };
    // The borders take a point of room in CSS, which Rune's do not.
    col()
        .w(EFFORT_WIDTH)
        .h_full()
        .pl(1.0)
        .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_muted)
        .child(heading(k, "Effort".into(), selected.map(|o| option_label(o).to_owned())))
        .child(col().w_full().shrink().min_h(0.0).scroll(rune::ScrollSpec { stick_bottom: false }).child(efforts))
}

fn permission_menu(s: &Comet, tab: &TabInfo, selected: Option<&ModelOption>, k: &Kit, layer: &mut Vec<El>) -> El {
    let (label, _, mark) = permission(&tab.permission_mode);
    let trigger = row()
        .key("permission-trigger")
        .h(32.0)
        .gap(8.0)
        .items_center()
        .px(10.0)
        .radius(8.0)
        .hover(k.c.hover)
        .role("button")
        .on_press(|s: &mut Comet| s.picker.modes_open = !s.picker.modes_open)
        .child(icon(mark, 15.0).color(k.c.text_muted))
        .child(text(label).font(crate::theme::text(13.0)).color(k.c.text_muted))
        .child(icon(&ic::CHEVRON_DOWN, crate::icons::SIZE).color(k.c.text_faint));
    let mut menu = Menu::new("permission-menu").trigger(trigger).open(s.picker.modes_open).placement(Placement::TopEnd).min_width(320.0).on_close(|s: &mut Comet| s.picker.modes_open = false);
    for mode in permission_modes(selected) {
        let (label, description, mark) = permission(mode);
        let id = tab.id.clone();
        menu = menu.item(MenuItem::new(label).icon(mark).description(description).checked(mode == tab.permission_mode).on_select(move |s: &mut Comet| {
            s.edit(|w| w.change_tab(&id, |t| t.permission_mode = mode.to_owned()));
            s.picker.modes_open = false;
        }));
    }
    menu.build(k, layer)
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::Comet;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let model = |value: &str, older: bool| serde_json::json!({ "value": value, "label": value, "description": "", "efforts": ["low", "high"], "fast": value == "default", "permissionModes": ["default", "acceptEdits", "bypassPermissions"], "older": older });
        let messages = serde_json::json!([
            { "type": "settings", "settings": {
                "appearance": { "theme": "dark", "fontSize": 14 },
                "threads": { "agent": "claude", "followUp": "steer" },
                "agents": { "claude": { "model": "default", "permissionMode": "auto" }, "codex": { "model": "gpt-6-astra", "effort": "high", "permissionMode": "acceptEdits" } },
            } },
            { "type": "agents", "agents": [
                { "id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [model("default", false), model("claude-opus-4-8", true), model("sonnet", false)] },
                { "id": "codex", "name": "Codex", "state": "ready", "features": [], "models": [model("default", false), model("gpt-6-astra", false)] },
            ] },
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "New thread", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "fast": true, "permissionMode": "auto" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    fn start_thread(s: &mut Comet) {
        let message = serde_json::json!({ "type": "thread.session", "tabId": "t", "sessionId": "s1", "agent": "claude" });
        s.receive(Event::Message(serde_json::from_value(message).unwrap())).unwrap();
    }

    #[test]
    fn a_number_picks_a_model_on_show_only_while_the_picker_is_open() {
        let mut s = comet();
        assert!(!s.pick_model_by_number(1), "a closed picker leaves ⌘2 to the tabs");
        s.toggle_picker();
        assert!(s.pick_model_by_number(1));
        assert_eq!(s.workspace.active_tab().unwrap().model, "sonnet");
        assert!(!s.pick_model_by_number(5), "past the models, the tabs take it");
    }

    #[test]
    fn a_model_of_another_agent_moves_a_tab_that_has_not_started_and_drops_what_the_model_does_not_take() {
        let mut s = comet();
        s.toggle_picker();
        s.view_agent("codex");
        assert!(s.pick_model_by_number(1));
        let tab = s.workspace.active_tab().unwrap();
        assert_eq!((tab.agent.as_str(), tab.model.as_str()), ("codex", "gpt-6-astra"));
        assert_eq!((tab.effort.as_deref(), tab.fast, tab.permission_mode.as_str()), (Some("high"), None, "acceptEdits"));
    }

    #[test]
    fn a_model_of_another_agent_hands_a_started_thread_to_that_agent() {
        let mut s = comet();
        start_thread(&mut s);
        s.toggle_picker();
        s.view_agent("codex");
        assert!(s.pick_model_by_number(1));
        let tab = s.workspace.active_tab().unwrap();
        assert_eq!((tab.id.as_str(), tab.agent.as_str(), tab.model.as_str()), ("t", "codex", "gpt-6-astra"));
        assert!(s.sent().iter().any(|m| m["type"] == "tabs.save" && m["tabs"][0]["agent"] == "codex"), "the core hands the thread over");
    }

    #[test]
    fn a_thread_whose_agent_works_keeps_it_and_another_agent_opens_a_new_tab() {
        let mut s = comet();
        start_thread(&mut s);
        let working = serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } });
        s.receive(Event::Message(serde_json::from_value(working).unwrap())).unwrap();
        s.toggle_picker();
        s.view_agent("codex");
        s.pick_model_by_number(1);
        assert_eq!(s.workspace.active_tab().unwrap().agent, "claude", "the thread stays on Claude while it works");
        s.new_tab_on("codex");
        let tab = s.workspace.active_tab().unwrap();
        assert_eq!((tab.id != "t", tab.agent.as_str(), tab.model.as_str(), tab.project.as_str()), (true, "codex", "gpt-6-astra", "/code/web"));
        assert!(!s.picker.open);
    }

    #[test]
    fn a_running_delegated_subagent_keeps_an_idle_thread_on_its_agent() {
        for (agent, status, locked) in [(Some("codex"), "running", true), (None, "running", false), (Some("codex"), "completed", false)] {
            let mut s = comet();
            start_thread(&mut s);
            let subagent = serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": { "id": "a", "description": "Write tests", "agent": agent, "status": status, "startedAt": 0.0, "items": [] } } });
            s.receive(Event::Message(serde_json::from_value(subagent).unwrap())).unwrap();
            s.toggle_picker();
            s.view_agent("codex");
            let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
            rt.state.status = crate::shell::CoreState::Ready;
            rt.frame(0.0);
            rt.frame(1.0 / 60.0);
            let elements = rt.elements();
            let rows: Vec<bool> = elements.iter().filter(|e| e.key.as_deref().is_some_and(|key| key.starts_with("model-codex-"))).map(|e| e.disabled).collect();
            assert_eq!(rows, [locked, locked], "agent: {agent:?}, {status}");
            let told = elements.iter().any(|e| e.text.as_deref() == Some("Subagents are working on this thread. Stop them to hand the thread to Codex."));
            assert_eq!(told, locked, "agent: {agent:?}, {status}");
            rt.state.pick_model_by_number(1);
            assert_eq!(rt.state.workspace.active_tab().unwrap().agent, if locked { "claude" } else { "codex" }, "agent: {agent:?}, {status}");
        }
    }

    #[test]
    fn a_projects_own_models_show_there_and_the_agents_everywhere_else() {
        use crate::keyboard::tests::{click, get, message, sent, window};
        let model = |fast: bool, effort: &str| serde_json::json!({ "value": "default", "label": "Default", "description": "", "efforts": ["low", "high"], "defaultEffort": effort, "fast": true, "defaultFast": fast, "permissionModes": ["default"] });
        let speed = |rt: &rune::Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "radio" && e.item_selected).and_then(|e| e.label.clone());
        let asked = |rt: &rune::Runtime<Comet>, project: &str| sent(rt, "project.get").iter().filter(|m| m["part"] == "models" && m["project"] == project).count();
        let mut rt = window();
        get(&mut rt, message(serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [model(false, "low")] }] })));
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        assert_eq!(asked(&rt, "/code/y"), 1, "with the start parts");
        get(&mut rt, message(serde_json::json!({ "type": "project", "project": "/code/y", "part": "models", "value": { "claude": [model(true, "high")] } })));
        click(&mut rt, "model-picker");
        assert_eq!(asked(&rt, "/code/y"), 1, "again as the picker opens, since the config may have changed");
        assert_eq!(speed(&rt).as_deref(), Some("Fast"));
        assert!(rt.find("effort-high").is_some());
        assert_eq!(rt.state.model_option(rt.state.workspace.active_tab().unwrap()).unwrap().default_effort.as_deref(), Some("high"));
        get(&mut rt, message(serde_json::json!({ "type": "project", "project": "/code/y", "part": "models", "value": { "claude": null } })));
        assert_eq!(speed(&rt).as_deref(), Some("Standard"), "the agent's own list stands while the project's cannot be read");
        get(&mut rt, message(serde_json::json!({ "type": "project", "project": "/code/y", "part": "models", "value": { "claude": [model(true, "high")] } })));
        click(&mut rt, "model-picker");
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        click(&mut rt, "model-picker");
        assert_eq!(speed(&rt).as_deref(), Some("Standard"), "another project keeps its own");
    }

    #[test]
    fn a_core_that_lists_no_projects_models_is_not_asked_for_them() {
        use crate::keyboard::tests::{click, get, window};
        let mut rt = window();
        get(&mut rt, crate::core::Event::Ready(crate::protocol::CoreInfo { features: vec![], ..crate::shell::local_core() }));
        let _ = rt.state.sent();
        click(&mut rt, "model-picker");
        assert!(rt.state.sent().iter().all(|m| m["part"] != "models"));
    }

    #[test]
    fn the_picker_shows_the_speed_the_agent_runs_at_when_none_is_picked_and_standard_turns_fast_off() {
        use crate::keyboard::tests::{click, get, message, sent, window};
        for (default_fast, picked, shown) in [(true, None, "Fast"), (true, Some(false), "Standard"), (false, None, "Standard"), (false, Some(true), "Fast")] {
            let mut rt = window();
            let model = serde_json::json!({ "value": "default", "label": "Default", "description": "", "efforts": [], "fast": true, "defaultFast": default_fast, "permissionModes": ["default"] });
            get(&mut rt, message(serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [model] }] })));
            rt.update(|s, _| s.edit(|w| w.change_tab("t", |t| t.fast = picked)));
            click(&mut rt, "model-picker");
            let speed = |rt: &rune::Runtime<Comet>| rt.elements().into_iter().find(|e| e.role == "radio" && e.item_selected).and_then(|e| e.label.clone());
            assert_eq!(speed(&rt).as_deref(), Some(shown), "default: {default_fast}, picked: {picked:?}");
            let _ = sent(&rt, "tabs.save");
            if shown == "Fast" {
                click(&mut rt, "segment0");
                assert_eq!(speed(&rt).as_deref(), Some("Standard"));
                assert_eq!(sent(&rt, "tabs.save").last().unwrap()["tabs"][0]["fast"], false, "the core hears Standard, not that nothing is picked");
            }
        }
    }

    #[test]
    fn subtitle_omits_separator_when_description_is_empty() {
        let make = |runs: Option<&str>, desc: &str| {
            serde_json::from_value::<crate::protocol::ModelOption>(serde_json::json!({
                "value": "default", "label": "Default", "description": desc, "runs": runs, "efforts": [], "fast": false, "permissionModes": []
            })).unwrap()
        };
        assert_eq!(super::subtitle(&make(Some("Gemini 4"), "")), "Gemini 4");
        assert_eq!(super::subtitle(&make(Some("GPT-6"), "General coding")), "GPT-6 · General coding");
        assert_eq!(super::subtitle(&make(None, "Fast model")), "Fast model");
        assert_eq!(super::subtitle(&make(Some("Opus 5.5"), "Opus 5.5 · For complex work")), "Opus 5.5 · For complex work");
    }

    #[test]
    fn the_picker_says_a_pick_hands_the_thread_over_whenever_it_offers_the_pick() {
        use crate::keyboard::tests::{click, get, message, window};
        let strip = |rt: &rune::Runtime<Comet>| rt.elements().iter().any(|e| e.text.as_deref() == Some("Codex gets a transcript of this thread."));
        for (state, models, says) in [("ready", 1, true), ("updating", 1, true), ("signed-out", 0, false)] {
            let mut rt = window();
            let model = serde_json::json!({ "value": "gpt", "label": "GPT", "description": "", "efforts": [], "fast": false, "permissionModes": ["default"] });
            get(&mut rt, message(serde_json::json!({ "type": "agents", "agents": [
                { "id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [] },
                { "id": "codex", "name": "Codex", "state": state, "features": [], "models": vec![model; models] },
            ] })));
            click(&mut rt, "model-picker");
            assert!(!strip(&rt), "not on the thread's own agent");
            click(&mut rt, "agent-codex");
            assert_eq!((strip(&rt), rt.find("model-codex-gpt").is_some()), (says, says), "{state}");
        }
    }
}
