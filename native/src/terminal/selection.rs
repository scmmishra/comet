use super::vt::{At, Mark, Range};
use super::{Screen, Spot};

// The characters a double click stops at.
const WORD_ENDS: [char; 19] = [',', '│', '`', '|', ':', '"', '\'', ' ', '(', ')', '[', ']', '{', '}', '<', '>', '\t', '\u{a0}', ';'];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Cells,
    Words,
    Lines,
    Block,
}

// A selection the pointer makes, from the cell Mark::Anchor tracks. Shift and a click take it on from there once the
// drag is over. A double click on a link selects the whole link, between Mark::From and Mark::To, and the drag goes on
// from it.
#[derive(Clone, Copy, Debug)]
pub struct Selecting {
    kind: Kind,
    right: bool,
    link: bool,
}

impl Screen {
    pub fn select_from(&mut self, spot: Spot, clicks: u32, host: Option<&str>) {
        let kind = match clicks {
            2 => Kind::Words,
            3.. => Kind::Lines,
            _ => Kind::Cells,
        };
        self.start(spot, kind);
        if clicks == 2 && let Some((first, last)) = self.written_link(spot, host).and_then(|link| Some((*link.cells.first()?, *link.cells.last()?))) {
            let (from, to) = (self.at(Spot { col: first.from, row: first.row, right: false }), self.at(Spot { col: last.to, row: last.row, right: false }));
            self.vt.mark(Mark::From, Some(from));
            self.vt.mark(Mark::To, Some(to));
            self.vt.select(Some(Range { start: from, end: to, block: false }));
            if let Some(selecting) = &mut self.selecting {
                selecting.link = true;
            }
        }
    }

    pub fn select_block_from(&mut self, spot: Spot) {
        self.start(spot, Kind::Block);
    }

    fn start(&mut self, spot: Spot, kind: Kind) {
        self.vt.mark(Mark::Anchor, Some(self.at(spot)));
        self.selecting = Some(Selecting { kind, right: spot.right, link: false });
        self.update_selection(spot);
    }

    pub fn select_all(&mut self) {
        self.selecting = None;
        let all = self.vt.all();
        self.vt.select(all);
        self.stale.set(true);
    }

    // Moves the end of the selection. One that Select All or Find made goes on from its start.
    pub fn select_to(&mut self, spot: Spot) {
        if self.selecting.is_none() {
            let Some(selected) = self.vt.selection() else { return };
            self.vt.mark(Mark::Anchor, Some(selected.start));
            self.selecting = Some(Selecting { kind: if selected.block { Kind::Block } else { Kind::Cells }, right: false, link: false });
        }
        self.update_selection(spot);
    }

    fn update_selection(&mut self, spot: Spot) {
        let Some(Selecting { kind, right, link }) = self.selecting else { return };
        let (Some(anchor), at) = (self.vt.marked(Mark::Anchor), self.at(spot)) else { return };
        let range = match (kind, link.then(|| self.vt.marked(Mark::From).zip(self.vt.marked(Mark::To))).flatten()) {
            (_, Some((from, to))) if at < from => cells((to, true), (at, spot.right), self.size.cols),
            (_, Some((from, to))) => cells((from, false), if at <= to { (to, true) } else { (at, spot.right) }, self.size.cols),
            (Kind::Cells, None) => cells((anchor, right), (at, spot.right), self.size.cols),
            (Kind::Block, None) => block((anchor, right), (at, spot.right)),
            (Kind::Words, None) => self.spanned(anchor, at, |s, at| s.vt.word(at, &WORD_ENDS.map(u32::from))),
            (Kind::Lines, None) => self.spanned(anchor, at, |s, at| s.vt.line(at)),
        };
        let range = range.map(|range| Range { end: self.clamped(range.end), ..range });
        self.vt.select(range);
        self.stale.set(true);
    }

    fn spanned(&self, a: At, b: At, of: impl Fn(&Self, At) -> Option<Range>) -> Option<Range> {
        let of = |at| of(self, at).unwrap_or(Range { start: at, end: at, block: false });
        let (a, b) = (of(a), of(b));
        Some(Range { start: a.start.min(b.start), end: a.end.max(b.end), block: false })
    }

    fn clamped(&self, at: At) -> At {
        At { col: at.col.min(self.size.cols - 1), ..at }
    }

    pub fn end_selecting(&mut self) {
        if let Some(selecting) = &mut self.selecting {
            selecting.link = false;
        }
        self.vt.mark(Mark::From, None);
        self.vt.mark(Mark::To, None);
        if self.vt.selection().is_none() {
            self.selecting = None;
            self.vt.mark(Mark::Anchor, None);
        }
    }

    pub fn deselect(&mut self) {
        self.vt.select(None);
        self.end_selecting();
        self.stale.set(true);
    }

    pub fn has_selection(&self) -> bool {
        self.vt.selection().is_some()
    }

    pub(super) fn selected_range(&self) -> Option<Range> {
        self.vt.selection()
    }

    pub fn selected_text(&self) -> Option<String> {
        self.vt.text(self.vt.selection()?, true).filter(|t| !t.is_empty())
    }

    // The columns the selection covers in each row of the view: the row, the first column and the last.
    pub(super) fn selection_rows(&self) -> Vec<(usize, usize, usize)> {
        let Some(range) = self.vt.selection() else { return Vec::new() };
        let last = self.size.cols - 1;
        (range.start.row..=range.end.row)
            .filter_map(|row| {
                let shown = self.shown_row(row)?;
                let (from, to) = if range.block {
                    (range.start.col, range.end.col)
                } else {
                    (if row == range.start.row { range.start.col } else { 0 }, if row == range.end.row { range.end.col } else { last })
                };
                Some((shown, from.min(last), to.min(last)))
            })
            .collect()
    }
}

// The cells from one side of a cell to a side of another: a cell is in once the pointer passes its middle.
fn cells(a: (At, bool), b: (At, bool), cols: usize) -> Option<Range> {
    let ((start, start_right), (end, end_right)) = if (b.0, b.1) < (a.0, a.1) { (b, a) } else { (a, b) };
    if start == end && start_right == end_right {
        return None;
    }
    let start = match start_right {
        true if start.col + 1 >= cols => At { row: start.row + 1, col: 0 },
        true => At { col: start.col + 1, ..start },
        false => start,
    };
    let end = match end_right {
        false if end.col == 0 => At { row: end.row.checked_sub(1)?, col: cols - 1 },
        false => At { col: end.col - 1, ..end },
        true => end,
    };
    (start <= end).then_some(Range { start, end, block: false })
}

fn block(a: (At, bool), b: (At, bool)) -> Option<Range> {
    let (left, right) = if a.0.col <= b.0.col { (a, b) } else { (b, a) };
    let from = if left.1 { left.0.col + 1 } else { left.0.col };
    let to = if right.1 { right.0.col } else { right.0.col.checked_sub(1)? };
    (from <= to).then_some(Range { start: At { row: a.0.row.min(b.0.row), col: from }, end: At { row: a.0.row.max(b.0.row), col: to }, block: true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::Size;

    #[test]
    fn a_drag_selects_text_and_a_double_click_a_word() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.feed(b"one two\r\nthree four");
        let at = |col, row| Spot { col, row, right: false };
        screen.select_from(at(4, 0), 1, None);
        screen.select_to(at(5, 1));
        assert_eq!(screen.selected_text().as_deref(), Some("two\nthree"));
        assert_eq!(screen.shown().selection, [(0, 4, 19), (1, 0, 4)]);
        screen.select_from(at(7, 1), 2, None);
        assert_eq!(screen.selected_text().as_deref(), Some("four"));
    }

    #[test]
    fn a_click_without_a_drag_leaves_no_selection() {
        let mut screen = Screen::new(Size { cols: 10, rows: 2 });
        screen.feed(b"hello");
        screen.select_from(Spot { col: 2, row: 0, right: false }, 1, None);
        screen.end_selecting();
        assert_eq!(screen.selected_text(), None);
        assert!(screen.shown().selection.is_empty());
    }

    #[test]
    fn all_the_text_is_selected_with_the_history_and_without_the_blank_lines_below() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(b"one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n\x1b[A\x1b[K");
        screen.select_all();
        assert_eq!(screen.selected_text().as_deref(), Some("one\ntwo\nthree\nfour"));
        screen.feed(b"\x1bc");
        screen.select_all();
        assert_eq!(screen.selected_text(), None);
    }

    fn at(col: usize, row: usize) -> Spot {
        Spot { col, row, right: false }
    }

    #[test]
    fn shift_and_a_click_move_the_end_of_a_found_or_whole_selection() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(b"one two\r\nred tan");
        screen.find("two");
        screen.find_next(false, true);
        screen.select_to(Spot { right: true, ..at(2, 1) });
        assert_eq!(screen.selected_text().as_deref(), Some("two\nred"));
        screen.select_all();
        screen.select_to(Spot { right: true, ..at(2, 0) });
        assert_eq!(screen.selected_text().as_deref(), Some("one"));
    }

    #[test]
    fn a_double_click_takes_a_whole_address_or_path_and_a_drag_goes_on_from_it() {
        let mut screen = Screen::new(Size { cols: 40, rows: 3 });
        screen.feed(b"see https://a.b/c?d=1 and src/a.rs:12:5: no");
        screen.select_from(at(9, 0), 2, None);
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1"));
        screen.select_to(at(6, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1"), "a drag in it");
        screen.select_to(at(25, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1 and"));
        screen.select_to(at(1, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("ee https://a.b/c?d=1"));
        screen.end_selecting();
        screen.select_from(at(30, 0), 2, None);
        assert_eq!(screen.selected_text().as_deref(), Some("src/a.rs:12:5"));
        screen.select_from(at(1, 0), 2, None);
        assert_eq!(screen.selected_text().as_deref(), Some("see"));
    }

    #[test]
    fn a_selection_stays_on_its_text_as_output_arrives_and_the_height_changes() {
        let mut screen = Screen::new(Size { cols: 20, rows: 4 });
        screen.feed(b"one\r\ntwo\r\nthree");
        screen.select_from(at(0, 1), 3, None);
        let two = screen.selected_text();
        screen.feed(b"\r\nfour\r\nfive\r\nsix");
        assert_eq!(screen.selected_text(), two);
        for rows in [2, 6] {
            screen.resize(Size { cols: 20, rows });
            assert_eq!(screen.selected_text(), two, "{rows} rows");
        }
    }

    #[test]
    fn a_block_takes_the_same_columns_of_each_row() {
        let mut screen = Screen::new(Size { cols: 20, rows: 4 });
        screen.feed(b"abcd\r\nefgh");
        screen.select_block_from(at(1, 0));
        screen.select_to(at(3, 1));
        assert_eq!(screen.selected_text().as_deref(), Some("bc\nfg"));
    }
}
