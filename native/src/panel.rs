
use crate::format;
use crate::protocol::{ClientMessage, FileChange, FileTabInfo, FileView, TabInfo};
use crate::pane_start::ClosedFiles;
use crate::pane_tabs::{FILES, PaneStrip, PaneTab, REVIEW};
use crate::shell::Comet;
use crate::workspace::Workspace;
use rune::{Cx, El, ScrollSpec, Tx, col, el, icon, memo, row, text};
use crate::diff_view::{self, DiffMode, DiffRowKind, DiffRowMeta, DiffState, FileDiff, FileStatus, PlacedDiff, parse};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, SegmentedControl, Select};
use rune_theme_opencode::icons as ic;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ops::Range;

use source::{Code, Source};

mod comments;
mod files;
pub mod find;
pub mod browser;
pub mod page;
mod source;

const SCOPES: [(&str, &str, &str); 4] = [
    ("thread", "Thread changes", "This thread has not changed any files."),
    ("git", "Git changes", "There are no uncommitted changes."),
    ("branch", "Branch changes", "This branch has no changes."),
    ("turn", "Last turn changes", "The last turn did not change any files."),
];
const OPEN_FILE_LIMIT: usize = 8;
const HEADER_HEIGHT: f32 = 46.0;
const BODY: &str = "panel-body-";

fn scope_words(scope: &str) -> (&'static str, &'static str) {
    SCOPES.iter().find(|s| s.0 == scope).map_or((SCOPES[0].1, SCOPES[0].2), |s| (s.1, s.2))
}

pub struct Review {
    scope: String,
    dir: Option<String>,
    rev: Option<String>,
    files: Vec<FileChange>,
    diff: PlacedDiff,
}

struct ShownFile {
    file: FileView,
    /// Tells one read of the file from the next.
    read: u64,
    picture: std::cell::OnceCell<rune::Image>,
    before: Option<rune::Image>,
}

impl ShownFile {
    fn new(file: FileView, read: u64) -> ShownFile {
        ShownFile { file, read, picture: std::cell::OnceCell::new(), before: None }
    }

    fn picture(&self, images: &crate::images::Images) -> Option<&rune::Image> {
        if self.picture.get().is_none() {
            let _ = self.picture.set(images.decode_base64(self.file.data.as_deref()?, crate::images::PICTURE_POINTS)?);
        }
        let picture = self.picture.get()?;
        Some(if picture.is_ready() { picture } else { self.before.as_ref().unwrap_or(picture) })
    }
}

struct Finding {
    tab: String,
    project: String,
    path: String,
    line: Option<u32>,
    req_id: String,
}

struct Revealing {
    scope: String,
    path: String,
    read: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct Shown {
    tab: String,
    project: String,
    view: View,
}

/// What a pane that reads from the core waits for: the answer to a request, or a retry. An answer ends it.
enum Read {
    Asked(String),
    Failed(String),
}

impl Read {
    fn asked(&self, req_id: &str) -> bool {
        matches!(self, Read::Asked(id) if id == req_id)
    }
}

#[derive(Clone, Debug, PartialEq)]
enum View {
    Review { scope: String, thread: Option<String> },
    File(String),
    Page(String),
    Files,
    Start,
    Other,
}

#[derive(Default)]
pub struct Panel {
    reviews: HashMap<String, Review>,
    shown: Option<Shown>,
    stale: bool,
    files: HashMap<(String, String), ShownFile>,
    /// The lines of the files that show their source, by thread tab and path.
    sources: HashMap<String, HashMap<String, Source>>,
    /// The files of the projects whose tree is open, by project.
    lists: HashMap<String, files::Listed>,
    finding: Option<Finding>,
    revealing: HashMap<String, Revealing>,
    /// The files, by tab and path, that scroll to their line once the read their opening asked for is over.
    to_line: HashSet<(String, String)>,
    /// Whether a file with a preview shows its source, by the id of its tab, once the user chose.
    source_shown: HashMap<String, bool>,
    pub pages: page::Pages,
    stage: rune_kit::StageZoom,
    stage_size: [f32; 2],
    split: bool,
    scope_open: bool,
    /// What the open pane last had in front: the tab, the panel and Review's scope.
    followed: Option<(String, String, Option<String>)>,
    find: Option<find::PaneFind>,
    /// Goes up when what a search reads may have changed.
    content: u64,
    review_reads: HashMap<String, Read>,
    file_reads: HashMap<(String, String), Read>,
    list_reads: HashMap<String, Read>,
    comments: comments::Comments,
    pub strip: PaneStrip,
    pub closed: ClosedFiles,
}

pub fn follow_active(s: &mut Comet, tx: &mut Tx) {
    let open = s.workspace.active_tab().filter(|tab| tab.panel_open == Some(true));
    let front = open.map(|tab| (tab.id.clone(), s.pane_front(tab).id().to_owned(), s.panel.reviewing().map(str::to_owned)));
    if front != s.panel.followed {
        if s.panel.strip.pressed() {
            return;
        }
        if let Some((_, id, _)) = &front {
            tx.scroll_into_view_in("panel-tabs", format!("panel-{id}"));
        }
        s.panel.followed = front;
        s.panel.find = None;
    }
    s.keep_source();
    s.reveal_file_line(tx);
}

impl Comet {
    fn scope(tab: &TabInfo) -> &str {
        tab.review_scope.as_deref().unwrap_or("thread")
    }

    #[allow(clippy::too_many_arguments)]
    pub fn take_review_req(&mut self, tab: String, scope: String, dir: Option<String>, rev: Option<String>, unchanged: bool, files: Vec<FileChange>, req_id: Option<String>) -> bool {
        if let Some(id) = req_id.as_deref()
            && !self.panel.review_reads.get(&tab).is_some_and(|read| read.asked(id))
        {
            return false;
        }
        self.panel.review_reads.remove(&tab);
        let had = self.panel.reviews.get(&tab).is_some_and(|r| r.scope == scope);
        self.take_review(tab, scope, dir, rev, unchanged, files);
        !(unchanged && had)
    }

    pub fn take_review(&mut self, tab: String, scope: String, dir: Option<String>, rev: Option<String>, unchanged: bool, files: Vec<FileChange>) {
        let Some(info) = self.workspace.tab(&tab) else { return };
        if Comet::scope(info) != scope {
            return;
        }
        if let Some(revealing) = self.panel.revealing.get_mut(&tab).filter(|r| r.scope == scope) {
            revealing.read = true;
        }
        if unchanged && let Some(review) = self.panel.reviews.get_mut(&tab).filter(|r| r.scope == scope) {
            review.dir = dir;
            if rev.is_some() {
                review.rev = rev;
            }
            return;
        }
        let diffs = |files: &[FileChange]| files.iter().flat_map(|f| parse(&f.patch)).collect::<Vec<_>>();
        match self.panel.reviews.get_mut(&tab).filter(|r| r.scope == scope) {
            Some(review) if review.files == files => {
                review.dir = dir;
                review.rev = rev;
            }
            Some(review) => {
                self.panel.content += 1;
                let diffs = diffs(&files);
                let folded = starts_folded(&diffs);
                review.diff.read(diffs, folded);
                review.files = files;
                review.dir = dir;
                review.rev = rev;
                self.show_comments(&tab);
            }
            None => {
                self.panel.content += 1;
                let diff = PlacedDiff::new(self.panel.diff_state(diffs(&files)));
                self.panel.reviews.insert(tab.clone(), Review { scope, dir, rev, files, diff });
                self.show_comments(&tab);
            }
        }
    }

    pub fn take_file_req(&mut self, project: String, path: String, file: FileView, req_id: Option<String>) -> bool {
        let key = (project, path);
        if let Some(id) = req_id.as_deref()
            && !self.panel.file_reads.get(&key).is_some_and(|read| read.asked(id))
        {
            return false;
        }
        self.panel.file_reads.remove(&key);
        self.take_file(key.0, key.1, file) | !self.panel.to_line.is_empty()
    }

    pub fn take_file(&mut self, project: String, path: String, file: FileView) -> bool {
        if !self.workspace.tabs.iter().any(|t| t.project == project && t.files.iter().any(|f| f.path == path)) {
            return false;
        }
        let key = (project, path);
        if file.unchanged && self.panel.files.contains_key(&key) {
            return false;
        }
        if self.panel.files.get(&key).is_some_and(|old| old.file == file) {
            return false;
        }
        self.panel.content += 1;
        let mut shown = ShownFile::new(file, self.panel.content);
        if let Some(old) = self.panel.files.remove(&key) {
            shown.before = old.picture.into_inner().filter(rune::Image::is_ready).or(old.before);
        }
        self.panel.files.insert(key, shown);
        true
    }

    pub fn pane_stale(&mut self, tab: &str) {
        self.panel.stale |= self.panel.shown.as_ref().is_some_and(|shown| shown.tab == tab);
    }

    pub fn sync_panel(&mut self) {
        self.load_layout();
        let Some(tab) = self.workspace.active_tab().cloned() else { return };
        if tab.panel_open != Some(true) {
            self.panel.shown = None;
            return;
        }
        // The core tells a plugin its panel shows by the id the tab names, so the tab names what is in front.
        if let PaneTab::Plugin(panel) = self.pane_front(&tab)
            && tab.panel_active.as_ref() != Some(&panel.id)
        {
            let id = panel.id.clone();
            return self.edit(|w| w.front_pane_tab(&tab.id, &id));
        }
        self.open_terminals();
        let (view, file) = match self.pane_front(&tab) {
            PaneTab::Start => (View::Start, None),
            PaneTab::Files => (View::Files, None),
            PaneTab::Review => (View::Review { scope: Comet::scope(&tab).to_owned(), thread: self.threads.get(&tab.id).and_then(|t| t.session_id.clone()) }, None),
            PaneTab::File(file) => (View::File(file.id.clone()), Some(file.clone())),
            PaneTab::Page(page) => {
                let page = page.clone();
                self.keep_browser(&page);
                (View::Page(page.id), None)
            }
            PaneTab::Terminal(_) | PaneTab::Plugin(_) | PaneTab::Late(_) => (View::Other, None),
        };
        let shown = Shown { tab: tab.id.clone(), project: tab.project.clone(), view };
        let same = self.panel.shown.as_ref() == Some(&shown);
        if same && !self.panel.stale {
            return;
        }
        match (&shown.view, file) {
            (View::Start, _) => self.tell(ClientMessage::ProjectGet { project: tab.project.clone(), part: "plugins".into() }),
            (View::Files, _) => self.ask_files(&tab.project),
            (View::Review { scope, .. }, _) => {
                let req_id = self.next_req_id();
                self.panel.review_reads.insert(tab.id.clone(), Read::Asked(req_id.clone()));
                let rev = self.panel.reviews.get(&tab.id).filter(|r| r.scope == *scope).and_then(|r| r.rev.clone());
                self.tell(ClientMessage::ReviewGet { tab_id: tab.id.clone(), scope: scope.clone(), rev, req_id: Some(req_id) });
            }
            (View::File(_), Some(file)) => {
                if !same {
                    self.panel.stage = rune_kit::StageZoom::default();
                }
                let req_id = self.next_req_id();
                let key = (tab.project.clone(), file.path.clone());
                let stamp = self.panel.files.get(&key).and_then(|shown| shown.file.stamp.clone());
                self.panel.file_reads.insert(key, Read::Asked(req_id.clone()));
                self.tell(ClientMessage::FileRead { project: tab.project.clone(), path: file.path.clone(), stamp, req_id: Some(req_id) });
            }
            _ => {}
        }
        self.panel.shown = Some(shown);
        self.panel.stale = false;
    }

    #[cfg(test)]
    pub fn has_review(&self, tab: &str) -> bool {
        self.panel.reviews.contains_key(tab)
    }

    pub fn toggle_panel(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        let (id, open) = (tab.id.clone(), tab.panel_open != Some(true));
        self.edit(|w| w.set_panel_open(&id, open));
    }

    pub fn open_review(&mut self, tab: &str, scope: &str) {
        self.edit(|w| {
            w.settings_page = None;
            review_in_pane(w, tab, scope);
        });
    }

    pub fn show_review(&mut self, tab: &str, scope: &str, path: Option<String>) {
        match path {
            Some(path) => self.panel.revealing.insert(tab.to_owned(), Revealing { scope: scope.to_owned(), path, read: false }),
            None => self.panel.revealing.remove(tab),
        };
        self.pane_stale(tab);
        self.edit_unasked(tab, |w| review_in_pane(w, tab, scope));
    }

    /// Scrolls Review to the file an agent shows in it, else back to its place after a read.
    pub fn scroll_review(&mut self, tx: &mut Tx) {
        for (tab, revealing) in self.panel.revealing.extract_if(|_, r| r.read) {
            let Some(review) = self.panel.reviews.get_mut(&tab) else { continue };
            if let Some(file) = review.diff.state.file_index(&revealing.path) {
                review.diff.show_file(file, tx);
            }
        }
        if let Some((tab, code @ Code::Review)) = self.shown_code()
            && let Some(diff) = self.panel.placed_mut(&tab, &code)
        {
            diff.follow(&code.key(&tab), tx);
        }
    }

    pub fn open_file(&mut self, tab: &str, path: &str, line: Option<u32>) {
        let Some(path) = self.absolute(tab, path) else { return };
        self.file_opens(tab, &path, line);
        self.edit(|w| w.open_file_tab(tab, &path, line));
    }

    pub fn show_file(&mut self, tab: &str, path: &str, line: Option<u32>) {
        let Some(path) = self.absolute(tab, path) else { return };
        self.file_opens(tab, &path, line);
        self.edit_unasked(tab, |w| w.open_file_tab(tab, &path, line));
    }

    fn file_opens(&mut self, tab: &str, path: &str, line: Option<u32>) {
        self.pane_stale(tab);
        self.select_file_line(tab, path, line);
        let key = (tab.to_owned(), path.to_owned());
        if line.is_none() {
            self.panel.to_line.remove(&key);
            return;
        }
        self.panel.to_line.insert(key);
        // A preview has no lines. The source the user chose stays, for when the file opens at no line.
        if let Some(file) = self.workspace.tab(tab).and_then(|t| t.files.iter().find(|f| f.path == path)) {
            self.panel.source_shown.retain(|id, source| *id != file.id || *source);
        }
    }

    fn reveal_file_line(&mut self, tx: &mut Tx) {
        if self.panel.to_line.is_empty() || self.workspace.settings_page.is_some() {
            return;
        }
        let Some(Shown { tab, project, view: View::File(id) }) = &self.panel.shown else { return };
        let Some(file) = self.workspace.active_tab().filter(|t| t.id == *tab).and_then(|t| t.files.iter().find(|f| f.id == *id)) else { return };
        let key = (project.clone(), file.path.clone());
        let reads = matches!(self.panel.file_reads.get(&key), Some(Read::Asked(_))) || !self.panel.files.contains_key(&key);
        if reads || !self.panel.to_line.remove(&(tab.clone(), file.path.clone())) {
            return;
        }
        let (tab, path) = (tab.clone(), file.path.clone());
        if let Some(line) = file.line {
            self.show_file_line(&tab, &path, line, tx);
        }
    }

    pub fn absolute(&self, tab: &str, path: &str) -> Option<String> {
        let project = &self.workspace.tab(tab)?.project;
        Some(if path.starts_with('/') { path.to_owned() } else { format!("{}/{}", project.trim_end_matches('/'), path.trim_start_matches("./")) })
    }

    pub fn open_named_file(&mut self, tab: &str, path: &str, line: Option<u32>) {
        let Some(project) = self.workspace.tab(tab).map(|t| t.project.clone()) else { return };
        if let Some(prev) = self.panel.finding.take() {
            self.tell(ClientMessage::Cancel { req_id: prev.req_id });
        }
        let req_id = self.next_req_id();
        self.tell(ClientMessage::FileFind { project: project.clone(), path: path.to_owned(), req_id: Some(req_id.clone()) });
        self.panel.finding = Some(Finding { tab: tab.to_owned(), project, path: path.to_owned(), line, req_id });
    }

    pub fn file_found_req(&mut self, project: &str, path: &str, file: &str, req_id: Option<&str>) {
        if let Some(id) = req_id
            && self.panel.finding.as_ref().map(|f| f.req_id.as_str()) != Some(id)
        {
            return;
        }
        self.file_found(project, path, file);
    }

    pub fn file_found(&mut self, project: &str, path: &str, file: &str) {
        let pressed = self.panel.finding.as_ref().is_some_and(|f| f.project == project && f.path == path);
        let Some(finding) = self.panel.finding.take_if(|_| pressed) else { return };
        self.open_file(&finding.tab, file, finding.line);
    }

    pub fn fail_panel_req(&mut self, req_id: &str, reason: &str) {
        self.panel.finding.take_if(|f| f.req_id == req_id);
        if let Some(read) = self.panel.review_reads.values_mut().chain(self.panel.file_reads.values_mut()).chain(self.panel.list_reads.values_mut()).find(|read| read.asked(req_id)) {
            *read = Read::Failed(reason.to_owned());
        }
    }

    fn read_again(&mut self) {
        self.panel.stale = true;
        self.sync_panel();
    }

    pub fn show_pane_tab(&mut self, tab: &str, id: &str, tx: &mut Tx) {
        let terminal = self.workspace.tab(tab).is_some_and(|t| t.terminals.iter().any(|x| x.id == id));
        self.edit(|w| w.front_pane_tab(tab, id));
        if terminal {
            self.type_in_terminal(id, tx);
        } else if tx.focused().is_some_and(is_body) || tx.focus_within(find::BAR) {
            tx.focus(body_key(id), false);
        }
        tx.instant();
    }

    fn set_split(&mut self, split: bool) {
        self.panel.split = split;
        let mode = self.panel.diff_mode();
        for review in self.panel.reviews.values_mut() {
            diff_view::set_mode(&mut review.diff.state, mode);
        }
        self.plugins.set_diff_mode(mode);
    }
}

fn review_in_pane(w: &mut Workspace, tab: &str, scope: &str) {
    w.change_tab(tab, |t| {
        t.panel_open = Some(true);
        t.front_pane_tab(REVIEW);
        t.review_scope = Some(scope.to_owned());
    });
}

impl Panel {
    /// The scope of the review in front in the pane.
    pub fn reviewing(&self) -> Option<&str> {
        match &self.shown.as_ref()?.view {
            View::Review { scope, .. } => Some(scope),
            _ => None,
        }
    }

    pub fn mark_stale(&mut self) {
        self.stale = true;
    }

    pub fn forget_tab(&mut self, tab: &str) {
        self.shown.take_if(|shown| shown.tab == tab);
        self.reviews.remove(tab);
        self.review_reads.remove(tab);
        self.revealing.remove(tab);
        self.comments.forget_tab(tab);
        self.closed.forget_tab(tab);
    }

    #[cfg(test)]
    pub fn files_held(&self) -> usize {
        self.files.len()
    }

    pub fn keep(&mut self, tabs: &[TabInfo]) {
        let open = |(project, path): &(String, String)| tabs.iter().any(|t| t.project == *project && t.files.iter().any(|f| f.path == *path));
        self.files.retain(|key, _| open(key));
        self.file_reads.retain(|key, _| open(key));
        self.to_line.retain(|(tab, path)| tabs.iter().any(|t| t.id == *tab && t.files.iter().any(|f| f.path == *path)));
        self.sources.retain(|tab, files| {
            let open = tabs.iter().find(|t| t.id == *tab);
            files.retain(|path, _| open.is_some_and(|t| t.files.iter().any(|f| f.path == *path)));
            !files.is_empty()
        });
        self.comments.keep(tabs);
        let listed = |project: &String| tabs.iter().any(|t| t.project == *project && t.panel_tabs.iter().any(|id| id == FILES));
        self.lists.retain(|project, _| listed(project));
        self.list_reads.retain(|project, _| listed(project));
        self.source_shown.retain(|id, _| tabs.iter().any(|t| t.files.iter().any(|f| f.id == *id)));
        self.pages.keep(tabs);
    }

    pub fn diff_mode(&self) -> DiffMode {
        if self.split { DiffMode::Split } else { DiffMode::Unified }
    }

    pub fn diff_state(&self, diffs: Vec<FileDiff>) -> DiffState {
        let folded = starts_folded(&diffs);
        diff_view::state(diffs, self.diff_mode(), folded)
    }
}

fn starts_folded(diffs: &[FileDiff]) -> bool {
    diffs.len() > OPEN_FILE_LIMIT
}

pub fn toggle(open: bool, k: &Kit) -> El {
    let button = IconButton::new(if open { &crate::icons::PANEL_OPEN } else { &crate::icons::PANEL })
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label("Toggle panel")
        .help(r"Panel ⌘\")
        .on_press(|s: &mut Comet| s.toggle_panel())
        .build(k)
        .expanded(open)
        .preserve_focus_on_press(true)
        .key("panel-toggle");
    crate::keyboard::returning(button)
}

pub fn panel(s: &Comet, tab: &TabInfo, cx: &Cx<Comet>, k: &Kit, layer: &mut Vec<El>) -> El {
    let front = s.pane_front(tab);
    let header = row()
        .key("panel-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .items_center()
        .gap(4.0)
        .pl(8.0)
        .pr(10.0)
        .child(crate::pane_tabs::strip(s, tab, front, cx, k, layer))
        .child(row().grow(1.0))
        .child(crate::pane_start::button(tab, k))
        .child(toggle(true, k).ml(7.0));
    let body = match front {
        PaneTab::Start => crate::pane_start::page(s, tab, k),
        PaneTab::Review => review_view(s, tab, k, layer),
        PaneTab::Files => files::view(s, tab, k),
        PaneTab::File(file) => file_view(s, tab, file, k),
        PaneTab::Page(page) => browser::view(s, page, k),
        PaneTab::Terminal(terminal) => crate::terminal_view::terminal(s, &terminal.id, k, layer),
        PaneTab::Plugin(panel) => col().w_full().grow(1.0).min_h(0.0).child(crate::plugins::view(s, panel, &tab.project, crate::plugins::Frame::Panel, k)),
        PaneTab::Late(_) => centred(k, "Waiting for the plugin…"),
    };
    // Each tab of the pane is its own element, which swaps in at once: unkeyed, Rune would morph one tab's
    // parts into the next one's, and keyed with its default fade, it would crossfade them.
    let body = col().key(body_key(front.id())).transition(rune::Transition::none()).w_full().grow(1.0).min_h(0.0).child(body);
    // Review and a file take the keyboard from a click, as a terminal does, so ⌘F finds in them.
    let body = match front {
        PaneTab::Review => source::with_keys(s, body, &tab.id, Code::Review).focusable(true).no_focus_ring().label("Review"),
        PaneTab::File(file) if !matches!(s.file_shown_as(file), FileKind::Page | FileKind::Pdf) => {
            let body = if s.file_shown_as(file) == FileKind::Plain { source::with_keys(s, body, &tab.id, Code::File(file.path.clone())) } else { body };
            body.focusable(true).no_focus_ring().label(file.path.as_str())
        }
        PaneTab::Files | PaneTab::File(_) | PaneTab::Page(_) | PaneTab::Start | PaneTab::Terminal(_) | PaneTab::Plugin(_) | PaneTab::Late(_) => body,
    };
    col().key("panel").w_full().h_full().min_h(0.0).child(header).child(body)
}

fn body_key(id: &str) -> String {
    format!("{BODY}{id}")
}

/// Whether the keyboard is in Review or a file and in none of their controls. They take ⌘F, and leave typing to the composer.
pub fn is_body(key: &str) -> bool {
    key.starts_with(BODY)
}

fn review_view(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let scope = Comet::scope(tab);
    let review = s.panel.reviews.get(&tab.id).filter(|r| r.scope == scope);
    let labels: Vec<&str> = SCOPES.iter().map(|s| s.1).collect();
    let id = tab.id.clone();
    let select = Select::new("review-scope", &labels)
        .current(Some(scope_words(scope).0))
        .open(s.panel.scope_open)
        .on_toggle(|s: &mut Comet| s.panel.scope_open = !s.panel.scope_open)
        .on_close(|s: &mut Comet| s.panel.scope_open = false)
        .on_choose(move |s: &mut Comet, label: &str, _| {
            s.panel.scope_open = false;
            if let Some((value, ..)) = SCOPES.iter().find(|x| x.1 == label) {
                s.edit(|w| w.set_review_scope(&id, value));
            }
        })
        .build(k, layer);
    let counts = review.filter(|r| !r.files.is_empty()).map(|r| {
        let (added, removed) = r.files.iter().fold((0, 0), |(a, d), f| (a + f.additions, d + f.deletions));
        row()
            .gap(8.0)
            .items_center()
            .child(text(format::plural(r.files.len(), "file")).font(crate::theme::text(13.0)).color(k.c.text_faint))
            .child(crate::ui::diff_changes(k, added, removed))
    });
    let style = SegmentedControl::icons_only(&[("Unified diff", &ic::UNIFIED), ("Split diff", &ic::SPLIT)], Some(usize::from(s.panel.split)))
        .label("Diff view")
        .on_pick(|s: &mut Comet, i, _| s.set_split(i == 1))
        .build(k);
    let fold_all = review.filter(|r| !r.files.is_empty()).map(|r| {
        let all_open = (0..r.diff.state.files().len()).all(|f| !r.diff.state.collapsed(f));
        let id = tab.id.clone();
        IconButton::new(if all_open { &ic::COLLAPSE } else { &ic::EXPAND })
            .variant(IconButtonVariant::GhostMuted)
            .label(if all_open { "Collapse all" } else { "Expand all" })
            .help(if all_open { "Collapse all" } else { "Expand all" })
            .on_press(move |s: &mut Comet, tx: &mut Tx| {
                if let Some(review) = s.panel.reviews.get_mut(&id) {
                    diff_view::fold_all(&mut review.diff.state, all_open);
                }
                // Files fold and open at once. Rune's growth stack cannot grow virtual rows open, and
                // holds removed ones for 0.15 s before closing up, so a glide reads as a cut and a lag.
                tx.instant();
            })
            .build(k)
    });
    let controls = row().w_full().gap(8.0).items_center().px(12.0).pb(8.0).pt(2.0).child(select).children(counts).child(row().grow(1.0)).children(fold_all).child(style);
    let content = match review {
        None => unread(k, s.panel.review_reads.get(&tab.id), "Loading changes…", "Comet could not load the changes"),
        Some(r) if r.files.is_empty() => centred(k, scope_words(scope).1),
        Some(_) => {
            source::lines(s, &tab.id, &Code::Review, k)
                .file_header(file_header(tab.id.clone(), k.dark))
                .decorate_row(divided(tab.id.clone(), k.dark))
                .build(s, crate::theme::review_kit(k.dark))
                .on_mount(source::go_back(&tab.id, Code::Review))
                .grow(1.0)
                .min_h(0.0)
        }
    };
    col().w_full().grow(1.0).min_h(0.0).child(controls).child(searched(s, content, k))
}

fn searched(s: &Comet, content: El, k: &Kit) -> El {
    col().w_full().grow(1.0).min_h(0.0).child(content).children(find::bar(s, k))
}

fn file_header(tab: String, dark: bool) -> impl Fn(&Comet, usize, bool) -> El + 'static {
    move |s: &Comet, f: usize, collapsed: bool| {
        let k = crate::theme::kit(dark);
        let Some(file) = s.panel.reviews.get(&tab).and_then(|r| r.diff.state.files().get(f)) else { return el() };
        let path = file.path().to_owned();
        let name = path.rsplit_once('/').map_or(path.as_str(), |(_, n)| n);
        let full = s.panel.reviews.get(&tab).and_then(|r| r.dir.as_ref()).map_or_else(|| path.clone(), |dir| format!("{}/{path}", dir.trim_end_matches('/')));
        let (toggle_tab, open_tab) = (tab.clone(), tab.clone());
        let open = IconButton::new(&ic::ARROW_UP_RIGHT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Open {name}"))
            .on_press(move |s: &mut Comet| s.open_file(&open_tab, &full, None))
            .build(k);
        let toggle = move |s: &mut Comet| {
            if let Some(review) = s.panel.reviews.get_mut(&toggle_tab) {
                review.diff.state.set_collapsed(f, !collapsed);
            }
        };
        diff_file_header(k, file, collapsed, s.pane_marks(find::At::Header(f)), toggle, Some(open))
    }
}

fn divided(tab: String, dark: bool) -> impl Fn(&Comet, DiffRowMeta, El) -> El + 'static {
    move |s, meta, row| match s.panel.reviews.get(&tab) {
        Some(review) => divide(&review.diff.state, &meta, row, dark),
        None => row,
    }
}

pub fn diff_file_header(k: &Kit, file: &FileDiff, collapsed: bool, marks: Vec<(Range<usize>, bool)>, toggle: impl Fn(&mut Comet) + 'static, trailing: Option<El>) -> El {
    let path = file.path().to_owned();
    let (dir, name) = path.split_at(path.rfind('/').map_or(0, |at| at + 1));
    let piece = |words: &str, from: usize| crate::find::marked(text(words.to_owned()).font(crate::theme::text(13.0)), k.find_highlight_colors(), marks.clone(), from..from + words.len());
    let status = match file.status {
        FileStatus::Added => Some("added"),
        FileStatus::Deleted => Some("deleted"),
        FileStatus::Renamed => Some("renamed"),
        FileStatus::Copied => Some("copied"),
        FileStatus::Modified => None,
    };
    let header = row()
        .key("review-file-header")
        .w_full()
        .h_full()
        .gap(8.0)
        .items_center()
        .px(12.0)
        .hover(k.c.hover)
        .role("button")
        .expanded(!collapsed)
        .label(format!("{} {path}", if collapsed { "Expand" } else { "Collapse" }))
        .on_press(move |s: &mut Comet, tx: &mut Tx| {
            toggle(s);
            tx.instant();
        })
        .child(crate::icons::chevron(k, !collapsed))
        .child(icon(crate::icons::file_icon(&path), crate::icons::SIZE))
        .child(
            row()
                .min_w(0.0)
                .shrink()
                .children((!dir.is_empty()).then(|| piece(dir, 0).color(k.c.text_faint).truncate_head().min_w(0.0).shrink()))
                .child(piece(name, dir.len()).color(k.c.text_base).truncate().min_w(0.0).shrink()),
        )
        .children(status.map(|w| text(w).font(crate::theme::text(13.0)).color(k.c.text_faint)))
        .child(row().grow(1.0))
        .child(crate::ui::diff_changes(k, file.additions() as u32, file.deletions() as u32))
        .children(trailing);
    // The code scrolls under the header that stays at the top, so it has a fill and a line of its own.
    col().w_full().h_full().fill(k.c.bg_base).child(header).child(hairline(k.dark).pin(Some(0.0), None, Some(0.0), Some(0.0)))
}

fn hairline(dark: bool) -> El {
    el().h(0.5).fill(crate::theme::outline(dark)).a11y_hidden()
}

/// Draws a line between the lines of a file and the next file's header.
pub fn divide(state: &DiffState, meta: &DiffRowMeta, row: El, dark: bool) -> El {
    let divided = meta.kind == DiffRowKind::FileHeader && meta.file > 0 && !state.collapsed(meta.file - 1);
    if divided { row.child(hairline(dark).pin(Some(0.0), Some(0.0), Some(0.0), None)) } else { row }
}

fn centred(k: &Kit, words: &str) -> El {
    col().w_full().grow(1.0).center().px(24.0).child(text(words.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint).wrap())
}

fn unread(k: &Kit, read: Option<&Read>, waiting: &str, failed: &str) -> El {
    let Some(Read::Failed(reason)) = read else { return centred(k, waiting) };
    let retry = crate::theme::small_button("Retry").variant(ButtonVariant::Contrast).on_press(|s: &mut Comet| s.read_again()).build(k).key("read-retry");
    col().w_full().grow(1.0).center().px(24.0).child(crate::ui::notice(k, failed, Some(reason), retry))
}

/// The path of a file from the root of its project, if it is in there.
pub fn in_project<'a>(project: &str, path: &'a str) -> Option<&'a str> {
    path.strip_prefix(project.trim_end_matches('/'))?.strip_prefix('/')
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum FileKind {
    Plain,
    Markdown,
    /// HTML or SVG, which WebKit draws.
    Page,
    Pdf,
}

impl FileKind {
    fn of(path: &str) -> FileKind {
        match path.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).as_deref() {
            Some("md" | "markdown") => FileKind::Markdown,
            Some("html" | "htm" | "svg") => FileKind::Page,
            Some("pdf") => FileKind::Pdf,
            _ => FileKind::Plain,
        }
    }

    fn has_source(self) -> bool {
        matches!(self, FileKind::Markdown | FileKind::Page)
    }
}

impl Comet {
    fn file_kind(&self, path: &str) -> FileKind {
        match FileKind::of(path) {
            // WebKit reads the file itself, from this Mac's disk.
            FileKind::Page | FileKind::Pdf if !self.is_same_user_local() => FileKind::Plain,
            kind => kind,
        }
    }

    /// The kind of file to draw it as: one that shows its source is plain.
    fn file_shown_as(&self, file: &FileTabInfo) -> FileKind {
        let kind = self.file_kind(&file.path);
        let source = kind.has_source() && self.panel.source_shown.get(&file.id).copied().unwrap_or(file.line.is_some());
        if source { FileKind::Plain } else { kind }
    }
}

fn file_view(s: &Comet, tab: &TabInfo, file: &FileTabInfo, k: &Kit) -> El {
    let (path, line) = (file.path.as_str(), file.line);
    let (project, open_path) = (tab.project.clone(), path.to_owned());
    let key = (tab.project.clone(), path.to_owned());
    let shown = s.panel.files.get(&key);
    let missing = shown.is_some_and(|shown| shown.file.missing);
    let shown_as = s.file_shown_as(file);
    let web = matches!(shown_as, FileKind::Page | FileKind::Pdf) && !missing;
    let reload = web.then(|| {
        IconButton::new(&ic::REFRESH)
            .variant(IconButtonVariant::GhostMuted)
            .label("Reload")
            .help("Reload")
            .on_press(|s: &mut Comet| s.reload_file_page())
            .build(k)
            .key("page-reload")
    });
    let switch = (s.file_kind(path).has_source() && !missing).then(|| {
        let id = file.id.clone();
        SegmentedControl::new(&["Preview", "Source"], Some(usize::from(shown_as == FileKind::Plain)))
            .label("File view")
            .fit()
            .on_pick(move |s: &mut Comet, i, _| {
                s.panel.source_shown.insert(id.clone(), i == 1);
            })
            .build(k)
    });
    let head = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .px(12.0)
        .pb(8.0)
        .pt(2.0)
        .child(text(path.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate().grow(1.0))
        .children(reload)
        .children(switch)
        .children((!missing).then(|| {
            crate::theme::small_button("Open in editor")
                .variant(ButtonVariant::Ghost)
                .on_press(move |s: &mut Comet| s.tell(ClientMessage::FileOpen { project: project.clone(), path: open_path.clone(), line }))
                .build(k)
        }));
    let body = match shown {
        None => unread(k, s.panel.file_reads.get(&key), "Reading the file…", "Comet could not read the file"),
        Some(_) if missing => centred(k, "No file is at this path."),
        Some(_) if web => page::view(s, path, k),
        Some(shown) if shown.file.binary => centred(k, "This is a binary file. Open it in the editor to see it."),
        Some(shown) if shown.file.image && shown.file.truncated => centred(k, "This image is too large to preview."),
        Some(shown) if shown.file.image => image_view(s, path, shown, k),
        Some(shown) => {
            let truncated = shown.file.truncated.then(|| text("The file is long, so only its first megabyte shows.").font(crate::theme::text(12.0)).color(k.c.text_faint).px(12.0).pb(8.0));
            let content = if shown_as == FileKind::Markdown { preview(s, tab, path, shown, k) } else { source::view(s, &tab.id, path, k) };
            col().w_full().grow(1.0).min_h(0.0).children(truncated).child(content)
        }
    };
    col().w_full().grow(1.0).min_h(0.0).child(head).child(searched(s, body, k))
}

fn image_view(s: &Comet, path: &str, shown: &ShownFile, k: &Kit) -> El {
    let Some(picture) = shown.picture(&s.images) else { return centred(k, "This image could not be shown. Open it in the editor to see it.") };
    if picture.error().is_some() {
        return centred(k, "This image could not be shown. Open it in the editor to see it.");
    }
    let stage = picture.size().map(|[w, h]| {
        let name = path.rsplit('/').next().unwrap_or(path).to_owned();
        let image = el().role("image").label(name).pixels(picture.pixels());
        rune_kit::Stage::new(|s: &mut Comet| &mut s.panel.stage, [w as f32, h as f32], image)
            .icons(&ic::OUTLINE_MAGNIFIER_PLUS, &ic::OUTLINE_MAGNIFIER_MINUS, &ic::OUTLINE_EXPAND)
            .build(&s.panel.stage, k, s.panel.stage_size)
    });
    col().w_full().grow(1.0).min_h(0.0).on_layout(|s: &mut Comet, r| s.panel.stage_size = [r[2], r[3]]).children(stage)
}

fn preview(s: &Comet, tab: &TabInfo, path: &str, shown: &ShownFile, k: &Kit) -> El {
    let id = preview_key(&tab.id, path);
    let marks = s.pane_prose_marks();
    let copied = crate::reply::copied_for(s.copied.key(), &id);
    let text_str = shown.file.text.as_deref().unwrap_or("");
    let text_size = s.account.text_size();
    let mut h = DefaultHasher::new();
    (text_str, crate::theme::look_key(k, s.account.color_theme(), text_size), copied, &marks).hash(&mut h);
    let document = memo(format!("{id}-md"), h.finish(), || {
        let document = rune_kit::Markdown::new(text_str).scroll_wide(true);
        let folder = path.rsplit_once('/').map(|(folder, _)| folder);
        crate::reply::interactive(document, &tab.id, &id, folder, copied, k).highlights(marks.into_iter().map(|(ranges, current)| (ranges, crate::find::prose_mark(current)))).style(crate::theme::markdown(k, text_size)).selectable(true).build(k)
    });
    col().key(id).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(col().w_full().px(12.0).pb(16.0).child(document))
}

fn preview_key(tab: &str, path: &str) -> String {
    format!("preview-{tab}-{path}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::CoreMessage;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let tabs = serde_json::json!({ "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Fix login", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] });
        s.receive(Event::Message(serde_json::from_value(tabs).unwrap())).unwrap();
        let _ = s.sent();
        s
    }

    fn found(path: &str, file: &str) -> Event {
        Event::Message(CoreMessage::FileFound { project: "/code/web".into(), path: path.into(), file: file.into(), req_id: None })
    }

    fn open_files(s: &Comet) -> Vec<(String, Option<u32>)> {
        s.workspace.active_tab().map(|t| t.files.iter().map(|f| (f.path.clone(), f.line)).collect()).unwrap_or_default()
    }

    #[test]
    fn a_file_link_opens_the_file_the_core_finds_and_only_the_last_link_pressed_opens() {
        let mut s = comet();
        s.open_named_file("t", "login.ts", Some(4));
        s.open_named_file("t", "models/user.rb", None);
        let sent = serde_json::to_value(s.sent()).unwrap();
        assert_eq!(sent[1]["type"].as_str(), Some("cancel"));
        assert_eq!(sent[1]["reqId"], sent[0]["reqId"]);
        assert_eq!((sent[2]["type"].as_str(), sent[2]["project"].as_str(), sent[2]["path"].as_str()), (Some("file.find"), Some("/code/web"), Some("models/user.rb")));
        assert!(sent[2]["reqId"].is_string());
        s.receive(found("login.ts", "/code/web/src/login.ts")).unwrap();
        assert!(open_files(&s).is_empty(), "a later link was pressed, so login.ts does not open");
        s.receive(found("models/user.rb", "/code/web/app/models/user.rb")).unwrap();
        assert_eq!(open_files(&s), [("/code/web/app/models/user.rb".to_owned(), None)]);
        s.receive(found("models/user.rb", "/code/web/app/models/user.rb")).unwrap();
        assert_eq!(open_files(&s).len(), 1, "an answer opens its file once");
        let _ = s.sent();
        s.open_named_file("t", "models/user.rb", None);
        s.receive(found("models/user.rb", "/code/web/app/models/user.rb")).unwrap();
        let sent = serde_json::to_value(s.sent()).unwrap();
        assert!(sent.as_array().unwrap().iter().any(|m| m["type"] == "file.read"), "pressing the link again reads the file again: {sent}");
    }

    #[test]
    fn an_agent_opens_a_file_or_review_in_its_tabs_pane_and_leaves_settings_open() {
        let mut s = comet();
        s.open_settings("providers");
        let message = |value: serde_json::Value| Event::Message(serde_json::from_value(value).unwrap());
        s.receive(message(serde_json::json!({ "type": "file.show", "tabId": "t", "path": "/code/web/src/login.ts", "line": 3 }))).unwrap();
        assert_eq!(open_files(&s), [("/code/web/src/login.ts".to_owned(), Some(3))]);

        let asked = |s: &mut Comet| serde_json::to_value(s.sent()).unwrap().as_array().unwrap().iter().any(|m| m["type"] == "review.get" && m["tabId"] == "t" && m["scope"] == "git");
        let _ = s.sent();
        s.receive(message(serde_json::json!({ "type": "review.show", "tabId": "t", "scope": "git", "path": "src/login.ts" }))).unwrap();
        let tab = s.workspace.active_tab().unwrap();
        assert_eq!((tab.panel_open, tab.panel_active.as_deref(), tab.review_scope.as_deref()), (Some(true), Some("review"), Some("git")));
        assert!(s.workspace.settings_page.is_some(), "an agent does not close the user's settings");
        assert!(asked(&mut s));
        let review = serde_json::json!({ "type": "review", "tabId": "t", "scope": "git", "files": [{ "path": "src/login.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1,2 @@\n one\n+two\n" }] });
        s.receive(message(review)).unwrap();
        assert!(s.panel.revealing.get("t").is_some_and(|r| r.read), "Review scrolls to the file once it has read it");

        s.receive(message(serde_json::json!({ "type": "review.show", "tabId": "t", "scope": "git" }))).unwrap();
        assert!(asked(&mut s));
        assert!(s.panel.revealing.is_empty(), "with no file named, nothing waits to be scrolled to");
    }

    #[test]
    fn review_reads_the_changes_again_when_a_move_starts_waiting_and_opens_files_from_their_checkout() {
        use crate::keyboard::tests::{get, message, sent, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "git"));
        let _ = rt.state.sent();
        let moving = || message(serde_json::json!({ "type": "tab.moving", "tabId": "t", "project": "/w/side" }));
        get(&mut rt, moving());
        assert_eq!(sent(&rt, "review.get").len(), 1);
        get(&mut rt, moving());
        assert!(sent(&rt, "review.get").is_empty(), "the same move again changes nothing");

        let review = |dir: &str, unchanged: bool| {
            let files = if unchanged { serde_json::json!([]) } else { serde_json::json!([{ "path": "src/login.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1,2 @@\n one\n+two\n" }]) };
            message(serde_json::json!({ "type": "review", "tabId": "t", "scope": "git", "dir": dir, "rev": "a:b", "unchanged": unchanged, "files": files }))
        };
        get(&mut rt, review("/code/web", false));
        get(&mut rt, review("/w/side", true));
        assert_eq!(rt.state.panel.reviews["t"].dir.as_deref(), Some("/w/side"), "the same changes can be in another checkout");
        let open = rt.elements().into_iter().find(|e| e.label.as_deref() == Some("Open login.ts")).expect("a file's header opens it").rect;
        let (x, y) = (open[0] + open[2] / 2.0, open[1] + open[3] / 2.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(&mut rt);
        assert_eq!(open_files(&rt.state), [("/w/side/src/login.ts".to_owned(), None)]);
    }

    #[test]
    fn the_scope_menu_shows_every_scope() {
        let mut s = comet();
        s.toggle_panel();
        s.panel.scope_open = true;
        let widths = crate::shell::select_label_widths(s, "review-scope");
        assert_eq!(widths.len(), SCOPES.len());
        assert!(widths.iter().all(|w| *w > 0.0), "each scope's label draws: {widths:?}");
    }

    fn changes(paths: &[&str], lines: usize) -> Event {
        let patch = |p: &str| format!("--- a/{p}\n+++ b/{p}\n@@ -1 +1,{} @@\n one\n{}", lines + 1, "+two\n".repeat(lines));
        let files: Vec<_> = paths.iter().map(|p| serde_json::json!({ "path": p, "status": "modified", "additions": lines, "deletions": 0, "patch": patch(p) })).collect();
        Event::Message(serde_json::from_value(serde_json::json!({ "type": "review", "tabId": "t", "scope": "thread", "files": files })).unwrap())
    }

    #[test]
    fn review_keeps_its_folds_when_it_reads_the_changes_again() {
        let mut s = comet();
        s.toggle_panel();
        let folded = |s: &Comet| -> Vec<(String, bool)> {
            let diff = &s.panel.reviews["t"].diff.state;
            diff.files().iter().enumerate().map(|(i, f)| (f.path().to_owned(), diff.collapsed(i))).collect()
        };
        s.receive(changes(&["a", "b"], 1)).unwrap();
        s.panel.reviews.get_mut("t").unwrap().diff.state.set_collapsed(1, true);
        s.receive(changes(&["a", "b"], 1)).unwrap();
        s.receive(changes(&["0", "a", "b"], 2)).unwrap();
        assert_eq!(folded(&s), [("0".into(), false), ("a".into(), false), ("b".into(), true)], "a file whose patch changed keeps its fold by path");
        let many = ["0", "1", "2", "3", "4", "5", "6", "a", "b"];
        s.receive(changes(&many, 2)).unwrap();
        let open: Vec<String> = folded(&s).into_iter().filter(|f| !f.1).map(|f| f.0).collect();
        assert_eq!(open, ["0", "a"], "files new to a large change start folded, and the others stay");
    }

    #[test]
    fn review_keeps_its_place_over_a_read_and_a_tab_switch() {
        use crate::keyboard::tests::{get, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["b", "c"], 100));
        let (x, y) = rt.find("review-t").unwrap();
        rt.wheel(x, y, -1230.0);
        settle(&mut rt);
        // The file of the header at the top and the line under it, and how far down the view the line is.
        let top = |rt: &rune::Runtime<Comet>| {
            let elements = rt.elements();
            let view = rt.presented("review-t").unwrap().0[1];
            let first = |marks: fn(&str) -> bool| {
                let marked = elements.iter().filter(|e| e.label.as_deref().is_some_and(marks) && e.rect[1] + e.rect[3] > view + 1.0);
                marked.min_by(|a, b| a.rect[1].total_cmp(&b.rect[1])).expect("Review shows a line of a file")
            };
            let (file, line) = (first(|l| l.starts_with("Collapse ") && l != "Collapse all"), first(|l| l.contains(" line ")));
            ((file.label.clone(), line.label.clone()), line.rect[1] - view)
        };
        let (row, at) = top(&rt);
        get(&mut rt, changes(&["a", "b", "c"], 100));
        assert_eq!(top(&rt).0, row, "a file that came before it moves nothing");
        for _ in 0..4 {
            rt.update(|s, _| s.edit(|w| w.show_tab("u")));
            settle(&mut rt);
            rt.update(|s, _| s.edit(|w| w.show_tab("t")));
            for frame in 0..5 {
                rt.frame(1.0 / 60.0);
                let (now, y) = top(&rt);
                assert!(now == row && (y - at).abs() <= 20.0, "frame {frame}: {now:?} at {y}, not {row:?} at {at}");
            }
        }
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        get(&mut rt, changes(&["b", "c"], 100));
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        settle(&mut rt);
        assert_eq!(top(&rt).0, row, "and the place is kept over a read while another tab shows");
    }

    #[test]
    fn review_goes_back_to_a_folded_file_after_a_read_that_adds_one_above() {
        use crate::keyboard::tests::{get, settle, window};
        let files: Vec<String> = (10..60).map(|n| n.to_string()).collect();
        let mut paths: Vec<&str> = files.iter().map(String::as_str).collect();
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&paths, 1));
        let (x, y) = rt.find("review-t").unwrap();
        rt.wheel(x, y, -400.0);
        settle(&mut rt);
        let at = |rt: &rune::Runtime<Comet>| labelled(rt, "Expand 20").map(|e| e.rect[1] - rt.presented("review-t").unwrap().0[1]);
        assert_eq!(at(&rt), Some(0.0));
        paths.insert(0, "0");
        get(&mut rt, changes(&paths, 1));
        assert_eq!(at(&rt), Some(0.0), "while it shows");
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        paths.remove(0);
        get(&mut rt, changes(&paths, 1));
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        settle(&mut rt);
        assert_eq!(at(&rt), Some(0.0), "while another tab shows");
    }

    #[test]
    fn review_at_its_top_shows_a_file_a_read_adds_there() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["b", "c"], 100));
        get(&mut rt, changes(&["a", "b", "c"], 100));
        assert_eq!(labelled(&rt, "Collapse a").expect("the new file shows").rect[1], rt.presented("review-t").unwrap().0[1]);
    }

    #[test]
    fn a_file_s_header_stays_at_the_top_and_hides_the_code_under_it() {
        use crate::keyboard::tests::{get, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["a", "b"], 100));
        let (x, y) = rt.find("review-t").unwrap();
        rt.wheel(x, y, -500.0);
        settle(&mut rt);
        let [_, top, width, _] = rt.presented("review-t").unwrap().0;
        let elements = rt.elements();
        let at = |rect: [f32; 4]| elements.iter().any(|e| e.path.contains("/sticky/") && e.rect[1..] == rect[1..] && e.fill.a > 0.0);
        assert!(at([0.0, top, width, 40.0]), "it has a fill");
        assert!(at([0.0, top + 39.5, width, 0.5]), "and a line under it");
    }

    #[test]
    fn a_long_line_breaks_in_the_split_view() {
        use crate::keyboard::tests::{get, message, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        let long = "word ".repeat(60);
        let patch = format!("--- a/a\n+++ b/a\n@@ -1 +1 @@\n-one\n+{long}\n");
        get(&mut rt, message(serde_json::json!({ "type": "review", "tabId": "t", "scope": "thread", "files": [{ "path": "a", "status": "modified", "additions": 1, "deletions": 1, "patch": patch }] })));
        let label = format!("added line 1: {long}");
        assert_eq!(labelled(&rt, &label).unwrap().rect[3], 20.0);
        press_labelled(&mut rt, "Split diff");
        settle(&mut rt);
        let (line, view) = (labelled(&rt, &label).unwrap().rect, rt.presented("review-t").unwrap().0);
        assert!(line[3] >= 40.0 && line[0] + line[2] <= view[0] + view[2] + 0.5, "{line:?} in {view:?}");
    }

    fn file_read(path: &str, file: serde_json::Value) -> Event {
        let mut view = serde_json::json!({ "path": path, "binary": false, "truncated": false });
        view.as_object_mut().unwrap().extend(file.as_object().unwrap().clone());
        Event::Message(serde_json::from_value(serde_json::json!({ "type": "file", "project": "/code/x", "path": path, "file": view })).unwrap())
    }

    #[test]
    fn the_pane_reads_what_it_shows_again_after_a_turn_and_as_the_window_comes_back() {
        use crate::keyboard::tests::{get, sent, window};
        let result = || Event::Message(serde_json::from_value(serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "result", "id": "r", "isError": false, "durationMs": 1, "stopped": false } } })).unwrap());
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", Some(3)));
        assert_eq!(sent(&rt, "file.read").len(), 1);
        get(&mut rt, result());
        assert_eq!(sent(&rt, "file.read").len(), 1, "the agent may have edited it");
        rt.update(|s, _| s.refresh_outside());
        assert_eq!(sent(&rt, "file.read").len(), 1, "the user may have, in an editor");
        rt.update(|s, _| s.sync_panel());
        assert_eq!(sent(&rt, "file.read").len(), 0);
        rt.update(|s, _| s.open_review("t", "thread"));
        let _ = rt.state.sent();
        rt.update(|s, _| s.refresh_outside());
        assert_eq!(sent(&rt, "review.get").len(), 1);
    }

    #[test]
    fn a_file_read_again_keeps_its_place_and_selection_and_one_that_is_gone_says_so() {
        use crate::keyboard::tests::{get, settle, window};
        let words = |n: usize| serde_json::json!({ "text": (0..n).map(|i| format!("line {i}\n")).collect::<String>() });
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", Some(3)));
        get(&mut rt, file_read("/code/x/a.rs", words(200)));
        let (x, y) = rt.find("file-t-/code/x/a.rs").unwrap();
        rt.wheel(x, y, -1000.0);
        settle(&mut rt);
        let text_at = |rt: &rune::Runtime<Comet>, words: &str| rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words)).map(|e| (e.rect[0] + 10.0, e.rect[1] + 10.0));
        let row = text_at(&rt, "line 60").expect("it scrolled there");
        rt.pointer_down(row.0, row.1);
        rt.pointer_up(row.0, row.1);
        rt.pointer_down(row.0, row.1);
        rt.pointer_up(row.0, row.1);
        settle(&mut rt);
        let chosen = rt.selected_text();
        assert!(chosen.as_deref().is_some_and(|t| !t.is_empty()));
        rt.update(|s, _| s.pane_stale("t"));
        rt.frame(0.1);
        assert!(text_at(&rt, "line 60").is_some(), "it draws while it is read");
        get(&mut rt, file_read("/code/x/a.rs", words(201)));
        assert_eq!(text_at(&rt, "line 60"), Some(row));
        assert_eq!(rt.selected_text(), chosen);
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "missing": true })));
        assert!(text_at(&rt, "No file is at this path.").is_some());
    }

    #[test]
    fn an_image_read_again_keeps_its_zoom_and_draws_until_the_new_one_has_decoded() {
        use crate::keyboard::tests::{get, settle, window};
        let at = "/nowhere/a.bmp".to_owned();
        let read = |w, h, stamp: &str| file_read(&at, serde_json::json!({ "image": true, "mediaType": "image/bmp", "data": crate::images::tests::bitmap(w, h).data, "stamp": stamp }));
        let mut rt = window();
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let opened = at.clone();
        rt.update(move |s, _| s.open_file("t", &opened, None));
        get(&mut rt, read(40, 30, "1"));
        let picture = |rt: &rune::Runtime<Comet>| {
            let s = &rt.state;
            let shown = &s.panel.files[&("/code/x".to_owned(), at.clone())];
            (shown.picture(&s.images).unwrap().clone(), shown.picture.get().unwrap().clone())
        };
        let old = picture(&rt).1;
        assert_eq!(old.wait(), Ok([40, 30]), "the image decodes from the bytes the core sent");
        settle(&mut rt);
        assert!(rt.elements().iter().any(|e| e.role == "image"), "the picture draws in place of lines of text");
        rt.update(|s, tx| s.panel.stage.zoom_by(3.0, tx));
        settle(&mut rt);
        assert!(rt.state.panel.stage.zoomed());
        let unchanged = rt.state.take_file("/code/x".into(), at.clone(), match read(40, 30, "1") {
            Event::Message(crate::protocol::CoreMessage::File { file, .. }) => file,
            _ => unreachable!(),
        });
        assert!(!unchanged, "a file with the same stamp and bytes is not taken again");
        let load_id = crate::images::tests::load_id;
        assert_eq!(load_id(&picture(&rt).1), load_id(&old), "a file that did not change is not decoded again");
        rt.update(|s, _| s.pane_stale("t"));
        let _ = rt.state.sent();
        rt.update(|s, _| s.sync_panel());
        rt.update(|s, tx| s.receive_in(read(60, 50, "2"), tx));
        let before = rt.state.panel.files[&("/code/x".to_owned(), at.clone())].before.as_ref().map(load_id);
        assert_eq!(before, Some(load_id(&old)), "the old picture draws until the new one is ready");
        let (drawn, new) = picture(&rt);
        assert!(drawn.is_ready());
        assert_eq!(new.wait(), Ok([60, 50]));
        assert_eq!(picture(&rt).0.size(), Some([60, 50]));
        assert!(rt.state.panel.stage.zoomed());
    }

    #[test]
    fn an_image_read_again_sends_its_stamp_and_keeps_its_picture_when_unchanged() {
        use crate::keyboard::tests::{get, window};
        let at = "/nowhere/a.bmp".to_owned();
        let mut rt = window();
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let opened = at.clone();
        rt.update(move |s, _| s.open_file("t", &opened, None));
        get(&mut rt, file_read(&at, serde_json::json!({ "image": true, "mediaType": "image/bmp", "data": crate::images::tests::bitmap(40, 30).data, "stamp": "1" })));
        let key = ("/code/x".to_owned(), at.clone());
        let old = {
            let s = &rt.state;
            s.panel.files[&key].picture(&s.images).unwrap().clone()
        };
        rt.update(|s, _| s.pane_stale("t"));
        let _ = rt.state.sent();
        rt.update(|s, _| s.sync_panel());
        let read = rt.state.sent().into_iter().find(|m| m["type"] == "file.read").expect("the file is read again");
        assert_eq!(read["stamp"], "1");
        rt.update(|s, tx| s.receive_in(file_read(&at, serde_json::json!({ "image": true, "stamp": "1", "unchanged": true })), tx));
        let shown = &rt.state.panel.files[&key];
        assert_eq!(shown.file.data.as_deref(), Some(crate::images::tests::bitmap(40, 30).data.as_str()));
        let load_id = crate::images::tests::load_id;
        assert_eq!(load_id(shown.picture.get().unwrap()), load_id(&old), "the decoded picture stays");
    }

    #[test]
    fn an_image_too_large_to_send_says_so() {
        use crate::keyboard::tests::{get, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/nowhere/huge.png", None));
        get(&mut rt, file_read("/nowhere/huge.png", serde_json::json!({ "image": true, "truncated": true })));
        settle(&mut rt);
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("This image is too large to preview.")));
    }

    #[test]
    fn the_new_button_and_the_toggle_stay_in_the_pane_and_the_tab_in_front_scrolls_into_sight() {
        use crate::keyboard::tests::{settle, window};
        let mut rt = window();
        let rect = |rt: &rune::Runtime<Comet>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key} shows")).rect;
        let seen = |rt: &rune::Runtime<Comet>, key: &str| {
            let (tabs, tab) = (rect(rt, "panel-tabs"), rect(rt, key));
            tab[0] >= tabs[0] - 1.0 && tab[0] + tab[2] <= tabs[0] + tabs[2] + 1.0
        };
        for i in 0..12 {
            rt.update(|s, _| s.open_file("t", &format!("/code/x/a_long_file_{i:02}.rs"), None));
        }
        settle(&mut rt);
        let pane = rect(&rt, "panel-card");
        for key in ["panel-toggle", "pane-new"] {
            let button = rect(&rt, key);
            assert!(button[0] >= pane[0] && button[0] + button[2] <= pane[0] + pane[2], "{key} is in the pane: {button:?} in {pane:?}");
        }
        let ids: Vec<String> = rt.state.workspace.tabs[0].files.iter().map(|f| format!("panel-{}", f.id)).collect();
        assert!(seen(&rt, &ids[11]) && !seen(&rt, &ids[0]));
        rt.update(|s, _| s.open_review("t", "git"));
        settle(&mut rt);
        assert!(seen(&rt, "panel-review"));
        rt.update(|s, _| s.toggle_panel());
        settle(&mut rt);
        rt.update(|s, _| s.open_file("t", "/code/x/a_long_file_11.rs", None));
        settle(&mut rt);
        assert!(seen(&rt, &ids[11]), "a pane that opens shows its tab in front");
    }

    #[test]
    fn a_tab_of_the_pane_shows_as_the_button_goes_down_and_its_close_button_shows_none() {
        use crate::keyboard::tests::{settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        rt.update(|s, _| s.open_review("t", "git"));
        settle(&mut rt);
        let file = rt.state.workspace.tabs[0].files[0].id.clone();
        let active = |rt: &rune::Runtime<Comet>| rt.state.workspace.tabs[0].panel_active.clone();
        let (x, y) = rt.find(&format!("close-{file}")).unwrap();
        rt.pointer_down(x, y);
        settle(&mut rt);
        assert_eq!(active(&rt).as_deref(), Some("review"));
        rt.pointer_up(x, y + 100.0);
        let (x, y) = rt.find(&format!("panel-{file}")).unwrap();
        rt.pointer_down(x - 20.0, y);
        settle(&mut rt);
        assert_eq!(active(&rt), Some(file));
        rt.pointer_up(x - 20.0, y);
    }

    fn review(tab: &str, scope: &str, files: &[(&str, usize, usize)]) -> Event {
        let files: Vec<_> = files
            .iter()
            .map(|&(p, added, removed)| {
                let patch = format!("--- a/{p}\n+++ b/{p}\n@@ -1,{} +1,{} @@\n one\n{}{}", removed + 1, added + 1, "-gone\n".repeat(removed), "+two\n".repeat(added));
                serde_json::json!({ "path": p, "status": "modified", "additions": added, "deletions": removed, "patch": patch })
            })
            .collect();
        crate::keyboard::tests::message(serde_json::json!({ "type": "review", "tabId": tab, "scope": scope, "files": files }))
    }

    fn unfolded(rt: &rune::Runtime<Comet>, tab: &str) -> Vec<String> {
        let diff = &rt.state.panel.reviews[tab].diff.state;
        diff.files().iter().enumerate().filter(|&(i, _)| !diff.collapsed(i)).map(|(_, f)| f.path().to_owned()).collect()
    }

    fn labelled(rt: &rune::Runtime<Comet>, label: &str) -> Option<rune::ElementInfo> {
        rt.elements().into_iter().find(|e| e.label.as_deref() == Some(label))
    }

    fn shows_text(rt: &rune::Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    fn shows_key(rt: &rune::Runtime<Comet>, key: &str) -> bool {
        rt.elements().iter().any(|e| e.key.as_deref() == Some(key))
    }

    fn press_labelled(rt: &mut rune::Runtime<Comet>, label: &str) {
        let r = labelled(rt, label).unwrap_or_else(|| panic!("{label} shows")).rect;
        let (x, y) = (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        crate::keyboard::tests::settle(rt);
    }

    #[test]
    fn review_says_in_its_scope_s_words_that_nothing_changed() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "git"));
        get(&mut rt, review("t", "git", &[]));
        assert!(shows_text(&rt, "Git changes"), "the menu names the scope");
        assert!(shows_text(&rt, "There are no uncommitted changes."));
        assert!(!shows_text(&rt, "0 files") && labelled(&rt, "Collapse all").is_none(), "with no files, nothing counts or folds them");
    }

    #[test]
    fn review_counts_the_files_and_the_lines_all_its_changes_add_and_remove() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, review("t", "thread", &[("a", 2, 1), ("b", 3, 2)]));
        for words in ["2 files", "+5", "-3"] {
            assert!(shows_text(&rt, words), "{words} shows");
        }
    }

    #[test]
    fn collapse_all_folds_every_file_and_then_offers_to_expand_them() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["a", "b"], 1));
        press_labelled(&mut rt, "Collapse all");
        assert!(unfolded(&rt, "t").is_empty());
        press_labelled(&mut rt, "Expand all");
        assert_eq!(unfolded(&rt, "t"), ["a", "b"]);
    }

    #[test]
    fn a_file_s_header_folds_its_diff_and_says_it_can_expand_it() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["a", "b"], 1));
        press_labelled(&mut rt, "Collapse a");
        assert_eq!(unfolded(&rt, "t"), ["b"]);
        assert_eq!(labelled(&rt, "Expand a").expect("the header offers to open it again").expanded, Some(false));
        assert_eq!(labelled(&rt, "Collapse b").expect("the other file stays open").expanded, Some(true));
    }

    #[test]
    fn the_split_view_draws_review_split_now_and_when_it_reads_other_changes() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["a"], 1));
        press_labelled(&mut rt, "Split diff");
        assert_eq!(rt.state.panel.reviews["t"].diff.state.mode(), DiffMode::Split);
        rt.update(|s, _| s.open_review("t", "git"));
        get(&mut rt, review("t", "git", &[("a", 1, 0)]));
        assert_eq!(rt.state.panel.reviews["t"].diff.state.mode(), DiffMode::Split, "a scope read afresh draws split too");
    }

    #[test]
    fn a_change_of_eight_files_opens_every_diff() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        let eight = ["0", "1", "2", "3", "4", "5", "6", "7"];
        get(&mut rt, changes(&eight, 1));
        assert_eq!(unfolded(&rt, "t"), eight);
    }

    fn review_show(tab: &str, scope: &str, path: &str) -> Event {
        crate::keyboard::tests::message(serde_json::json!({ "type": "review.show", "tabId": tab, "scope": scope, "path": path }))
    }

    const NINE: [&str; 9] = ["0", "1", "2", "3", "4", "5", "6", "7", "8"];

    #[test]
    fn the_file_an_agent_shows_opens_in_review_once_review_has_read_it_though_review_folds_the_rest() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        get(&mut rt, review_show("t", "thread", "4"));
        get(&mut rt, changes(&NINE, 1));
        assert_eq!(unfolded(&rt, "t"), ["4"]);
        assert!(rt.state.panel.revealing.is_empty(), "it is shown once");
    }

    #[test]
    fn the_file_an_agent_shows_wins_over_the_place_review_was_at() {
        use crate::keyboard::tests::{get, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["b", "c", "d", "e"], 100));
        let (x, y) = rt.find("review-t").unwrap();
        rt.wheel(x, y, -500.0);
        settle(&mut rt);
        get(&mut rt, review_show("t", "thread", "d"));
        get(&mut rt, changes(&["a", "b", "c", "d", "e"], 100));
        assert_eq!(labelled(&rt, "Collapse d").expect("the file shows").rect[1], rt.presented("review-t").unwrap().0[1]);
    }

    #[test]
    fn the_changes_of_another_tab_do_not_count_as_the_ones_an_agent_waits_on() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.edit(|w| w.set_review_scope("u", "git")));
        get(&mut rt, review_show("t", "git", "4"));
        get(&mut rt, review("u", "git", &[("4", 1, 0)]));
        get(&mut rt, review("t", "git", &NINE.map(|p| (p, 1, 0))));
        assert_eq!(unfolded(&rt, "t"), ["4"]);
    }

    #[test]
    fn each_tab_keeps_the_file_an_agent_shows_until_its_review_has_read_it() {
        use crate::keyboard::tests::{get, message, window};
        for path in [Some("2"), None] {
            let mut rt = window();
            rt.update(|s, _| s.edit(|w| w.set_review_scope("u", "thread")));
            get(&mut rt, review_show("u", "thread", "4"));
            get(&mut rt, message(serde_json::json!({ "type": "review.show", "tabId": "t", "scope": "thread", "path": path })));
            get(&mut rt, review("t", "thread", &NINE.map(|p| (p, 1, 0))));
            assert_eq!(unfolded(&rt, "t"), path.into_iter().collect::<Vec<_>>(), "{path:?}");
            rt.update(|s, _| s.edit(|w| w.show_tab("u")));
            get(&mut rt, review("u", "thread", &NINE.map(|p| (p, 1, 0))));
            assert_eq!(unfolded(&rt, "u"), ["4"], "{path:?}");
        }
    }

    #[test]
    fn review_an_agent_shows_waits_while_the_user_types_in_a_terminal_then_opens_at_its_file() {
        use crate::keyboard::tests::{get, run, sent, type_words, typed_ago, window};
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let terminal = rt.state.workspace.tabs[0].terminals[0].id.clone();
        type_words(&mut rt, "ls");
        let _ = rt.state.sent();

        get(&mut rt, review_show("t", "thread", "2"));
        assert_eq!(rt.state.workspace.tab("t").unwrap().panel_active, Some(terminal));
        assert!(sent(&rt, "review.get").is_empty());

        get(&mut rt, review_show("u", "thread", "4"));
        assert_eq!(rt.state.workspace.tab("u").unwrap().panel_active.as_deref(), Some("review"));

        typed_ago(&mut rt, 4);
        get(&mut rt, review_show("t", "thread", "2"));
        assert_eq!(rt.state.workspace.tab("t").unwrap().panel_active.as_deref(), Some("review"));
        assert_eq!(sent(&rt, "review.get").iter().filter(|m| m["tabId"] == "t").count(), 1);
        get(&mut rt, review("t", "thread", &NINE.map(|p| (p, 1, 0))));
        assert_eq!(unfolded(&rt, "t"), ["2"]);
    }

    #[test]
    fn a_closed_tab_no_longer_waits_to_scroll_to_a_file() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        get(&mut rt, review_show("t", "thread", "2"));
        get(&mut rt, review_show("u", "thread", "4"));
        rt.update(|s, _| s.edit(|w| w.close_tab("u")));
        assert_eq!(rt.state.panel.revealing.keys().collect::<Vec<_>>(), ["t"]);
    }

    #[test]
    fn a_plugin_panel_in_front_draws_in_place_of_review_and_reads_no_changes() {
        use crate::keyboard::tests::{click, get, message, sent, window};
        let mut rt = window();
        get(&mut rt, message(serde_json::json!({ "type": "layout", "tabId": "t", "layout": { "sidebar": null, "panels": [{ "id": "guide.p", "title": "Guide", "plugin": "guide", "root": 1 }], "cards": [] } })));
        let _ = rt.state.sent();
        get(&mut rt, message(serde_json::json!({ "type": "panel.show", "tabId": "t", "id": "guide.p" })));
        assert!(sent(&rt, "review.get").is_empty());
        assert!(!shows_key(&rt, "review-scope-trigger"));
        click(&mut rt, "panel-review");
        assert_eq!(sent(&rt, "review.get").len(), 1);
        assert!(shows_key(&rt, "review-scope-trigger"), "Review draws beside the plugin's tab");
    }

    #[test]
    fn a_plugin_panel_whose_plugin_is_late_keeps_the_front() {
        use crate::keyboard::tests::{get, message, sent, window};
        let layout = |panels: serde_json::Value, late: serde_json::Value| message(serde_json::json!({ "type": "layout", "tabId": "t", "layout": { "panels": panels, "cards": [], "latePanels": late } }));
        let guide = || layout(serde_json::json!([{ "id": "guide.p", "title": "Guide", "plugin": "guide", "root": 1 }]), serde_json::json!([]));
        let mut rt = window();
        get(&mut rt, guide());
        get(&mut rt, message(serde_json::json!({ "type": "panel.show", "tabId": "t", "id": "guide.p" })));
        let _ = rt.state.sent();
        get(&mut rt, layout(serde_json::json!([]), serde_json::json!(["guide.p"])));
        assert!(!shows_key(&rt, "review-scope-trigger"), "Review does not take the late panel's place");
        assert!(sent(&rt, "review.get").is_empty());
        get(&mut rt, layout(serde_json::json!([]), serde_json::json!([])));
        assert!(shows_key(&rt, "review-scope-trigger"), "a panel that is gone gives way to Review");
        assert_eq!(sent(&rt, "review.get").len(), 1);
        get(&mut rt, guide());
        assert!(!shows_key(&rt, "review-scope-trigger"));
    }

    #[test]
    fn a_terminal_in_front_of_the_pane_reads_no_changes() {
        use crate::keyboard::tests::{run, sent, window};
        let mut rt = window();
        let _ = rt.state.sent();
        run(&mut rt, |s, tx| s.new_terminal(tx));
        assert!(sent(&rt, "review.get").is_empty());
    }

    #[test]
    fn the_terminal_whose_tab_is_chosen_in_the_pane_takes_the_keyboard() {
        use crate::keyboard::tests::{click, settle, window};
        let mut rt = window();
        let mut terminal = None;
        rt.update(|s, _| s.edit(|w| terminal = w.new_terminal("t")));
        let terminal = terminal.expect("the tab is there");
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        settle(&mut rt);
        click(&mut rt, &format!("panel-{terminal}"));
        let mut focused = None;
        rt.update(|_, tx| focused = tx.focused().map(str::to_owned));
        assert_eq!(focused, Some(crate::terminal_view::key(&terminal)));
    }

    #[test]
    fn the_toggle_s_tooltip_shows_the_shortcut() {
        let rt = crate::keyboard::tests::window();
        let toggle = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("panel-toggle")).expect("the toggle shows");
        assert_eq!(toggle.help.as_deref(), Some(r"Panel ⌘\"));
    }

    #[test]
    fn closing_another_tab_does_not_read_review_again() {
        use crate::keyboard::tests::{sent, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        settle(&mut rt);
        let _ = rt.state.sent();
        rt.update(|s, _| s.edit(|w| w.close_tab("u")));
        assert!(sent(&rt, "review.get").is_empty());
    }

    #[test]
    fn a_file_read_for_the_pane_is_held_until_its_tab_closes() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "text": "fn a() {}\n" })));
        rt.update(|s, _| s.open_review("t", "thread"));
        assert_eq!(rt.state.panel.files_held(), 1, "Review in front leaves the file open in its tab");
        let file = rt.state.workspace.tabs[0].files[0].id.clone();
        rt.update(|s, _| s.close_pane_tab("t", &file));
        assert_eq!(rt.state.panel.files_held(), 0);
    }

    #[test]
    fn a_markdown_file_opens_on_its_preview_or_at_a_line_on_its_source() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        let words = || serde_json::json!({ "text": "# Hi\nthere\n" });
        rt.update(|s, _| s.open_file("t", "/code/x/README.md", None));
        get(&mut rt, file_read("/code/x/README.md", words()));
        assert!(shows_key(&rt, "preview-t-/code/x/README.md") && !shows_key(&rt, "file-t-/code/x/README.md"));
        rt.update(|s, _| s.open_file("t", "/code/x/notes.MD", Some(2)));
        get(&mut rt, file_read("/code/x/notes.MD", words()));
        assert!(shows_key(&rt, "file-t-/code/x/notes.MD"), "the line shows marked");
    }

    fn numbered(n: usize) -> serde_json::Value {
        serde_json::json!({ "text": (1..=n).map(|i| format!("line {i}\n")).collect::<String>() })
    }

    fn file_show(path: &str, line: Option<u32>) -> Event {
        crate::keyboard::tests::message(serde_json::json!({ "type": "file.show", "tabId": "t", "path": path, "line": line }))
    }

    /// The core's answer to the last read of `path`, by its request.
    fn answer_read(rt: &mut rune::Runtime<Comet>, path: &str, file: serde_json::Value) {
        let asked = crate::keyboard::tests::sent(rt, "file.read").into_iter().rfind(|m| m["path"] == path).unwrap_or_else(|| panic!("{path} is read"));
        let Event::Message(CoreMessage::File { project, path, file, .. }) = file_read(path, file) else { unreachable!() };
        let req_id = asked["reqId"].as_str().map(str::to_owned);
        crate::keyboard::tests::get(rt, Event::Message(CoreMessage::File { project, path, file, req_id }));
    }

    /// How far a line's middle is down the pane, from 0 at its top to 1 at its bottom.
    fn line_at(rt: &rune::Runtime<Comet>, path: &str, line: usize) -> Option<f32> {
        let view = rt.presented(&format!("file-t-{path}")).expect("the file's source shows").0;
        let row = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(&format!("line {line}")))?.rect;
        let at = (row[1] + row[3] / 2.0 - view[1]) / view[3];
        (0.0..=1.0).contains(&at).then_some(at)
    }

    #[test]
    fn a_file_opened_at_a_line_scrolls_to_it_with_lines_above_it() {
        use crate::keyboard::tests::{get, settle, window};
        let at = "/code/x/a.rs";
        let mut rt = window();
        get(&mut rt, file_show(at, Some(400)));
        answer_read(&mut rt, at, numbered(900));
        let shown = |rt: &rune::Runtime<Comet>, line: usize| line_at(rt, at, line).is_some_and(|y| (0.2..0.8).contains(&y));
        assert!(shown(&rt, 400), "a file whose text comes later: {:?}", line_at(&rt, at, 400));

        get(&mut rt, file_show(at, Some(700)));
        answer_read(&mut rt, at, numbered(900));
        assert!(shown(&rt, 700), "a second line of a file in front");

        let (x, y) = rt.find("file-t-/code/x/a.rs").unwrap();
        rt.wheel(x, y, 5000.0);
        settle(&mut rt);
        assert!(!shown(&rt, 700));
        rt.update(|s, _| s.open_named_file("t", "a.rs", Some(700)));
        get(&mut rt, crate::keyboard::tests::message(serde_json::json!({ "type": "file.found", "project": "/code/x", "path": "a.rs", "file": at })));
        answer_read(&mut rt, at, numbered(900));
        assert!(shown(&rt, 700), "a link to the same line again");

        rt.wheel(x, y, 5000.0);
        settle(&mut rt);
        rt.update(|s, _| s.pane_stale("t"));
        rt.update(|s, _| s.sync_panel());
        answer_read(&mut rt, at, numbered(901));
        assert!(!shown(&rt, 700), "a later read leaves the place the user scrolled to");
    }

    #[test]
    fn a_file_opened_at_a_line_behind_something_scrolls_to_it_once_it_shows() {
        use crate::keyboard::tests::{get, run, settle, type_words, window};
        let at = "/code/x/a.rs";
        let mut rt = window();
        rt.update(|s, _| s.open_settings("providers"));
        get(&mut rt, file_show(at, Some(400)));
        answer_read(&mut rt, at, numbered(900));
        rt.update(|s, _| s.edit(|w| w.settings_page = None));
        settle(&mut rt);
        assert!(line_at(&rt, at, 400).is_some(), "behind Settings");

        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        get(&mut rt, file_show(at, Some(600)));
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        settle(&mut rt);
        answer_read(&mut rt, at, numbered(900));
        assert!(line_at(&rt, at, 600).is_some(), "in another tab");

        run(&mut rt, crate::shell::commands::new_terminal);
        type_words(&mut rt, "ls");
        get(&mut rt, file_show(at, Some(200)));
        let file = rt.state.workspace.tabs[0].files[0].id.clone();
        crate::keyboard::tests::click(&mut rt, &format!("panel-{file}"));
        answer_read(&mut rt, at, numbered(900));
        assert!(line_at(&rt, at, 200).is_some(), "behind a terminal the user types in");
    }

    #[test]
    fn a_file_opened_at_a_line_scrolls_to_it_once_a_retry_reads_it() {
        use crate::keyboard::tests::{click, get, message, sent, window};
        let at = "/code/x/a.rs";
        let mut rt = window();
        get(&mut rt, file_show(at, Some(400)));
        let id = sent(&rt, "file.read")[0]["reqId"].clone();
        get(&mut rt, message(serde_json::json!({ "type": "error", "message": "no", "reqId": id })));
        click(&mut rt, "read-retry");
        answer_read(&mut rt, at, numbered(900));
        assert!(line_at(&rt, at, 400).is_some());
    }

    #[test]
    fn a_file_opened_again_while_in_front_is_read_again() {
        use crate::keyboard::tests::{get, sent, window};
        let at = "/code/x/a.rs";
        let mut rt = window();
        get(&mut rt, file_show(at, None));
        answer_read(&mut rt, at, serde_json::json!({ "text": "old\n" }));
        get(&mut rt, file_show(at, None));
        answer_read(&mut rt, at, serde_json::json!({ "text": "new\n" }));
        assert!(shows_text(&rt, "new") && !shows_text(&rt, "old"));
        rt.update(|s, _| s.open_file("t", at, None));
        assert_eq!(sent(&rt, "file.read").len(), 1, "the user opened it again");
    }

    #[test]
    fn a_markdown_file_in_preview_opened_at_a_line_shows_its_source_and_then_its_preview_again() {
        use crate::keyboard::tests::{get, window};
        let at = "/code/x/README.md";
        let (preview, source) = (format!("preview-t-{at}"), format!("file-t-{at}"));
        let mut rt = window();
        get(&mut rt, file_show(at, Some(3)));
        answer_read(&mut rt, at, numbered(900));
        press_labelled(&mut rt, "Preview");
        assert!(shows_key(&rt, &preview));
        get(&mut rt, file_show(at, Some(400)));
        answer_read(&mut rt, at, numbered(900));
        assert!(shows_key(&rt, &source) && line_at(&rt, at, 400).is_some());
        get(&mut rt, file_show(at, None));
        assert!(shows_key(&rt, &preview), "opened at no line, it shows its preview");
        press_labelled(&mut rt, "Source");
        get(&mut rt, file_show(at, Some(5)));
        get(&mut rt, file_show(at, None));
        assert!(shows_key(&rt, &source), "the source the user chose stays");
    }

    #[test]
    fn only_a_markdown_file_offers_a_preview() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "text": "fn a() {}\n" })));
        assert!(labelled(&rt, "Markdown view").is_none());
        assert!(shows_key(&rt, "file-t-/code/x/a.rs"));
    }

    #[test]
    fn a_markdown_file_keeps_the_source_the_user_chose_while_the_tabs_change() {
        use crate::keyboard::tests::{click, get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/README.md", None));
        get(&mut rt, file_read("/code/x/README.md", serde_json::json!({ "text": "# Hi\n" })));
        press_labelled(&mut rt, "Source");
        assert!(shows_key(&rt, "file-t-/code/x/README.md"));
        click(&mut rt, "panel-review");
        let file = rt.state.workspace.tabs[0].files[0].id.clone();
        click(&mut rt, &format!("panel-{file}"));
        assert!(shows_key(&rt, "file-t-/code/x/README.md"), "it still shows its source");
    }

    #[test]
    fn a_missing_file_offers_no_editor_to_open_it_in() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "text": "fn a() {}\n" })));
        assert!(labelled(&rt, "Open in editor").is_some());
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "missing": true })));
        assert!(labelled(&rt, "Open in editor").is_none());
    }

    #[test]
    fn a_binary_file_says_to_open_it_in_the_editor() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.bin", None));
        get(&mut rt, file_read("/code/x/a.bin", serde_json::json!({ "binary": true })));
        assert!(shows_text(&rt, "This is a binary file. Open it in the editor to see it."));
    }

    #[test]
    fn a_file_s_lines_are_numbered_from_one() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        rt.update(|s, _| s.open_file("t", "/code/x/a.rs", None));
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "text": "fn a() {}\nfn b() {}\n" })));
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        let number = |line: &str| texts.iter().position(|t| t == line).map(|i| texts[i - 1].clone());
        assert_eq!((number("fn a() {}"), number("fn b() {}")), (Some("1".to_owned()), Some("2".to_owned())));
        let numbers = rt.elements().into_iter().filter(|e| e.path.contains("file-t-") && e.text.as_deref() == Some("1"));
        assert_eq!(numbers.count(), 1, "one column of numbers");
        assert!(labelled(&rt, "Collapse /code/x/a.rs").is_none(), "and no header");
        get(&mut rt, file_read("/code/x/a.rs", serde_json::json!({ "text": "" })));
        assert!(shows_text(&rt, "Empty file") && !shows_text(&rt, "No changes"));
    }

    #[test]
    fn the_scope_menu_opens_and_review_compares_with_the_scope_chosen_in_it() {
        use crate::keyboard::tests::{click, sent, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        settle(&mut rt);
        click(&mut rt, "review-scope-trigger");
        let _ = rt.state.sent();
        press_labelled(&mut rt, "Git changes");
        assert_eq!(rt.state.workspace.tabs[0].review_scope.as_deref(), Some("git"));
        assert_eq!(sent(&rt, "review.get")[0]["scope"], "git");
    }

    #[test]
    fn review_keeps_the_lines_selected_when_it_reads_the_same_changes_again() {
        use crate::keyboard::tests::{get, settle, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "thread"));
        get(&mut rt, changes(&["a"], 2));
        let elements = rt.elements();
        let row = elements.iter().position(|e| e.label.as_deref() == Some("added line 2: two")).expect("the line shows");
        let number = elements[row..].iter().find(|e| e.key.as_deref() == Some("nn")).expect("its number shows").rect;
        let (x, y) = (number[0] + number[2] / 2.0, number[1] + number[3] / 2.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(&mut rt);
        let selected = rt.state.panel.reviews["t"].diff.state.selected_text();
        assert_eq!(selected.as_deref(), Some("two"));
        get(&mut rt, changes(&["a"], 2));
        assert_eq!(rt.state.panel.reviews["t"].diff.state.selected_text(), selected);
    }

    #[test]
    fn review_caches_rev_sends_it_on_resync_and_keeps_files_when_unchanged() {
        use crate::keyboard::tests::{get, message, sent, window};
        let mut rt = window();
        rt.update(|s, _| s.open_review("t", "git"));
        let _ = rt.state.sent();
        let patch = "--- a/a.rs\n+++ b/a.rs\n@@ -1 +1,2 @@\n one\n+two\n";
        get(&mut rt, message(serde_json::json!({
            "type": "review",
            "tabId": "t",
            "scope": "git",
            "rev": "base1:tree1",
            "files": [{ "path": "a.rs", "status": "modified", "additions": 1, "deletions": 0, "patch": patch }]
        })));
        assert_eq!(rt.state.panel.reviews["t"].files.len(), 1);
        assert_eq!(rt.state.panel.reviews["t"].rev.as_deref(), Some("base1:tree1"));

        rt.update(|s, _| s.refresh_outside());
        let asked = sent(&rt, "review.get");
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["rev"].as_str(), Some("base1:tree1"));

        get(&mut rt, review_show("t", "git", "a.rs"));
        get(&mut rt, message(serde_json::json!({
            "type": "review",
            "tabId": "t",
            "scope": "git",
            "rev": "base1:tree1",
            "unchanged": true,
            "files": []
        })));
        assert_eq!(rt.state.panel.reviews["t"].files.len(), 1);
        assert!(rt.state.panel.revealing.is_empty(), "revealing completes even when review is unchanged");
    }

    fn opened(open: fn(&mut Comet)) -> rune::Runtime<Comet> {
        let mut rt = crate::keyboard::tests::window();
        let _ = rt.state.sent();
        rt.update(|s, _| open(s));
        crate::keyboard::tests::settle(&mut rt);
        rt
    }

    // Each pane that reads from the core: how it opens, what it asks, what it says as it waits, and its answer.
    type Pane = (fn(&mut Comet), &'static str, &'static str, serde_json::Value, &'static str);

    fn panes() -> [Pane; 2] {
        let review = serde_json::json!({ "type": "review", "tabId": "t", "scope": "git", "files": [] });
        let file = serde_json::json!({ "type": "file", "project": "/code/x", "path": "/code/x/a.rs", "file": { "path": "a.rs", "text": "fn main() {}" } });
        [
            (|s| s.open_review("t", "git"), "review.get", "Loading changes…", review, "There are no uncommitted changes."),
            (|s| s.open_file("t", "a.rs", None), "file.read", "Reading the file…", file, "fn main() {}"),
        ]
    }

    #[test]
    fn a_failed_read_says_why_and_retry_asks_again() {
        use crate::keyboard::tests::{click, get, message, sent};
        for (open, kind, waiting, answer, shown) in panes() {
            let mut rt = opened(open);
            assert!(shows_text(&rt, waiting));
            for reason in ["git diff exited with code 128", "still broken"] {
                let asked = sent(&rt, kind);
                assert_eq!(asked.len(), 1, "{kind}");
                get(&mut rt, message(serde_json::json!({ "type": "error", "message": reason, "reqId": asked[0]["reqId"] })));
                rt.update(|s, _| s.toasts = Default::default());
                crate::keyboard::tests::settle(&mut rt);
                assert!(shows_text(&rt, reason) && !shows_text(&rt, waiting), "{kind}: the pane itself says why");
                assert!(rt.state.sent().is_empty(), "{kind}: only the user asks again");
                click(&mut rt, "read-retry");
                assert!(shows_text(&rt, waiting) && !shows_text(&rt, reason), "{kind}");
            }
            let mut answer = answer;
            answer["reqId"] = sent(&rt, kind)[0]["reqId"].clone();
            get(&mut rt, message(answer));
            assert!(shows_text(&rt, shown) && !shows_text(&rt, waiting), "{kind}");
        }
    }

    #[test]
    fn a_read_that_fails_again_keeps_what_the_pane_shows() {
        use crate::keyboard::tests::{get, message, sent};
        for (open, kind, _, mut answer, shown) in panes() {
            let mut rt = opened(open);
            answer["reqId"] = sent(&rt, kind)[0]["reqId"].clone();
            get(&mut rt, message(answer));
            rt.update(|s, _| {
                s.pane_stale("t");
                s.sync_panel();
            });
            let id = sent(&rt, kind)[0]["reqId"].clone();
            get(&mut rt, message(serde_json::json!({ "type": "error", "message": "no", "reqId": id })));
            assert!(shows_text(&rt, shown) && rt.find("read-retry").is_none(), "{kind}");
        }
    }

    #[test]
    fn a_failed_read_is_asked_again_once_the_core_is_back() {
        use crate::keyboard::tests::{get, message, sent};
        for (open, kind, waiting, ..) in panes() {
            let mut rt = opened(open);
            let id = sent(&rt, kind)[0]["reqId"].clone();
            get(&mut rt, message(serde_json::json!({ "type": "error", "message": "no", "reqId": id })));
            get(&mut rt, Event::Reconnecting { reason: "restarting".into(), attempt: 1 });
            get(&mut rt, Event::Ready(crate::shell::local_core()));
            assert_eq!(sent(&rt, kind).len(), 1, "{kind}");
            assert!(shows_text(&rt, waiting), "{kind}");
        }
    }
}
