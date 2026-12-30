
use crate::file_search::FileSearch;
use crate::format;
use crate::protocol::{ClientMessage, ColorTheme, ThemeChoice, ThreadSummary};
use crate::shell::{self, Comet, commands::keys};
use crate::workspace::Place;
use rune::{El, Key, KeyEvent, TextEdit, Tx, col, icon, row, text, text_input};
use rune_kit::{Keybind, Kit};
use rune_theme_opencode::icons as ic;

const RECENT_THREADS: usize = 20;
const FOUND_THREADS: usize = 100;
const WIDTH: f32 = 576.0;
const TOP: f32 = 0.14;
const LIST_MAX: f32 = 302.0;
const RADIUS: f32 = 12.0;
const ROW_HEIGHT: f32 = 36.0;
const ROW_RADIUS: f32 = 8.125;
const THEME: &str = "theme";

#[derive(Clone, Debug, PartialEq)]
pub enum Page {
    Threads(String),
    Files(String),
    NewSessionIn,
    SearchThreadsIn,
    Setups,
    Panels,
    Themes,
    Modes,
    Settings,
    Input(String, String, String),
}

impl Page {
    fn title(&self, account: &crate::account::Account) -> String {
        match self {
            Page::Threads(project) => format!("Threads in {}", account.project_label(project)),
            Page::Files(project) => format!("Search files in {}", account.project_label(project)),
            Page::NewSessionIn => "New thread in".into(),
            Page::SearchThreadsIn => "Search threads in".into(),
            Page::Setups => "Open setup".into(),
            Page::Panels => "Open panel".into(),
            Page::Themes => "Change theme".into(),
            Page::Modes => "Change mode".into(),
            Page::Settings => "Open settings".into(),
            Page::Input(_, _, prompt) => prompt.clone(),
        }
    }
}

#[derive(Clone)]
enum Action {
    Run(fn(&mut Comet, &mut Tx)),
    Open(Page),
    Tab(String),
    Thread(ThreadSummary),
    File(String, String),
    NewSessionIn(String),
    Setup(String, String, String),
    Panel(String),
    Command(String, Option<String>),
    Look(ColorTheme, ThemeChoice),
    Mode(ThemeChoice),
    Settings(&'static str),
}

#[derive(Clone)]
struct Entry {
    section: String,
    title: String,
    detail: Option<String>,
    icon: Option<&'static rune::Icon>,
    file_icon: Option<&'static rune::Icon>,
    project: Option<String>,
    shortcut: Option<&'static str>,
    also: &'static str,
    checked: bool,
    terms: Vec<Term>,
    action: Action,
}

impl Entry {
    fn new(section: &str, title: impl Into<String>, action: Action) -> Entry {
        Entry { section: section.into(), title: title.into(), detail: None, icon: None, file_icon: None, project: None, shortcut: None, also: "", checked: false, terms: Vec::new(), action }
    }
}

#[derive(Clone)]
struct Term {
    label: &'static str,
    text: String,
    link: Option<String>,
}

impl Term {
    fn matches(&self, word: &str) -> bool {
        crate::search::contains(&self.text, word) || self.link.as_deref().is_some_and(|link| crate::search::names_link(word, link))
    }
}

fn thread_terms(thread: &ThreadSummary) -> Vec<Term> {
    let branch = thread.branch.iter().map(|b| Term { label: "Branch", text: b.clone(), link: None });
    let pr = thread.pr.iter().map(|pr| Term { label: "PR", text: format!("#{} {}", pr.number, pr.title), link: Some(pr.url.clone()) });
    branch.chain(pr).collect()
}

#[derive(Default)]
pub struct Palette {
    open: bool,
    start: usize,
    pages: Vec<Page>,
    query: TextEdit,
    /// Rune calls `on_edit` for every key the field sees, the arrows too, so the reset can't sit there.
    typed: String,
    active: usize,
    moved: bool,
    pick_waiting: Option<String>,
    files: FileSearch,
    setups_req: Option<String>,
    read_threads: bool,
}

impl Palette {
    pub fn is_open(&self) -> bool {
        self.open
    }
}

impl Comet {
    pub fn toggle_palette(&mut self, pages: Vec<Page>, tx: &mut Tx) {
        if self.palette.open && self.palette.pages[..self.palette.start] == pages[..] {
            self.palette = Palette::default();
            return;
        }
        self.show_palette(pages);
        tx.focus("palette-input", false);
    }

    pub fn show_palette(&mut self, pages: Vec<Page>) {
        for page in &pages {
            self.load_page(page);
        }
        let setups_req = if let Some(project) = self.workspace.project() {
            let req_id = self.next_req_id();
            self.tell(ClientMessage::ProjectGet { project: project.clone(), part: "plugins".into() });
            self.tell(ClientMessage::SetupsGet { project, req_id: Some(req_id.clone()) });
            Some(req_id)
        } else {
            None
        };
        self.palette = Palette { open: true, start: pages.len(), pages, setups_req, ..Palette::default() };
    }

    fn searched_projects(&self) -> Vec<String> {
        let active = self.workspace.project();
        let others = self.workspace.recent.iter().filter(|p| Some(*p) != active.as_ref()).cloned();
        active.clone().into_iter().chain(others).collect()
    }

    fn load_page(&mut self, page: &Page) {
        if let Page::Threads(project) = page {
            self.tell(ClientMessage::ProjectGet { project: project.clone(), part: "threads".into() });
        }
    }

    fn offered(&self) -> Option<&crate::protocol::PluginContributions> {
        self.projects.get(&self.workspace.project()?)?.plugins.as_ref()
    }

    pub fn palette_files_req(&mut self, project: &str, query: &str, paths: &[String], req_id: Option<&str>) {
        self.palette.files.take_req(project, query, paths, req_id);
    }

    pub fn fail_palette_files(&mut self, req_id: &str, reason: &str) -> bool {
        let failed = self.palette.files.fail(req_id, reason);
        if failed {
            self.palette.pick_waiting = None;
        }
        failed
    }

    pub fn forget_palette_files(&mut self) {
        self.palette.files.forget_unanswered();
        self.palette.pick_waiting = None;
    }

    pub fn take_setups_req(&mut self, setups: Vec<crate::protocol::ProjectSetup>, req_id: Option<String>) {
        if let Some(id) = req_id.as_deref()
            && self.palette.setups_req.as_deref() != Some(id)
        {
            return;
        }
        self.plugins.setups = setups;
    }

    pub fn fail_setups_req(&mut self, req_id: &str) -> bool {
        self.palette.setups_req.take_if(|id| id == req_id).is_some()
    }

    fn files_current(&self) -> bool {
        match self.palette.pages.last() {
            Some(Page::Files(project)) => self.palette.files.answered(project, &self.palette.query.text),
            _ => true,
        }
    }

    fn palette_files_failed(&self) -> Option<&str> {
        let Some(Page::Files(project)) = self.palette.pages.last() else { return None };
        self.palette.files.failed(project, &self.palette.query.text)
    }

    pub fn pick_waiting_file(&mut self, tx: &mut Tx) {
        if self.palette.pick_waiting.as_ref() != Some(&self.palette.query.text) || !self.files_current() {
            return;
        }
        self.palette.pick_waiting = None;
        if let Some(entry) = self.matches().into_iter().nth(self.palette.active) {
            self.select(entry, tx);
        }
    }

    fn entries(&self) -> Vec<Entry> {
        let threads = |project: &str| -> Vec<Entry> {
            let summaries = self.projects.get(project).and_then(|p| p.threads.as_ref());
            summaries.into_iter().flatten().map(|t| {
                let mut entry = Entry::new(&self.account.project_label(project), t.title.clone(), Action::Thread(t.clone()));
                entry.detail = Some(format::ago(t.updated_at, format::now_ms()));
                entry.terms = thread_terms(t);
                entry
            }).collect()
        };
        let projects = |action: fn(String) -> Action| -> Vec<Entry> {
            self.workspace.recent.iter().map(|p| {
                let mut entry = Entry::new("Projects", self.account.project_label(p), action(p.clone()));
                entry.project = Some(p.clone());
                entry.detail = Some(self.short_path(p));
                entry
            }).collect()
        };
        let saved = self.account.settings.is_some().then(|| self.account.saved_look());
        let themes = || -> Vec<Entry> {
            ColorTheme::ALL
                .iter()
                .flat_map(|theme| [ThemeChoice::Dark, ThemeChoice::Light].map(|mode| (*theme, mode)))
                .map(|(theme, mode)| {
                    let mut entry = Entry::new("Theme", format!("{} {}", theme.label(), mode.id()), Action::Look(theme, mode));
                    entry.icon = Some(if mode == ThemeChoice::Dark { &crate::icons::MOON } else { &crate::icons::SUN });
                    entry.checked = saved == Some((theme, mode));
                    entry
                })
                .collect()
        };
        let modes = || -> Vec<Entry> {
            ThemeChoice::ALL.iter().map(|t| {
                let mut entry = Entry::new("Mode", t.label(), Action::Mode(*t));
                entry.also = THEME;
                entry.icon = Some(if *t == ThemeChoice::Auto { &ic::MONITOR } else { &ic::APPEARANCE });
                entry.checked = saved.is_some_and(|(_, mode)| mode == *t);
                entry
            }).collect()
        };
        let settings = || -> Vec<Entry> {
            crate::settings::PAGES.iter().map(|(id, title, mark)| {
                let mut entry = Entry::new("Settings", *title, Action::Settings(id));
                entry.icon = Some(*mark);
                entry
            }).collect()
        };
        let active = self.workspace.project();
        let setups = || -> Vec<Entry> {
            self.plugins
                .setups
                .iter()
                .map(|setup| {
                    let mut entry = Entry::new("Setups", setup.title.clone(), Action::Setup(setup.project.clone(), setup.id.clone(), setup.title.clone()));
                    entry.detail = (active.as_ref() != Some(&setup.project)).then(|| self.account.project_label(&setup.project));
                    entry.project = Some(setup.project.clone());
                    entry
                })
                .collect()
        };
        let panels = || -> Vec<Entry> {
            self.offered().map(|o| o.panels.iter().map(|p| {
                let mut entry = Entry::new("Panels", p.title.clone(), Action::Panel(p.id.clone()));
                entry.icon = Some(&crate::icons::PANEL);
                entry
            }).collect()).unwrap_or_default()
        };
        match self.palette.pages.last() {
            Some(Page::Threads(project)) => threads(project),
            Some(Page::Themes) => themes(),
            Some(Page::Modes) => modes(),
            Some(Page::Settings) => settings(),
            Some(Page::Files(_)) if self.palette_files_failed().is_some() => Vec::new(),
            Some(Page::Files(project)) => {
                let files = self.palette.files.last(project);
                files
                    .iter()
                    .map(|path| {
                        let (dir, name) = path.rsplit_once('/').map_or(("", path.as_str()), |(d, n)| (d, n));
                        let mut entry = Entry::new(&self.account.project_label(project), name, Action::File(project.clone(), path.clone()));
                        entry.detail = (!dir.is_empty()).then(|| format!("{dir}/"));
                        entry.file_icon = Some(crate::icons::file_icon(path));
                        entry
                    })
                    .collect()
            }
            Some(Page::NewSessionIn) => projects(Action::NewSessionIn),
            Some(Page::SearchThreadsIn) => projects(|p| Action::Open(Page::Threads(p))),
            Some(Page::Panels) => panels(),
            Some(Page::Input(id, title, _)) => {
                let query = self.palette.query.text.trim().to_owned();
                if query.is_empty() { Vec::new() } else { vec![Entry::new(title, query.clone(), Action::Command(id.clone(), Some(query)))] }
            }
            Some(Page::Setups) => setups(),
            None => {
                let project = self.workspace.project();
                let action = |title: &str, icon: &'static rune::Icon, shortcut: Option<&'static str>, action: Action| {
                    let mut entry = Entry::new("Actions", title, action);
                    entry.icon = Some(icon);
                    entry.shortcut = shortcut;
                    entry
                };
                let panel_open = self.workspace.active_tab().is_some_and(|t| t.panel_open == Some(true));
                let mut root = vec![
                    action("New thread", &ic::PLUS, Some(keys::NEW_SESSION), Action::Run(shell::commands::new_session)),
                    action("New thread in…", &ic::FOLDER_ADD_LEFT, None, Action::Open(Page::NewSessionIn)),
                ];
                if let Some(project) = &project {
                    root.push(action("Search threads", &ic::MAGNIFYING_GLASS, Some(keys::SEARCH_THREADS), Action::Open(Page::Threads(project.clone()))));
                }
                root.push(action("Search threads in…", &ic::MAGNIFYING_GLASS, None, Action::Open(Page::SearchThreadsIn)));
                if let Some(project) = &project {
                    root.push(action("Search files", &ic::MAGNIFYING_GLASS, Some(keys::SEARCH_FILES), Action::Open(Page::Files(project.clone()))));
                }
                root.push(action("Reopen closed tab", &ic::ARROW_UNDO_DOWN, Some(keys::REOPEN_TAB), Action::Run(shell::commands::reopen_tab)));
                root.push(action("Go to terminal", &ic::TERMINAL, Some(keys::TERMINAL), Action::Run(shell::commands::terminal)));
                root.push(action("New terminal", &ic::TERMINAL, None, Action::Run(shell::commands::new_terminal)));
                root.push(action(if panel_open { "Hide panel" } else { "Show panel" }, &crate::icons::PANEL, Some(keys::TOGGLE_PANEL), Action::Run(shell::commands::toggle_panel)));
                root.push(action("Open folder…", &ic::FOLDER, Some(keys::OPEN_FOLDER), Action::Run(shell::commands::open_folder)));
                if !self.plugins.setups.is_empty() {
                    root.push(action("Open setup…", &ic::WORKSPACE, None, Action::Open(Page::Setups)));
                }
                if self.offered().is_some_and(|o| !o.panels.is_empty()) {
                    root.push(action("Open panel…", &crate::icons::PANEL, None, Action::Open(Page::Panels)));
                }
                root.push(action("Reload plugins", &ic::REFRESH, None, Action::Run(shell::commands::reload_plugins)));
                root.push(action("Change theme…", &crate::icons::MOON, None, Action::Open(Page::Themes)));
                root.push(Entry { also: THEME, ..action("Change mode…", &ic::APPEARANCE, None, Action::Open(Page::Modes)) });
                root.push(action("Open settings…", &ic::SETTINGS_GEAR, None, Action::Open(Page::Settings)));
                root.extend(self.offered().into_iter().flat_map(|o| o.commands.iter()).map(|c| {
                    let run = match &c.input {
                        Some(prompt) => Action::Open(Page::Input(c.id.clone(), c.title.clone(), prompt.clone())),
                        None => Action::Command(c.id.clone(), None),
                    };
                    let mut entry = Entry::new("Plugins", c.title.clone(), run);
                    entry.icon = Some(&ic::CODE_SLASH);
                    entry
                }));
                root.extend(self.workspace.tabs.iter().map(|t| {
                    let mut entry = Entry::new("Tabs", t.title.clone(), Action::Tab(t.id.clone()));
                    entry.detail = Some(shell::project_label(self, &t.project));
                    entry.project = Some(t.project.clone());
                    entry
                }));
                if self.palette.query.text.trim().is_empty() {
                    root.extend(project.as_deref().map(threads).unwrap_or_default().into_iter().take(RECENT_THREADS));
                } else {
                    root.extend(modes());
                    root.extend(themes());
                    root.extend(settings());
                    root.extend(projects(Action::NewSessionIn));
                    root.extend(setups());
                    root.extend(panels());
                    let mut seen = std::collections::HashSet::new();
                    root.extend(self.searched_projects().iter().flat_map(|p| threads(p)).filter(|e| match &e.action {
                        Action::Thread(t) => seen.insert((t.agent.clone(), t.id.clone())),
                        _ => true,
                    }));
                }
                root
            }
        }
    }

    fn matches(&self) -> Vec<Entry> {
        let entries = self.entries();
        if matches!(self.palette.pages.last(), Some(Page::Files(_))) {
            return entries;
        }
        let query = &self.palette.query.text;
        let mut threads = 0;
        let capped = self.palette.pages.is_empty();
        entries
            .into_iter()
            .filter_map(|mut e| {
                let haystack = format!("{} {} {} {}", e.title, e.detail.as_deref().unwrap_or(""), e.section, e.also);
                let mut hint = None;
                for w in query.split_whitespace() {
                    if !crate::search::contains(&haystack, w) {
                        let term = e.terms.iter().find(|t| t.matches(w))?;
                        hint.get_or_insert_with(|| format!("{}: {}", term.label, term.text));
                    }
                }
                if hint.is_some() {
                    e.detail = hint;
                }
                Some(e)
            })
            .filter(|e| {
                if !capped || !matches!(e.action, Action::Thread(..)) {
                    return true;
                }
                threads += 1;
                threads <= FOUND_THREADS
            })
            .collect()
    }

    fn select(&mut self, entry: Entry, tx: &mut Tx) {
        if let Action::Open(page) = entry.action {
            self.load_page(&page);
            self.palette.pages.push(page);
            self.show_level(tx);
            return;
        }
        self.palette = Palette::default();
        match entry.action {
            Action::Run(run) => run(self, tx),
            Action::Tab(id) => {
                self.edit(|w| w.show_tab(&id));
            }
            Action::Thread(thread) => self.open_thread(&thread),
            Action::File(project, path) => {
                if let Some(tab) = self.workspace.active.clone() {
                    let absolute = format!("{}/{path}", project.trim_end_matches('/'));
                    self.open_file(&tab, &absolute, None);
                }
            }
            Action::NewSessionIn(project) => {
                self.open_tab(Place::End, project);
            }
            Action::Setup(project, id, title) => self.open_setup(&project, &id, &title),
            Action::Panel(panel) => {
                if let Some(tab) = self.workspace.active.clone() {
                    self.ask_plugin(ClientMessage::PanelOpen { tab_id: tab, panel });
                }
            }
            Action::Command(command, input) => {
                if let Some(tab) = self.workspace.active.clone() {
                    self.ask_plugin(ClientMessage::PluginCommand { tab_id: tab, command, input });
                }
            }
            Action::Look(theme, mode) => self.set_look(theme, mode),
            Action::Mode(mode) => self.set_mode(mode),
            Action::Settings(page) => {
                if self.workspace.settings_page.is_some() {
                    tx.instant();
                }
                self.open_settings(page);
            }
            Action::Open(_) => {}
        }
    }

    fn show_level(&mut self, tx: &mut Tx) {
        self.palette.query = TextEdit::new("");
        self.palette.typed = String::new();
        self.palette.active = self.matches().iter().position(|e| e.checked).unwrap_or(0);
        self.palette.moved = false;
        tx.focus("palette-input", false);
        tx.instant();
    }

    fn palette_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        match event.key {
            Key::Down | Key::Up => {
                let count = self.matches().len();
                if count == 0 {
                    return false;
                }
                self.palette.active = if event.key == Key::Down { (self.palette.active + 1) % count } else { (self.palette.active + count - 1) % count };
                self.palette.moved = true;
                tx.scroll_into_view_in("palette", format!("palette-{}", self.palette.active));
            }
            Key::Enter if !self.files_current() && self.palette_files_failed().is_none() => self.palette.pick_waiting = Some(self.palette.query.text.clone()),
            Key::Enter => {
                if let Some(entry) = self.matches().into_iter().nth(self.palette.active) {
                    self.select(entry, tx);
                }
            }
            Key::Escape | Key::Backspace if self.palette.pages.len() > self.palette.start && (event.key == Key::Escape || self.palette.query.text.is_empty()) => {
                self.palette.pages.pop();
                self.show_level(tx);
            }
            Key::Escape => self.palette = Palette::default(),
            _ => return false,
        }
        true
    }

    // What the page would show before the user moved is only its first row, so it changes nothing yet.
    fn previewed_look(&self) -> Option<(ColorTheme, ThemeChoice)> {
        if !self.palette.moved || !matches!(self.palette.pages.last(), Some(Page::Themes | Page::Modes)) {
            return None;
        }
        match self.matches().get(self.palette.active)?.action {
            Action::Look(theme, mode) => Some((theme, mode)),
            Action::Mode(mode) => Some((self.account.saved_look().0, mode)),
            _ => None,
        }
    }

    pub fn sync_palette(&mut self) -> bool {
        if self.palette.query.text != self.palette.typed {
            self.palette.typed = self.palette.query.text.clone();
            self.palette.active = 0;
            self.palette.moved = true;
        }
        if self.palette.pick_waiting.as_ref().is_some_and(|q| *q != self.palette.query.text) {
            self.palette.pick_waiting = None;
        }
        if self.palette.pages.is_empty() && !self.palette.read_threads && !self.palette.query.text.trim().is_empty() {
            self.palette.read_threads = true;
            for project in self.searched_projects() {
                self.tell(ClientMessage::ProjectGet { project, part: "threads".into() });
            }
        }
        if let Some(Page::Files(project)) = self.palette.pages.last()
            && self.status == shell::CoreState::Ready
            && self.palette.files.unasked(project, &self.palette.query.text)
        {
            let (project, req_id) = (project.clone(), self.next_req_id());
            let search = self.palette.files.ask(&project, &self.palette.query.text, req_id);
            self.tell(search);
        }
        let preview = self.previewed_look();
        std::mem::replace(&mut self.account.preview, preview) != preview
    }
}

fn level_key(pages: &[Page]) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    format!("{:?}", pages.last()).hash(&mut h);
    format!("palette-level-{}-{:x}", pages.len(), h.finish())
}

pub fn palette(s: &Comet, window_height: f32, k: &Kit, layer: &mut Vec<El>) {
    if !s.palette.open {
        return;
    }
    let placeholder = s.palette.pages.last().map_or_else(|| "Search actions, tabs and threads".to_owned(), |p| format!("{}…", p.title(&s.account)));
    let input = text_input(&s.palette.query, rune::TextStyle::new(14.0, 440.0).lh(16.0))
        .key("palette-input")
        .label(placeholder.trim_end_matches('…').to_owned())
        .single_line()
        .w_full()
        .color(k.c.text_base)
        .placeholder(placeholder, k.c.text_faint)
        .caret(k.c.text_base, k.selection())
        .on_edit(|s: &mut Comet| &mut s.palette.query)
        .on_input_key(|s: &mut Comet, event: &KeyEvent, tx| s.palette_key(event, tx));
    let field = row()
        .w_full()
        .h(53.0)
        .gap(12.0)
        .items_center()
        .px(20.0)
        .pb(1.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(icon(&ic::MAGNIFYING_GLASS, crate::icons::SIZE).color(k.c.text_faint))
        .child(input);
    let matches = s.matches();
    let active = s.palette.active.min(matches.len().saturating_sub(1));
    // Sections 16 points apart, their rows a point apart, under 26 point headers. Each level is its own list:
    // with one list for all, Rune would take a row of the last level for the row in its place in the next,
    // and animate one into the other.
    let mut list = col().key(level_key(&s.palette.pages)).w_full().px(8.0).pt(6.0).pb(8.0).gap(1.0);
    let mut section = None;
    for (i, entry) in matches.iter().enumerate() {
        let heading = s.palette.pages.last().map_or_else(|| entry.section.clone(), |p| p.title(&s.account));
        if section.as_ref() != Some(&heading) {
            let top = if section.is_some() { 16.0 } else { 0.0 };
            list = list.child(row().h(26.0).mt(top).items_center().px(10.0).child(text(heading.clone()).font(rune::TextStyle::new(12.0, 440.0).lh(16.0)).color(k.c.text_muted)));
            section = Some(heading);
        }
        list = list.child(entry_row(s, entry, i, i == active, k));
    }
    let empty = matches.is_empty().then(|| {
        let words = match s.palette_files_failed() {
            Some(reason) => reason,
            None if s.palette.query.text.is_empty() => "Nothing to show yet.",
            None => "Nothing matches.",
        };
        col().w_full().px(20.0).py(24.0).center().child(text(words.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint))
    });
    let back = s.palette.pages.len() > s.palette.start;
    let hint = |keys: &[&str], label: &str| row().gap(6.0).items_center().child(Keybind::new(keys).build(k)).child(text(label.to_owned()).font(rune::TextStyle::new(12.0, 440.0).lh(16.0)).color(k.c.text_muted));
    let footer = row()
        .w_full()
        .h(35.0)
        .gap(16.0)
        .items_center()
        .px(16.0)
        .pt(1.0)
        .fill(k.c.text_base.alpha(0.025))
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
        .child(hint(&["↑", "↓"], "Navigate"))
        .child(hint(&["↵"], "Select"))
        .child(hint(&["ESC"], if back { "Back" } else { "Close" }));
    let body = col()
        .key("palette")
        .w(WIDTH)
        .role("dialog")
        .label("Command palette")
        .child(field)
        .child(col().w_full().max_h(LIST_MAX).scroll(rune::ScrollSpec { stick_bottom: false }).child(list).children(empty))
        .child(footer);
    layer.push(rune::el().key("palette-dim").absolute(0.0, 0.0).w_full().h_full().fill(k.c.scrim));
    let body = body.modal(true, |s: &mut Comet| s.palette = Palette::default());
    let surface = k.elevate(body.radius(RADIUS).clip_rounded(RADIUS).fill(k.c.layer_01).border(1.0, crate::theme::outline(k.dark)), &k.elevation.overlay);
    // On a whole point: Rune snaps a filled row to the pixel grid and leaves a clear one where it is, so on a
    // fraction the highlighted row's text sat a pixel off the others' and jumped as the arrows moved it.
    layer.push(col().key("palette-layer").absolute(0.0, 0.0).w_full().pt((TOP * window_height).round()).items_center().child(surface));
}

fn entry_row(s: &Comet, entry: &Entry, index: usize, active: bool, k: &Kit) -> El {
    let lead = match (&entry.project, entry.file_icon, entry.icon) {
        (Some(project), ..) => Some(shell::project_mark(s, project, k)),
        (None, Some(file), _) => Some(icon(file, crate::icons::SIZE)),
        (None, None, Some(mark)) => Some(icon(mark, crate::icons::SIZE).color(k.c.text_faint)),
        _ => None,
    };
    let picked = entry.clone();
    row()
        .key(format!("palette-{index}"))
        .h(ROW_HEIGHT)
        .w_full()
        .gap(12.0)
        .items_center()
        .px(12.0)
        .radius(ROW_RADIUS)
        .fill(if !active { rune::Color::TRANSPARENT } else if k.dark { rune::Color::WHITE.alpha(0.1) } else { k.c.hover })
        .role("option")
        .on_pointer_move_local(move |s: &mut Comet, _, tx| {
            if s.palette.active == index {
                tx.live_only();
            } else {
                s.palette.active = index;
                s.palette.moved = true;
            }
        })
        .on_press(move |s: &mut Comet, tx: &mut Tx| s.select(picked.clone(), tx))
        .children(lead)
        .child(text(entry.title.clone()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate())
        .children(entry.detail.clone().map(|d| text(d).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate()))
        .child(row().grow(1.0))
        .children(entry.shortcut.map(|keys| crate::ui::shortcut(keys, k)))
        .children(entry.checked.then(|| icon(&ic::CHECK, 15.0).color(k.c.text_base)))
        .children(matches!(entry.action, Action::Open(_)).then(|| icon(&ic::OUTLINE_CHEVRON_RIGHT, 15.0).color(k.c.text_faint)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn comet() -> Comet {
        let mut s = Comet::default();
        s.status = shell::CoreState::Ready;
        let messages = serde_json::json!([
            { "type": "recent", "projects": ["/code/web", "/code/api"] },
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix login", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
            { "type": "project", "project": "/code/web", "part": "threads", "value": [{ "id": "s1", "agent": "claude", "title": "Speed up the build", "updatedAt": 0.0, "project": "/code/web" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    fn titles(s: &Comet) -> Vec<String> {
        s.matches().into_iter().map(|e| e.title).collect()
    }

    #[test]
    fn the_root_lists_actions_tabs_and_recent_threads_and_every_word_must_match() {
        let mut s = comet();
        s.show_palette(Vec::new());
        let all = titles(&s);
        assert!(all.contains(&"New thread".to_owned()) && all.contains(&"Fix login".to_owned()) && all.contains(&"Speed up the build".to_owned()));
        s.palette.query = TextEdit::new("build speed");
        assert_eq!(titles(&s), ["Speed up the build"]);
        s.palette.query = TextEdit::new("api");
        assert!(titles(&s).contains(&"api".to_owned()), "a search from the root finds projects too");
    }

    fn with_pull_request() -> Comet {
        let mut s = comet();
        let thread = serde_json::json!({ "type": "project", "project": "/code/api", "part": "threads", "value": [{
            "id": "s2", "agent": "claude", "title": "Untitled session", "branch": "feat/inbox-search", "updatedAt": 0.0, "project": "/code/api",
            "pr": { "number": 123, "title": "Search the inbox", "url": "https://github.com/me/api/pull/123" }
        }] });
        s.receive(Event::Message(serde_json::from_value(thread).unwrap())).unwrap();
        s.show_palette(Vec::new());
        s
    }

    fn untitled(s: &mut Comet, query: &str) -> Option<String> {
        s.palette.query = TextEdit::new(query);
        s.matches().into_iter().find(|e| e.title == "Untitled session").map(|e| e.detail.unwrap_or_default())
    }

    #[test]
    fn a_thread_matches_its_branch_and_says_so() {
        let mut s = with_pull_request();
        assert_eq!(untitled(&mut s, "inbox-search").as_deref(), Some("Branch: feat/inbox-search"));
        assert!(untitled(&mut s, "untitled").is_some_and(|detail| !detail.starts_with("Branch")), "a title match keeps the time");
    }

    #[test]
    fn a_thread_matches_its_pull_request_by_number_title_and_link() {
        let mut s = with_pull_request();
        let hint = Some("PR: #123 Search the inbox".to_owned());
        assert_eq!(untitled(&mut s, "#123"), hint);
        assert_eq!(untitled(&mut s, "inbox search").as_deref(), Some("Branch: feat/inbox-search"), "the first term a word matches names the row");
        assert_eq!(untitled(&mut s, "https://github.com/me/api/pull/123"), hint);
        assert_eq!(untitled(&mut s, "https://github.com/me/api/pull/123/files"), hint, "a link from the pull request's tabs");
        assert_eq!(untitled(&mut s, "github.com/me/api/pull/123/files"), hint, "a link with no scheme");
        assert_eq!(untitled(&mut s, "https://github.com/me/api/pull/1234"), None);
        assert_eq!(untitled(&mut s, "github"), None, "part of a link names none, since every link holds it");
    }

    #[test]
    fn a_thread_shows_once_when_the_active_tab_is_in_a_worktree_of_a_recent_project() {
        let mut s = with_pull_request();
        let messages = serde_json::json!([
            { "type": "tabs", "active": "w", "tabs": [{ "id": "w", "title": "Side", "project": "/wt/api", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] },
            { "type": "project", "project": "/wt/api", "part": "threads", "value": [{ "id": "s2", "agent": "claude", "title": "Untitled session", "updatedAt": 0.0, "project": "/code/api" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        s.palette.query = TextEdit::new("untitled");
        assert_eq!(titles(&s), ["Untitled session"]);
    }

    #[test]
    fn a_search_from_the_root_reads_and_finds_every_recent_project_s_threads() {
        let mut s = with_pull_request();
        assert!(untitled(&mut s, "").is_none(), "before the user types, the root lists only the active project's threads");
        s.palette.query = TextEdit::new("in");
        s.sync_palette();
        s.sync_palette();
        let read: Vec<String> = s.sent().iter().filter(|m| m["type"] == "project.get" && m["part"] == "threads").map(|m| m["project"].as_str().unwrap().to_owned()).collect();
        assert_eq!(read, ["/code/web", "/code/api"], "the first key reads them, once, the active project first");
        assert!(untitled(&mut s, "#123").is_some(), "another project's thread is found");
    }

    #[test]
    fn a_search_ignores_accents_and_full_width_letters() {
        let mut s = comet();
        s.show_palette(Vec::new());
        s.plugins.setups = vec![crate::protocol::ProjectSetup { project: "/code/web".into(), id: "cafe".into(), title: "Café menu".into() }];
        s.palette.query = TextEdit::new("cafe");
        assert!(titles(&s).contains(&"Café menu".to_owned()), "a plain query finds an accented title");
        s.palette.query = TextEdit::new("ｂｕｉｌｄ speed");
        assert_eq!(titles(&s), ["Speed up the build"], "a full-width word matches its plain form");
    }

    #[test]
    fn a_search_from_the_root_finds_setups_which_the_palette_reads_as_it_opens() {
        let mut s = comet();
        s.show_palette(Vec::new());
        assert!(s.sent().iter().any(|m| m["type"] == "setups.get"), "setups are read with the palette, not only with their list");
        let setup = |project: &str, title: &str| crate::protocol::ProjectSetup { project: project.into(), id: title.to_lowercase(), title: title.into() };
        s.plugins.setups = vec![setup("/code/web", "Support inbox"), setup("/code/api", "Support triage")];
        s.palette.query = TextEdit::new("support");
        let found: Vec<(String, Option<String>)> = s.matches().into_iter().map(|e| (e.title, e.detail)).collect();
        assert_eq!(found, [("Support inbox".into(), None), ("Support triage".into(), Some("api".into()))], "another project's setup names its project");
    }

    #[test]
    fn the_files_list_asks_the_core_and_shows_its_answer() {
        let mut s = comet();
        s.show_palette(vec![Page::Files("/code/web".into())]);
        s.palette.query = TextEdit::new("log");
        s.sync_palette();
        assert!(s.sent().iter().any(|m| m["type"] == "files.search" && m["query"] == "log"));
        s.found_files("/code/web".into(), "log".into(), vec!["src/login.ts".into()]);
        assert_eq!(titles(&s), ["login.ts"]);
    }

    #[test]
    fn the_files_list_keeps_its_last_answer_until_the_next_arrives() {
        let mut s = comet();
        s.show_palette(vec![Page::Files("/code/web".into())]);
        s.palette.query = TextEdit::new("log");
        s.sync_palette();
        s.found_files("/code/web".into(), "log".into(), vec!["src/login.ts".into()]);
        s.palette.query = TextEdit::new("logi");
        s.sync_palette();
        assert_eq!(titles(&s), ["login.ts"]);
        s.found_files("/code/web".into(), "logi".into(), vec![]);
        assert!(titles(&s).is_empty());
    }

    fn runtime(s: Comet) -> rune::Runtime<Comet> {
        let mut rt = rune::Runtime::new(s, shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        rt
    }

    fn key(key: Key) -> KeyEvent {
        KeyEvent { key, mods: Default::default() }
    }

    fn found(query: &str, paths: &[&str]) -> Event {
        Event::Message(CoreMessage::FilesFound { project: "/code/web".into(), query: query.into(), paths: paths.iter().map(|p| p.to_string()).collect(), req_id: None })
    }

    fn open_files(s: &Comet) -> Vec<String> {
        s.workspace.active_tab().map(|t| t.files.iter().map(|f| f.path.clone()).collect()).unwrap_or_default()
    }

    #[test]
    fn enter_on_the_last_query_s_files_picks_from_the_answer_to_this_one() {
        let mut rt = runtime(comet());
        rt.update(|s, tx| {
            s.show_palette(vec![Page::Files("/code/web".into())]);
            s.palette.query = TextEdit::new("log");
            s.sync_palette();
            s.receive_in(found("log", &["src/login.ts"]), tx);
            s.palette.query = TextEdit::new("read");
            s.palette_key(&key(Key::Enter), tx);
            s.sync_palette();
        });
        assert!(rt.state.palette.is_open() && open_files(&rt.state).is_empty(), "login.ts is the last query's file, so Enter waits");
        rt.update(|s, tx| s.receive_in(found("read", &["README.md"]), tx));
        assert!(!rt.state.palette.is_open());
        assert_eq!(open_files(&rt.state), ["/code/web/README.md"]);
    }

    #[test]
    fn a_key_typed_after_enter_cancels_the_waiting_pick() {
        let mut rt = runtime(comet());
        rt.update(|s, tx| {
            s.show_palette(vec![Page::Files("/code/web".into())]);
            s.palette.query = TextEdit::new("rea");
            s.sync_palette();
            s.palette_key(&key(Key::Enter), tx);
            s.palette.query = TextEdit::new("read");
            s.sync_palette();
            s.receive_in(found("read", &["README.md"]), tx);
        });
        assert!(rt.state.palette.is_open() && open_files(&rt.state).is_empty());
    }

    #[test]
    fn another_list_s_shortcut_switches_the_open_palette_to_it_and_its_own_closes_it() {
        let mut rt = runtime(comet());
        rt.update(|s, tx| s.toggle_palette(Vec::new(), tx));
        rt.update(|s, tx| s.toggle_palette(vec![Page::Files("/code/web".into())], tx));
        assert!(rt.state.palette.is_open());
        assert_eq!(rt.state.palette.pages, [Page::Files("/code/web".into())]);
        rt.update(|s, tx| s.toggle_palette(vec![Page::Files("/code/web".into())], tx));
        assert!(!rt.state.palette.is_open());
    }

    use crate::keyboard::tests::{click, get, message, press, reconnect, run, sent, settle, type_words, window};

    fn row(rt: &rune::Runtime<Comet>, title: &str) -> Option<Vec<String>> {
        let all = rt.elements();
        let rows = all.iter().filter(|e| !e.exiting && e.role == "option");
        rows.map(|row| all.iter().filter(|e| e.path.starts_with(&format!("{}/", row.path))).filter_map(|e| e.text.clone()).collect::<Vec<_>>()).find(|texts| texts.first().is_some_and(|t| t == title))
    }

    fn searching(rt: &mut rune::Runtime<Comet>, words: &str) {
        run(rt, shell::commands::palette);
        type_words(rt, words);
    }

    #[test]
    fn the_files_list_says_its_search_failed_and_a_new_connection_asks_again() {
        let mut rt = window();
        run(&mut rt, shell::commands::search_files);
        type_words(&mut rt, "log");
        let failed = sent(&rt, "files.search").last().unwrap()["reqId"].clone();
        press(&mut rt, Key::Enter);
        get(&mut rt, message(serde_json::json!({ "type": "error", "message": "Comet cannot open /code/x: it is not a folder.", "reqId": failed })));
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("Comet cannot open /code/x: it is not a folder.")));
        assert!(rt.state.toasts.messages().is_empty());
        press(&mut rt, Key::Enter);
        assert!(sent(&rt, "files.search").is_empty(), "a failed search is not sent on every frame");
        reconnect(&mut rt);
        let again = sent(&rt, "files.search");
        assert_eq!(again.iter().map(|m| m["query"].as_str().unwrap()).collect::<Vec<_>>(), ["log"]);
        get(&mut rt, message(serde_json::json!({ "type": "files.found", "project": "/code/x", "query": "log", "paths": ["src/login.ts"], "reqId": again[0]["reqId"] })));
        assert!(rt.state.palette.is_open() && open_files(&rt.state).is_empty(), "an Enter on a search that failed waits for no answer");
        press(&mut rt, Key::Enter);
        assert_eq!(open_files(&rt.state), ["/code/x/src/login.ts"]);
    }

    #[test]
    fn a_file_search_typed_while_the_core_is_away_is_asked_once_when_it_is_back() {
        let mut rt = window();
        get(&mut rt, Event::Reconnecting { reason: "The core stopped.".into(), attempt: 1 });
        run(&mut rt, shell::commands::search_files);
        type_words(&mut rt, "log");
        get(&mut rt, Event::Ready(shell::local_core()));
        assert_eq!(sent(&rt, "files.search").iter().map(|m| m["query"].as_str().unwrap()).collect::<Vec<_>>(), ["log"]);
    }

    #[test]
    fn the_composer_and_the_palette_never_take_each_other_s_files() {
        let mut rt = window();
        type_words(&mut rt, "@");
        let asked = sent(&rt, "files.search");
        run(&mut rt, shell::commands::search_files);
        let mine = sent(&rt, "files.search");
        assert_eq!((asked.len(), mine.len()), (1, 1));
        assert_ne!(asked[0]["reqId"], mine[0]["reqId"]);
    }

    #[test]
    fn the_root_reopens_a_closed_tab_and_goes_to_the_terminal_and_shows_each_shortcut() {
        let mut rt = window();
        for (title, keys) in [("New thread", "⌘T"), ("Search threads", "⇧⌘O"), ("Search files", "⌘P"), ("Show panel", "⌘\\"), ("Open folder…", "⌘O"), ("Reopen closed tab", "⇧⌘T"), ("Go to terminal", "⌃`")] {
            searching(&mut rt, title);
            assert_eq!(row(&rt, title).map(|texts| texts.concat()), Some(format!("{title}{keys}")));
            press(&mut rt, Key::Escape);
        }
        searching(&mut rt, "reopen");
        press(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "tab.reopen").len(), 1);

        run(&mut rt, shell::commands::new_terminal);
        let terminal = crate::terminal_view::key(&rt.state.workspace.tabs[0].terminals[0].id);
        for from in ["composer-input", terminal.as_str()] {
            click(&mut rt, from);
            searching(&mut rt, "go to terminal");
            press(&mut rt, Key::Enter);
            assert_eq!(rt.presented_focus_key(), Some(terminal.as_str()), "from {from}");
        }
    }

    #[test]
    fn open_setup_and_open_panel_show_only_with_one_to_open() {
        let mut rt = window();
        run(&mut rt, shell::commands::palette);
        let shown = |rt: &rune::Runtime<Comet>| ["Open setup…", "Open panel…"].map(|title| titles(&rt.state).contains(&title.to_owned()));
        assert_eq!(shown(&rt), [false, false]);
        rt.update(|s, _| s.plugins.setups = vec![crate::protocol::ProjectSetup { project: "/code/x".into(), id: "inbox".into(), title: "Inbox".into() }]);
        assert_eq!(shown(&rt), [true, false]);
        get(&mut rt, message(serde_json::json!({ "type": "project", "project": "/code/x", "part": "plugins", "value": { "panels": [{ "id": "p", "title": "Notes" }], "commands": [] } })));
        assert_eq!(shown(&rt), [true, true]);
        rt.update(|s, _| s.plugins.setups.clear());
        assert_eq!(shown(&rt), [false, true]);
    }

    #[test]
    fn the_mode_goes_by_the_name_settings_use_and_theme_still_finds_it() {
        let mut rt = window();
        for words in ["mode", "theme", "change theme"] {
            searching(&mut rt, words);
            assert!(titles(&rt.state).contains(&"Change mode…".to_owned()), "{words}");
            press(&mut rt, Key::Escape);
        }
        searching(&mut rt, "theme");
        assert_eq!(titles(&rt.state)[..5], ["Change theme…", "Change mode…", "Dark", "Light", "System"]);
        press(&mut rt, Key::Escape);
        searching(&mut rt, "mode");
        assert_eq!(row(&rt, "Dark"), Some(vec!["Dark".to_owned()]), "a word that is not on the row adds nothing to it");
        press(&mut rt, Key::Enter);
        settle(&mut rt);
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("Change mode")));
        press(&mut rt, Key::Down);
        press(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "settings.update")[0]["change"], serde_json::json!({ "appearance": { "theme": "light" } }));
    }

    #[test]
    fn a_look_shows_while_the_palette_is_on_it_and_escape_puts_the_saved_one_back() {
        let mut rt = window();
        let settings = serde_json::json!({ "type": "settings", "settings": { "appearance": { "theme": "dark", "colorTheme": "verdigris", "fontSize": 14 }, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } });
        get(&mut rt, message(settings));
        let look = |rt: &rune::Runtime<Comet>| (rt.state.account.color_theme(), rt.state.account.theme());
        let saved = (ColorTheme::Verdigris, ThemeChoice::Dark);
        for leave in [Key::Escape, Key::Enter] {
            searching(&mut rt, "change theme");
            press(&mut rt, Key::Enter);
            assert_eq!(look(&rt), saved, "the page opens on the saved one");
            press(&mut rt, Key::Down);
            settle(&mut rt);
            assert_eq!(look(&rt), (ColorTheme::Verdigris, ThemeChoice::Light));
            assert!(sent(&rt, "settings.update").is_empty());
            let escaped = leave == Key::Escape;
            press(&mut rt, leave);
            assert_eq!(look(&rt), if escaped { saved } else { (ColorTheme::Verdigris, ThemeChoice::Light) });
            press(&mut rt, Key::Escape);
        }
        assert_eq!(sent(&rt, "settings.update")[0]["change"], serde_json::json!({ "appearance": { "colorTheme": "verdigris", "theme": "light" } }));
    }
}
