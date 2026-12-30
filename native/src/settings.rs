
use crate::agents::{mark, state_label, status_line};
use crate::confirm::question;
use crate::format;
use crate::models::{effort_label, permission, permission_for, permission_modes};
use crate::protocol::{AgentDefaults, AgentInfo, AgentState, AgentVersion, ClientMessage, ColorTheme, PluginKind, PluginListing, PROJECT_MERGE, ProjectSettings, REQUEST_DONE, SkillListing, ThemeChoice};
use crate::shell::Comet;
use rune::{El, ScrollSpec, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{Badge, BadgeVariant, ButtonVariant, IconButton, IconButtonVariant, Kit, SegmentedControl, Select, Spinner, Switch, TextInput};
use rune_theme_opencode::icons as ic;
use serde_json::json;
use std::collections::HashMap;
use std::rc::Rc;

pub const PAGES: [(&str, &str, &rune::Icon); 8] = [
    ("providers", "Agents", &ic::PROVIDERS),
    ("appearance", "Appearance", &ic::APPEARANCE),
    ("projects", "Projects", &ic::FOLDER),
    ("devices", "Devices", &ic::MONITOR),
    ("core", "Core", &ic::SERVER),
    ("skills", "Skills", &ic::GRADUATION_CAP),
    ("mcp", "MCP servers", &ic::MCP),
    ("plugins", "Plugins", &ic::EXTENSIONS),
];
const PLUGIN_SOURCE: &str = "plugin-source";
const SKILL_SOURCE: &str = "skill-source";
const SKILL_ROW: f32 = 34.0;
const SKILL_NAME: f32 = 180.0;
const REPO_MARK: f32 = 18.0;
const AGENT_MARK: f32 = 14.0;
const AGENT_SLOT: f32 = 22.0;
const TRASH_SLOT: f32 = 24.0;
pub(crate) const SPINNER: f32 = 14.0;
const UNLOADED: f32 = 0.2;
const LEAVING: f32 = 0.4;
const FADE: rune::Anim = rune::Anim::new(rune::Curve::tween(0.18, rune::Easing::EASE_OUT));
const NAV_HOVER: rune::Anim = rune::Anim::new(rune::Curve::tween(0.12, rune::Easing::EASE_IN_OUT));
const FONT_SIZES: std::ops::RangeInclusive<u32> = 11..=20;
const PROJECT_COLORS: [&str; 9] = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple", "gray"];

/// Sends the typed text to the core, with the id its refusal names.
type Save = Rc<dyn Fn(&mut Comet, String, String)>;

/// The text of a setting, from the first key in its field until the core has it and the user has left.
struct Draft {
    edit: TextEdit,
    /// The text the core has or was sent. None once it refused or never answered that text.
    saved: Option<String>,
    unanswered: Option<String>,
    /// The user has not come back to the field since. Saving the text now would only fail again.
    refused: bool,
    save: Save,
}

impl Draft {
    fn unsaved(&self) -> bool {
        self.saved.as_ref() != Some(&self.edit.text)
    }
}

#[derive(Default)]
pub struct SettingsUi {
    open_select: Option<String>,
    agent: Option<String>,
    icon_picker: Option<String>,
    drafts: HashMap<String, Draft>,
    pub(crate) fields: HashMap<String, TextEdit>,
    plugins: Option<Vec<PluginListing>>,
    plugin_problem: Option<String>,
    /// With the id of its request.
    plugin_job: Option<(String, ClientMessage)>,
    install_link: Option<String>,
    skills: Option<Vec<SkillListing>>,
    skill_problem: Option<String>,
    skill_job: Option<ClientMessage>,
    pub(crate) devices: crate::devices_settings::DevicesPage,
    pub(crate) mcp: crate::mcp_settings::McpPage,
}

impl Comet {
    pub fn open_settings(&mut self, page: &str) {
        if self.workspace.settings_page.is_none() {
            self.reset_settings();
        }
        self.edit(|w| w.settings_page = Some(page.to_owned()));
        self.settings.open_select = None;
        self.read_settings_page();
    }

    fn read_settings_page(&self) {
        let read = match self.workspace.settings_page.as_deref() {
            Some("providers") => ClientMessage::AgentsGet,
            Some("plugins") => ClientMessage::PluginsGet,
            Some("skills") => ClientMessage::SkillsGet,
            Some("mcp") => ClientMessage::McpServersGet,
            Some("devices") => ClientMessage::DevicesGet,
            _ => return,
        };
        self.tell(read);
    }

    /// The core may never have had what the lost connection still waited for. Each text is saved again, and the user can send the rest again.
    pub fn resync_settings(&mut self) {
        self.settings.drafts.values_mut().filter(|draft| draft.unanswered.is_some()).for_each(|draft| (draft.saved, draft.unanswered) = (None, None));
        self.settings.devices.state = None;
        self.settings.mcp.forget_asked();
        if let Some((_, ClientMessage::PluginAdd { source, .. })) = self.settings.plugin_job.take() {
            self.return_source(PLUGIN_SOURCE, source);
        }
        if let Some(ClientMessage::SkillAdd { source }) = self.settings.skill_job.take() {
            self.return_source(SKILL_SOURCE, source);
        }
        self.read_settings_page();
    }

    fn return_source(&mut self, field: &str, source: String) {
        let edit = self.settings.fields.entry(field.into()).or_insert_with(|| TextEdit::new(""));
        if edit.text.is_empty() {
            *edit = TextEdit::new(source);
        }
    }

    pub fn take_skills(&mut self, skills: Vec<SkillListing>, problem: Option<String>) {
        self.settings.skills = Some(skills);
        self.settings.skill_problem = problem;
        self.settings.skill_job = None;
    }

    fn run_skill_job(&mut self, job: ClientMessage) {
        if self.settings.skill_job.is_some() {
            return;
        }
        self.tell(job.clone());
        self.settings.skill_job = Some(job);
    }

    fn install_skill(&mut self) {
        let source = self.settings.fields.get(SKILL_SOURCE).map(|e| e.text.trim().to_owned()).unwrap_or_default();
        if source.is_empty() || self.settings.skill_job.is_some() {
            return;
        }
        self.settings.fields.insert(SKILL_SOURCE.into(), TextEdit::new(""));
        self.run_skill_job(ClientMessage::SkillAdd { source });
    }

    pub fn take_plugins(&mut self, plugins: Vec<PluginListing>, problem: Option<String>) {
        self.settings.plugins = Some(plugins);
        self.settings.plugin_problem = problem;
        let answers = self.core_has(REQUEST_DONE);
        self.settings.plugin_job.take_if(|_| !answers);
    }

    pub fn ask_install(&mut self, source: String) {
        self.open_settings("plugins");
        self.settings.fields.insert(PLUGIN_SOURCE.into(), TextEdit::new(source.clone()));
        self.settings.install_link = Some(source);
    }

    fn manage_plugins(&mut self, message: impl FnOnce(Option<String>) -> ClientMessage) {
        let req_id = self.next_req_id();
        let job = message(Some(req_id.clone()));
        self.tell(job.clone());
        self.settings.plugin_job = Some((req_id, job));
    }

    fn install_plugin(&mut self) {
        let source = self.settings.fields.get(PLUGIN_SOURCE).map(|e| e.text.trim().to_owned()).unwrap_or_default();
        if source.is_empty() || self.settings.plugin_job.is_some() {
            return;
        }
        self.settings.install_link = None;
        self.settings.fields.insert(PLUGIN_SOURCE.into(), TextEdit::new(""));
        self.manage_plugins(|req_id| ClientMessage::PluginAdd { source, req_id });
    }

    pub fn show_settings_agent(&mut self, agent: &str) {
        self.settings.agent = Some(agent.to_owned());
        self.settings.open_select = None;
    }

    pub fn close_settings(&mut self) {
        self.edit(|w| w.settings_page = None);
        self.reset_settings();
    }

    /// What the core has not answered stays.
    fn reset_settings(&mut self) {
        let SettingsUi { drafts, plugin_job, .. } = std::mem::take(&mut self.settings);
        self.settings = SettingsUi { drafts, plugin_job, ..SettingsUi::default() };
    }

    /// With no core to take it, the text waits for one, and for its settings and tabs. By then a field that the lost
    /// connection hid has the keyboard back, so text the user still types is not saved.
    fn save_draft(&mut self, key: &str) {
        let (ready, answers, req_id) = (self.caught_up(), self.core_has(REQUEST_DONE), self.next_req_id());
        let Some(draft) = self.settings.drafts.get_mut(key).filter(|draft| ready && draft.unsaved()) else { return };
        draft.saved = Some(draft.edit.text.clone());
        draft.unanswered = answers.then(|| req_id.clone());
        let (save, typed) = (draft.save.clone(), draft.edit.text.trim().to_owned());
        save(self, typed, req_id);
    }

    pub fn settle_setting(&mut self, req_id: &str, done: bool) {
        self.settings.plugin_job.take_if(|(id, _)| id == req_id);
        if let Some(draft) = self.settings.drafts.values_mut().find(|draft| draft.unanswered.as_deref() == Some(req_id)) {
            draft.unanswered = None;
            draft.refused = !done;
            draft.saved.take_if(|_| !done);
        }
    }

    pub fn set_mode(&mut self, mode: ThemeChoice) {
        self.account.choose_look(self.account.saved_look().0, mode);
        self.update_settings(json!({ "appearance": { "theme": mode.id() } }));
    }

    pub fn set_color_theme(&mut self, theme: ColorTheme) {
        self.account.choose_look(theme, self.account.saved_look().1);
        self.update_settings(json!({ "appearance": { "colorTheme": theme.id() } }));
    }

    pub fn set_look(&mut self, theme: ColorTheme, mode: ThemeChoice) {
        self.account.choose_look(theme, mode);
        self.update_settings(json!({ "appearance": { "colorTheme": theme.id(), "theme": mode.id() } }));
    }

    fn update_settings(&self, change: serde_json::Value) {
        self.tell(ClientMessage::SettingsUpdate { change, req_id: None });
    }

    fn project_settings(&self, dir: &str) -> ProjectSettings {
        self.account.settings.as_ref().and_then(|s| s.projects.get(dir).cloned()).unwrap_or_default()
    }

    fn save_project(&self, dir: &str, field: &str, value: Option<String>, req_id: Option<String>) {
        let project = if self.core_has(PROJECT_MERGE) {
            json!({ "dir": dir, "merge": { field: value } })
        } else {
            let mut settings = json!(self.project_settings(dir));
            settings[field] = value.into();
            settings.as_object_mut().unwrap().retain(|_, saved| !saved.is_null());
            json!({ "dir": dir, "settings": settings })
        };
        self.tell(ClientMessage::SettingsUpdate { change: json!({ "project": project }), req_id });
    }

    fn toggle_select(&mut self, key: &str) {
        self.settings.open_select = if self.settings.open_select.as_deref() == Some(key) { None } else { Some(key.to_owned()) };
    }
}

/// Saves each text the user typed and left, and lets go of the ones the core has.
pub fn poll(s: &mut Comet, tx: &Tx) {
    let mut left = Vec::new();
    s.settings.drafts.retain(|key, draft| {
        let focused = tx.focus_within(key);
        draft.refused &= !focused;
        if !focused && !draft.refused && draft.unsaved() {
            left.push(key.clone());
        }
        focused || draft.unsaved() || draft.unanswered.is_some()
    });
    for key in left {
        s.save_draft(&key);
    }
}

pub fn screen(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let page = s.workspace.settings_page.as_deref().unwrap_or("providers");
    let back = row()
        .key("settings-back")
        .gap(8.0)
        .items_center()
        .h(28.0)
        .px(6.0)
        .mb(20.0)
        .radius(6.0)
        .hover_fill(k.c.layer_01)
        .hover_group()
        .role("button")
        .on_press(|s: &mut Comet| s.close_settings())
        .child(icon(&ic::OUTLINE_ARROW_LEFT, 15.0).color(k.c.text_muted).group_color(k.c.text_base))
        .child(text("Back to app").font(crate::theme::text(13.0)).color(k.c.text_muted).group_color(k.c.text_base));
    let nav = PAGES.iter().map(|(id, title, mark)| {
        let selected = *id == page;
        let id = *id;
        let ink = if selected { k.c.text_base } else { k.c.text_muted };
        let tab = row()
            .key(format!("settings-{id}"))
            .w_full()
            .h(28.0)
            .gap(8.0)
            .items_center()
            .px(6.0)
            .radius(6.0)
            .fill(if selected { k.c.layer_03 } else { rune::Color::TRANSPARENT });
        let tab = if selected { tab } else { tab.hover_fill(k.c.layer_01).hover_group().hover_motion(NAV_HOVER, NAV_HOVER) };
        tab.role("tab")
            .on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
                s.open_settings(id);
                tx.instant();
            })
            .child(icon(mark, 15.0).color(ink).group_color(k.c.text_base))
            .child(text(*title).font(crate::theme::text(13.0)).color(ink).group_color(k.c.text_base))
    });
    let sidebar = col().w(280.0).h_full().pt(40.0).pl(24.0).pr(40.0).gap(16.0).child(back).child(col().w_full().gap(2.0).children(nav.collect::<Vec<_>>()));
    let content = match page {
        "appearance" => appearance(s, k, layer),
        "projects" => projects(s, k, layer),
        "plugins" => plugins(s, k, layer),
        "devices" => crate::devices_settings::page(s, k),
        "core" => crate::core_settings::page(s, k),
        "skills" => skills(s, k),
        "mcp" => crate::mcp_settings::page(s, k),
        _ => providers(s, k, layer),
    };
    // `.settings-panel` keeps 4 points each side for the lists' shadows. Each page is its own element:
    // unkeyed, Rune would morph one page's parts into the next page's.
    let content = col().key(format!("settings-page-{page}")).grow(1.0).min_w(0.0).max_w(crate::thread_view::COLUMN).h_full().scroll(ScrollSpec { stick_bottom: false }).px(4.0).child(content);
    row()
        .key(crate::keyboard::SETTINGS)
        .w_full()
        .h_full()
        .justify_center()
        .focusable(true)
        .tab_index(-1)
        .no_focus_ring()
        .on_escape(|s: &mut Comet, _| s.close_settings())
        .child(row().w_full().max_w(1048.0).h_full().child(sidebar).child(content))
}

pub(crate) fn header(k: &Kit, title: &str, description: &str) -> El {
    col()
        .w_full()
        .gap(4.0)
        .pt(40.0)
        .px(40.0)
        .child(text(title.to_owned()).font(rune::TextStyle::new(15.0, 640.0).lh(22.5)).color(k.c.text_base))
        .child(text(description.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_muted).wrap())
}

pub(crate) fn body(children: Vec<El>) -> El {
    col().w_full().gap(32.0).px(40.0).pt(24.0).pb(80.0).children(children)
}

pub(crate) fn section(k: &Kit, title: String, child: El) -> El {
    section_with(text(title).font(crate::theme::medium(13.0)).color(k.c.text_base), child)
}

fn heading(k: &Kit, title: &str, description: &str) -> El {
    col().gap(4.0).child(text(title.to_owned()).font(crate::theme::medium(13.0)).color(k.c.text_base)).child(text(description.to_owned()).font(crate::theme::text(13.0).lh(20.0)).color(k.c.text_muted).wrap())
}

fn section_with(heading: El, child: El) -> El {
    col().w_full().gap(12.0).child(heading).child(child)
}

pub(crate) fn list(k: &Kit, rows: Vec<El>) -> El {
    let count = rows.len();
    // The list's outline takes no room. A row's bottom border takes half a point in Comet's design, which
    // Rune's does not, so the row's padding adds it.
    col().w_full().radius(8.0).fill(k.c.layer_01).border(0.5, k.c.border_muted).px(20.0).children(rows.into_iter().enumerate().map(|(i, r)| {
        if i + 1 < count { r.pb(18.5).border_sides([0.0, 0.0, 0.5, 0.0], k.c.border_base) } else { r }
    }))
}

pub(crate) fn setting(k: &Kit, title: El, description: Option<String>, control: Option<El>) -> El {
    row()
        .w_full()
        .gap(16.0)
        .items_center()
        .py(18.0)
        .child(col().grow(1.0).min_w(0.0).gap(6.0).child(title).children(description.map(|d| text(d).font(crate::theme::text(13.0).lh(20.0)).color(k.c.text_muted).wrap())))
        .children(control)
}

pub(crate) fn title(k: &Kit, words: &str) -> El {
    text(words.to_owned()).font(crate::theme::medium(13.0)).color(k.c.text_base)
}

fn text_box(edit: &TextEdit, placeholder: &str, label: &str) -> TextInput {
    TextInput::new(edit).placeholder(placeholder).label(label).width(Some(220.0)).spellcheck(false)
}

fn install_field(s: &Comet, k: &Kit, key: &'static str, placeholder: &str, label: &str, install: fn(&mut Comet)) -> El {
    let edit = s.settings.fields.get(key).cloned().unwrap_or_default();
    text_box(&edit, placeholder, label).on_edit(move |s: &mut Comet| s.settings.fields.entry(key.into()).or_default()).on_submit(move |s: &mut Comet, _| install(s)).build(k)
}

fn drafted(s: &Comet, key: &str, saved: &str) -> TextEdit {
    s.settings.drafts.get(key).map_or_else(|| TextEdit::new(saved), |draft| draft.edit.clone())
}

fn draft(key: &str, saved: String, save: impl Fn(&mut Comet, String, String) + 'static) -> impl Fn(&mut Comet) -> &mut TextEdit + 'static {
    let (key, save): (String, Save) = (key.to_owned(), Rc::new(save));
    move |s: &mut Comet| &mut s.settings.drafts.entry(key.clone()).or_insert_with(|| Draft { edit: TextEdit::new(saved.clone()), saved: Some(saved.clone()), unanswered: None, refused: false, save: save.clone() }).edit
}

fn field(s: &Comet, k: &Kit, key: String, saved: String, placeholder: &str, label: &str, save: impl Fn(&mut Comet, String, String) + 'static) -> El {
    let edit = drafted(s, &key, &saved);
    let submitted = key.clone();
    text_box(&edit, placeholder, label).on_edit(draft(&key, saved, save)).on_submit(move |s: &mut Comet, _| s.save_draft(&submitted)).build(k).key(key)
}

fn select(s: &Comet, k: &Kit, layer: &mut Vec<El>, key: &str, options: &[(String, String)], current: &str, pick: impl Fn(&mut Comet, &str) + Clone + 'static) -> El {
    let labels: Vec<&str> = options.iter().map(|o| o.1.as_str()).collect();
    let values: Vec<(String, String)> = options.to_vec();
    let current_label = options.iter().find(|o| o.0 == current).map(|o| o.1.as_str());
    let toggle_key = key.to_owned();
    Select::new(key.to_owned(), &labels)
        .current(current_label)
        .open(s.settings.open_select.as_deref() == Some(key))
        .placement(rune_kit::Placement::BottomEnd)
        .on_toggle(move |s: &mut Comet| s.toggle_select(&toggle_key))
        .on_close(|s: &mut Comet| s.settings.open_select = None)
        .on_choose(move |s: &mut Comet, label: &str, _| {
            s.settings.open_select = None;
            if let Some((value, _)) = values.iter().find(|o| o.1 == label) {
                pick(s, value);
            }
        })
        .build(k, layer)
}

fn providers(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut sections = Vec::new();
    if let Some(settings) = &s.account.settings {
        sections.push(section(k, "New tabs".into(), new_tabs(s, &settings.threads, k, layer)));
    }
    if s.account.agents.is_empty() {
        sections.push(text("Reading the agents…").font(crate::theme::text(13.0)).color(k.c.text_faint));
    }
    if let Some(agent) = s.settings.agent.as_deref().and_then(|id| s.account.agent(id)).or_else(|| s.account.agent(s.account.default_agent())).or(s.account.agents.first()) {
        let heading = (!heading_hidden(agent)).then(|| agent_heading(agent, k));
        sections.push(section_with(agent_tabs(s, &agent.id, k), col().w_full().gap(12.0).children(heading).child(agent_settings(s, agent, k, layer))));
    }
    col().w_full().child(header(k, "Agents", "The coding agents Comet runs, and what a new tab starts with.")).child(body(sections))
}

fn new_tabs(s: &Comet, threads: &crate::protocol::ThreadSettings, k: &Kit, layer: &mut Vec<El>) -> El {
    let agents: Vec<(String, String)> = s.account.agents.iter().map(|a| (a.id.clone(), a.name.clone())).collect();
    let follow = [("steer".to_owned(), "Steer".to_owned()), ("queue".to_owned(), "Queue".to_owned())];
    list(k, vec![
        setting(
            k,
            title(k, "Default agent"),
            Some("The agent a new tab starts on. A tab can change it in the model picker until its first message.".into()),
            Some(select(s, k, layer, "default-agent", &agents, &threads.agent, |s: &mut Comet, value: &str| s.update_settings(json!({ "threads": { "agent": value } })))),
        ),
        setting(
            k,
            title(k, "Follow-ups"),
            Some("What Enter does while the agent works: steer the running turn, or queue the message for when it ends. ⌘Enter does the other, for one message. An agent that cannot be steered always queues.".into()),
            Some(select(s, k, layer, "follow-ups", &follow, &threads.follow_up, |s: &mut Comet, value: &str| s.update_settings(json!({ "threads": { "followUp": value } })))),
        ),
    ])
}

fn agent_tabs(s: &Comet, shown: &str, k: &Kit) -> El {
    let tabs = s.account.agents.iter().map(|agent| {
        let on = agent.id == shown;
        let id = agent.id.clone();
        let dot = (agent.state != AgentState::Ready).then(|| el().size(6.0, 6.0).radius(3.0).fill(if agent.state == AgentState::Checking { k.c.text_faint } else { k.c.warning.fg }));
        row()
            .key(format!("settings-agent-{}", agent.id))
            .h(32.0)
            .gap(8.0)
            .items_center()
            .px(10.0)
            .radius(6.0)
            .fill(if on { k.c.layer_03 } else { rune::Color::TRANSPARENT })
            .hover(k.c.hover)
            .role("tab")
            .checked(on)
            .label(format!("{}, {}", agent.name, state_label(agent.state)))
            .on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
                s.show_settings_agent(&id);
                tx.instant();
            })
            .child(mark(&agent.id, 15.0, k))
            .child(text(agent.name.clone()).font(crate::theme::medium(13.0)).color(if on { k.c.text_base } else { k.c.text_muted }))
            .children(dot)
    });
    row().w_full().gap(4.0).role("tablist").label("Agents").children(tabs)
}

fn heading_hidden(agent: &AgentInfo) -> bool {
    matches!(agent.state, AgentState::Missing | AgentState::SignedOut | AgentState::Installing | AgentState::SigningIn)
}

fn agent_heading(agent: &AgentInfo, k: &Kit) -> El {
    let badge = Badge::new(state_label(agent.state)).variant(if agent.state == AgentState::Ready { BadgeVariant::Accent } else { BadgeVariant::Neutral }).build(k);
    row().key(format!("agent-heading-{}", agent.id)).w_full().gap(8.0).items_center().child(text(status_line(agent)).font(crate::theme::text(13.0)).color(k.c.text_muted).truncate().grow(1.0).min_w(0.0)).child(badge)
}

fn agent_settings(s: &Comet, agent: &AgentInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut rows = Vec::new();
    if heading_hidden(agent) {
        let actions = crate::agents::setup_actions(agent, "Install".into(), k);
        let buttons = (!actions.is_empty()).then(|| row().gap(8.0).children(actions));
        rows.push(setting(k, title(k, &crate::agents::state_sentence(agent)), crate::agents::setup_hint(agent), buttons));
    }
    if let Some(version) = agent.version.as_ref().filter(|v| v.installed.is_some()) {
        rows.push(setting(k, title(k, "Version"), Some(version_line(agent, version)), update_button(agent, version, k)));
    }
    if let Some(defaults) = s.account.defaults(&agent.id).filter(|_| !agent.models.is_empty()) {
        rows.extend(default_rows(s, agent, defaults, k, layer));
    }
    if agent.features.iter().any(|f| f == "compact-idle") {
        let compact = s.account.settings.as_ref().is_some_and(|x| x.threads.compact_idle);
        rows.push(setting(
            k,
            title(k, "Compact idle threads"),
            Some(format!("When you return to a large thread that sat idle, {} compacts it first, so its next reply reads a summary, not the whole history.", agent.name)),
            Some(Switch::new(compact).web().label("Compact idle threads").hide_label().on_toggle(move |s: &mut Comet| s.update_settings(json!({ "threads": { "compactIdle": !compact } }))).build(k)),
        ));
    }
    if let Some(usage) = &agent.usage {
        let plan = agent.account.as_ref().and_then(|a| a.plan.as_deref()).map_or_else(|| "Plan usage".to_owned(), |p| format!("{} plan", crate::agents::capitalized(p)));
        rows.push(setting(k, title(k, &plan), Some(format!("Your plan's usage limits, as {} reports them.", agent.name)), Some(usage_windows(usage, k))));
    } else if agent.state != AgentState::Missing
        && let Some(problem) = &agent.usage_problem
    {
        rows.push(setting(k, title(k, "Plan usage"), Some(problem.clone()), None));
    }
    if rows.is_empty() {
        return text(agent.problem.clone().unwrap_or_else(|| "Nothing to set yet.".to_owned())).key(format!("agent-rows-{}", agent.id)).font(crate::theme::text(13.0)).color(k.c.text_faint).wrap();
    }
    list(k, rows).key(format!("agent-rows-{}", agent.id))
}

fn version_line(agent: &AgentInfo, version: &AgentVersion) -> String {
    let installed = version.installed.as_deref().unwrap_or_default();
    if version.update_available {
        let how = if version.updatable { "" } else { " Update it the way you installed it." };
        return format!("{} {installed}. {} is out.{how}", agent.name, version.latest.as_deref().unwrap_or("A newer version"));
    }
    format!("{} {installed}{}.", agent.name, if version.latest.is_some() { ", the newest" } else { "" })
}

fn update_button(agent: &AgentInfo, version: &AgentVersion, k: &Kit) -> Option<El> {
    let updating = agent.state == AgentState::Updating;
    let id = agent.id.clone();
    (updating || (version.update_available && version.updatable)).then(|| {
        crate::theme::small_button(if updating { "Updating…" } else { "Update" }).variant(ButtonVariant::Contrast).disabled(updating).on_press(move |s: &mut Comet| s.tell(ClientMessage::AgentUpdate { agent: id.clone() })).build(k)
    })
}

fn default_rows(s: &Comet, agent: &AgentInfo, defaults: &AgentDefaults, k: &Kit, layer: &mut Vec<El>) -> Vec<El> {
    let model = s.account.model(&agent.id, &defaults.model);
    let save = |id: &str| {
        let id = id.to_owned();
        move |s: &mut Comet, change: serde_json::Value| s.update_settings(json!({ "agent": { "id": id, "defaults": change } }))
    };
    let models: Vec<(String, String)> = agent.models.iter().map(|m| (m.value.clone(), m.label.clone())).collect();
    let (id, save_model) = (agent.id.clone(), save(&agent.id));
    let mut rows = vec![setting(
        k,
        title(k, "Default model"),
        Some(format!("The model a new {} tab starts on. A tab can change it in the model picker.", agent.name)),
        Some(select(s, k, layer, &format!("default-model-{}", agent.id), &models, &defaults.model, move |s: &mut Comet, value: &str| {
            let effort = s.account.model(&id, value).and_then(|m| crate::models::effort_for(m, s.account.defaults(&id)?.effort.as_deref()));
            save_model(s, json!({ "model": value, "effort": effort }));
        })),
    )];
    if let Some(option) = model.filter(|m| !m.efforts.is_empty()) {
        let default = format!("Default{}", option.default_effort.as_deref().map(|e| format!(" ({})", effort_label(e))).unwrap_or_default());
        let efforts: Vec<(String, String)> = std::iter::once(("default".to_owned(), default)).chain(option.efforts.iter().map(|e| (e.clone(), effort_label(e)))).collect();
        let save_effort = save(&agent.id);
        rows.push(setting(
            k,
            title(k, "Default effort"),
            Some("How long the model thinks before it answers, on the default model.".into()),
            Some(select(s, k, layer, &format!("default-effort-{}", agent.id), &efforts, defaults.effort.as_deref().unwrap_or("default"), move |s: &mut Comet, value: &str| {
                save_effort(s, json!({ "effort": if value == "default" { None } else { Some(value) } }));
            })),
        ));
    }
    let modes: Vec<(String, String)> = permission_modes(model).map(|m| (m.to_owned(), permission(m).0.to_owned())).collect();
    let save_mode = save(&agent.id);
    rows.push(setting(
        k,
        title(k, "Default permissions"),
        Some(format!("How {} handles tool calls in a new tab. A tab can change it in the model picker.", agent.name)),
        Some(select(s, k, layer, &format!("default-permissions-{}", agent.id), &modes, &permission_for(model, &defaults.permission_mode), move |s: &mut Comet, value: &str| save_mode(s, json!({ "permissionMode": value })))),
    ));
    rows
}

fn usage_windows(usage: &crate::protocol::PlanUsage, k: &Kit) -> El {
    col().w(260.0).gap(12.0).children(usage.windows.iter().map(|w| {
        col()
            .w_full()
            .gap(5.0)
            .child(row().w_full().child(text(w.label.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).grow(1.0)).child(text(format!("{}%", w.percent.round())).font(crate::theme::text(13.0)).color(k.c.text_muted)))
            .child(rune_kit::Progress::new(Some(w.percent as f32 / 100.0)).build(k))
    }))
}

fn appearance(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(settings) = &s.account.settings else { return col() };
    let sizes: Vec<(String, String)> = FONT_SIZES.map(|n| (n.to_string(), format!("{n}px"))).collect();
    let rows = vec![
        setting(
            k,
            title(k, "Font size"),
            Some("The size of thread text. Code blocks and the message box follow it.".into()),
            Some(select(s, k, layer, "font-size", &sizes, &(settings.appearance.font_size as u32).to_string(), |s: &mut Comet, value: &str| {
                if let Ok(size) = value.parse::<u32>() {
                    s.update_settings(json!({ "appearance": { "fontSize": size } }));
                }
            })),
        ),
        setting(
            k,
            title(k, "Interface font"),
            Some("The font for everything but code. Leave it empty for macOS's own.".into()),
            Some(field(s, k, "uiFont".into(), settings.appearance.ui_font.clone(), "System", "Interface font", |s, typed, id| s.tell(ClientMessage::SettingsUpdate { change: json!({ "appearance": { "uiFont": typed } }), req_id: Some(id) }))),
        ),
        setting(
            k,
            title(k, "Code font"),
            Some("The font for code, diffs and terminals. Leave it empty for macOS's own.".into()),
            Some(field(s, k, "codeFont".into(), settings.appearance.code_font.clone(), "System Mono", "Code font", |s, typed, id| s.tell(ClientMessage::SettingsUpdate { change: json!({ "appearance": { "codeFont": typed } }), req_id: Some(id) }))),
        ),
    ];
    let mode = section_with(heading(k, "Mode", "System follows macOS's light or dark setting."), crate::theme_picker::modes(s, k));
    let themes = section_with(heading(k, "Theme", "Each theme has a light and a dark flavour. Pick a flavour to switch to its mode too."), crate::theme_picker::themes(s, k));
    col().w_full().child(header(k, "Appearance", "How Comet looks. Changes apply at once.")).child(body(vec![mode, themes, list(k, rows)]))
}

fn listed_projects(s: &Comet) -> Vec<String> {
    let mut saved: Vec<&String> = s.account.settings.as_ref().map(|settings| settings.projects.keys().collect()).unwrap_or_default();
    saved.sort();
    let open = s.workspace.tabs.iter().map(|tab| s.projects.home(&tab.project));
    let mut dirs: Vec<String> = Vec::new();
    for dir in open.chain(s.workspace.recent.iter().map(String::as_str)).chain(saved.into_iter().map(String::as_str)) {
        if !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_owned());
        }
    }
    dirs
}

fn projects(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let dirs = listed_projects(s);
    let sections = dirs.iter().map(|dir| {
        let settings = s.project_settings(dir);
        let save_dir = dir.clone();
        let name = field(s, k, format!("name:{dir}"), settings.name.clone().unwrap_or_default(), format::project_name(dir), "Project name", move |s, typed, id| {
            s.save_project(&save_dir, "name", (!typed.is_empty()).then_some(typed), Some(id));
        });
        let initial = s.account.project_label(dir).chars().next().unwrap_or(' ').to_uppercase().to_string();
        let swatches = row().gap(6.0).role("radiogroup").label("Project color").children(PROJECT_COLORS.iter().map(|color| {
            let picked = settings.color.as_deref() == Some(*color);
            let dir = dir.clone();
            let swatch = row()
                .key(format!("color-{color}"))
                .padding(2.0)
                .radius(6.0)
                .role("radio")
                .checked(picked)
                .label(*color)
                .help(format!("{}{}", color[..1].to_uppercase(), &color[1..]))
                .on_press(move |s: &mut Comet| s.save_project(&dir, "color", Some(color.to_string()), None))
                .child(crate::shell::avatar(&initial, color, 24.0, k));
            if picked { swatch.border(2.0, k.c.text_accent) } else { swatch }
        }));
        let heading = row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(crate::shell::project_mark(s, dir, k))
            .child(text(s.account.project_label(dir)).font(crate::theme::medium(13.0)).color(k.c.text_base))
            .child(text(s.short_path(dir)).font(crate::theme::text(13.0)).color(k.c.text_faint).truncate().min_w(0.0));
        section_with(
            heading,
            list(k, vec![
                setting(k, title(k, "Name"), Some("Leave it empty to use the folder's name.".into()), Some(name)),
                setting(k, title(k, "Color"), Some("The color of the project's letter, when it has no icon.".into()), Some(swatches)),
                setting(k, title(k, "Icon"), Some("An image from the project, such as its logo or favicon.".into()), Some(icon_picker(s, dir, settings.icon.as_deref(), k, layer))),
            ]),
        )
    });
    let empty = dirs.is_empty().then(|| text("No projects yet.").font(crate::theme::text(13.0)).color(k.c.text_faint));
    col().w_full().child(header(k, "Projects", "How each project shows in tabs and menus.")).child(body(sections.chain(empty).collect()))
}

fn skills(s: &Comet, k: &Kit) -> El {
    let job = s.settings.skill_job.as_ref();
    let busy = job.is_some();
    let installing = matches!(job, Some(ClientMessage::SkillAdd { .. }));
    let install = working_button(k, "Install", "Installing", installing, busy, ButtonVariant::Contrast).on_press(|s: &mut Comet| s.install_skill()).build(k);
    let source = install_field(s, k, SKILL_SOURCE, "owner/repo", "Skill source", Comet::install_skill);
    let install_row = setting(
        k,
        title(k, "Install skills"),
        Some("A GitHub owner/repo or a git URL. Add @name to install one skill of it. Every agent gets it.".into()),
        Some(row().gap(8.0).items_center().child(source).child(install)),
    );
    let updating_all = matches!(job, Some(ClientMessage::SkillsUpdate { source: None }));
    let update_all = working_button(k, "Update all", "Updating", updating_all, busy, ButtonVariant::Ghost)
        .on_press(|s: &mut Comet| s.run_skill_job(ClientMessage::SkillsUpdate { source: None }))
        .build(k);
    let update_row = setting(k, title(k, "Update skills"), Some("Takes the newest version of each installed skill from its repo.".into()), Some(update_all));
    let mut sections = vec![list(k, vec![install_row, update_row])];
    sections.extend(problem_note(&s.settings.skill_problem, k));
    match &s.settings.skills {
        None => sections.push(row().gap(8.0).items_center().child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k)).child(text("Reading the skills…").font(crate::theme::text(13.0)).color(k.c.text_faint))),
        Some(listed) if listed.is_empty() && s.settings.skill_problem.is_none() => sections.push(text("No skills yet.").font(crate::theme::text(13.0)).color(k.c.text_faint)),
        Some(listed) => sections.push(col().w_full().gap(24.0).children(skill_groups(listed).into_iter().map(|(source, group)| skill_group(s, source, &group, k)))),
    }
    col()
        .w_full()
        .child(header(k, "Skills", "The skills in your global skill folders. Each agent loads them itself, inside Comet and out."))
        .child(body(sections))
}

/// While its job runs, a button shows a spinner and says what it does. The others wait, since the core runs one change at a time.
pub(crate) fn working_button(k: &Kit, label: &str, working_label: &str, working: bool, busy: bool, variant: ButtonVariant) -> rune_kit::Button {
    if working {
        crate::theme::small_button(working_label).variant(ButtonVariant::Loading).leading(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k))
    } else {
        crate::theme::small_button(label).variant(variant).disabled(busy)
    }
}

/// By source, in name order, with the skills made by hand last.
fn skill_groups(skills: &[SkillListing]) -> Vec<(Option<&str>, Vec<&SkillListing>)> {
    let mut groups: std::collections::BTreeMap<(bool, &str), Vec<&SkillListing>> = std::collections::BTreeMap::new();
    for skill in skills {
        groups.entry((skill.source.is_none(), skill.source.as_deref().unwrap_or(""))).or_default().push(skill);
    }
    groups
        .into_iter()
        .map(|((by_hand, source), mut group)| {
            group.sort_by(|a, b| a.name.cmp(&b.name));
            ((!by_hand).then_some(source), group)
        })
        .collect()
}

fn skill_group(s: &Comet, source: Option<&str>, skills: &[&SkillListing], k: &Kit) -> El {
    let group = source.unwrap_or_default();
    let mark = match source {
        Some(source) => crate::shell::avatar(&source.chars().next().unwrap_or('?').to_uppercase().to_string(), repo_color(source), REPO_MARK, k),
        None => icon(&ic::PENCIL_LINE, crate::icons::SIZE).color(k.c.text_faint),
    };
    let side = match source {
        Some(source) => skill_group_actions(s, source, skills, k),
        None => text("Comet does not change these").font(crate::theme::text(12.0)).color(k.c.text_faint),
    };
    let heading = row()
        .w_full()
        .h(28.0)
        .gap(8.0)
        .items_center()
        .child(mark)
        .child(title(k, source.unwrap_or("Made by hand")).truncate().min_w(0.0))
        .child(text(skills.len().to_string()).font(crate::theme::text(12.0)).color(k.c.text_faint))
        .child(el().grow(1.0))
        .child(side);
    let rows = skills.iter().map(|skill| skill_row(s, skill, k)).collect();
    col().key(format!("skill-section-{group}")).w_full().gap(8.0).child(heading).child(compact_list(k, rows))
}

fn skill_group_actions(s: &Comet, source: &str, skills: &[&SkillListing], k: &Kit) -> El {
    let job = s.settings.skill_job.as_ref();
    let busy = job.is_some();
    let names: Vec<String> = skills.iter().map(|skill| skill.name.clone()).collect();
    let removing = matches!(job, Some(ClientMessage::SkillRemove { names: gone }) if *gone == names);
    let about = format!("skills-{source}");
    if s.asks(&about) {
        let words = if names.len() == 1 { format!("Remove {}?", names[0]) } else { format!("Remove {} skills from {source}?", names.len()) };
        return question(&about, words, "Remove", move |s| s.run_skill_job(ClientMessage::SkillRemove { names: names.clone() }), k);
    }
    let from = source.to_owned();
    let updating = matches!(job, Some(ClientMessage::SkillsUpdate { source: Some(updated) }) if updated == source);
    let update = working_button(k, "Update", "Updating", updating, busy, ButtonVariant::Ghost)
        .on_press(move |s: &mut Comet| s.run_skill_job(ClientMessage::SkillsUpdate { source: Some(from.clone()) }))
        .build(k);
    let remove_all = working_button(k, "Remove all", "Removing", removing, busy, ButtonVariant::GhostMuted)
        .on_press(move |s: &mut Comet| s.ask(&about))
        .build(k);
    row().key(format!("skill-actions-{source}")).gap(2.0).items_center().child(update).child(remove_all)
}

fn repo_color(source: &str) -> &'static str {
    let sum = source.bytes().map(usize::from).sum::<usize>();
    PROJECT_COLORS[sum % PROJECT_COLORS.len()]
}

pub(crate) fn compact_list(k: &Kit, rows: Vec<El>) -> El {
    let count = rows.len();
    col().w_full().radius(8.0).clip_rounded(8.0).fill(k.c.layer_01).border(0.5, k.c.border_muted).children(rows.into_iter().enumerate().map(|(i, r)| {
        if i + 1 < count { r.border_sides([0.0, 0.0, 0.5, 0.0], k.c.border_base) } else { r }
    }))
}

fn skill_row(s: &Comet, skill: &SkillListing, k: &Kit) -> El {
    let job = s.settings.skill_job.as_ref();
    let leaving = matches!(job, Some(ClientMessage::SkillRemove { names }) if names.contains(&skill.name));
    let about = if skill.description.is_empty() { s.short_path(&skill.path) } else { skill.description.clone() };
    let about_removal = format!("skill-{}", skill.path);
    let asks = s.asks(&about_removal);
    let remove = if asks {
        let name = skill.name.clone();
        question(&about_removal, format!("Remove {name}?"), "Remove", move |s| s.run_skill_job(ClientMessage::SkillRemove { names: vec![name.clone()] }), k)
    } else if leaving && matches!(job, Some(ClientMessage::SkillRemove { names }) if names.len() == 1) {
        row().size(TRASH_SLOT, TRASH_SLOT).center().child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k))
    } else if skill.source.is_some() {
        IconButton::new(&ic::TRASH)
            .variant(IconButtonVariant::GhostDanger)
            .label(format!("Remove {}", skill.name))
            .help("Remove")
            .disabled(job.is_some())
            .on_press(move |s: &mut Comet| s.ask(&about_removal))
            .build(k)
            .group_opacity(0.0, 1.0)
    } else {
        el().size(TRASH_SLOT, TRASH_SLOT)
    };
    let mut line = row()
        .key(format!("skill-{}", skill.path))
        .w_full()
        .h(SKILL_ROW)
        .gap(14.0)
        .items_center()
        .pl(14.0)
        .pr(6.0)
        .opacity(if leaving { LEAVING } else { 1.0 })
        .opacity_motion(FADE)
        .child(text(skill.name.clone()).font(crate::theme::medium(13.0)).color(k.c.text_base).truncate().w(SKILL_NAME))
        .child(text(about).font(crate::theme::text(13.0)).color(k.c.text_muted).truncate().grow(1.0).min_w(0.0))
        .children((!asks).then(|| row().gap(2.0).items_center().children(s.account.agents.iter().map(|agent| agent_slot(s, skill, &agent.id, &agent.name, k)))))
        .child(remove);
    if !leaving {
        line = line.hover_group().hover(k.c.hover);
    }
    line
}

/// An agent's mark, faint when it does not load the skill. Pressing a faint mark adds the skill to that agent from the skill's repo. A skill made by hand has no repo to add it from.
fn agent_slot(s: &Comet, skill: &SkillListing, agent: &str, agent_name: &str, k: &Kit) -> El {
    let job = s.settings.skill_job.as_ref();
    let slot = row().key(format!("skill-agent-{agent}")).size(AGENT_SLOT, AGENT_SLOT).radius(5.0).center();
    if matches!(job, Some(ClientMessage::SkillLink { name, agent: linked, .. }) if *name == skill.name && linked == agent) {
        return slot.child(Spinner::new().size(SPINNER).color(k.c.icon_muted).build(k));
    }
    if skill.agents.iter().any(|a| a == agent) {
        return slot.label(format!("{agent_name} loads it")).child(mark(agent, AGENT_MARK, k));
    }
    let Some(source) = skill.source.clone().filter(|_| job.is_none()) else {
        return slot.label(format!("{agent_name} does not load it")).child(mark(agent, AGENT_MARK, k).opacity(UNLOADED));
    };
    let (name, linked) = (skill.name.clone(), agent.to_owned());
    slot.role("button")
        .label(format!("Add to {agent_name}"))
        .help(format!("Add to {agent_name}"))
        .hover(k.c.pressed)
        .hover_group()
        .on_press(move |s: &mut Comet| s.run_skill_job(ClientMessage::SkillLink { name: name.clone(), source: source.clone(), agent: linked.clone() }))
        .child(mark(agent, AGENT_MARK, k).group_opacity(UNLOADED, 1.0))
}

pub(crate) fn problem_note(problem: &Option<String>, k: &Kit) -> Option<El> {
    problem.as_ref().map(|problem| text(problem.clone()).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap())
}

fn doing(job: &ClientMessage) -> String {
    match job {
        ClientMessage::PluginAdd { source, .. } => format!("Installing {source}…"),
        ClientMessage::PluginRemove { name, .. } => format!("Removing {name}…"),
        ClientMessage::PluginsUpdate { names: Some(names), .. } => format!("Updating {}…", names.join(", ")),
        ClientMessage::PluginToggle { name, on, .. } => format!("Turning {name} {}…", if *on { "on" } else { "off" }),
        _ => "Saving…".into(),
    }
}

fn plugins(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.settings.plugin_job.is_some();
    let install = crate::theme::small_button("Install").variant(ButtonVariant::Contrast).disabled(busy).on_press(|s: &mut Comet| s.install_plugin()).build(k);
    let source = install_field(s, k, PLUGIN_SOURCE, "github:owner/repo", "Plugin source", Comet::install_plugin);
    let caution = s.settings.install_link.as_ref().map(|source| {
        format!("A link asked Comet to install {source}. A plugin runs code as you, so install it only if you trust where it comes from.")
    });
    let install_row = setting(
        k,
        title(k, "Install a plugin"),
        Some(caution.unwrap_or_else(|| "An npm name, github:owner/repo, a git URL, a tarball or a folder. Comet runs no install scripts.".into())),
        Some(row().gap(8.0).items_center().child(source).child(install)),
    );
    let mut sections = vec![list(k, vec![install_row])];
    if let Some((_, job)) = &s.settings.plugin_job {
        sections.push(text(doing(job)).font(crate::theme::text(13.0)).color(k.c.text_muted));
    }
    sections.extend(problem_note(&s.settings.plugin_problem, k));
    match &s.settings.plugins {
        None => sections.push(text("Reading the plugins…").font(crate::theme::text(13.0)).color(k.c.text_faint)),
        Some(listed) if listed.is_empty() && s.settings.plugin_problem.is_none() => sections.push(text("No plugins yet.").font(crate::theme::text(13.0)).color(k.c.text_faint)),
        Some(listed) => sections.extend(listed.iter().map(|plugin| plugin_section(s, plugin, busy, k, layer))),
    }
    col()
        .w_full()
        .child(header(k, "Plugins", "Plugins add sidebars, panels, cards and commands. A plugin runs code as you. Turn each on where you want it."))
        .child(body(sections))
}

fn plugin_section(s: &Comet, plugin: &PluginListing, busy: bool, k: &Kit, layer: &mut Vec<El>) -> El {
    let name = plugin.name.clone();
    let mut rows = Vec::new();
    if let Some(error) = &plugin.error {
        rows.push(setting(k, title(k, "Cannot run"), Some(error.clone()), None));
    }
    rows.extend(plugin.settings.iter().map(|wanted| plugin_setting(s, plugin, wanted, busy, k, layer)));
    let named = plugin.title.as_deref().unwrap_or(&plugin.name);
    let (update, remove, about) = (name.clone(), name.clone(), format!("plugin-{name}"));
    let actions = match plugin.kind {
        PluginKind::Local => None,
        _ if s.asks(&about) => Some(question(&about, format!("Remove {named}?"), "Remove", move |s| s.manage_plugins(|req_id| ClientMessage::PluginRemove { name: remove.clone(), req_id }), k)),
        kind => Some(
            row()
                .gap(8.0)
                .children(plugin.update.as_ref().filter(|_| kind == PluginKind::Installed).map(|newer| {
                    crate::theme::small_button(format!("Update to {newer}"))
                        .variant(ButtonVariant::Ghost)
                        .disabled(busy)
                        .on_press(move |s: &mut Comet| s.manage_plugins(|req_id| ClientMessage::PluginsUpdate { names: Some(vec![update.clone()]), req_id }))
                        .build(k)
                }))
                .child(
                    crate::theme::small_button("Remove")
                        .variant(ButtonVariant::Ghost)
                        .disabled(busy)
                        .on_press(move |s: &mut Comet| s.ask(&about))
                        .build(k),
                ),
        ),
    };
    let from = match plugin.kind {
        PluginKind::Installed => format!("Installed from {}", plugin.source.as_deref().unwrap_or("?")),
        PluginKind::Linked => format!("Linked to {}", plugin.source.as_deref().map(|p| s.short_path(p)).unwrap_or_default()),
        PluginKind::Local => "Made by hand in ~/.comet/plugins. Comet does not change it.".into(),
    };
    let named = [named, plugin.version.as_deref().unwrap_or("")].join(" ");
    let heading = row()
        .w_full()
        .gap(12.0)
        .items_center()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .child(
                    row()
                        .gap(8.0)
                        .items_center()
                        .child(text(named.trim().to_owned()).font(crate::theme::medium(13.0)).color(k.c.text_base))
                        .children((!plugin.missing.is_empty()).then(|| Badge::new("Needs setup").variant(BadgeVariant::Accent).build(k))),
                )
                .children(plugin.description.clone().map(|d| text(d).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap()))
                .child(text(from).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate().min_w(0.0)),
        )
        .children(actions);
    let lists = col().w_full().gap(12.0).children((!rows.is_empty()).then(|| list(k, rows))).child(list(k, vec![runs_in(s, plugin, busy, k)]));
    section_with(heading, lists)
}

fn runs_in(s: &Comet, plugin: &PluginListing, busy: bool, k: &Kit) -> El {
    let toggle = |name: String, on: bool, project: Option<String>| {
        move |s: &mut Comet| s.manage_plugins(|req_id| ClientMessage::PluginToggle { name: name.clone(), on, project: project.clone(), req_id })
    };
    let (name, everywhere) = (plugin.name.clone(), plugin.everywhere);
    let scope = SegmentedControl::new(&["Everywhere", "Some projects"], Some(usize::from(!everywhere)))
        .label("Where it runs")
        .fit()
        .on_pick(move |s: &mut Comet, i, _| {
            if !busy && (i == 0) != everywhere {
                toggle(name.clone(), i == 0, None)(s);
            }
        })
        .build(k);
    let description = if everywhere { "Every project." } else { "The projects switched on below." };
    let head = setting(k, title(k, "Runs in"), Some(description.into()), Some(scope));
    if everywhere {
        return head;
    }
    let mut dirs = listed_projects(s);
    for dir in &plugin.projects {
        if !dirs.contains(dir) {
            dirs.push(dir.clone());
        }
    }
    let lines = dirs.iter().map(|dir| {
        let (on, label) = (plugin.projects.contains(dir), s.account.project_label(dir));
        let switch = Switch::new(on).web().label(format!("{} in {label}", plugin.name)).hide_label().disabled(busy).on_toggle(toggle(plugin.name.clone(), !on, Some(dir.clone()))).build(k);
        row()
            .key(format!("runs-in-{dir}"))
            .w_full()
            .h(36.0)
            .gap(10.0)
            .items_center()
            .child(crate::shell::project_mark(s, dir, k))
            .child(text(label).font(crate::theme::medium(13.0)).color(k.c.text_base))
            .child(text(s.short_path(dir)).font(crate::theme::text(13.0)).color(k.c.text_faint).truncate().min_w(0.0).shrink())
            .child(row().grow(1.0))
            .child(switch)
    });
    let lines: Vec<El> = lines.collect();
    let empty = lines.is_empty().then(|| text("Open a project to turn the plugin on there.").font(crate::theme::text(13.0)).color(k.c.text_faint));
    col().w_full().pb(14.0).child(head.pb(8.0)).children(lines).children(empty)
}

fn plugin_setting(s: &Comet, plugin: &PluginListing, wanted: &crate::protocol::PluginSetting, busy: bool, k: &Kit, layer: &mut Vec<El>) -> El {
    let (name, key) = (plugin.name.clone(), wanted.key.clone());
    let value = plugin.values.get(&wanted.key);
    let message = move |value: serde_json::Value, req_id: Option<String>| ClientMessage::PluginSetting { name: name.clone(), key: key.clone(), value, req_id };
    // Not through `manage_plugins`: the click that leaves the field may be on a button that `busy` would turn off.
    let save_text = { let message = message.clone(); move |s: &mut Comet, typed: String, id: String| s.tell(message(typed.into(), Some(id))) };
    let label = if wanted.required { format!("{} (required)", wanted.title) } else { wanted.title.clone() };
    let missing = plugin.missing.contains(&wanted.key);
    let heading = text(label.clone()).font(crate::theme::medium(13.0)).color(if missing { k.c.text_accent } else { k.c.text_base });
    let draft_key = format!("plugin-setting:{}:{}", plugin.name, wanted.key);
    let shown = value.and_then(|v| v.as_str()).unwrap_or_default().to_owned();
    match wanted.kind.as_str() {
        "boolean" => {
            let on = value.and_then(|v| v.as_bool()).unwrap_or(false);
            let control = Switch::new(on).web().label(label).hide_label().disabled(busy).on_toggle(move |s: &mut Comet| s.manage_plugins(|id| message((!on).into(), id))).build(k);
            setting(k, heading, wanted.description.clone(), Some(control))
        }
        "select" => {
            let options: Vec<(String, String)> = wanted.options.iter().map(|o| (o.clone(), o.clone())).collect();
            let control = select(s, k, layer, &draft_key, &options, &shown, move |s: &mut Comet, picked: &str| s.manage_plugins(|id| message(picked.into(), id)));
            setting(k, heading, wanted.description.clone(), Some(control))
        }
        "text" => {
            let edit = drafted(s, &draft_key, &shown);
            let submitted = draft_key.clone();
            let area = rune_kit::TextArea::new(&edit)
                .label(label)
                .width(None)
                .auto_grow(3, 10)
                .on_edit(draft(&draft_key, shown, save_text))
                .on_submit(move |s: &mut Comet, _| s.save_draft(&submitted))
                .build(k)
                .key(draft_key);
            col().w_full().gap(10.0).py(18.0).child(setting(k, heading, wanted.description.clone(), None).py(0.0)).child(area)
        }
        _ => {
            let control = field(s, k, draft_key, shown, "", &label, save_text);
            setting(k, heading, wanted.description.clone(), Some(control))
        }
    }
}

fn icon_picker(s: &Comet, dir: &str, current: Option<&str>, k: &Kit, layer: &mut Vec<El>) -> El {
    let key = format!("icon-picker-{dir}");
    let open = s.settings.icon_picker.as_deref() == Some(dir);
    let toggle_dir = dir.to_owned();
    let words = if current.is_some() { "Change" } else { "Choose" };
    let mark = crate::shell::project_mark(s, dir, k);
    let trigger = crate::theme::button(words)
        .variant(ButtonVariant::Outline)
        .label_with(move |font, ink| row().gap(8.0).items_center().child(mark).child(text(words).font(font).color(ink)))
        .expanded(open)
        .on_press(move |s: &mut Comet| {
            let opening = s.settings.icon_picker.as_deref() != Some(toggle_dir.as_str());
            s.settings.icon_picker = opening.then(|| toggle_dir.clone());
            if opening {
                s.tell(ClientMessage::ProjectGet { project: toggle_dir.clone(), part: "icons".into() });
            }
        })
        .build(k);
    let trigger = row().key(key.clone()).child(trigger);
    if !open {
        return trigger;
    }
    let faint = |words: &str| text(words.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint).wrap().px(4.0).py(8.0);
    let pick = |icon: Option<String>| {
        let dir = dir.to_owned();
        move |s: &mut Comet| {
            s.save_project(&dir, "icon", icon.clone(), None);
            s.settings.icon_picker = None;
        }
    };
    let found = s.projects.get(dir).and_then(|p| p.icons.as_ref());
    let content = match found {
        None => faint("Looking for images…"),
        Some(files) if files.is_empty() => faint("No logo, icon or favicon images in this project."),
        Some(files) => {
            let tiles: Vec<El> = files
                .iter()
                .map(|file| {
                    let image = s.images.project_icon(dir, file);
                    let tile = row()
                        .key(format!("icon-{file}"))
                        .size(44.0, 44.0)
                        .center()
                        .radius(7.0)
                        .fill(k.c.layer_02)
                        .hover(k.c.hover)
                        .role("button")
                        .label(file.clone())
                        .help(file.clone())
                        .on_press(pick(Some(file.clone())))
                        .children(image.map(|image| el().size(28.0, 28.0).pixels_fit(image.pixels(), rune::SurfaceFit::Fit)));
                    if current == Some(file.as_str()) { tile.border(2.0, k.c.text_accent) } else { tile }
                })
                .collect();
            let mut rows = Vec::new();
            let mut tiles = tiles.into_iter().peekable();
            while tiles.peek().is_some() {
                rows.push(row().gap(6.0).children(tiles.by_ref().take(6).collect::<Vec<_>>()));
            }
            col().gap(6.0).max_h(300.0).scroll(ScrollSpec { stick_bottom: false }).children(rows)
        }
    };
    let none = current.map(|_| crate::theme::button("No icon").variant(ButtonVariant::Ghost).on_press(pick(None)).build(k));
    let body = col().w(340.0).padding(12.0).gap(8.0).items_start().child(content).children(none);
    let picker = crate::ui::popover(k, body).modal(true, |s: &mut Comet| s.settings.icon_picker = None);
    layer.push(rune_kit::popover::anchored(k, picker, &key, rune_kit::Placement::BottomEnd, 6.0));
    trigger
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let messages = serde_json::json!([
            { "type": "settings", "settings": { "appearance": { "theme": "dark", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": { "claude": { "model": "default", "effort": null, "permissionMode": "auto" } }, "projects": { "/code/web": { "color": "blue", "icon": "web.png" } } } },
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix login", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    #[test]
    fn opening_a_page_reads_what_it_shows_and_showing_a_tab_closes_settings() {
        let mut s = comet();
        s.open_settings("providers");
        assert!(s.sent().iter().any(|m| m["type"] == "agents.get"));
        s.edit(|w| w.show_tab("t"));
        assert_eq!(s.workspace.settings_page, None);
    }

    #[test]
    fn a_project_shows_its_saved_name_and_fonts_fall_back_to_macos_s_own() {
        let mut s = comet();
        assert_eq!(s.account.project_label("/code/web"), "web");
        assert_eq!(s.account.project_color("/code/web"), Some("blue"));
        let (sans, mono) = crate::theme::FAMILIES;
        assert_eq!(s.account.font_families(), (sans.to_owned(), mono.to_owned()));
        let settings = s.account.settings.as_mut().unwrap();
        settings.projects.get_mut("/code/web").unwrap().name = Some("Web".into());
        settings.appearance.ui_font = "Avenir".into();
        assert_eq!(s.account.project_label("/code/web"), "Web");
        assert_eq!(s.account.font_families().0, format!("Avenir, {sans}"));
    }

    #[test]
    fn the_colour_theme_starts_as_comet_and_a_flavour_sets_its_theme_and_mode_in_one_change() {
        let mut s = comet();
        assert_eq!(s.account.color_theme(), ColorTheme::Comet);
        s.set_look(ColorTheme::Verdigris, ThemeChoice::Light);
        assert_eq!((s.account.color_theme(), s.account.theme()), (ColorTheme::Verdigris, ThemeChoice::Light), "at once");
        let sent = s.sent();
        let changes: Vec<_> = sent.iter().filter(|m| m["type"] == "settings.update").collect();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0]["change"], json!({ "appearance": { "colorTheme": "verdigris", "theme": "light" } }));
    }

    #[test]
    fn an_agent_says_why_it_shows_no_plan_usage() {
        let mut s = comet();
        let agents = json!({ "type": "agents", "agents": [{ "id": "antigravity", "name": "Antigravity", "state": "ready", "features": [], "models": [], "usageProblem": "Sign in to Antigravity to see your plan usage." }] });
        s.receive(Event::Message(serde_json::from_value(agents).unwrap())).unwrap();
        s.open_settings("providers");
        s.status = crate::shell::CoreState::Ready;
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        for words in ["Plan usage", "Sign in to Antigravity to see your plan usage."] {
            assert!(texts.iter().any(|t| t == words), "{words:?} shows in {texts:?}");
        }

        let missing = json!({ "type": "agents", "agents": [{ "id": "antigravity", "name": "Antigravity", "state": "missing", "problem": "Install Antigravity.", "features": [], "models": [], "usageProblem": "agy could not read your plan usage." }] });
        let mut s2 = comet();
        s2.receive(Event::Message(serde_json::from_value(missing).unwrap())).unwrap();
        s2.open_settings("providers");
        s2.status = crate::shell::CoreState::Ready;
        let mut rt2 = rune::Runtime::new(s2, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt2.frame(0.0);
        let texts2: Vec<String> = rt2.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(!texts2.iter().any(|t| t == "Plan usage"), "missing agent must hide usageProblem: {texts2:?}");
    }

    #[test]
    fn a_skill_job_runs_alone_and_ends_when_the_skills_come_back() {
        let mut s = comet();
        s.run_skill_job(ClientMessage::SkillRemove { names: vec!["animate".into(), "gestures".into()] });
        s.run_skill_job(ClientMessage::SkillsUpdate { source: None });
        let sent = s.sent();
        assert!(sent.iter().any(|m| *m == json!({ "type": "skill.remove", "names": ["animate", "gestures"] })));
        assert!(!sent.iter().any(|m| m["type"] == "skills.update"), "a second job waits for the first");

        s.take_skills(Vec::new(), None);
        assert!(s.settings.skill_job.is_none());
    }

    #[test]
    fn the_follow_ups_menu_shows_both_choices() {
        let mut s = comet();
        s.open_settings("providers");
        s.settings.open_select = Some("follow-ups".into());
        let widths = crate::shell::select_label_widths(s, "follow-ups");
        assert_eq!(widths.len(), 2);
        assert!(widths.iter().all(|w| *w > 0.0), "each choice's label draws: {widths:?}");
    }

    use crate::keyboard::tests::{click, get, message, press, run, settle, type_words, window};
    use rune::{Key, Runtime};

    type Way = (&'static str, fn(&mut Runtime<Comet>));

    fn on_page(page: &str) -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.open_settings(page));
        settle(&mut rt);
        get(&mut rt, reviews());
        rt
    }

    fn reviews() -> Event {
        let setting = |key: &str, title: &str, kind: &str| json!({ "key": key, "title": title, "type": kind });
        let plugin = json!({ "name": "reviews", "kind": "installed", "source": "github:a/reviews", "update": "1.1.0", "everywhere": true, "projects": [], "settings": [setting("repo", "Repository", "string"), setting("context", "Extra context", "text"), setting("drafts", "Show drafts", "boolean")], "values": {}, "missing": [] });
        message(json!({ "type": "plugins", "plugins": [plugin] }))
    }

    fn press_on(rt: &mut Runtime<Comet>, label: &str) {
        let place = |rt: &Runtime<Comet>| rt.elements().into_iter().rev().find(|e| !e.inert && !e.exiting && e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows")).rect;
        if place(rt)[1] > 700.0 {
            rt.wheel(700.0, 500.0, -400.0);
            settle(rt);
        }
        let [x, y, w, h] = place(rt);
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        settle(rt);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(rt);
    }

    fn typing(page: &str, field: &str, words: &str) -> Runtime<Comet> {
        let mut rt = on_page(page);
        press_on(&mut rt, field);
        type_words(&mut rt, words);
        assert!(saves(&rt).is_empty(), "{field}: nothing is saved while the user types");
        rt
    }

    fn saves(rt: &Runtime<Comet>) -> Vec<serde_json::Value> {
        requests(rt).into_iter().map(|(_, save)| save).collect()
    }

    /// Each save, with the id its refusal names.
    fn requests(rt: &Runtime<Comet>) -> Vec<(Option<String>, serde_json::Value)> {
        let saves = rt.state.sent().into_iter().filter(|m| ["settings.update", "plugin.setting", "plugin.add", "skill.add"].contains(&m["type"].as_str().unwrap()));
        saves.map(|mut m| (m.as_object_mut().unwrap().remove("reqId").map(|id| id.as_str().unwrap().to_owned()), m)).collect()
    }

    fn text_settings() -> [(&'static str, &'static str, serde_json::Value); 5] {
        [
            ("appearance", "Interface font", json!({ "type": "settings.update", "change": { "appearance": { "uiFont": "Ava" } } })),
            ("appearance", "Code font", json!({ "type": "settings.update", "change": { "appearance": { "codeFont": "Ava" } } })),
            ("projects", "Project name", json!({ "type": "settings.update", "change": { "project": { "dir": "/code/y", "merge": { "name": "Ava" } } } })),
            ("plugins", "Repository", json!({ "type": "plugin.setting", "name": "reviews", "key": "repo", "value": "Ava" })),
            ("plugins", "Extra context", json!({ "type": "plugin.setting", "name": "reviews", "key": "context", "value": "Ava" })),
        ]
    }

    #[test]
    fn a_text_setting_saves_once_however_the_user_leaves_its_field() {
        let ways: [Way; 8] = [
            ("Enter", |rt| press(rt, Key::Enter)),
            ("Tab", |rt| press(rt, Key::Tab)),
            ("a click elsewhere", |rt| {
                rt.pointer_down(1200.0, 780.0);
                rt.pointer_up(1200.0, 780.0);
                settle(rt);
            }),
            ("another page", |rt| click(rt, "settings-core")),
            ("Back", |rt| click(rt, "settings-back")),
            ("Escape", |rt| press(rt, Key::Escape)),
            ("a tab", |rt| click(rt, "tab-u")),
            ("⌘W", |rt| run(rt, crate::shell::commands::close_tab)),
        ];
        for (page, field, expected) in text_settings() {
            for (way, leave) in ways {
                let mut rt = typing(page, field, "Ava");
                leave(&mut rt);
                assert_eq!(saves(&rt), std::slice::from_ref(&expected), "{field}: {way}");
                rt.update(|s, _| s.close_settings());
                rt.update(|s, _| s.open_settings(page));
                settle(&mut rt);
                assert!(saves(&rt).is_empty(), "{field}: {way} saves it once");
            }
        }
    }

    #[test]
    fn text_the_core_refuses_stays_and_saves_on_the_next_try() {
        let elsewhere: Way = ("leaving the field", |rt| {
            rt.pointer_down(1200.0, 780.0);
            rt.pointer_up(1200.0, 780.0);
            settle(rt);
        });
        let enter: Way = ("Enter", |rt| press(rt, Key::Enter));
        for (page, field, expected) in text_settings() {
            for (first, save) in [elsewhere, enter] {
                for (close, reopen_first) in [(false, false), (true, false), (true, true)] {
                    for (again, retry) in [elsewhere, enter] {
                        let case = format!("{field}: {first}, closed: {close}, opened again before the refusal: {reopen_first}, then {again}");
                        let mut rt = typing(page, field, "Ava");
                        save(&mut rt);
                        if close {
                            click(&mut rt, "settings-back");
                        }
                        let [(id, sent)] = &requests(&rt)[..] else { panic!("{case}: one save") };
                        assert_eq!(sent, &expected, "{case}");
                        if reopen_first {
                            reopen(&mut rt, page);
                        }
                        get(&mut rt, message(json!({ "type": "error", "message": "The disk is full.", "reqId": id })));
                        if close && !reopen_first {
                            reopen(&mut rt, page);
                        }
                        assert!(saves(&rt).is_empty(), "{case}: it waits for the user");
                        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("Ava")), "{case}: the text stays");
                        press_on(&mut rt, field);
                        assert!(saves(&rt).is_empty(), "{case}: it waits for the user");
                        retry(&mut rt);
                        assert_eq!(saves(&rt), std::slice::from_ref(&expected), "{case}");
                    }
                }
            }
        }
    }

    fn reopen(rt: &mut Runtime<Comet>, page: &str) {
        rt.update(|s, _| s.open_settings(page));
        settle(rt);
        if page == "plugins" {
            get(rt, reviews());
        }
    }

    fn done(rt: &mut Runtime<Comet>, req_id: &Option<String>) {
        get(rt, message(json!({ "type": "done", "reqId": req_id.as_ref().expect("the request has an id") })));
    }

    fn shows(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| !e.exiting && e.text.as_deref() == Some(words))
    }

    fn core_without(feature: &str) -> Event {
        let mut info = crate::shell::local_core();
        info.features.retain(|f| f != feature);
        Event::Ready(info)
    }

    #[test]
    fn a_save_the_lost_connection_never_answered_is_sent_again() {
        for (page, field, expected) in text_settings() {
            for close in [false, true] {
                for answered in [false, true] {
                    let case = format!("{field}, closed: {close}, answered: {answered}");
                    let mut rt = typing(page, field, "Ava");
                    click(&mut rt, if close { "settings-back" } else { "settings-core" });
                    let [(id, sent)] = &requests(&rt)[..] else { panic!("{case}: one save") };
                    assert_eq!(sent, &expected, "{case}");
                    if answered {
                        done(&mut rt, id);
                    }
                    get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
                    back(&mut rt, json!({}));
                    assert_eq!(saves(&rt), if answered { vec![] } else { vec![expected.clone()] }, "{case}");
                }
            }
        }
    }

    #[test]
    fn a_plugin_job_lasts_until_its_own_answer() {
        for refused in [false, true] {
            let mut rt = typing("plugins", "Repository", "Ava");
            press_on(&mut rt, "Show drafts");
            let [(text, _), (switch, _)] = &requests(&rt)[..] else { panic!("the text and the switch") };
            get(&mut rt, reviews());
            done(&mut rt, text);
            assert!(shows(&rt, "Saving…"), "the plugins and the answer were for the text");
            click(&mut rt, "settings-back");
            reopen(&mut rt, "plugins");
            assert!(shows(&rt, "Saving…"), "it goes on while Settings is closed");
            if refused {
                get(&mut rt, message(json!({ "type": "error", "message": "The disk is full.", "reqId": switch })));
            } else {
                done(&mut rt, switch);
            }
            assert!(!shows(&rt, "Saving…"), "refused: {refused}");
        }
    }

    #[test]
    fn a_plugin_job_the_connection_cut_off_ends() {
        let mut rt = on_page("plugins");
        press_on(&mut rt, "Show drafts");
        assert_eq!(saves(&rt).len(), 1);
        assert!(shows(&rt, "Saving…"));
        get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
        back(&mut rt, json!({}));
        assert!(!shows(&rt, "Saving…"), "no answer can come");
    }

    #[test]
    fn text_the_core_has_gives_way_to_what_another_client_saves() {
        let mut rt = typing("projects", "Project name", "Ava");
        press(&mut rt, Key::Tab);
        let id = requests(&rt).remove(0).0;
        answer(&mut rt, json!({ "name": "Ava" }));
        done(&mut rt, &id);
        answer(&mut rt, json!({ "name": "Bo" }));
        assert!(shows(&rt, "Bo") && !shows(&rt, "Ava"));
    }

    #[test]
    fn nothing_waits_for_an_answer_from_a_core_that_sends_none() {
        for (page, field, expected) in text_settings() {
            let mut rt = window();
            back_to(&mut rt, core_without(REQUEST_DONE), json!({}));
            reopen(&mut rt, page);
            press_on(&mut rt, field);
            type_words(&mut rt, "Ava");
            click(&mut rt, "settings-core");
            assert_eq!(saves(&rt), [expected], "{field}");
            get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
            back(&mut rt, json!({}));
            assert!(saves(&rt).is_empty(), "{field}: no answer was due");
        }
        let mut rt = window();
        back_to(&mut rt, core_without(REQUEST_DONE), json!({}));
        reopen(&mut rt, "plugins");
        press_on(&mut rt, "Show drafts");
        assert!(shows(&rt, "Saving…"));
        get(&mut rt, settings_of(json!({})));
        assert!(shows(&rt, "Saving…"), "another setting was saved");
        get(&mut rt, reviews());
        assert!(!shows(&rt, "Saving…"));
    }

    #[test]
    fn a_field_left_as_it_was_saves_nothing() {
        for (page, field, _) in text_settings() {
            let mut rt = on_page(page);
            press_on(&mut rt, field);
            press(&mut rt, Key::Left);
            type_words(&mut rt, "a");
            press(&mut rt, Key::Backspace);
            press(&mut rt, Key::Enter);
            click(&mut rt, "settings-core");
            assert!(saves(&rt).is_empty(), "{field}");
        }
    }

    #[test]
    fn text_typed_as_the_connection_goes_saves_when_the_core_is_back() {
        let ways: [(&str, bool); 2] = [("Settings stay open", true), ("a tab closes Settings", false)];
        for (page, field, expected) in text_settings() {
            for (way, open) in ways {
                let mut rt = typing(page, field, "Ava");
                get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
                if !open {
                    click(&mut rt, "tab-u");
                }
                assert!(saves(&rt).is_empty(), "{field}, {way}: no core takes it");
                back(&mut rt, json!({}));
                if open {
                    assert!(saves(&rt).is_empty(), "{field} has the keyboard again, with its text");
                    click(&mut rt, "settings-core");
                }
                assert_eq!(saves(&rt), std::slice::from_ref(&expected), "{field}, {way}");
            }
        }
    }

    #[test]
    fn enter_before_the_core_s_settings_are_here_keeps_the_text_to_save_later() {
        for (page, field, expected) in text_settings() {
            let mut rt = typing(page, field, "Ava");
            for event in [Event::Reconnecting { reason: "restarting".into(), attempt: 1 }, Event::Ready(crate::shell::local_core())] {
                get(&mut rt, event);
                press(&mut rt, Key::Enter);
                assert!(saves(&rt).is_empty(), "{field}: no settings from this core yet");
            }
            back(&mut rt, json!({}));
            click(&mut rt, "settings-core");
            assert_eq!(saves(&rt), [expected], "{field}");
        }
    }

    fn back(rt: &mut Runtime<Comet>, projects: serde_json::Value) {
        back_to(rt, Event::Ready(crate::shell::local_core()), projects);
    }

    fn back_to(rt: &mut Runtime<Comet>, core: Event, projects: serde_json::Value) {
        get(rt, core);
        assert!(saves(rt).is_empty(), "the core's settings come first");
        get(rt, settings_of(projects));
        let tabs = rt.state.workspace.tabs.clone();
        get(rt, Event::Message(CoreMessage::Tabs { tabs, active: Some("t".into()) }));
    }

    #[test]
    fn a_name_that_waited_for_a_core_that_cannot_merge_keeps_the_color_another_client_set_meanwhile() {
        let mut rt = typing("projects", "Project name", "Ava");
        get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
        click(&mut rt, "tab-u");
        back_to(&mut rt, core_without(PROJECT_MERGE), json!({ "/code/y": { "color": "green" } }));
        assert_eq!(saves(&rt), [json!({ "type": "settings.update", "change": { "project": { "dir": "/code/y", "settings": { "name": "Ava", "color": "green" } } } })]);
    }

    /// What the core sends after each save it takes, in order.
    fn answer(rt: &mut Runtime<Comet>, project: serde_json::Value) {
        get(rt, settings_of(json!({ "/code/y": project })));
    }

    fn settings_of(projects: serde_json::Value) -> Event {
        message(json!({ "type": "settings", "settings": { "appearance": { "theme": "dark", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": projects } }))
    }

    fn project_changes(rt: &Runtime<Comet>) -> Vec<serde_json::Value> {
        saves(rt).into_iter().map(|save| save["change"]["project"].clone()).collect()
    }

    fn click_at_once(rt: &mut Runtime<Comet>, label: &str) {
        let [x, y, w, h] = rt.elements().into_iter().rev().find(|e| !e.exiting && e.label.as_deref() == Some(label)).unwrap().rect;
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(rt);
    }

    #[test]
    fn a_project_change_names_only_its_own_field() {
        let merge = |fields: serde_json::Value| json!({ "dir": "/code/y", "merge": fields });
        let (name, color) = (json!({ "name": "Ava" }), json!({ "color": "green" }));
        for (click_on, first, second) in [(click_at_once as fn(&mut Runtime<Comet>, &str), &color, &name), (press_on, &name, &color)] {
            let mut rt = typing("projects", "Project name", "Ava");
            click_on(&mut rt, "green");
            assert_eq!(project_changes(&rt), [merge(first.clone()), merge(second.clone())]);
            answer(&mut rt, first.clone());
            answer(&mut rt, json!({ "name": "Ava", "color": "green" }));
            assert!(shows(&rt, "Ava") && rt.state.account.project_color("/code/y") == Some("green"));
        }

        let mut rt = on_page("projects");
        answer(&mut rt, json!({ "name": "Y", "color": "blue", "icon": "web.png" }));
        clear_name(&mut rt);
        clear_icon(&mut rt);
        assert_eq!(project_changes(&rt), [merge(json!({ "name": null })), merge(json!({ "icon": null }))]);
    }

    #[test]
    fn a_core_that_cannot_merge_gets_a_project_s_settings_whole() {
        let changes: [(Way, serde_json::Value); 3] = [
            (("no name", clear_name), json!({ "color": "blue", "icon": "web.png" })),
            (("a color", |rt| press_on(rt, "green")), json!({ "name": "Y", "color": "green", "icon": "web.png" })),
            (("no icon", clear_icon), json!({ "name": "Y", "color": "blue" })),
        ];
        for ((way, change), settings) in changes {
            let mut rt = window();
            back_to(&mut rt, core_without(PROJECT_MERGE), json!({ "/code/y": { "name": "Y", "color": "blue", "icon": "web.png" } }));
            reopen(&mut rt, "projects");
            change(&mut rt);
            assert_eq!(project_changes(&rt), [json!({ "dir": "/code/y", "settings": settings })], "{way}");
        }
    }

    fn clear_name(rt: &mut Runtime<Comet>) {
        press_on(rt, "Project name");
        press(rt, Key::Backspace);
        press(rt, Key::Enter);
    }

    fn clear_icon(rt: &mut Runtime<Comet>) {
        press_on(rt, "Change");
        press_on(rt, "No icon");
    }

    #[test]
    fn a_plugin_switch_works_on_the_click_that_leaves_a_text_field() {
        let mut rt = typing("plugins", "Repository", "Ava");
        press_on(&mut rt, "Show drafts");
        let keys: Vec<_> = saves(&rt).into_iter().map(|m| m["key"].clone()).collect();
        assert_eq!(keys, ["repo", "drafts"]);
    }

    #[test]
    fn a_broken_plugins_file_shows_what_is_wrong_in_place_of_the_list() {
        let mut rt = window();
        rt.update(|s, _| s.open_settings("plugins"));
        settle(&mut rt);
        assert!(shows(&rt, "Reading the plugins…"));
        let problem = "/Users/me/.comet/plugins.json is not valid JSON, so no plugin is on.";
        get(&mut rt, message(json!({ "type": "plugins", "plugins": [], "problem": problem })));
        assert!(shows(&rt, problem));
        assert!(!shows(&rt, "Reading the plugins…") && !shows(&rt, "No plugins yet."));
        get(&mut rt, message(json!({ "type": "plugins", "plugins": [] })));
        assert!(!shows(&rt, problem) && shows(&rt, "No plugins yet."));
    }

    #[test]
    fn a_plugin_job_says_what_it_does_until_it_is_done() {
        let jobs: [Way; 5] = [
            ("Installing a/b…", |rt| {
                press_on(rt, "Plugin source");
                type_words(rt, "a/b");
                press_on(rt, "Install");
            }),
            ("Removing reviews…", |rt| {
                press_on(rt, "Remove");
                press_on(rt, "Remove");
            }),
            ("Updating reviews…", |rt| press_on(rt, "Update to 1.1.0")),
            ("Turning reviews off…", |rt| press_on(rt, "Some projects")),
            ("Saving…", |rt| press_on(rt, "Show drafts")),
        ];
        for (words, start) in jobs {
            let mut rt = on_page("plugins");
            assert!(!shows(&rt, words), "{words}");
            start(&mut rt);
            let id = rt.state.sent().iter().find_map(|m| m["reqId"].as_str().map(str::to_owned));
            get(&mut rt, reviews());
            assert!(shows(&rt, words), "{words}");
            done(&mut rt, &id);
            assert!(!shows(&rt, words), "{words}");
        }
    }

    #[test]
    fn an_install_field_waits_for_enter_or_its_button() {
        for (page, field, kind) in [("plugins", "Plugin source", "plugin.add"), ("skills", "Skill source", "skill.add")] {
            for how in ["Enter", "Install"] {
                let mut rt = typing(page, field, "a/b");
                click(&mut rt, "settings-core");
                click(&mut rt, &format!("settings-{page}"));
                assert!(saves(&rt).is_empty(), "{field}: leaving installs nothing");
                press_on(&mut rt, if how == "Enter" { field } else { how });
                if how == "Enter" {
                    press(&mut rt, Key::Enter);
                }
                assert_eq!(saves(&rt), [json!({ "type": kind, "source": "a/b" })], "{field}: {how}");
            }
        }
    }

    #[test]
    fn escape_closes_an_open_form_before_settings_whatever_has_the_keyboard() {
        let mcp: Way = ("mcp", |rt| rt.update(|s, _| s.open_mcp_form(None)));
        let rename: Way = ("devices", |rt| {
            let state = json!({ "type": "devices.state", "state": { "enabled": false, "stayAwakePluggedIn": false, "listening": false, "port": 1, "addresses": [], "tailscale": { "available": false, "ips": [] }, "devices": [{ "id": "d1", "name": "iPad", "addedAt": 1.0, "connected": false }] } });
            get(rt, message(state));
            press_on(rt, "Rename iPad");
        });
        for (page, open) in [mcp, rename] {
            let field = if page == "mcp" { "Name" } else { "Rename device" };
            for in_field in [true, false] {
                let mut rt = on_page(page);
                open(&mut rt);
                settle(&mut rt);
                if in_field {
                    press_on(&mut rt, field);
                } else {
                    rt.update(|_, tx| tx.blur());
                }
                let shows = |rt: &Runtime<Comet>| rt.elements().iter().any(|e| !e.exiting && e.label.as_deref() == Some(field));
                assert!(shows(&rt));
                press(&mut rt, Key::Escape);
                assert!(!shows(&rt), "{page}, in the field: {in_field}");
                assert_eq!(rt.state.workspace.settings_page.as_deref(), Some(page), "in the field: {in_field}");
                press(&mut rt, Key::Escape);
                assert_eq!(rt.state.workspace.settings_page, None, "{page}, in the field: {in_field}");
            }
        }
    }

    #[test]
    fn a_form_on_another_page_does_not_take_escape() {
        let mut rt = on_page("mcp");
        rt.update(|s, _| s.open_mcp_form(None));
        click(&mut rt, "settings-core");
        press(&mut rt, Key::Escape);
        assert_eq!(rt.state.workspace.settings_page, None);
    }

    #[test]
    fn an_open_form_keeps_its_text_through_another_page_and_a_lost_connection() {
        let mut rt = on_page("mcp");
        rt.update(|s, _| s.open_mcp_form(None));
        settle(&mut rt);
        press_on(&mut rt, "Name");
        type_words(&mut rt, "linear");
        click(&mut rt, "settings-core");
        click(&mut rt, "settings-mcp");
        get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
        press(&mut rt, Key::Escape);
        get(&mut rt, Event::Ready(crate::shell::local_core()));
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("linear")), "the name is still there");
    }

    fn gone(rt: &mut Runtime<Comet>) {
        get(rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
    }

    #[test]
    fn an_install_the_connection_cut_off_can_be_sent_again() {
        for (page, field, kind) in [("plugins", "Plugin source", "plugin.add"), ("skills", "Skill source", "skill.add")] {
            for later in [None, Some("c/d")] {
                let mut rt = typing(page, field, "a/b");
                press_on(&mut rt, "Install");
                let install = json!({ "type": kind, "source": "a/b" });
                assert_eq!(saves(&rt), std::slice::from_ref(&install), "{page}");
                if let Some(words) = later {
                    press_on(&mut rt, field);
                    type_words(&mut rt, words);
                }
                gone(&mut rt);
                back(&mut rt, json!({}));
                press_on(&mut rt, "Install");
                assert_eq!(saves(&rt), [json!({ "type": kind, "source": later.unwrap_or("a/b") })], "{page}: the core answers a lost request never");
            }
        }
    }

    #[test]
    fn a_server_the_connection_cut_off_can_be_saved_again() {
        let mut rt = on_page("mcp");
        rt.update(|s, _| s.open_mcp_form(None));
        settle(&mut rt);
        press_on(&mut rt, "Name");
        type_words(&mut rt, "linear");
        let save = |rt: &mut Runtime<Comet>| {
            press_on(rt, "Save");
            rt.state.sent().into_iter().filter(|m| m["type"] == "mcp.server.save").map(|m| m["name"].clone()).collect::<Vec<_>>()
        };
        assert_eq!(save(&mut rt), ["linear"]);
        gone(&mut rt);
        back(&mut rt, json!({}));
        assert_eq!(save(&mut rt), ["linear"]);
    }

    #[test]
    fn each_page_reads_what_it_shows_again_once_the_core_is_back() {
        for (page, kind) in [("providers", "agents.get"), ("skills", "skills.get"), ("mcp", "mcp.servers.get"), ("plugins", "plugins.get"), ("devices", "devices.get")] {
            let mut rt = on_page(page);
            gone(&mut rt);
            let _ = rt.state.sent();
            get(&mut rt, Event::Ready(crate::shell::local_core()));
            assert!(rt.state.sent().iter().any(|m| m["type"] == kind), "{page}");
        }
    }

    #[test]
    fn the_projects_page_says_when_there_are_none() {
        let texts = |rt: &Runtime<Comet>| rt.elements().into_iter().filter_map(|e| e.text).collect::<Vec<_>>();
        let mut rt = on_page("projects");
        assert!(!texts(&rt).contains(&"No projects yet.".to_owned()));
        assert!(texts(&rt).iter().any(|t| t.contains("color of the project's letter")));
        rt.update(|s, _| {
            s.edit(|w| w.tabs.clear());
            s.open_settings("projects");
        });
        settle(&mut rt);
        assert!(texts(&rt).contains(&"No projects yet.".to_owned()));
    }
}
