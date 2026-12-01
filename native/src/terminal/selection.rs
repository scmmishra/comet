//! What is selected in a terminal.

use super::{Asked, Screen, Shown, Size, Spot};
use alacritty_terminal::Term;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::LineLength;

/// The first and the last cell of a link that a double click selected.
pub type Clicked = (Point, Point);

impl Screen {
    /// Starts a selection at `spot`: by characters, or by words on a double click and lines on a triple. A double
    /// click on an address or a path takes all of it.
    pub fn select_from(&mut self, spot: Spot, clicks: u32) {
        let kind = match clicks {
            2 => SelectionType::Semantic,
            3.. => SelectionType::Lines,
            _ => SelectionType::Simple,
        };
        self.start(spot, kind);
        if clicks == 2 && let Some((start, end)) = self.written_link(spot).and_then(|link| Some((*link.cells.first()?, *link.cells.last()?))) {
            let at = |row, col| self.point(Spot { col, row, right: false }).0;
            let link = (at(start.row, start.from), at(end.row, end.to));
            self.select_between((link.0, Side::Left), (link.1, Side::Right));
            self.clicked = Some(link);
        }
    }

    /// Starts a selection of a block of cells at `spot`.
    pub fn select_block_from(&mut self, spot: Spot) {
        self.start(spot, SelectionType::Block);
    }

    fn start(&mut self, spot: Spot, kind: SelectionType) {
        let (point, side) = self.point(spot);
        self.term.selection = Some(Selection::new(kind, point, side));
        self.clicked = None;
        self.stale.set(true);
    }

    pub(super) fn select_between(&mut self, from: (Point, Side), to: (Point, Side)) {
        let mut selection = Selection::new(SelectionType::Simple, from.0, from.1);
        selection.update(to.0, to.1);
        self.term.selection = Some(selection);
        self.stale.set(true);
    }

    /// Selects all the text: the history and the screen, down to the last line that holds any.
    pub fn select_all(&mut self) {
        let grid = self.term.grid();
        let (top, mut last) = (grid.topmost_line(), grid.bottommost_line());
        while last > top && grid[last].line_length() == 0 {
            last -= 1;
        }
        let end = Point::new(last, grid.last_column());
        self.select_between((Point::new(top, Column(0)), Side::Left), (end, Side::Right));
    }

    /// Moves the selection's end to `spot`. All of a link that a double click selected stays selected.
    pub fn select_to(&mut self, spot: Spot) {
        let (point, side) = self.point(spot);
        match self.clicked {
            Some((start, end)) if point < start => self.select_between((end, Side::Right), (point, side)),
            Some((start, end)) => self.select_between((start, Side::Left), if point <= end { (end, Side::Right) } else { (point, side) }),
            None => {
                if let Some(selection) = &mut self.term.selection {
                    selection.update(point, side);
                }
                self.stale.set(true);
            }
        }
    }

    /// Ends a drag. A selection that holds no text goes, as a click without a drag leaves.
    pub fn end_selecting(&mut self) {
        self.clicked = None;
        if self.term.selection.as_ref().is_some_and(Selection::is_empty) {
            self.term.selection = None;
            self.stale.set(true);
        }
    }

    pub fn has_selection(&self) -> bool {
        self.term.selection.is_some()
    }

    /// The first and the last selected cell.
    pub(super) fn selected_range(&self) -> Option<(Point, Point)> {
        self.term.selection.as_ref()?.to_range(&self.term).map(|range| (range.start, range.end))
    }

    pub fn selected_text(&self) -> Option<String> {
        self.term.selection_to_string().filter(|t| !t.is_empty())
    }
}

impl Shown {
    /// Reads which cells on screen are selected. Output and resizes move or drop the selection in the terminal.
    pub(super) fn read_selection(&mut self, term: &Term<Asked>, size: Size) {
        self.selection.clear();
        let Some(range) = term.selection.as_ref().and_then(|s| s.to_range(term)) else { return };
        let offset = term.grid().display_offset() as i32;
        let last = size.cols - 1;
        for row in 0..size.rows {
            let line = row as i32 - offset;
            if line < range.start.line.0 || line > range.end.line.0 {
                continue;
            }
            let (from, to) = if range.is_block {
                (range.start.column.0, range.end.column.0)
            } else {
                (if line == range.start.line.0 { range.start.column.0 } else { 0 }, if line == range.end.line.0 { range.end.column.0 } else { last })
            };
            self.selection.push((row, from.min(last), to.min(last)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drag_selects_text_and_a_double_click_a_word() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.feed(b"one two\r\nthree four");
        let at = |col, row| Spot { col, row, right: false };
        screen.select_from(at(4, 0), 1);
        screen.select_to(at(5, 1));
        assert_eq!(screen.selected_text().as_deref(), Some("two\nthree"));
        assert_eq!(screen.shown().selection, [(0, 4, 19), (1, 0, 4)]);
        screen.select_from(at(7, 1), 2);
        assert_eq!(screen.selected_text().as_deref(), Some("four"));
    }

    #[test]
    fn a_click_without_a_drag_leaves_no_selection() {
        let mut screen = Screen::new(Size { cols: 10, rows: 2 });
        screen.feed(b"hello");
        screen.select_from(Spot { col: 2, row: 0, right: false }, 1);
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
    fn a_double_click_takes_a_whole_address_or_path_and_a_drag_goes_on_from_it() {
        let mut screen = Screen::new(Size { cols: 40, rows: 3 });
        screen.feed(b"see https://a.b/c?d=1 and src/a.rs:12:5: no");
        screen.select_from(at(9, 0), 2);
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1"));
        screen.select_to(at(6, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1"), "a drag in it");
        screen.select_to(at(25, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("https://a.b/c?d=1 and"));
        screen.select_to(at(1, 0));
        assert_eq!(screen.selected_text().as_deref(), Some("ee https://a.b/c?d=1"));
        screen.end_selecting();
        screen.select_from(at(30, 0), 2);
        assert_eq!(screen.selected_text().as_deref(), Some("src/a.rs:12:5"));
        screen.select_from(at(1, 0), 2);
        assert_eq!(screen.selected_text().as_deref(), Some("see"));
    }

    #[test]
    fn a_selection_stays_on_its_text_as_output_arrives_and_the_height_changes() {
        let mut screen = Screen::new(Size { cols: 20, rows: 4 });
        screen.feed(b"one\r\ntwo\r\nthree");
        screen.select_from(at(0, 1), 3);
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
