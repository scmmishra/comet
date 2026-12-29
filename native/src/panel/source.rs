use super::{FileKind, Panel, Shown, View, centred, comments, find};
use crate::diff_view::{self, DiffAction, DiffLabel, DiffNumbers, DiffState, DiffView, LineRange, LineRef, PlacedDiff, Side};
use crate::shell::Comet;
use rune::{El, Key, KeyEvent, Tx};
use rune_kit::Kit;

/// What shows lines of code in the pane.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub enum Code {
    Review,
    /// The source of an open file, by its path.
    File(String),
}

impl Code {
    pub fn key(&self, tab: &str) -> String {
        match self {
            Code::Review => format!("review-{tab}"),
            Code::File(path) => format!("file-{tab}-{path}"),
        }
    }
}

pub struct Source {
    /// The read of the file these lines come from.
    read: u64,
    diff: PlacedDiff,
}

impl Panel {
    fn placed(&self, tab: &str, code: &Code) -> Option<&PlacedDiff> {
        match code {
            Code::Review => self.reviews.get(tab).map(|r| &r.diff),
            Code::File(path) => self.sources.get(tab)?.get(path).map(|s| &s.diff),
        }
    }

    pub fn diff(&self, tab: &str, code: &Code) -> Option<&DiffState> {
        self.placed(tab, code).map(|diff| &diff.state)
    }

    pub(super) fn placed_mut(&mut self, tab: &str, code: &Code) -> Option<&mut PlacedDiff> {
        match code {
            Code::Review => self.reviews.get_mut(tab).map(|r| &mut r.diff),
            Code::File(path) => self.sources.get_mut(tab)?.get_mut(path).map(|s| &mut s.diff),
        }
    }

    pub fn diff_mut(&mut self, tab: &str, code: &Code) -> Option<&mut DiffState> {
        self.placed_mut(tab, code).map(|diff| &mut diff.state)
    }

    /// Everything of a tab that shows lines.
    pub fn codes(&self, tab: &str) -> Vec<Code> {
        let review = self.reviews.contains_key(tab).then_some(Code::Review);
        let files = self.sources.get(tab).into_iter().flat_map(|files| files.keys().cloned().map(Code::File));
        review.into_iter().chain(files).collect()
    }
}

fn whole_line(line: u32) -> LineRange {
    LineRange::line(0, LineRef::new(Side::New, line))
}

impl Comet {
    /// What shows lines in front in the pane, and the id of its tab.
    pub(super) fn shown_code(&self) -> Option<(String, Code)> {
        let Shown { tab, project, view } = self.panel.shown.as_ref()?;
        let info = self.workspace.active_tab().filter(|t| t.id == *tab)?;
        let code = match view {
            View::Review { scope, .. } => {
                self.panel.reviews.get(tab).filter(|r| r.scope == *scope && !r.files.is_empty())?;
                Code::Review
            }
            View::File(id) => {
                let file = info.files.iter().find(|f| f.id == *id).filter(|file| self.file_shown_as(file) == FileKind::Plain)?;
                self.panel.files.get(&(project.clone(), file.path.clone()))?.file.text.as_ref()?;
                Code::File(file.path.clone())
            }
            View::Files | View::Page(_) | View::Start | View::Other => return None,
        };
        Some((tab.clone(), code))
    }

    /// Brings the lines of the file in front up to its last read.
    pub(super) fn keep_source(&mut self) {
        let Some((tab, Code::File(path))) = self.shown_code() else { return };
        let Some(info) = self.workspace.tab(&tab) else { return };
        let Some(shown) = self.panel.files.get(&(info.project.clone(), path.clone())) else { return };
        let sources = self.panel.sources.entry(tab.clone()).or_default();
        if sources.get(&path).is_some_and(|source| source.read == shown.read) {
            return;
        }
        let file = diff_view::whole(&path, shown.file.text.as_deref().unwrap_or(""));
        if let Some(source) = sources.get_mut(&path) {
            let selection = source.diff.state.selection();
            source.read = shown.read;
            source.diff.read(vec![file], false);
            let there = |at: LineRef| source.diff.state.line_text(0, at).is_some();
            source.diff.state.set_selection(selection.filter(|lines| there(lines.start) && there(lines.end)));
        } else {
            let mut diff = PlacedDiff::new(DiffState::new(vec![file]));
            diff.state.set_selection(info.files.iter().find(|f| f.path == path).and_then(|f| f.line).map(whole_line));
            sources.insert(path, Source { read: shown.read, diff });
        }
        self.show_comments(&tab);
    }

    pub(super) fn select_file_line(&mut self, tab: &str, path: &str, line: Option<u32>) {
        if let Some(diff) = self.panel.diff_mut(tab, &Code::File(path.to_owned())) {
            diff.set_selection(line.map(whole_line));
        }
    }

    pub(super) fn show_file_line(&mut self, tab: &str, path: &str, line: u32, tx: &mut Tx) {
        let code = Code::File(path.to_owned());
        if let Some(diff) = self.panel.diff_mut(tab, &code) {
            diff_view::show_line(diff, &code.key(tab), 0, LineRef::new(Side::New, line), tx);
        }
    }

    /// Letters go to the message box, Escape to the agent, and the page keys scroll. So the lines take only the arrows
    /// and Enter.
    fn line_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        if !tx.key_on_focused() || !matches!(event.key, Key::Up | Key::Down | Key::Left | Key::Right | Key::Enter) {
            return false;
        }
        let Some((tab, code)) = self.shown_code() else { return false };
        let (tab, code) = (tab.as_str(), &code);
        let Some(diff) = self.panel.diff_mut(tab, code) else { return false };
        // After a scroll the arrows start from what shows, not from where the cursor was.
        let row = diff.cursor().and_then(|line| diff.row_of_line(line.file, line.at.side, line.at.line));
        if !row.is_some_and(|row| diff.visible_rows().contains(&row)) {
            diff.set_cursor(None);
        }
        match diff.handle_key(event, tx) {
            DiffAction::Comment(lines) if self.takes_comment(tab, code) => self.start_comment(tab, code, lines, tx),
            DiffAction::Handled | DiffAction::Select(_) => {}
            _ => return false,
        }
        true
    }
}

/// The view of the lines, as Review and a file's source share it.
pub(super) fn lines(s: &Comet, tab: &str, code: &Code, k: &Kit) -> DiffView<Comet> {
    let (get, get_mut) = ((tab.to_owned(), code.clone()), (tab.to_owned(), code.clone()));
    let colors = k.find_highlight_colors();
    let view = diff_view::view(
        move |s: &Comet| s.panel.diff(&get.0, &get.1).expect("the lines that show"),
        move |s: &mut Comet| s.panel.diff_mut(&get_mut.0, &get_mut.1).expect("the lines that show"),
        k.dark,
    )
    .key(code.key(tab))
    .annotation(comments::annotation(tab.to_owned(), code.clone(), k.dark))
    .text_highlights(move |s: &Comet, file, at| s.pane_marks(find::At::Line(file, at)).into_iter().map(|(range, current)| crate::find::mark(colors, range, current)).collect());
    match comments::on_comment(s, tab, code) {
        Some(f) => view.on_comment(f),
        None => view,
    }
}

/// Puts lines that show again back at the place they were left at.
pub(super) fn go_back(tab: &str, code: Code) -> impl Fn(&mut Comet, &mut Tx) + 'static {
    let tab = tab.to_owned();
    move |s, tx| {
        if !s.panel.placed_mut(&tab, &code).is_some_and(|diff| diff.go_back(&code.key(&tab), tx)) {
            tx.live_only();
        }
    }
}

/// Lets the keyboard reach the lines that show from the body of the pane, which has the focus. rune-kit names the
/// button that comments on a line only on the line its cursor is on.
pub(super) fn with_keys(s: &Comet, body: El) -> El {
    let cursor = s.shown_code().and_then(|(tab, code)| s.panel.diff(&tab, &code)?.cursor_key());
    let body = body.on_key(|s: &mut Comet, event: &KeyEvent, tx| s.line_key(event, tx));
    match cursor {
        Some(line) => body.active_descendant(line),
        None => body,
    }
}

fn label(label: DiffLabel<'_>) -> Option<String> {
    match label {
        DiffLabel::Line { number, text, .. } => Some(format!("line {number}: {text}")),
        DiffLabel::NoChanges => Some("Empty file".to_owned()),
        _ => None,
    }
}

pub(super) fn view(s: &Comet, tab: &str, path: &str, k: &Kit) -> El {
    let code = Code::File(path.to_owned());
    if s.panel.diff(tab, &code).is_none() {
        return centred(k, "Reading the file…");
    }
    let view = lines(s, tab, &code, k).header_height(0.0).line_numbers(DiffNumbers::New).labels(label);
    view.build(s, crate::theme::review_kit(k.dark)).on_mount(go_back(tab, code)).grow(1.0).min_h(0.0)
}
