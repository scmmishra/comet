//! The view pane beside the thread: its tabs, Review on the
//! tab's changes, and files open in it.

use crate::format;
use crate::protocol::{ClientMessage, FileChange, FileTabInfo, FileView, TabInfo};
use crate::shell::Comet;
use crate::workspace::Workspace;
use rune::{El, ScrollSpec, Tx, col, el, icon, memo, row, text};
use crate::diff_view::{DiffMode, DiffState, DiffView, FileDiff, FileStatus, parse};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Select};
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

mod comments;

/// Review's scopes, in OpenCode's words, and what each says when nothing changed.
const SCOPES: [(&str, &str, &str); 4] = [
    ("thread", "Thread changes", "This thread has not changed any files."),
    ("git", "Git changes", "There are no uncommitted changes."),
    ("branch", "Branch changes", "This branch has no changes."),
    ("turn", "Last turn changes", "The last turn did not change any files."),
];
/// Above this many files, the diffs start folded, so a large change opens as a list.
const OPEN_FILE_LIMIT: usize = 8;
/// The panel's header, `h-[46px]`.
const HEADER_HEIGHT: f32 = 46.0;
/// What names Review among the pane's tabs, which are named by their ids.
const REVIEW_TAB: &str = "review";
/// A line of code in the file view, `--diffs-line-height`.
const LINE_HEIGHT: f32 = 20.0;
/// Extensions of the files the panel draws as Markdown, lowercase.
const MARKDOWN_EXTENSIONS: [&str; 2] = ["md", "markdown"];

fn scope_words(scope: &str) -> (&'static str, &'static str) {
    SCOPES.iter().find(|s| s.0 == scope).map_or((SCOPES[0].1, SCOPES[0].2), |s| (s.1, s.2))
}

/// A tab's Review: the scope it shows and that scope's changes, drawn by rune-kit's diff view.
pub struct Review {
    scope: String,
    rev: Option<String>,
    files: Vec<FileChange>,
    diff: DiffState,
}

/// A file the panel shows: what the core read, its lines' byte ranges, and its highlights in order,
/// worked out once when it arrives so each line on screen only looks its own up. An image holds its
/// picture from the first time it draws, and the picture frees when the file leaves the panel.
struct ShownFile {
    file: FileView,
    lines: Vec<std::ops::Range<usize>>,
    highlights: std::rc::Rc<[rune_kit::syntax::Highlight]>,
    picture: std::cell::OnceCell<rune::Image>,
    /// The picture from before the file was read again, which draws until the new one has decoded.
    before: Option<rune::Image>,
    /// When an image was last changed, which its content does not say.
    modified: Option<std::time::SystemTime>,
}

impl ShownFile {
    #[cfg(test)]
    fn new(path: &str, file: FileView) -> ShownFile {
        let text = file.text.as_deref().unwrap_or("");
        let mut lines = Vec::new();
        let mut start = 0;
        for line in text.split_inclusive('\n') {
            let end = start + line.trim_end_matches(['\n', '\r']).len();
            lines.push(start..end);
            start += line.len();
        }
        let modified = if file.image { std::fs::metadata(&file.path).and_then(|m| m.modified()).ok() } else { None };
        Self::new_with_modified(path, file, modified)
    }

    fn new_with_modified(path: &str, file: FileView, modified: Option<std::time::SystemTime>) -> ShownFile {
        let text = file.text.as_deref().unwrap_or("");
        let mut lines = Vec::new();
        let mut start = 0;
        for line in text.split_inclusive('\n') {
            let end = start + line.trim_end_matches(['\n', '\r']).len();
            lines.push(start..end);
            start += line.len();
        }
        // The extension names the language, as a fence's info word would.
        let lang = path.rsplit_once('.').map(|(_, ext)| ext);
        let highlights = rune_kit::syntax::highlight(lang, text);
        ShownFile { file, lines, highlights, picture: std::cell::OnceCell::new(), before: None, modified }
    }

    /// The picture to draw, from the first time the file draws. None before the images are set up.
    fn picture(&self, images: &crate::images::Images) -> Option<&rune::Image> {
        if self.picture.get().is_none() {
            let _ = self.picture.set(images.picture(std::path::Path::new(&self.file.path))?);
        }
        let picture = self.picture.get()?;
        Some(if picture.is_ready() { picture } else { self.before.as_ref().unwrap_or(picture) })
    }

    /// The spans that colour line `i`, measured from its start.
    fn line_spans(&self, i: usize, theme: &rune_kit::syntax::SyntaxTheme) -> Vec<rune::Span> {
        let line = &self.lines[i];
        // The highlights are in order and do not overlap, so the line's start from a binary search.
        let first = self.highlights.partition_point(|(r, _)| r.end <= line.start);
        let clipped: Vec<rune_kit::syntax::Highlight> = self.highlights[first..]
            .iter()
            .take_while(|(r, _)| r.start < line.end)
            .map(|(r, p)| (r.start.max(line.start) - line.start..r.end.min(line.end) - line.start, *p))
            .collect();
        theme.spans(&clipped, 0)
    }
}

/// A file link pressed in a tab's thread: the path as the reply wrote it, and the line it points at.
struct Finding {
    tab: String,
    project: String,
    path: String,
    line: Option<u32>,
    req_id: String,
}

/// A file of Review that an agent asked to see, while Review reads the changes it is in.
struct Revealing {
    tab: String,
    scope: String,
    path: String,
    /// Whether Review has read those changes, so the file can be scrolled to.
    read: bool,
}

/// What a pane shows, and the tab and folder it was read for. Anything else needs another read.
#[derive(Clone, Debug, PartialEq)]
struct Shown {
    tab: String,
    project: String,
    view: View,
}

#[derive(Clone, Debug, PartialEq)]
enum View {
    /// Review, over a scope of the changes of the thread on this session.
    Review { scope: String, thread: Option<String> },
    /// A file tab, by its id.
    File(String),
    /// A terminal or a plugin's panel, which the panel does not read.
    Other,
}

/// What the panel has read and how it draws.
#[derive(Default)]
pub struct Panel {
    reviews: HashMap<String, Review>,
    /// What the pane in front shows, as last read. None while it is closed.
    shown: Option<Shown>,
    /// Whether that may have changed since, so it is read again and draws as it was until then.
    stale: bool,
    /// Files read for the panel, by project and path.
    files: HashMap<(String, String), ShownFile>,
    /// The file link last pressed, while the core finds the file it names.
    finding: Option<Finding>,
    /// The file of Review an agent opened last, until Review scrolls to it.
    revealing: Option<Revealing>,
    /// Whether a Markdown file tab shows its source, once someone chose, by file tab id.
    markdown_source: HashMap<String, bool>,
    /// The zoom and pan of the image in front. It starts fitted each time a file comes to the front.
    stage: rune_kit::StageZoom,
    /// The size of the area the image in front draws in, which the stage fits the image to.
    stage_size: [f32; 2],
    /// How diffs draw, in every tab.
    split: bool,
    scope_open: bool,
    /// The tab the pane's strip last scrolled to: the session's tab, then the pane's own. None while the pane is closed.
    followed: Option<(String, String)>,
    /// Latest in-flight `review.get` request id by tab, so stale replies are ignored.
    review_reqs: HashMap<String, String>,
    /// Latest in-flight `file.read` request id by `(project, path)`, so stale replies are ignored.
    file_reqs: HashMap<(String, String), String>,
    /// The comments on lines of each tab's Review.
    comments: comments::Comments,
}

/// Keeps the pane's tab in front in sight: one opened or chosen past the strip's edge scrolls in.
pub fn follow_active(s: &mut Comet, tx: &mut Tx) {
    let open = s.workspace.active_tab().filter(|tab| tab.panel_open == Some(true));
    let front = open.map(|tab| (tab.id.clone(), tab.panel_active.clone().unwrap_or_else(|| REVIEW_TAB.to_owned())));
    if front != s.panel.followed {
        if let Some((_, id)) = &front {
            tx.scroll_into_view_in("panel-tabs", format!("panel-{id}"));
        }
        s.panel.followed = front;
    }
}

impl Comet {
    /// The scope Review shows in `tab`: its own choice, else the thread's changes.
    fn scope(tab: &TabInfo) -> &str {
        tab.review_scope.as_deref().unwrap_or("thread")
    }

    pub fn take_review_req(&mut self, tab: String, scope: String, rev: Option<String>, unchanged: bool, files: Vec<FileChange>, req_id: Option<String>) -> bool {
        if let Some(id) = req_id.as_deref()
            && self.panel.review_reqs.get(&tab).map(String::as_str) != Some(id)
        {
            return false;
        }
        let had = self.panel.reviews.get(&tab).is_some_and(|r| r.scope == scope);
        self.take_review(tab, scope, rev, unchanged, files);
        !(unchanged && had)
    }

    pub fn take_review(&mut self, tab: String, scope: String, rev: Option<String>, unchanged: bool, files: Vec<FileChange>) {
        let Some(info) = self.workspace.tab(&tab) else { return };
        // An answer for a scope the tab has since left is stale.
        if Comet::scope(info) != scope {
            return;
        }
        if let Some(revealing) = self.panel.revealing.as_mut().filter(|r| r.tab == tab && r.scope == scope) {
            revealing.read = true;
        }
        if unchanged && let Some(review) = self.panel.reviews.get_mut(&tab).filter(|r| r.scope == scope) {
            if rev.is_some() {
                review.rev = rev;
            }
            return;
        }
        let diffs = |files: &[FileChange]| files.iter().flat_map(|f| parse(&f.patch)).collect::<Vec<_>>();
        match self.panel.reviews.get_mut(&tab).filter(|r| r.scope == scope) {
            Some(review) if review.files == files => {
                review.rev = rev;
            }
            Some(review) => {
                let diffs = diffs(&files);
                let collapsed = starts_folded(&diffs);
                review.diff.update_files(diffs, collapsed);
                review.files = files;
                review.rev = rev;
                self.show_comments(&tab);
            }
            None => {
                let diff = self.panel.diff_state(diffs(&files));
                self.panel.reviews.insert(tab.clone(), Review { scope, rev, files, diff });
                self.show_comments(&tab);
            }
        }
    }

    pub fn take_file_req(&mut self, project: String, path: String, file: FileView, req_id: Option<String>) -> bool {
        if let Some(id) = req_id.as_deref()
            && self.panel.file_reqs.get(&(project.clone(), path.clone())).map(String::as_str) != Some(id)
        {
            return false;
        }
        self.take_file(project, path, file)
    }

    pub fn take_file(&mut self, project: String, path: String, file: FileView) -> bool {
        // It may have closed since it was asked for.
        if !self.workspace.tabs.iter().any(|t| t.project == project && t.files.iter().any(|f| f.path == path)) {
            return false;
        }
        let modified = if file.image { std::fs::metadata(&file.path).and_then(|m| m.modified()).ok() } else { None };
        let key = (project, path);
        // Check equality BEFORE running full-file syntax highlighting in `ShownFile::new`.
        if let Some(old) = self.panel.files.get(&key)
            && old.file == file
            && old.modified == modified
        {
            return false;
        }
        let mut shown = ShownFile::new_with_modified(&key.1, file, modified);
        if let Some(old) = self.panel.files.remove(&key) {
            shown.before = old.picture.into_inner().filter(rune::Image::is_ready).or(old.before);
        }
        self.panel.files.insert(key, shown);
        true
    }

    /// What the pane of `tab` shows may have changed on disk, such as after a turn ended, so the pane reads it again.
    pub fn pane_stale(&mut self, tab: &str) {
        self.panel.stale |= self.panel.shown.as_ref().is_some_and(|shown| shown.tab == tab);
    }

    /// Asks the core for what the active tab's panel shows, when it changed: Review's changes, or the file in front.
    pub fn sync_panel(&mut self) {
        self.load_layout();
        let Some(tab) = self.workspace.active_tab().cloned() else { return };
        if tab.panel_open != Some(true) {
            self.panel.shown = None;
            return;
        }
        self.open_terminals();
        let active = tab.panel_active.as_ref();
        let drawn = self.plugins.layouts.get(&tab.id).is_some_and(|l| l.panels.iter().any(|p| Some(&p.id) == active));
        let file = tab.files.iter().find(|f| Some(&f.id) == active);
        let view = match file {
            _ if drawn || tab.terminals.iter().any(|t| Some(&t.id) == active) => View::Other,
            Some(file) => View::File(file.id.clone()),
            None => View::Review { scope: Comet::scope(&tab).to_owned(), thread: self.threads.get(&tab.id).and_then(|t| t.session_id.clone()) },
        };
        let shown = Shown { tab: tab.id.clone(), project: tab.project.clone(), view };
        let same = self.panel.shown.as_ref() == Some(&shown);
        if same && !self.panel.stale {
            return;
        }
        match (&shown.view, file) {
            (View::Review { scope, .. }, _) => {
                let req_id = self.next_req_id();
                self.panel.review_reqs.insert(tab.id.clone(), req_id.clone());
                let rev = self.panel.reviews.get(&tab.id).filter(|r| r.scope == *scope).and_then(|r| r.rev.clone());
                self.tell(ClientMessage::ReviewGet { tab_id: tab.id.clone(), scope: scope.clone(), rev, req_id: Some(req_id) });
            }
            (View::File(_), Some(file)) => {
                if !same {
                    self.panel.stage = rune_kit::StageZoom::default();
                }
                let req_id = self.next_req_id();
                self.panel.file_reqs.insert((tab.project.clone(), file.path.clone()), req_id.clone());
                self.tell(ClientMessage::FileRead { project: tab.project.clone(), path: file.path.clone(), req_id: Some(req_id) });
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

    /// Opens or closes the active tab's view pane, as ⌘\\ does.
    pub fn toggle_panel(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        let (id, open) = (tab.id.clone(), tab.panel_open != Some(true));
        self.edit(|w| w.set_panel_open(&id, open));
    }

    /// Opens the tab's pane on Review, comparing with `scope`, as the user asks. Settings close, so the pane shows.
    pub fn open_review(&mut self, tab: &str, scope: &str) {
        self.edit(|w| {
            w.settings_page = None;
            review_in_pane(w, tab, scope);
        });
    }

    /// Opens the tab's pane on Review, as its agent asked, and scrolls to the file `path` names once
    /// Review has read the changes again. The agent may have changed files since Review last read them.
    /// Settings stay open: the agent's tab may not be the one in front.
    pub fn show_review(&mut self, tab: &str, scope: &str, path: Option<String>) {
        self.panel.revealing = path.map(|path| Revealing { tab: tab.to_owned(), scope: scope.to_owned(), path, read: false });
        self.pane_stale(tab);
        self.edit_unasked(tab, |w| review_in_pane(w, tab, scope));
    }

    /// Scrolls Review to the file an agent opened, once Review has read it, unfolding it if Review folded
    /// it. A file not in Review stays unshown.
    pub fn reveal_review_file(&mut self, tx: &mut Tx) {
        let Some(revealing) = self.panel.revealing.take_if(|r| r.read) else { return };
        let Some(review) = self.panel.reviews.get_mut(&revealing.tab) else { return };
        if let Some(file) = review.diff.file_index(&revealing.path) {
            review.diff.set_collapsed(file, false);
            review.diff.scroll_to_file(file, tx);
        }
    }

    /// Shows a file Comet knows is there, such as a changed file, in the tab's panel, as the user asks.
    pub fn open_file(&mut self, tab: &str, path: &str, line: Option<u32>) {
        let Some(path) = self.absolute(tab, path) else { return };
        self.edit(|w| w.open_file_tab(tab, &path, line));
    }

    /// Shows a file in the tab's panel, as its agent asked.
    pub fn show_file(&mut self, tab: &str, path: &str, line: Option<u32>) {
        let Some(path) = self.absolute(tab, path) else { return };
        self.edit_unasked(tab, |w| w.open_file_tab(tab, &path, line));
    }

    /// A path in a tab, in full. A relative path is in the tab's project.
    pub fn absolute(&self, tab: &str, path: &str) -> Option<String> {
        let project = &self.workspace.tab(tab)?.project;
        Some(if path.starts_with('/') { path.to_owned() } else { format!("{}/{}", project.trim_end_matches('/'), path.trim_start_matches("./")) })
    }

    /// Shows the file a reply names in the tab's panel, once the core finds it. A reply may shorten the
    /// path, so the core looks it up. Only the link pressed last opens.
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

    /// The core found the file a link named. It opens if that link was the last pressed.
    pub fn file_found(&mut self, project: &str, path: &str, file: &str) {
        let pressed = self.panel.finding.as_ref().is_some_and(|f| f.project == project && f.path == path);
        let Some(finding) = self.panel.finding.take_if(|_| pressed) else { return };
        // A press reads the file again, so a file made since its tab said it was missing shows.
        self.panel.stale = true;
        self.open_file(&finding.tab, file, finding.line);
    }

    pub fn fail_panel_req(&mut self, req_id: &str) -> bool {
        let mut matched = self.panel.finding.take_if(|f| f.req_id == req_id).is_some();
        let before_rev = self.panel.review_reqs.len();
        self.panel.review_reqs.retain(|_, id| id != req_id);
        matched |= self.panel.review_reqs.len() != before_rev;
        let before_files = self.panel.file_reqs.len();
        self.panel.file_reqs.retain(|_, id| id != req_id);
        matched | (self.panel.file_reqs.len() != before_files)
    }

    /// Shows a tab of the pane, as the user asks, at once, with no fade of its parts, as a tab bar switches. A
    /// terminal takes the keyboard.
    fn show_panel_tab(&mut self, tab: &str, panel: Option<String>, tx: &mut Tx) {
        let terminal = panel.clone().filter(|id| self.workspace.tab(tab).is_some_and(|t| t.terminals.iter().any(|x| x.id == *id)));
        self.edit(|w| w.show_panel_tab(tab, panel));
        if let Some(id) = terminal {
            self.type_in_terminal(&id, tx);
        }
        tx.instant();
    }

    fn set_split(&mut self, split: bool) {
        self.panel.split = split;
        let mode = self.panel.diff_mode();
        for review in self.panel.reviews.values_mut() {
            review.diff.set_mode(mode);
        }
        self.plugins.set_diff_mode(mode);
    }
}

/// Brings Review to the front of the tab's pane, comparing with `scope`, and opens the pane.
fn review_in_pane(w: &mut Workspace, tab: &str, scope: &str) {
    w.change_tab(tab, |t| {
        t.panel_open = Some(true);
        t.panel_active = None;
        t.review_scope = Some(scope.to_owned());
    });
}

impl Panel {
    pub fn forget_tab(&mut self, tab: &str) {
        self.shown.take_if(|shown| shown.tab == tab);
        self.reviews.remove(tab);
        self.comments.forget_tab(tab);
    }

    fn review_diff(&self, tab: &str) -> Option<&DiffState> {
        self.reviews.get(tab).map(|r| &r.diff)
    }

    fn review_diff_mut(&mut self, tab: &str) -> Option<&mut DiffState> {
        self.reviews.get_mut(tab).map(|r| &mut r.diff)
    }

    /// How many files the panel holds.
    #[cfg(test)]
    pub fn files_held(&self) -> usize {
        self.files.len()
    }

    /// Frees the files no tab has open.
    pub fn keep(&mut self, tabs: &[TabInfo]) {
        self.files.retain(|(project, path), _| tabs.iter().any(|t| t.project == *project && t.files.iter().any(|f| f.path == *path)));
        self.markdown_source.retain(|id, _| tabs.iter().any(|t| t.files.iter().any(|f| f.id == *id)));
    }

    /// How diffs draw, in Review and in plugin views alike.
    pub fn diff_mode(&self) -> DiffMode {
        if self.split { DiffMode::Split } else { DiffMode::Unified }
    }

    /// The state a diff view draws `diffs` from. Past OPEN_FILE_LIMIT files, every file starts folded.
    pub fn diff_state(&self, diffs: Vec<FileDiff>) -> DiffState {
        let folded = starts_folded(&diffs);
        DiffState::with_options(diffs, self.diff_mode(), folded)
    }
}

/// Whether the files of a diff start folded.
fn starts_folded(diffs: &[FileDiff]) -> bool {
    diffs.len() > OPEN_FILE_LIMIT
}

/// The toggle in the top corner, which opens and closes the pane. Its glyph's right side is tinted while closed and filled while open.
pub fn toggle(open: bool, k: &Kit) -> El {
    let button = IconButton::new(if open { &crate::icons::PANEL_OPEN } else { &crate::icons::PANEL })
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label("Toggle panel")
        .help("Panel ⌘\\\\")
        .on_press(|s: &mut Comet| s.toggle_panel())
        .build(k)
        .expanded(open)
        .preserve_focus_on_press(true)
        .key("panel-toggle");
    // The pane's header and the session's each draw one, so a press takes it from under the keyboard.
    crate::keyboard::returning(button)
}

pub fn panel(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let shown = tab.files.iter().find(|f| Some(&f.id) == tab.panel_active.as_ref());
    let terminal = tab.terminals.iter().find(|t| Some(&t.id) == tab.panel_active.as_ref());
    let plugin_panels: &[crate::protocol::DrawnView] = s.plugins.layouts.get(&tab.id).map_or(&[], |l| l.panels.as_slice());
    let plugin_panel = plugin_panels.iter().find(|p| Some(&p.id) == tab.panel_active.as_ref());
    let tab_button = |key: String, label: El, active: bool, on: El| {
        crate::keyboard::returning(row())
            .key(key)
            .h(32.0)
            .gap(7.0)
            .items_center()
            .px(10.0)
            .radius(8.0)
            .preserve_focus_on_press(true)
            .press_on_down()
            .fill(if active { k.c.layer_02 } else { rune::Color::TRANSPARENT })
            .hover(k.c.hover)
            .child(label)
            .child(on)
    };
    let review_id = tab.id.clone();
    let on_review = shown.is_none() && terminal.is_none() && plugin_panel.is_none();
    let review = tab_button(
        format!("panel-{REVIEW_TAB}"),
        row().gap(7.0).items_center().child(icon(&ic::REVIEW, 15.0).color(k.c.text_muted)).child(text("Review").font(crate::theme::medium(13.0)).color(if on_review { k.c.text_base } else { k.c.text_muted })),
        on_review,
        el(),
    )
    .role("tab")
    .on_press_tx(move |s: &mut Comet, tx| s.show_panel_tab(&review_id, None, tx));
    let files = tab.files.iter().map(|file| {
        let active = shown.is_some_and(|f| f.id == file.id);
        let name = file.path.rsplit('/').next().unwrap_or(&file.path).to_owned();
        let (show_tab, show_id, close_tab, close_id) = (tab.id.clone(), file.id.clone(), tab.id.clone(), file.id.clone());
        let close = IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Close {name}"))
            .on_press_tx(move |s: &mut Comet, tx| {
                s.edit(|w| w.close_file_tab(&close_tab, &close_id));
                tx.instant();
            })
            .build(k)
            .preserve_focus_on_press(true)
            .key(format!("close-{}", file.id));
        tab_button(
            format!("panel-{}", file.id),
            row().gap(7.0).items_center().child(icon(crate::icons::file_icon(&file.path), 14.0)).child(text(name).font(crate::theme::medium(13.0)).color(if active { k.c.text_base } else { k.c.text_muted })),
            active,
            close,
        )
        .role("tab")
        .on_press_tx(move |s: &mut Comet, tx| s.show_panel_tab(&show_tab, Some(show_id.clone()), tx))
    });
    let terminals = tab.terminals.iter().zip(s.terminals.names(tab)).map(|(t, name)| {
        let active = terminal.is_some_and(|x| x.id == t.id);
        let (show_tab, show_id, close_tab, close_id) = (tab.id.clone(), t.id.clone(), tab.id.clone(), t.id.clone());
        let close = IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Close terminal")
            .on_press_tx(move |s: &mut Comet, tx| {
                s.edit(|w| w.close_terminal(&close_tab, &close_id));
                tx.instant();
            })
            .build(k)
            .preserve_focus_on_press(true)
            .key(format!("close-{}", t.id));
        tab_button(
            format!("panel-{}", t.id),
            row().gap(7.0).items_center().child(icon(&ic::TERMINAL, 15.0).color(k.c.text_muted)).child(text(name).font(crate::theme::medium(13.0)).color(if active { k.c.text_base } else { k.c.text_muted })),
            active,
            close,
        )
        .role("tab")
        .on_press_tx(move |s: &mut Comet, tx| s.show_panel_tab(&show_tab, Some(show_id.clone()), tx))
    });
    // Plugin panels sit at the front, in the order they opened.
    let plugin_tabs = plugin_panels.iter().map(|p| {
        let active = plugin_panel.is_some_and(|x| x.id == p.id);
        let (show_tab, show_id, close_tab, close_id) = (tab.id.clone(), p.id.clone(), tab.id.clone(), p.id.clone());
        let close = IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Close panel")
            .on_press(move |s: &mut Comet| s.tell(ClientMessage::PanelClose { tab_id: close_tab.clone(), id: close_id.clone() }))
            .build(k)
            .preserve_focus_on_press(true)
            .key(format!("close-{}", p.id));
        tab_button(format!("panel-{}", p.id), text(p.title.clone()).font(crate::theme::medium(13.0)).color(if active { k.c.text_base } else { k.c.text_muted }), active, close)
            .role("tab")
            .on_press_tx(move |s: &mut Comet, tx| s.show_panel_tab(&show_tab, Some(show_id.clone()), tx))
    });
    // The tabs scroll, so however many are open, the new button and the toggle stay in the pane.
    let tabs = row()
        .key("panel-tabs")
        .min_w(0.0)
        .shrink()
        .h_full()
        .gap(4.0)
        .items_center()
        .scroll_x()
        .children(plugin_tabs.collect::<Vec<_>>())
        .child(review)
        .children(terminals)
        .children(files);
    let header = row()
        .key("panel-header")
        .w_full()
        .h(HEADER_HEIGHT)
        .items_center()
        .gap(4.0)
        .pl(8.0)
        .pr(10.0)
        .child(tabs)
        // The tabs take the free width, so the new button sits at the end, beside the toggle.
        .child(row().grow(1.0))
        .child(crate::new_menu::button(s, tab, k, layer))
        // The toggle sits in the pane's corner, 11 points past the new button.
        .child(toggle(true, k).ml(7.0));
    // Each tab of the pane is its own element, which swaps in at once: unkeyed, Rune would morph one tab's
    // parts into the next one's, and keyed with its default fade, it would crossfade them.
    let body_key = format!("panel-body-{}", tab.panel_active.as_deref().unwrap_or(REVIEW_TAB));
    let body = match (terminal, shown) {
        _ if plugin_panel.is_some() => col().w_full().grow(1.0).min_h(0.0).px(12.0).pb(12.0).child(crate::plugins::view(s, plugin_panel.expect("checked"), &tab.project, crate::plugins::Frame::Pane, k)),
        (Some(t), _) => crate::terminal_view::terminal(s, &t.id, k, layer),
        (None, Some(file)) => file_view(s, tab, file, k),
        (None, None) => review_view(s, tab, k, layer),
    };
    let body = col().key(body_key).transition(rune::Transition::none()).w_full().grow(1.0).min_h(0.0).child(body);
    col().key("panel").w_full().h_full().min_h(0.0).child(header).child(body)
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
    let style = crate::ui::segmented(
        k,
        "Diff view",
        &[
            crate::ui::Segment { icon: Some(&ic::UNIFIED), words: None, name: "Unified diff" },
            crate::ui::Segment { icon: Some(&ic::SPLIT), words: None, name: "Split diff" },
        ],
        usize::from(s.panel.split),
        |s: &mut Comet, i| s.set_split(i == 1),
    );
    // Folds every file, or opens them all again once they are all folded.
    let fold_all = review.filter(|r| !r.files.is_empty()).map(|r| {
        let all_open = (0..r.diff.files().len()).all(|f| !r.diff.collapsed(f));
        let id = tab.id.clone();
        IconButton::new(if all_open { &ic::COLLAPSE } else { &ic::EXPAND })
            .variant(IconButtonVariant::GhostMuted)
            .label(if all_open { "Collapse all" } else { "Expand all" })
            .help(if all_open { "Collapse all" } else { "Expand all" })
            .on_press_tx(move |s: &mut Comet, tx| {
                if let Some(review) = s.panel.reviews.get_mut(&id) {
                    review.diff.set_all_collapsed(all_open);
                }
                // Files fold and open at once. Rune's growth stack cannot grow virtual rows open, and
                // holds removed ones for 0.15 s before closing up, so a glide reads as a cut and a lag.
                tx.instant();
            })
            .build(k)
    });
    let controls = row().w_full().gap(8.0).items_center().px(12.0).pb(8.0).pt(2.0).child(select).children(counts).child(row().grow(1.0)).children(fold_all).child(style);
    let content = match review {
        None => centred(k, "Loading changes…"),
        Some(r) if r.files.is_empty() => centred(k, scope_words(scope).1),
        Some(_) => {
            let (get, get_mut) = (tab.id.clone(), tab.id.clone());
            let mut view = DiffView::new(move |s: &Comet| &s.panel.reviews[&get].diff, move |s: &mut Comet| &mut s.panel.reviews.get_mut(&get_mut).expect("a review that showed").diff)
                .key(format!("review-{}", tab.id))
                .file_header(file_header(tab.id.clone(), k.dark))
                .annotation(comments::annotation(tab.id.clone(), k.dark))
                .syntax_theme(crate::theme::code_colors(k.dark))
                .code_font(crate::theme::mono(12.0));
            if let Some(f) = comments::on_comment(s, &tab.id) {
                view = view.on_comment(f);
            }
            view.build(s, crate::theme::review_kit(k.dark))
                .grow(1.0)
                .min_h(0.0)
        }
    };
    col().w_full().grow(1.0).min_h(0.0).child(controls).child(content)
}

/// A file's header in Review: the shared header, with a button to open the file.
fn file_header(tab: String, dark: bool) -> impl Fn(&Comet, usize, bool) -> El + 'static {
    move |s: &Comet, f: usize, collapsed: bool| {
        let k = crate::theme::kit(dark);
        let Some(file) = s.panel.reviews.get(&tab).and_then(|r| r.diff.files().get(f)) else { return el() };
        let path = file.path().to_owned();
        let name = path.rsplit_once('/').map_or(path.as_str(), |(_, n)| n);
        let (toggle_tab, open_tab) = (tab.clone(), tab.clone());
        let open = IconButton::new(&ic::ARROW_UP_RIGHT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(format!("Open {name}"))
            .on_press(move |s: &mut Comet| s.open_file(&open_tab, &path, None))
            .build(k);
        let toggle = move |s: &mut Comet| {
            if let Some(review) = s.panel.reviews.get_mut(&toggle_tab) {
                review.diff.set_collapsed(f, !collapsed);
            }
        };
        diff_file_header(k, file, collapsed, toggle, Some(open))
    }
}

/// A file's header in a diff view: the chevron, the file's icon, its folder muted and its name, a quiet
/// status, its line counts, then `trailing`, such as a button to open the file. The whole header runs
/// `toggle`, which folds the file.
pub fn diff_file_header(k: &Kit, file: &FileDiff, collapsed: bool, toggle: impl Fn(&mut Comet) + 'static, trailing: Option<El>) -> El {
    let path = file.path().to_owned();
    let (dir, name) = path.rsplit_once('/').map_or((None, path.as_str()), |(d, n)| (Some(d), n));
    let status = match file.status {
        FileStatus::Added => Some("added"),
        FileStatus::Deleted => Some("deleted"),
        FileStatus::Renamed => Some("renamed"),
        FileStatus::Copied => Some("copied"),
        FileStatus::Modified => None,
    };
    row()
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
        .on_press_tx(move |s: &mut Comet, tx| {
            toggle(s);
            // At once, as Collapse all does.
            tx.instant();
        })
        .child(crate::icons::chevron(k, !collapsed))
        .child(icon(crate::icons::file_icon(&path), crate::icons::SIZE))
        .child(
            row()
                .min_w(0.0)
                .shrink()
                .children(dir.map(|d| text(format!("{d}/")).font(crate::theme::text(13.0)).color(k.c.text_faint).truncate_head().min_w(0.0).shrink()))
                .child(text(name.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_base).truncate().min_w(0.0).shrink()),
        )
        .children(status.map(|w| text(w).font(crate::theme::text(13.0)).color(k.c.text_faint)))
        .child(row().grow(1.0))
        .child(crate::ui::diff_changes(k, file.additions() as u32, file.deletions() as u32))
        .children(trailing)
}

fn centred(k: &Kit, words: &str) -> El {
    col().w_full().grow(1.0).center().px(24.0).child(text(words.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint).wrap())
}

fn is_markdown(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| MARKDOWN_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

/// Whether a Markdown file tab shows its source. Until someone chooses, it shows its preview, or its
/// source when it opened at a line, so the line shows marked.
fn shows_source(s: &Comet, file: &FileTabInfo) -> bool {
    s.panel.markdown_source.get(&file.id).copied().unwrap_or(file.line.is_some())
}

/// A file open in the panel, after OpenCode: its path, a button to open it in the editor, then its lines.
/// A Markdown file has a switch between its preview and its source.
/// A missing file says so, with nothing to open.
fn file_view(s: &Comet, tab: &TabInfo, file: &FileTabInfo, k: &Kit) -> El {
    let (path, line) = (file.path.as_str(), file.line);
    let (project, open_path) = (tab.project.clone(), path.to_owned());
    let shown = s.panel.files.get(&(tab.project.clone(), path.to_owned()));
    // A missing file has nothing to open or preview.
    let missing = shown.is_some_and(|shown| shown.file.missing);
    let markdown = is_markdown(path) && !missing;
    let source = !markdown || shows_source(s, file);
    let switch = markdown.then(|| {
        let id = file.id.clone();
        crate::ui::segmented(
            k,
            "Markdown view",
            &[crate::ui::Segment { icon: None, words: Some("Preview"), name: "Preview" }, crate::ui::Segment { icon: None, words: Some("Source"), name: "Source" }],
            usize::from(source),
            move |s: &mut Comet, i| {
                s.panel.markdown_source.insert(id.clone(), i == 1);
            },
        )
    });
    let head = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .px(12.0)
        .pb(8.0)
        .pt(2.0)
        .child(text(path.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint).truncate().grow(1.0))
        .children(switch)
        .children((!missing).then(|| {
            crate::theme::small_button("Open in editor")
                .variant(ButtonVariant::Ghost)
                .on_press(move |s: &mut Comet| s.tell(ClientMessage::FileOpen { project: project.clone(), path: open_path.clone(), line }))
                .build(k)
        }));
    let body = match shown {
        None => centred(k, "Reading the file…"),
        Some(_) if missing => centred(k, "No file is at this path."),
        Some(shown) if shown.file.binary => centred(k, "This is a binary file. Open it in the editor to see it."),
        Some(shown) if shown.file.image => image_view(s, path, shown, k),
        Some(shown) => {
            let truncated = shown.file.truncated.then(|| text("The file is long, so only its first megabyte shows.").font(crate::theme::text(12.0)).color(k.c.text_faint).px(12.0).pb(8.0));
            let content = if source { code(tab, path, shown, line, k) } else { preview(s, tab, path, shown, k) };
            col().w_full().grow(1.0).min_h(0.0).children(truncated).child(content)
        }
    };
    col().w_full().grow(1.0).min_h(0.0).child(head).child(body)
}

/// An image fitted to the panel, never grown past its pixels. A pinch or ⌘ and the wheel zoom it, and
/// the wheel or a drag pans it.
fn image_view(s: &Comet, path: &str, shown: &ShownFile, k: &Kit) -> El {
    let Some(picture) = shown.picture(&s.images) else { return centred(k, "Reading the file…") };
    if picture.error().is_some() {
        return centred(k, "This image could not be shown. Open it in the editor to see it.");
    }
    // A decoding image draws nothing until its worker wakes the app.
    let stage = picture.size().map(|[w, h]| {
        let name = path.rsplit('/').next().unwrap_or(path).to_owned();
        let image = el().role("image").label(name).pixels(picture.pixels());
        rune_kit::Stage::new(|s: &mut Comet| &mut s.panel.stage, [w as f32, h as f32], image)
            .icons(&ic::OUTLINE_MAGNIFIER_PLUS, &ic::OUTLINE_MAGNIFIER_MINUS, &ic::OUTLINE_EXPAND)
            .build(&s.panel.stage, k, s.panel.stage_size)
    });
    col().w_full().grow(1.0).min_h(0.0).on_layout(|s: &mut Comet, r| s.panel.stage_size = [r[2], r[3]]).children(stage)
}

/// A Markdown file as a document, with working links and code blocks, as a reply draws them. It takes
/// the file's text as written: a single newline joins lines, as Markdown means it to.
fn preview(s: &Comet, tab: &TabInfo, path: &str, shown: &ShownFile, k: &Kit) -> El {
    let id = format!("preview-{}-{path}", tab.id);
    let copied = s.copied.key().filter(|c| c.strip_prefix(&id).is_some_and(|rest| rest.is_empty() || rest.starts_with('#')));
    let text_str = shown.file.text.as_deref().unwrap_or("");
    let text_size = s.account.text_size();
    let mut h = DefaultHasher::new();
    (text_str, k.dark, s.account.color_theme() as u8, text_size.to_bits(), copied).hash(&mut h);
    let document = memo(format!("{id}-md"), h.finish(), || {
        let document = rune_kit::Markdown::new(text_str).scroll_wide(true);
        // A link's path starts from the file's own folder.
        let folder = path.rsplit_once('/').map(|(folder, _)| folder);
        crate::reply::interactive(document, &tab.id, &id, folder, copied, k).style(crate::theme::markdown(k, text_size)).selectable(true).build(k)
    });
    col().key(id).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(col().w_full().px(12.0).pb(16.0).child(document))
}

/// A file's text, one numbered line per row, with `line` marked, in Comet's code colours.
/// Rows mount only while on screen.
fn code(tab: &TabInfo, path: &str, shown: &ShownFile, line: Option<u32>, k: &Kit) -> El {
    let count = shown.lines.len();
    // Pierre's gutter: 2ch in, the number at least 2ch wide, 1ch after it, and the code 1ch further in.
    const CH: f32 = 7.2;
    let width = 2.0 * CH + (count.max(1).to_string().len().max(2) as f32) * CH + CH;
    let key = (tab.project.clone(), path.to_owned());
    let dark = k.dark;
    // The line a file opened at, Comet's `--color-accent-soft`.
    let mark = k.c.text_accent.alpha(0.14);
    // Pierre's colours: code in its foreground, numbers in that mixed 65% with the panel.
    let ink = crate::theme::code_foreground(dark);
    let dim = ink.mix(k.c.bg_base, 0.35);
    let mono = crate::theme::mono(12.0);
    let syntax = crate::theme::code_colors(dark);
    // Rune virtualizes a list only on an element that grows.
    let rows = col().w_full().growth(rune::GrowthSpec::default()).virtual_rows(
        count,
        LINE_HEIGHT,
        |_: &Comet, i| std::borrow::Cow::Owned(i.to_string()),
        move |s: &Comet, i| {
            let Some(shown) = s.panel.files.get(&key) else { return rune::el() };
            let words = shown.file.text.as_deref().map_or("", |t| &t[shown.lines[i].clone()]).to_owned();
            let spans = shown.line_spans(i, &syntax);
            let number = i as u32 + 1;
            row()
                .w_full()
                .h(LINE_HEIGHT)
                .items_center()
                .fill(if line == Some(number) { mark } else { rune::Color::TRANSPARENT })
                .child(row().w(width).pr(CH).justify_end().child(text(number.to_string()).font(mono).color(dim)))
                .child(text(words).spans(spans).font(mono).color(ink).selectable(true).pl(CH))
        },
    );
    col().key(format!("file-{}-{path}", tab.id)).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(rows)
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
        assert_eq!((tab.panel_open, tab.panel_active.as_deref(), tab.review_scope.as_deref()), (Some(true), None, Some("git")));
        assert!(s.workspace.settings_page.is_some(), "an agent does not close the user's settings");
        assert!(asked(&mut s));
        let review = serde_json::json!({ "type": "review", "tabId": "t", "scope": "git", "files": [{ "path": "src/login.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": "--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1,2 @@\n one\n+two\n" }] });
        s.receive(message(review)).unwrap();
        assert!(s.panel.revealing.as_ref().is_some_and(|r| r.read), "Review scrolls to the file once it has read it");

        // The agent may have changed files since, so Review reads a scope it already shows again.
        s.receive(message(serde_json::json!({ "type": "review.show", "tabId": "t", "scope": "git" }))).unwrap();
        assert!(asked(&mut s));
        assert!(s.panel.revealing.is_none(), "with no file named, nothing waits to be scrolled to");
    }

    #[test]
    fn each_line_takes_the_highlights_inside_it_measured_from_its_start() {
        let text = "let a = 1;\n// two\nlet b = \"x\";\n";
        let shown = ShownFile::new("main.rs", FileView { path: "main.rs".into(), text: Some(text.into()), binary: false, image: false, truncated: false, missing: false });
        assert_eq!(shown.lines, vec![0..10, 11..17, 18..30]);
        let theme = crate::theme::code_colors(true);
        // The comment covers the whole second line, from its own start.
        let comment = shown.line_spans(1, &theme);
        assert!(comment.iter().any(|s| s.start == 0 && s.end == 6));
        // The third line's string sits where it does in that line, not in the file.
        let third = shown.line_spans(2, &theme);
        assert!(third.iter().all(|s| s.end <= 12), "spans stay inside the line: {third:?}");
        assert!(third.iter().any(|s| s.start == 8 && s.end == 11));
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

    /// The thread's changes to `paths`, each of `lines` new lines.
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
            let diff = &s.panel.reviews["t"].diff;
            diff.files().iter().enumerate().map(|(i, f)| (f.path().to_owned(), diff.collapsed(i))).collect()
        };
        s.receive(changes(&["a", "b"], 1)).unwrap();
        s.panel.reviews.get_mut("t").unwrap().diff.set_collapsed(1, true);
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
        let top = |rt: &rune::Runtime<Comet>| {
            let shown = rt.elements().into_iter().filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with("df")));
            let view = rt.presented("review-t").unwrap().0[1];
            shown.filter(|e| e.rect[1] + e.rect[3] > view + 1.0).min_by(|a, b| a.rect[1].total_cmp(&b.rect[1])).map(|e| (e.key.unwrap(), e.rect[1] - view)).unwrap()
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
                assert!(now == row && (y - at).abs() <= 20.0, "frame {frame}: {now} at {y}, not {row} at {at}");
            }
        }
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        settle(&mut rt);
        get(&mut rt, changes(&["b", "c"], 100));
        rt.update(|s, _| s.edit(|w| w.show_tab("t")));
        settle(&mut rt);
        assert_eq!(top(&rt).0, row, "and the place is kept over a read while another tab shows");
    }

    /// What the core read of a file in the first tab's project.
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
        let dir = std::env::temp_dir().join(format!("comet-panel-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.bmp");
        let write = |w, h| std::fs::write(&path, crate::base64::decode(&crate::images::tests::bitmap(w, h).data).unwrap()).unwrap();
        write(40, 30);
        let at = path.to_string_lossy().into_owned();
        let read = || file_read(&at, serde_json::json!({ "image": true }));
        let mut rt = window();
        rt.state.images.setup(std::sync::Arc::new(|| {}));
        let opened = at.clone();
        rt.update(move |s, _| s.open_file("t", &opened, None));
        get(&mut rt, read());
        let picture = |rt: &rune::Runtime<Comet>| {
            let s = &rt.state;
            let shown = &s.panel.files[&("/code/x".to_owned(), at.clone())];
            (shown.picture(&s.images).unwrap().clone(), shown.picture.get().unwrap().clone())
        };
        let old = picture(&rt).1;
        old.wait().unwrap();
        settle(&mut rt);
        assert!(rt.elements().iter().any(|e| e.role == "image"), "the picture draws in place of lines of text");
        rt.update(|s, tx| s.panel.stage.zoom_by(3.0, tx));
        settle(&mut rt);
        assert!(rt.state.panel.stage.zoomed());
        get(&mut rt, read());
        let load_id = crate::images::tests::load_id;
        assert_eq!(load_id(&picture(&rt).1), load_id(&old), "a file that did not change is not decoded again");
        write(60, 50);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10)).unwrap();
        rt.update(|s, _| s.pane_stale("t"));
        let _ = rt.state.sent();
        rt.update(|s, _| s.sync_panel());
        rt.update(|s, tx| s.receive_in(read(), tx));
        let before = rt.state.panel.files[&("/code/x".to_owned(), at.clone())].before.as_ref().map(load_id);
        assert_eq!(before, Some(load_id(&old)), "the old picture draws until the new one is ready");
        let (drawn, new) = picture(&rt);
        assert!(drawn.is_ready());
        assert_eq!(new.wait(), Ok([60, 50]));
        assert_eq!(picture(&rt).0.size(), Some([60, 50]));
        assert!(rt.state.panel.stage.zoomed());
        std::fs::remove_dir_all(&dir).unwrap();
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
        for key in ["panel-toggle", "new-terminal"] {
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
        assert_eq!(active(&rt), None);
        rt.pointer_up(x, y + 100.0);
        let (x, y) = rt.find(&format!("panel-{file}")).unwrap();
        rt.pointer_down(x - 20.0, y);
        settle(&mut rt);
        assert_eq!(active(&rt), Some(file));
        rt.pointer_up(x - 20.0, y);
    }

    /// Review's changes to tab `tab` in `scope`: each file by its path and the lines it adds and removes.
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

    /// The files of the tab's Review that show their lines, not folded to their header.
    fn unfolded(rt: &rune::Runtime<Comet>, tab: &str) -> Vec<String> {
        let diff = &rt.state.panel.reviews[tab].diff;
        diff.files().iter().enumerate().filter(|&(i, _)| !diff.collapsed(i)).map(|(_, f)| f.path().to_owned()).collect()
    }

    /// The element labelled `label`, as drawn last.
    fn labelled(rt: &rune::Runtime<Comet>, label: &str) -> Option<rune::ElementInfo> {
        rt.elements().into_iter().find(|e| e.label.as_deref() == Some(label))
    }

    fn shows_text(rt: &rune::Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    fn shows_key(rt: &rune::Runtime<Comet>, key: &str) -> bool {
        rt.elements().iter().any(|e| e.key.as_deref() == Some(key))
    }

    /// Presses the element labelled `label`.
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
        assert_eq!(rt.state.panel.reviews["t"].diff.mode(), DiffMode::Split);
        rt.update(|s, _| s.open_review("t", "git"));
        get(&mut rt, review("t", "git", &[("a", 1, 0)]));
        assert_eq!(rt.state.panel.reviews["t"].diff.mode(), DiffMode::Split, "a scope read afresh draws split too");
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

    /// An agent asks to show `path` in the Review of tab `tab`, over `scope`.
    fn review_show(tab: &str, scope: &str, path: &str) -> Event {
        crate::keyboard::tests::message(serde_json::json!({ "type": "review.show", "tabId": tab, "scope": scope, "path": path }))
    }

    /// Nine changed files, past the limit at which Review folds them all.
    const NINE: [&str; 9] = ["0", "1", "2", "3", "4", "5", "6", "7", "8"];

    #[test]
    fn the_file_an_agent_shows_opens_in_review_once_review_has_read_it_though_review_folds_the_rest() {
        use crate::keyboard::tests::{get, window};
        let mut rt = window();
        get(&mut rt, review_show("t", "thread", "4"));
        get(&mut rt, changes(&NINE, 1));
        assert_eq!(unfolded(&rt, "t"), ["4"]);
        assert!(rt.state.panel.revealing.is_none(), "it is shown once");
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
        rt.update(|s, _| s.edit(|w| w.close_file_tab("t", &file)));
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
        let selected = rt.state.panel.reviews["t"].diff.selected_text();
        assert_eq!(selected.as_deref(), Some("two"));
        get(&mut rt, changes(&["a"], 2));
        assert_eq!(rt.state.panel.reviews["t"].diff.selected_text(), selected);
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

        // An `unchanged: true` reply preserves the cached files and fulfills any pending `review.show`.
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
        assert!(rt.state.panel.revealing.is_none(), "revealing completes even when review is unchanged");
    }
}
