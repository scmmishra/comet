//! What Comet adds to rune-kit's diff view: its look, folds and a scroll place that outlive a read,
//! a whole file that did not change, and lines as a comment quotes them.

pub use rune_kit::diff::{Annotation, DiffAction, DiffLabel, DiffMode, DiffNumbers, DiffRowKind, DiffRowMeta, DiffState, DiffView, FileDiff, FileStatus, LineRange, LineRef, Side, parse};
use rune::{TextStyle, Tx};
use rune_kit::diff::{DiffLine, Line, LineKind};
use std::collections::HashMap;

const HEADER_HEIGHT: f32 = 40.0;
const LINE_HEIGHT: f32 = 20.0;

pub fn view<S: 'static>(get: impl Fn(&S) -> &DiffState + 'static, get_mut: impl Fn(&mut S) -> &mut DiffState + 'static, dark: bool) -> DiffView<S> {
    DiffView::new(get, get_mut)
        .header_height(HEADER_HEIGHT)
        .syntax_theme(crate::theme::code_colors(dark))
        .code_font(TextStyle { line_height: LINE_HEIGHT, ..crate::theme::mono(12.0) })
}

pub fn state(files: Vec<FileDiff>, mode: DiffMode, folded: bool) -> DiffState {
    let mut state = DiffState::new(files);
    set_mode(&mut state, mode);
    if folded {
        fold_all(&mut state, true);
    }
    state
}

pub fn set_mode(state: &mut DiffState, mode: DiffMode) {
    state.set_mode(mode);
    state.set_wrap(mode == DiffMode::Split);
}

pub fn fold_all(state: &mut DiffState, folded: bool) {
    fold(state, |_| folded);
}

/// Each change to a file moves the rows after it. So the files fold from the last and open from the first, while
/// the ones after them are only headers.
fn fold(state: &mut DiffState, folded: impl Fn(&FileDiff) -> bool) {
    let (fold, open): (Vec<usize>, Vec<usize>) = (0..state.files().len()).partition(|&f| folded(&state.files()[f]));
    fold.into_iter().rev().for_each(|f| state.set_collapsed(f, true));
    open.into_iter().for_each(|f| state.set_collapsed(f, false));
}

/// The row that draws a line, or the header of a file, by the file's path.
type Row = (String, Option<LineRef>);

/// A diff that takes later reads, and where its view is scrolled to, which outlives them.
pub struct PlacedDiff {
    pub state: DiffState,
    /// The rows the view showed before the last read, from the top. The state forgets them.
    before: Vec<Row>,
    /// Whether the last read gave the file at the top another index. rune-kit keys a row by it, so the view follows
    /// the wrong file.
    moved: bool,
}

impl PlacedDiff {
    pub fn new(state: DiffState) -> PlacedDiff {
        PlacedDiff { state, before: Vec::new(), moved: false }
    }

    /// Takes a later read of the files. Each stays folded or open, and one that is new is `folded`.
    pub fn read(&mut self, files: Vec<FileDiff>, folded: bool) {
        self.before = shown(&self.state, &self.before);
        let folds: HashMap<String, bool> = self.state.files().iter().enumerate().map(|(f, file)| (file.path().to_owned(), self.state.collapsed(f))).collect();
        let top = |state: &DiffState| self.before.first().and_then(|(path, _)| state.file_index(path));
        let was = top(&self.state);
        self.state.set_files(files);
        self.moved |= top(&self.state) != was;
        fold(&mut self.state, |file| folds.get(file.path()).copied().unwrap_or(folded));
    }

    pub fn show_file(&mut self, file: usize, tx: &mut Tx) {
        self.moved = false;
        self.state.set_collapsed(file, false);
        self.state.scroll_to_file(file, tx);
    }

    /// Scrolls the view keyed `view` back to its place, once a read moved it.
    pub fn follow(&mut self, view: &str, tx: &mut Tx) {
        if self.moved {
            self.go_back(view, tx);
        }
    }

    pub fn go_back(&mut self, view: &str, tx: &mut Tx) -> bool {
        self.moved = false;
        go_back(&mut self.state, &self.before, view, tx)
    }
}

/// The rows a state's view showed last, from the top, or `before` if it showed none since a read. None at the very top.
fn shown(state: &DiffState, before: &[Row]) -> Vec<Row> {
    let rows = state.visible_rows();
    if rows.is_empty() {
        return before.to_vec();
    }
    if rows.start == 0 {
        return Vec::new();
    }
    let row = |row: DiffRowMeta| {
        let line = match (row.kind, row.new_line, row.old_line) {
            (DiffRowKind::FileHeader, ..) => None,
            (_, Some(n), _) => Some(LineRef::new(Side::New, n)),
            (_, None, old) => Some(LineRef::new(Side::Old, old?)),
        };
        Some((state.files()[row.file].path().to_owned(), line))
    };
    rows.filter_map(|i| row(state.row_meta(i)?)).collect()
}

/// Scrolls the view keyed `view` to the first row it showed, or of `before` after a read, that is still there. Says
/// whether one is.
pub fn go_back(state: &mut DiffState, before: &[Row], view: &str, tx: &mut Tx) -> bool {
    for (path, line) in shown(state, before) {
        let Some(file) = state.file_index(&path) else { continue };
        match line.map(|at| row_key(state, file, at)) {
            None => state.scroll_to_file(file, tx),
            Some(Some(key)) => tx.scroll_key_to(format!("{view}/scroll/rows/{key}"), 0.0),
            Some(None) => continue,
        }
        return true;
    }
    false
}

/// The key of the row that draws a line. rune-kit names it only for the line its cursor is on. The side the cursor
/// keeps to in a split diff cannot be read, so with no cursor it stays the line's.
fn row_key(state: &mut DiffState, file: usize, at: LineRef) -> Option<String> {
    let cursor = state.cursor();
    state.set_cursor(Some(DiffLine { file, at }));
    let key = state.cursor_key();
    state.set_cursor(cursor);
    key.map(|key| key.split('/').next().unwrap_or_default().to_owned())
}

/// Centres a line, or the match a search is at in it, in the view keyed `view`.
pub fn show_line(state: &mut DiffState, view: &str, file: usize, at: LineRef, tx: &mut Tx) {
    state.set_collapsed(file, false);
    if let Some(key) = row_key(state, file, at) {
        tx.scroll_center_highlight_in_instant(view, key, crate::find::CURRENT);
    }
}

/// A file as one hunk that changes nothing, which shows every line of it.
pub fn whole(path: &str, text: &str) -> FileDiff {
    let mut file = FileDiff::from_texts(path, "", text);
    for hunk in &mut file.hunks {
        (hunk.old_start, hunk.old_count) = (hunk.new_start, hunk.new_count);
        for line in &mut hunk.lines {
            (line.kind, line.old, line.no_newline) = (LineKind::Context, line.new, false);
        }
    }
    file.into_patch_only()
}

fn hunk_lines(file: &FileDiff) -> impl Iterator<Item = (LineRef, &Line)> {
    file.hunks.iter().flat_map(|h| &h.lines).filter_map(|line| {
        let side = if line.kind == LineKind::Removed { Side::Old } else { Side::New };
        Some((LineRef::new(side, line.number(side)?), line))
    })
}

/// The lines the hunks of a file show, an unchanged one once.
pub fn lines(file: &FileDiff) -> impl Iterator<Item = (LineRef, &str)> {
    hunk_lines(file).map(|(at, line)| (at, line.text.as_str()))
}

fn row(state: &DiffState, file: usize, at: LineRef) -> Option<usize> {
    state.row_of_line(file, at.side, at.line)
}

pub fn ordered(state: &DiffState, lines: LineRange) -> LineRange {
    let backwards = row(state, lines.file, lines.start) > row(state, lines.file, lines.end);
    if backwards { LineRange { start: lines.end, end: lines.start, ..lines } } else { lines }
}

/// The text of ordered lines, `marked` as a patch marks them. In a split diff, only of the sides they are on.
pub fn excerpt(state: &DiffState, lines: &LineRange, marked: bool) -> Option<String> {
    let rows = row(state, lines.file, lines.start)?..=row(state, lines.file, lines.end)?;
    let takes = |side: Side| state.mode() == DiffMode::Unified || lines.start.side == side || lines.end.side == side;
    let quoted = hunk_lines(&state.files()[lines.file]).filter(|(at, _)| row(state, lines.file, *at).is_some_and(|r| rows.contains(&r)));
    let quoted = quoted.filter_map(|(at, line)| {
        let mark = match line.kind {
            LineKind::Context => " ",
            _ if !takes(at.side) => return None,
            LineKind::Removed => "-",
            LineKind::Added => "+",
        };
        Some(format!("{}{}", if marked { mark } else { "" }, line.text))
    });
    Some(quoted.collect::<Vec<_>>().join("\n"))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The labels of the file's header at the top of a view and of the line under it, and how far down the line is.
    pub fn top(rt: &rune::Runtime<crate::shell::Comet>, view: &str) -> ((Option<String>, Option<String>), f32) {
        let elements = rt.elements();
        let edge = rt.presented(view).expect("the diff shows").0[1];
        let first = |marks: fn(&str) -> bool| {
            let marked = elements.iter().filter(|e| e.label.as_deref().is_some_and(marks) && e.rect[1] + e.rect[3] > edge + 1.0);
            marked.min_by(|a, b| a.rect[1].total_cmp(&b.rect[1])).expect("the diff shows a line of a file")
        };
        let (file, line) = (first(|l| l.starts_with("Collapse ") && l != "Collapse all"), first(|l| l.contains(" line ")));
        ((file.label.clone(), line.label.clone()), line.rect[1] - edge)
    }

    #[test]
    fn a_whole_file_keeps_every_line_as_it_is() {
        let file = whole("a.rs", "one\n\u{1b}[31mred\u{1b}[0m\n\nend");
        let state = DiffState::new(vec![file]);
        let at = |line| LineRef::new(Side::New, line);
        assert_eq!(lines(&state.files()[0]).collect::<Vec<_>>(), [(at(1), "one"), (at(2), "\u{1b}[31mred\u{1b}[0m"), (at(3), ""), (at(4), "end")]);
        assert!(state.is_file_monotonic(0), "rune-kit finds its lines without a scan");
        assert!(state.files()[0].hunks.iter().flat_map(|h| &h.lines).all(|l| !l.no_newline));
        assert_eq!(state.line_text(0, at(5)), None);
    }

    #[test]
    fn a_line_s_row_is_found_and_the_cursor_stays() {
        let mut state = state(vec![whole("a.rs", "one\ntwo\n")], DiffMode::Unified, false);
        let cursor = Some(DiffLine { file: 0, at: LineRef::new(Side::New, 1) });
        for cursor in [None, cursor] {
            state.set_cursor(cursor);
            assert_eq!(row_key(&mut state, 0, LineRef::new(Side::New, 2)).as_deref(), Some("df0.c2"));
            assert_eq!(state.cursor(), cursor);
        }
    }

    #[test]
    fn an_excerpt_across_the_sides_of_a_split_diff_takes_only_the_rows_it_covers() {
        let patch = "--- a/a.rs\n+++ b/a.rs\n@@ -1,4 +1,3 @@\n one\n-old a\n-old b\n+new a\n four\n";
        let lines = LineRange { file: 0, start: LineRef::new(Side::Old, 2), end: LineRef::new(Side::New, 2) };
        let quoted = |mode| excerpt(&state(parse(patch), mode, false), &lines, true);
        assert_eq!(quoted(DiffMode::Unified).as_deref(), Some("-old a\n-old b\n+new a"));
        assert_eq!(quoted(DiffMode::Split).as_deref(), Some("-old a\n+new a"), "both sides are in one row");
    }
}
