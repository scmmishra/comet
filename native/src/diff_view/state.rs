use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use rune::{Key, KeyEvent, Tx};

use super::copy::CopySide;
use super::model::{FileDiff, LineKind, Side};
use super::pairs::SplitRow;
use rune_kit::line_selection::{Column, LineEvent, LinePoint, LineSelection, Lines};
use rune_kit::syntax::{Highlight, Highlighter};

mod measure;

pub(crate) use measure::mono_advance;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum DiffMode {
    #[default]
    Unified,
    Split,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LineRef {
    pub side: Side,
    pub line: u32,
}

impl LineRef {
    pub fn new(side: Side, line: u32) -> LineRef {
        LineRef { side, line }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LineRange {
    pub file: usize,
    pub start: LineRef,
    pub end: LineRef,
}

impl LineRange {
    pub fn line(file: usize, at: LineRef) -> LineRange {
        LineRange { file, start: at, end: at }
    }

    pub fn lines(self) -> Lines<DiffLine> {
        Lines { start: DiffLine { file: self.file, at: self.start }, end: DiffLine { file: self.file, at: self.end } }
    }
}

impl From<Lines<DiffLine>> for LineRange {
    fn from(l: Lines<DiffLine>) -> LineRange {
        LineRange { file: l.start.file, start: l.start.at, end: l.end.at }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DiffLine {
    pub file: usize,
    pub at: LineRef,
}

impl LinePoint for DiffLine {
    fn joins(&self, other: &DiffLine) -> bool {
        self.file == other.file
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub struct Annotation {
    pub file: usize,
    pub at: LineRef,
    pub id: String,
}

impl Annotation {
    pub fn new(file: usize, at: LineRef, id: impl Into<String>) -> Annotation {
        Annotation { file, at, id: id.into() }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Expand {
    Up,
    Down,
    All,
}

pub const EXPAND_STEP: u32 = 20;

pub(crate) const LINE_H: f32 = 20.0;
pub(crate) const HEADER_H: f32 = 40.0;
pub(crate) const GAP_H: f32 = 32.0;
pub(crate) const NOTE_H: f32 = 40.0;
pub(crate) const SECTION_H: f32 = 76.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Row {
    Section { s: u32, f: u32 },
    File(u32),
    Note(u32),
    Gap { f: u32, gap: u32 },
    Ctx { f: u32, old: u32, new: u32 },
    Line { f: u32, h: u32, i: u32 },
    Pair { f: u32, h: u32, del: u32, add: u32 },
}

impl Row {
    pub(crate) fn file(self) -> usize {
        match self {
            Row::Section { f, .. } | Row::File(f) | Row::Note(f) | Row::Gap { f, .. } | Row::Ctx { f, .. } | Row::Line { f, .. } | Row::Pair { f, .. } => f as usize,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct FileUi {
    collapsed: bool,
    revealed: Vec<(u32, u32)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Gap {
    pub(crate) old: u32,
    pub(crate) new: u32,
    pub(crate) len: Option<u32>,
}

struct Chunk {
    starts: Vec<u32>,
    hl: Rc<[Highlight]>,
}

const CHUNK: u32 = 128;

pub struct DiffState {
    files: Vec<FileDiff>,
    ids: Vec<u64>,
    sections: Vec<u32>,
    ui: Vec<FileUi>,
    mode: DiffMode,
    wrap: bool,
    annotations: Vec<Annotation>,
    by_line: HashMap<(u32, Side, u32), Vec<u32>>,
    lines: LineSelection<DiffLine>,
    copy: CopySide,
    highlighter: Highlighter,
    chunks: RefCell<HashMap<(u32, Side, u32), Rc<Chunk>>>,
    side_lines: Vec<Vec<[Vec<u32>; 2]>>,
    gaps: Vec<Vec<Gap>>,
    digits: Vec<u32>,
    file_widths: RefCell<Option<measure::MeasuredWidths>>,
    pub(crate) rows: Vec<Row>,
    pub(crate) keys: Vec<String>,
    row_of: HashMap<(u32, Side, u32), u32>,
    file_rows: Vec<u32>,
    hunk_rows: Vec<u32>,
    pub(crate) rev: u64,
    pub(crate) keys_rev: u64,
    visible_rows: std::ops::Range<usize>,
    view_w: std::cell::Cell<f32>,
    visible: usize,
    reported: Option<usize>,
    nav: Option<u32>,
}

impl std::fmt::Debug for DiffState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DiffState").field("files", &self.files.len()).field("rows", &self.rows.len()).field("mode", &self.mode).finish()
    }
}

impl Default for DiffState {
    fn default() -> DiffState {
        DiffState::new(Vec::new())
    }
}

impl DiffState {
    pub fn new(files: Vec<FileDiff>) -> DiffState {
        DiffState::with_options(files, DiffMode::Unified, false)
    }

    pub fn with_options(files: Vec<FileDiff>, mode: DiffMode, collapsed: bool) -> DiffState {
        let mut s = DiffState {
            files: Vec::new(),
            ids: Vec::new(),
            sections: Vec::new(),
            ui: Vec::new(),
            mode,
            wrap: false,
            annotations: Vec::new(),
            by_line: HashMap::new(),
            lines: LineSelection::default(),
            copy: CopySide::default(),
            highlighter: Highlighter::builtin(),
            chunks: RefCell::new(HashMap::new()),
            side_lines: Vec::new(),
            gaps: Vec::new(),
            digits: Vec::new(),
            file_widths: RefCell::new(None),
            rows: Vec::new(),
            keys: Vec::new(),
            row_of: HashMap::new(),
            file_rows: Vec::new(),
            hunk_rows: Vec::new(),
            rev: 0,
            keys_rev: 0,
            visible_rows: 0..0,
            view_w: std::cell::Cell::new(0.0),
            visible: 0,
            reported: None,
            nav: None,
        };
        s.set_files_collapsed(files, collapsed);
        s
    }

    pub fn set_files(&mut self, files: Vec<FileDiff>) {
        self.set_files_collapsed(files, false);
    }

    fn set_files_collapsed(&mut self, files: Vec<FileDiff>, collapsed: bool) {
        self.load_files(files, collapsed);
        self.rebuild();
    }

    fn load_files(&mut self, files: Vec<FileDiff>, collapsed: bool) {
        self.ui = files.iter().map(|f| FileUi { collapsed, revealed: vec![(0, 0); f.hunks.len() + 1] }).collect();
        self.side_lines = files
            .iter()
            .map(|f| {
                f.hunks
                    .iter()
                    .map(|h| {
                        let on = |side: Side| (0..h.lines.len() as u32).filter(|&i| h.lines[i as usize].number(side).is_some()).collect();
                        [on(Side::Old), on(Side::New)]
                    })
                    .collect()
            })
            .collect();
        self.gaps = files.iter().map(gaps).collect();
        self.digits = files.iter().map(|f| f.last_line().max(1).ilog10() + 1).map(|d| d.max(3)).collect();
        *self.file_widths.borrow_mut() = None;
        self.ids = ids(&files);
        self.files = files;
        self.sections.clear();
        self.set_selection(None);
        self.chunks.borrow_mut().clear();
        self.visible = 0;
        self.reported = None;
        self.visible_rows = 0..0;
        self.index_annotations();
    }

    pub fn update_files(&mut self, files: Vec<FileDiff>, collapsed: bool) {
        let folds: HashMap<u64, bool> = self.ids.iter().zip(&self.ui).map(|(&id, ui)| (id, ui.collapsed)).collect();
        let place = self.place();
        self.load_files(files, collapsed);
        for (id, ui) in self.ids.iter().zip(&mut self.ui) {
            if let Some(&was) = folds.get(id) {
                ui.collapsed = was;
            }
        }
        self.rebuild();
        self.set_place(place);
    }

    fn place(&self) -> Vec<String> {
        self.keys.get(self.visible_rows.clone()).unwrap_or_default().to_vec()
    }

    fn set_place(&mut self, place: Vec<String>) {
        let Some(start) = place.iter().find_map(|key| self.keys.iter().position(|k| k == key)) else { return };
        self.visible_rows = start..(start + place.len()).min(self.rows.len());
        self.visible = self.rows[start].file();
    }

    pub(crate) fn return_to_place(&self, view: &str, tx: &mut Tx) {
        match self.keys.get(self.visible_rows.start) {
            Some(key) if self.visible_rows.start > 0 => tx.scroll_key_to(format!("{view}/scroll/rows/{key}"), 0.0),
            _ => tx.live_only(),
        }
    }

    pub fn files(&self) -> &[FileDiff] {
        &self.files
    }

    pub fn set_sections(&mut self, firsts: Vec<usize>) {
        self.sections = firsts.into_iter().map(|f| f as u32).collect();
        self.rebuild();
    }

    pub fn file_index(&self, path: &str) -> Option<usize> {
        self.files.iter().position(|f| f.path() == path || f.old_path.as_deref() == Some(path))
    }

    pub fn mode(&self) -> DiffMode {
        self.mode
    }

    pub fn set_mode(&mut self, mode: DiffMode) {
        if self.mode != mode {
            self.mode = mode;
            self.rebuild();
        }
    }

    pub fn single_column(&self, file: usize) -> Option<Side> {
        if self.mode != DiffMode::Split {
            return None;
        }
        self.files.get(file)?.sole_side()
    }

    pub fn wrap(&self) -> bool {
        self.wrap
    }

    pub(crate) fn wraps(&self) -> bool {
        self.wrap || self.mode == DiffMode::Split
    }

    pub fn set_wrap(&mut self, wrap: bool) {
        if self.wrap != wrap {
            self.wrap = wrap;
            self.rev += 1;
        }
    }

    pub fn set_highlighter(&mut self, h: Highlighter) {
        self.highlighter = h;
        self.chunks.borrow_mut().clear();
        self.rev += 1;
    }

    pub fn collapsed(&self, file: usize) -> bool {
        self.ui.get(file).is_some_and(|u| u.collapsed)
    }

    pub fn set_collapsed(&mut self, file: usize, collapsed: bool) {
        if let Some(u) = self.ui.get_mut(file).filter(|u| u.collapsed != collapsed) {
            u.collapsed = collapsed;
            self.rebuild();
        }
    }

    pub fn set_all_collapsed(&mut self, collapsed: bool) {
        let mut changed = false;
        for u in &mut self.ui {
            if u.collapsed != collapsed {
                u.collapsed = collapsed;
                changed = true;
            }
        }
        if changed {
            self.rebuild();
        }
    }

    pub fn hidden(&self, file: usize, gap: usize) -> Option<u32> {
        let g = self.gaps.get(file)?.get(gap)?;
        let (top, bottom) = self.ui[file].revealed[gap];
        g.len.map(|n| n.saturating_sub(top + bottom))
    }

    pub fn expand(&mut self, file: usize, gap: usize, how: Expand) {
        let Some(hidden) = self.hidden(file, gap) else { return };
        if hidden == 0 || !self.files[file].expandable() {
            return;
        }
        let last = gap == self.files[file].hunks.len();
        let r = &mut self.ui[file].revealed[gap];
        match how {
            Expand::All => r.0 += hidden,
            Expand::Up if gap > 0 || last => {
                if last { r.0 += hidden.min(EXPAND_STEP) } else { r.1 += hidden.min(EXPAND_STEP) }
            }
            Expand::Up => r.1 += hidden.min(EXPAND_STEP),
            Expand::Down if last => r.0 += hidden.min(EXPAND_STEP),
            Expand::Down => r.0 += hidden.min(EXPAND_STEP),
        }
        self.rebuild();
    }

    pub fn annotations(&self) -> &[Annotation] {
        &self.annotations
    }

    pub fn set_annotations(&mut self, annotations: Vec<Annotation>) {
        self.annotations = annotations;
        self.index_annotations();
        self.rev += 1;
    }

    pub(crate) fn annotations_at(&self, file: usize, at: LineRef) -> impl Iterator<Item = &Annotation> {
        self.by_line.get(&(file as u32, at.side, at.line)).into_iter().flatten().map(|&i| &self.annotations[i as usize])
    }

    fn index_annotations(&mut self) {
        self.by_line.clear();
        for (i, a) in self.annotations.iter().enumerate() {
            self.by_line.entry((a.file as u32, a.at.side, a.at.line)).or_default().push(i as u32);
        }
    }

    pub fn selection(&self) -> Option<LineRange> {
        self.lines.selected().map(LineRange::from)
    }

    pub fn set_selection(&mut self, sel: Option<LineRange>) {
        let _ = self.lines.step(LineEvent::Set(sel.map(LineRange::lines)), |_| None);
    }

    pub fn selected_text(&self) -> Option<String> {
        let sel = self.selection()?;
        let side = sel.start.side;
        let (a, b) = self.selected_rows(&sel)?;
        let mut out = Vec::new();
        for r in a..=b {
            if let Some(n) = self.row_line(self.rows[r as usize], side) {
                out.push(self.side_line(sel.file, side, n).unwrap_or_default().to_owned());
            }
        }
        Some(out.join("\n"))
    }

    pub fn ordered(&self, sel: LineRange) -> LineRange {
        let row = |at: LineRef| self.row_of.get(&(sel.file as u32, at.side, at.line));
        match (row(sel.start), row(sel.end)) {
            (Some(a), Some(b)) if a > b => LineRange { file: sel.file, start: sel.end, end: sel.start },
            _ => sel,
        }
    }

    pub fn excerpt(&self, sel: &LineRange) -> Option<String> {
        let (a, b) = self.selected_rows(sel)?;
        let split = self.mode == DiffMode::Split;
        let takes = |side: Side| !split || sel.start.side == side || sel.end.side == side;
        let mark = |kind: LineKind| match kind {
            LineKind::Context => " ",
            LineKind::Removed => "-",
            LineKind::Added => "+",
        };
        let unchanged = self.files[sel.file].is_unchanged();
        let (mut out, mut added) = (Vec::new(), Vec::new());
        for r in a..=b {
            let row = self.rows[r as usize];
            if !matches!(row, Row::Pair { .. }) {
                out.append(&mut added);
            }
            match row {
                Row::Pair { f, h, del, add } => {
                    let lines = &self.files[f as usize].hunks[h as usize].lines;
                    if takes(Side::Old) {
                        out.push(format!("-{}", lines[del as usize].text));
                    }
                    if takes(Side::New) {
                        added.push(format!("+{}", lines[add as usize].text));
                    }
                }
                Row::Line { f, h, i } => {
                    let l = &self.files[f as usize].hunks[h as usize].lines[i as usize];
                    let side = if l.kind == LineKind::Removed { Side::Old } else { Side::New };
                    if unchanged {
                        out.push(l.text.clone());
                    } else if l.kind == LineKind::Context || takes(side) {
                        out.push(format!("{}{}", mark(l.kind), l.text));
                    }
                }
                Row::Ctx { f, old, new } => {
                    let text = self.side_line(f as usize, Side::New, new).or_else(|| self.side_line(f as usize, Side::Old, old)).unwrap_or("");
                    out.push(format!(" {text}"));
                }
                _ => {}
            }
        }
        out.append(&mut added);
        Some(out.join("\n"))
    }

    fn selected_rows(&self, sel: &LineRange) -> Option<(u32, u32)> {
        let a = *self.row_of.get(&(sel.file as u32, sel.start.side, sel.start.line))?;
        let b = *self.row_of.get(&(sel.file as u32, sel.end.side, sel.end.line))?;
        Some((a.min(b), a.max(b)))
    }

    pub(crate) fn contains(&self, sel: &LineRange, at: LineRef) -> bool {
        let Some((a, b)) = self.selected_rows(sel) else { return false };
        self.row_of.get(&(sel.file as u32, at.side, at.line)).is_some_and(|r| (a..=b).contains(r))
    }

    pub(crate) fn row_selected(&self, r: usize, side: Option<Side>) -> bool {
        let Some(sel) = self.selection() else { return false };
        let Some((a, b)) = self.selected_rows(&sel) else { return false };
        if self.rows[r].file() != sel.file || !(a as usize..=b as usize).contains(&r) {
            return false;
        }
        side.is_none_or(|s| s == sel.start.side || s == sel.end.side)
    }

    pub(crate) fn press_line(&mut self, file: usize, at: LineRef, shift: bool) {
        let event = LineEvent::Press { at: DiffLine { file, at }, column: Column::Numbers, shift };
        let row_of = &self.row_of;
        let _ = self.lines.step(event, |p| row_of.get(&(p.file as u32, p.at.side, p.at.line)).copied());
    }

    pub(crate) fn drag_to(&mut self, file: usize, at: LineRef) {
        let _ = self.lines.step(LineEvent::Move { at: DiffLine { file, at } }, |_| None);
    }

    pub(crate) fn release_line(&mut self) -> Option<LineRange> {
        let _ = self.lines.step(LineEvent::Release, |_| None);
        self.selection()
    }

    pub(crate) fn cancel_line(&mut self) {
        let _ = self.lines.step(LineEvent::Cancel, |_| None);
    }

    pub(crate) fn copy_side(&self) -> Side {
        self.copy.side()
    }

    pub(crate) fn hover_text(&mut self, side: Side, cell: &str, inside: bool) -> bool {
        self.copy.step(side, cell, inside)
    }

    pub fn visible_file(&self) -> usize {
        self.visible
    }

    pub fn scroll_to_file(&mut self, file: usize, tx: &mut Tx) {
        let Some(&r) = self.file_rows.get(file) else { return };
        self.reveal_at_top(r, tx);
        self.visible = file;
        self.nav = Some(r);
    }

    pub fn scroll_to_line(&mut self, file: usize, at: LineRef, tx: &mut Tx) {
        if self.collapsed(file) {
            self.set_collapsed(file, false);
        }
        if !self.row_of.contains_key(&(file as u32, at.side, at.line)) {
            let gap = self.gaps.get(file).and_then(|g| {
                g.iter().position(|g| {
                    let first = if at.side == Side::Old { g.old } else { g.new };
                    at.line >= first && g.len.is_none_or(|n| at.line < first + n)
                })
            });
            if let Some(gap) = gap {
                self.expand(file, gap, Expand::All);
            }
        }
        let Some(&r) = self.row_of.get(&(file as u32, at.side, at.line)) else { return };
        self.reveal_below_header(r, tx);
        self.visible = file;
        self.nav = Some(r);
    }

    /// The lines the hunks of a file draw, a context line once.
    pub fn lines(&self, file: usize) -> impl Iterator<Item = (LineRef, &str)> {
        self.files[file].hunks.iter().flat_map(|h| &h.lines).filter_map(|l| {
            let side = if l.kind == LineKind::Removed { Side::Old } else { Side::New };
            Some((LineRef::new(side, l.number(side)?), l.text.as_str()))
        })
    }

    /// Whether a file has the line, though the file may be folded.
    pub fn holds(&self, file: usize, at: LineRef) -> bool {
        self.collapsed(file) || self.row_of.contains_key(&(file as u32, at.side, at.line))
    }

    /// Centres a line in the view keyed `view`.
    pub fn show_line(&mut self, view: &str, file: usize, at: LineRef, tx: &mut Tx) {
        self.set_collapsed(file, false);
        if let Some(&r) = self.row_of.get(&(file as u32, at.side, at.line)) {
            tx.scroll_center_in_instant(view, self.keys[r as usize].clone());
        }
    }

    pub fn next_hunk(&mut self, forward: bool, tx: &mut Tx) -> bool {
        let from = self.position();
        let target = if forward {
            self.hunk_rows.iter().copied().find(|&r| r > from)
        } else {
            self.hunk_rows.iter().rev().copied().find(|&r| r < from)
        };
        let Some(r) = target else { return false };
        self.reveal_below_header(r, tx);
        self.visible = self.rows[r as usize].file();
        self.nav = Some(r);
        true
    }

    pub fn next_file(&mut self, forward: bool, tx: &mut Tx) -> bool {
        let Some(&row) = self.rows.get(self.position() as usize) else { return false };
        let at = row.file();
        let target = if forward { at + 1 } else { at.wrapping_sub(1) };
        let Some(f) = (target < self.files.len()).then_some(target) else { return false };
        self.scroll_to_file(f, tx);
        true
    }

    fn position(&self) -> u32 {
        let top = self.row_below_header();
        match (self.nav, top) {
            (Some(n), Some(t)) if t.abs_diff(n) <= 3 => n,
            (_, Some(t)) => t,
            (Some(n), None) => n,
            (None, None) => 0,
        }
    }

    fn row_below_header(&self) -> Option<u32> {
        if self.visible_rows.is_empty() {
            return None;
        }
        let mut r = self.visible_rows.start;
        if self.sticky().is_some() {
            let mut room = 0.0;
            while r + 1 < self.rows.len() && room < HEADER_H {
                room += self.estimate(r);
                r += 1;
            }
        }
        Some(r as u32)
    }

    pub fn key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        match &ev.key {
            _ if tx.focused().is_some() && !ev.is_command('c') => false,
            Key::Text(t) if !ev.mods.cmd && !ev.mods.ctrl && !ev.mods.alt => match t.as_str() {
                "j" => self.next_hunk(true, tx),
                "k" => self.next_hunk(false, tx),
                "]" => self.next_file(true, tx),
                "[" => self.next_file(false, tx),
                _ => false,
            },
            Key::Escape if self.selection().is_some() => {
                self.set_selection(None);
                true
            }
            _ if ev.is_command('c') => match self.selected_text() {
                Some(text) => {
                    tx.copy(text);
                    true
                }
                None => false,
            },
            _ => false,
        }
    }

    pub(crate) fn set_viewport(&self, r: [f32; 4]) {
        self.view_w.set(r[2]);
    }

    pub(crate) fn view_width(&self) -> f32 {
        self.view_w.get()
    }

    pub(crate) fn set_visible_rows(&mut self, rows: std::ops::Range<usize>) -> (Option<usize>, bool) {
        let before_sticky = self.sticky();
        self.visible_rows = rows;
        if let Some(&r) = self.rows.get(self.visible_rows.start) {
            self.visible = r.file();
        }
        let reported = (!self.files.is_empty() && self.reported != Some(self.visible)).then(|| {
            self.reported = Some(self.visible);
            self.visible
        });
        (reported, self.sticky() != before_sticky)
    }

    pub(crate) fn row_from(&self, from: u32, mut y: f32) -> Option<u32> {
        let mut r = usize::try_from(from).ok()?.min(self.rows.len().checked_sub(1)?);
        while y < 0.0 && r > 0 {
            r -= 1;
            y += self.estimate(r);
        }
        while r + 1 < self.rows.len() {
            let h = self.estimate(r);
            if y < h {
                break;
            }
            y -= h;
            r += 1;
        }
        Some(r as u32)
    }

    pub(crate) fn sticky(&self) -> Option<usize> {
        let f = self.visible;
        if self.visible_rows.is_empty() || self.files.get(f)?.is_unchanged() {
            return None;
        }
        let header = *self.file_rows.get(f)? as usize;
        (self.visible_rows.start > header).then_some(f)
    }

    fn reveal_at_top(&self, r: u32, tx: &mut Tx) {
        if let Some(last) = self.keys.last() {
            tx.scroll_into_view(last.clone());
        }
        tx.scroll_into_view(self.keys[r as usize].clone());
    }

    fn reveal_below_header(&self, r: u32, tx: &mut Tx) {
        let mut top = r as usize;
        let mut room = 0.0;
        while top > 0 && room < HEADER_H {
            if matches!(self.rows[top], Row::File(_)) {
                break;
            }
            top -= 1;
            room += self.estimate(top);
        }
        self.reveal_at_top(top as u32, tx);
    }

    fn estimate(&self, r: usize) -> f32 {
        match self.rows[r] {
            Row::Section { .. } => SECTION_H,
            Row::File(_) => HEADER_H,
            Row::Note(_) => NOTE_H,
            Row::Gap { .. } => GAP_H,
            _ => LINE_H,
        }
    }

    pub(crate) fn side_line(&self, f: usize, side: Side, n: u32) -> Option<&str> {
        let file = &self.files[f];
        let hunks = &file.hunks;
        let h = hunks.partition_point(|h| h.end(side) <= n);
        if let Some(hunk) = hunks.get(h).filter(|h| h.first(side) <= n) {
            let i = self.side_lines[f][h][side as usize].get((n - hunk.first(side)) as usize)?;
            return Some(&hunk.lines[*i as usize].text);
        }
        let g = self.gaps[f][h];
        let off = n.checked_sub(if side == Side::Old { g.old } else { g.new })?;
        file.context_line(g.old.saturating_add(off), g.new.saturating_add(off))
    }

    pub(crate) fn highlights(&self, f: usize, side: Side, n: u32) -> Vec<(std::ops::Range<usize>, rune_kit::syntax::Paint)> {
        let lang = self.files[f].language();
        if self.highlighter.is_builtin() && !lang.is_some_and(rune_kit::syntax::known) {
            return Vec::new();
        }
        // A file that is all here takes its colours in one go, so a comment or a string of many lines keeps its own.
        let size = if self.files[f].is_unchanged() { self.files[f].last_line().max(1) } else { CHUNK };
        let c = n.saturating_sub(1) / size;
        let key = (f as u32, side, c);
        let chunk = self.chunks.borrow().get(&key).cloned();
        let chunk = chunk.unwrap_or_else(|| {
            let mut text = String::new();
            let mut starts = Vec::with_capacity(size as usize + 1);
            for m in c * size + 1..=(c + 1) * size {
                starts.push(text.len() as u32);
                text.push_str(self.side_line(f, side, m).unwrap_or(""));
                text.push('\n');
            }
            starts.push(text.len() as u32);
            let hl = self.highlighter.highlight(lang, &text);
            let chunk = Rc::new(Chunk { starts, hl });
            let mut cache = self.chunks.borrow_mut();
            if cache.len() > 512 {
                cache.clear();
            }
            cache.insert(key, chunk.clone());
            chunk
        });
        let k = (n.saturating_sub(1) % size) as usize;
        let (a, b) = (chunk.starts[k] as usize, chunk.starts[k + 1] as usize - 1);
        let first = chunk.hl.partition_point(|(r, _)| r.end <= a);
        chunk.hl[first..]
            .iter()
            .take_while(|(r, _)| r.start < b)
            .map(|(r, p)| (r.start.max(a) - a..r.end.min(b) - a, *p))
            .filter(|(r, _)| !r.is_empty())
            .collect()
    }

    pub(crate) fn row_line(&self, r: Row, side: Side) -> Option<u32> {
        match r {
            Row::Ctx { old, new, .. } => Some(if side == Side::Old { old } else { new }),
            Row::Line { f, h, i } => self.files[f as usize].hunks[h as usize].lines[i as usize].number(side),
            Row::Pair { f, h, del, add } => {
                let i = if side == Side::Old { del } else { add };
                self.files[f as usize].hunks[h as usize].lines[i as usize].number(side)
            }
            _ => None,
        }
    }

    fn rebuild(&mut self) {
        self.rev += 1;
        self.nav = None;
        let mut rows = Vec::new();
        self.file_rows.clear();
        self.hunk_rows.clear();
        for (f, file) in self.files.iter().enumerate() {
            let fu = f as u32;
            if let Some(s) = self.sections.iter().rposition(|&first| first == fu) {
                rows.push(Row::Section { s: s as u32, f: fu });
            }
            self.file_rows.push(rows.len() as u32);
            if !file.is_unchanged() {
                rows.push(Row::File(fu));
            }
            if self.ui[f].collapsed {
                continue;
            }
            if file.hunks.is_empty() {
                rows.push(Row::Note(fu));
                continue;
            }
            for gap in 0..=file.hunks.len() {
                let g = self.gaps[f][gap];
                let (top, bottom) = self.ui[f].revealed[gap];
                let ctx = |k: u32| Row::Ctx { f: fu, old: g.old + k, new: g.new + k };
                rows.extend((0..top).map(ctx));
                let hidden = g.len.map(|n| n.saturating_sub(top + bottom));
                let first_row = rows.len() as u32;
                if hidden.is_some_and(|n| n > 0) {
                    rows.push(Row::Gap { f: fu, gap: gap as u32 });
                }
                if let Some(n) = g.len {
                    rows.extend((n - bottom.min(n)..n).map(ctx));
                }
                let Some(h) = file.hunks.get(gap) else { break };
                self.hunk_rows.push(first_row);
                let hu = gap as u32;
                match self.mode {
                    DiffMode::Split => rows.extend(h.split_rows().map(|r| match r {
                        SplitRow::Pair { del, add } => Row::Pair { f: fu, h: hu, del: del as u32, add: add as u32 },
                        SplitRow::Line(i) => Row::Line { f: fu, h: hu, i: i as u32 },
                    })),
                    DiffMode::Unified => rows.extend((0..h.lines.len() as u32).map(|i| Row::Line { f: fu, h: hu, i })),
                }
            }
        }
        self.row_of.clear();
        let keys: Vec<String> = rows.iter().map(|&r| self.key_of(r)).collect();
        if !self.visible_rows.is_empty() {
            if let Some(top) = self.keys.get(self.visible_rows.start)
                && let Some(start) = keys.iter().position(|k| k == top)
            {
                let len = self.visible_rows.len();
                self.visible_rows = start..(start + len).min(rows.len());
            } else {
                self.visible_rows = 0..0;
            }
        }
        self.keys = keys;
        static KEYS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        self.keys_rev = KEYS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        for (i, &r) in rows.iter().enumerate() {
            for side in [Side::Old, Side::New] {
                if let Some(n) = self.row_line(r, side) {
                    self.row_of.insert((r.file() as u32, side, n), i as u32);
                }
            }
        }
        self.rows = rows;
    }

    fn key_of(&self, r: Row) -> String {
        let f = self.ids[r.file()];
        match r {
            Row::Section { s, .. } => format!("ds{s}"),
            Row::File(_) => format!("df{f:x}"),
            Row::Note(_) => format!("df{f:x}.note"),
            Row::Gap { gap, .. } => format!("df{f:x}.g{gap}"),
            Row::Ctx { old, .. } => format!("df{f:x}.c{old}"),
            Row::Line { f: file, h, i } => {
                let l = &self.files[file as usize].hunks[h as usize].lines[i as usize];
                match l.kind {
                    LineKind::Context => format!("df{f:x}.c{}", l.old.or(l.new).unwrap_or(0)),
                    LineKind::Removed => format!("df{f:x}.o{}", l.old.unwrap_or(0)),
                    LineKind::Added => format!("df{f:x}.n{}", l.new.unwrap_or(0)),
                }
            }
            Row::Pair { f: file, h, del, .. } => format!("df{f:x}.o{}", self.files[file as usize].hunks[h as usize].lines[del as usize].old.unwrap_or(0)),
        }
    }

    pub(crate) fn digits(&self, file: usize) -> u32 {
        self.digits.get(file).copied().unwrap_or(3)
    }
}

fn ids(files: &[FileDiff]) -> Vec<u64> {
    use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};
    let hasher = BuildHasherDefault::<DefaultHasher>::default();
    let mut seen: HashMap<&str, u32> = HashMap::new();
    files
        .iter()
        .map(|f| {
            let times = seen.entry(f.path()).or_default();
            *times += 1;
            hasher.hash_one((f.path(), *times))
        })
        .collect()
}

fn gaps(f: &FileDiff) -> Vec<Gap> {
    let mut out = Vec::with_capacity(f.hunks.len() + 1);
    let (mut old, mut new) = (1, 1);
    for h in &f.hunks {
        let first = h.first(Side::Old);
        out.push(Gap { old, new, len: Some(first.saturating_sub(old)) });
        old = h.end(Side::Old);
        new = h.end(Side::New);
    }
    let len = f.old_len().map(|n| (n + 1).saturating_sub(old));
    out.push(Gap { old, new, len: if f.hunks.is_empty() { Some(0) } else { len } });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numbered(n: u32) -> String {
        (1..=n).map(|i| format!("line {i}\n")).collect()
    }

    fn sample() -> DiffState {
        let old = numbered(100);
        let new = old.replace("line 50\n", "line fifty\n");
        DiffState::new(vec![FileDiff::from_texts("a.txt", &old, &new)])
    }

    #[test]
    fn a_files_code_width_is_how_wide_its_widest_line_draws() {
        let mono = crate::theme::mono(12.0);
        let measure = |line: &str| rune::text::measure(line, &[], mono, None).0;
        let ascii = "a line too wide for a split column ".repeat(5);
        let tabbed = format!("\t\t{}", "x".repeat(40));
        let cjk = "日本語テスト文字列".repeat(12);
        let mut s = DiffState::new(vec![
            FileDiff::from_texts("ascii.txt", "short\n", &ascii),
            FileDiff::from_texts("tab.txt", "short\n", &tabbed),
            FileDiff::from_texts("cjk.txt", &"a".repeat(60), &cjk),
            FileDiff::from_texts("same.txt", &ascii, &ascii),
        ]);
        assert_eq!(s.file_code_width(0, mono), measure(&ascii));
        assert_eq!(s.file_code_width(1, mono), measure(&format!("\t   \t   {}", "x".repeat(40))), "a tab pads to the next fourth column");
        assert_eq!(s.file_code_width(2, mono), measure(&cjk), "wide characters beat a longer line of narrow ones");
        assert_eq!(s.file_code_width(3, mono), 0.0, "an unchanged file shows no code");
        s.set_files(vec![FileDiff::from_texts("tiny.txt", "a\n", "ab\n")]);
        assert_eq!(s.file_code_width(0, mono), measure("ab"), "new files measure again");
    }

    fn shown(s: &DiffState) -> Vec<String> {
        s.rows
            .iter()
            .map(|&r| match r {
                Row::Section { s, .. } => format!("section{s}"),
                Row::File(_) => "file".into(),
                Row::Note(_) => "note".into(),
                Row::Gap { gap, .. } => format!("gap{gap}:{}", s.hidden(0, gap as usize).unwrap()),
                Row::Ctx { old, new, .. } => format!("{old}={new}"),
                Row::Line { .. } | Row::Pair { .. } => {
                    let (o, n) = (s.row_line(r, Side::Old), s.row_line(r, Side::New));
                    format!("{}|{}", o.map_or("-".into(), |v| v.to_string()), n.map_or("-".into(), |v| v.to_string()))
                }
            })
            .collect()
    }

    #[test]
    fn collapsed_ranges_expand_by_twenty_and_all() {
        let mut s = sample();
        assert_eq!(shown(&s)[..3], ["file", "gap0:46", "47|47"]);
        assert_eq!(s.hidden(0, 1), Some(47));
        s.expand(0, 0, Expand::Up);
        assert_eq!(s.hidden(0, 0), Some(26));
        let rows = shown(&s);
        assert_eq!(rows[1..4], ["gap0:26", "27=27", "28=28"]);
        s.expand(0, 1, Expand::Down);
        let rows = shown(&s);
        let after = rows.iter().position(|r| r == "53|53").unwrap();
        assert_eq!(rows[after + 1..after + 3], ["54=54", "55=55"]);
        assert_eq!(rows.last().unwrap(), "gap1:27");
        s.expand(0, 1, Expand::All);
        assert_eq!(s.hidden(0, 1), Some(0));
        assert_eq!(shown(&s).last().unwrap(), "100=100");
        s.expand(0, 0, Expand::All);
        assert_eq!(shown(&s).len(), 1 + 101);
        assert_eq!(s.side_line(0, Side::Old, 10), Some("line 10"));
        assert_eq!(s.side_line(0, Side::New, 50), Some("line fifty"));
    }

    #[test]
    fn split_pairs_changes_and_keeps_keys() {
        let old = "a\nb\nc\nd\n";
        let new = "a\nB\nC\nX\nd\n";
        let mut s = DiffState::new(vec![FileDiff::from_texts("x", old, new)]);
        let unified = shown(&s);
        assert_eq!(unified, ["file", "1|1", "2|-", "3|-", "-|2", "-|3", "-|4", "4|5"]);
        let key_b = s.keys[2].clone();
        s.set_mode(DiffMode::Split);
        assert_eq!(shown(&s), ["file", "1|1", "2|2", "3|3", "-|4", "4|5"]);
        assert_eq!(s.keys[2], key_b);
    }

    #[test]
    fn line_selection_copies_one_side() {
        let old = "keep\nold one\nold two\nend\n";
        let new = "keep\nnew one\nnew two\nend\n";
        let mut s = DiffState::new(vec![FileDiff::from_texts("x", old, new)]);
        s.press_line(0, LineRef::new(Side::New, 1), false);
        s.release_line();
        s.press_line(0, LineRef::new(Side::New, 4), true);
        s.release_line();
        assert_eq!(s.selected_text().as_deref(), Some("keep\nnew one\nnew two\nend"));
        s.set_selection(Some(LineRange { file: 0, start: LineRef::new(Side::Old, 3), end: LineRef::new(Side::Old, 2) }));
        assert_eq!(s.selected_text().as_deref(), Some("old one\nold two"));
        let one = LineRange::line(0, LineRef::new(Side::New, 1));
        s.press_line(0, one.start, false);
        s.release_line();
        s.press_line(0, one.start, false);
        assert_eq!(s.release_line(), None);
        s.press_line(0, one.start, false);
        s.release_line();
        s.press_line(0, one.start, false);
        s.drag_to(0, LineRef::new(Side::New, 2));
        assert_eq!(s.release_line(), Some(LineRange { end: LineRef::new(Side::New, 2), ..one }));
    }

    #[test]
    fn cancelling_a_gutter_drag_restores_the_selection_before_the_press() {
        let mut s = sample();
        for original in [None, Some(LineRange::line(0, LineRef::new(Side::Old, 2)))] {
            s.set_selection(original);
            s.press_line(0, LineRef::new(Side::New, 1), false);
            s.drag_to(0, LineRef::new(Side::New, 3));
            s.cancel_line();
            assert_eq!(s.selection(), original);
            assert!(!s.lines.tracking());
        }
    }

    #[test]
    fn new_files_end_a_gutter_press_so_its_cancel_restores_nothing_from_the_old_ones() {
        let mut s = sample();
        s.set_selection(Some(LineRange::line(0, LineRef::new(Side::Old, 2))));
        s.press_line(0, LineRef::new(Side::New, 1), false);
        s.set_files(vec![FileDiff::from_texts("y", "a\n", "b\n")]);
        s.cancel_line();
        assert_eq!(s.selection(), None, "the old files' range doesn't come back");
        s.drag_to(0, LineRef::new(Side::New, 1));
        assert_eq!(s.selection(), None, "nor does a drag the new files never saw pressed");
    }

    #[test]
    fn copy_follows_the_hovered_side_unless_a_press_holds_the_other() {
        let mut s = sample();
        s.hover_text(Side::Old, "a", true);
        assert_eq!(s.copy_side(), Side::Old);
        s.hover_text(Side::New, "b", true);
        assert_eq!(s.copy_side(), Side::Old);
        s.hover_text(Side::Old, "a", false);
        s.hover_text(Side::New, "b", false);
        s.hover_text(Side::New, "c", true);
        assert_eq!(s.copy_side(), Side::New);
    }

    #[test]
    fn sections_head_their_first_files_and_no_file_header_sticks_over_a_heading() {
        let files = (0..3).map(|i| FileDiff::from_texts(format!("f{i}"), "a\n", "b\n")).collect();
        let mut s = DiffState::new(files);
        s.set_sections(vec![0, 1, 1]);
        assert_eq!(shown(&s), ["section0", "file", "1|-", "-|1", "section2", "file", "1|-", "-|1", "file", "1|-", "-|1"]);
        assert_eq!(s.keys[4], "ds2");
        assert_eq!(s.set_visible_rows(4..9), (Some(1), false));
        assert_eq!((s.visible_file(), s.sticky()), (1, None));
        assert_eq!(s.set_visible_rows(6..9), (None, true));
        assert_eq!(s.sticky(), Some(1));
        s.set_files(vec![FileDiff::from_texts("y", "a\n", "b\n")]);
        assert_eq!(shown(&s), ["file", "1|-", "-|1"]);
    }

    #[test]
    fn the_visible_file_follows_rows_at_the_top() {
        let files = (0..3).map(|i| FileDiff::from_texts(format!("f{i}"), "a\n", "b\n")).collect();
        let mut s = DiffState::new(files);
        assert_eq!(s.rows.len(), 9);
        assert_eq!(s.set_visible_rows(0..6), (Some(0), false));
        assert_eq!(s.sticky(), None);
        assert_eq!(s.set_visible_rows(1..7), (None, true));
        assert_eq!((s.visible_file(), s.sticky()), (0, Some(0)));
        assert_eq!(s.set_visible_rows(3..9), (Some(1), true));
        assert_eq!((s.visible_file(), s.sticky()), (1, None));
        assert_eq!(s.set_visible_rows(4..9), (None, true));
        assert_eq!((s.visible_file(), s.sticky()), (1, Some(1)));
        assert_eq!(s.set_visible_rows(7..9), (Some(2), true));
        assert_eq!((s.visible_file(), s.sticky()), (2, Some(2)));
        assert_eq!(s.row_from(7, 25.0), Some(8));
    }

    #[test]
    fn a_whole_file_shows_only_its_lines_and_keeps_colours_over_many_lines() {
        let text = format!("/*\n{}*/\nfn a() {{}}\n", "words\n".repeat(300));
        let mut s = DiffState::new(vec![FileDiff::unchanged("a.rs", &text)]);
        assert_eq!(s.rows.len(), 303);
        assert!(s.rows.iter().all(|r| matches!(r, Row::Line { .. })), "no header and nothing hidden");
        assert_eq!(s.keys.iter().collect::<std::collections::HashSet<_>>().len(), 303);
        let comment = s.highlights(0, Side::New, 2);
        assert!(!comment.is_empty());
        assert_eq!(s.highlights(0, Side::New, 290), comment, "a comment keeps its colour to its end");
        let at = |line| LineRef::new(Side::New, line);
        assert_eq!(s.excerpt(&LineRange { file: 0, start: at(302), end: at(303) }).as_deref(), Some("*/\nfn a() {}"));
        assert!(s.holds(0, at(303)) && !s.holds(0, at(304)));
        s.set_visible_rows(20..40);
        assert_eq!(s.sticky(), None);
        s.set_files(vec![FileDiff::unchanged("a.rs", "")]);
        assert_eq!(s.rows, [Row::Note(0)], "an empty file says so");
    }
}
