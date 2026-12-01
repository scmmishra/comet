//! A terminal's screen, kept by `alacritty_terminal` until Rune has a terminal of its own. The shell runs
//! in the core: its output arrives here, and keys go back as `terminal.input`.

mod colors;
mod keys;
mod mouse;
mod rows;

use alacritty_terminal::event::{Event as TermEvent, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::{Config, Term, TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::Processor;
use std::sync::{Arc, Mutex};

pub use colors::Paint;
pub use keys::{key_bytes, paste_bytes};
pub use mouse::{Mouse, mouse_bytes};
pub use rows::{Row, Style, Underline};

/// Lines kept above the screen.
const SCROLLBACK: usize = 10_000;

/// The size of the screen, in cells.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    pub cols: usize,
    pub rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

/// Replies the terminal owes the program, such as to a request for the cursor's place.
#[derive(Clone, Default)]
struct Replies(Arc<Mutex<String>>);

impl EventListener for Replies {
    fn send_event(&self, event: TermEvent) {
        if let TermEvent::PtyWrite(text) = event {
            self.0.lock().unwrap().push_str(&text);
        }
    }
}

pub struct Screen {
    term: Term<Replies>,
    parser: Processor,
    replies: Replies,
    pub rows: Vec<Row>,
    /// Bumps when a row changes, by row, so the view redraws only those.
    pub versions: Vec<u64>,
    /// The cursor's cell, when it shows on screen.
    pub cursor: Option<(usize, usize)>,
    /// Where typed text goes, on screen, even while the program hides the cursor: the input method's
    /// candidate window and the text it composes sit there.
    pub caret: (usize, usize),
    /// The selected cells on screen, by row: the row, then its first and last selected column.
    pub selection: Vec<(usize, usize, usize)>,
    pub size: Size,
}

/// A point on the screen: its cell, and which half of the cell it is in, which decides whether a
/// selection takes that cell.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spot {
    pub col: usize,
    pub row: usize,
    pub right: bool,
}

impl Screen {
    pub fn new(size: Size) -> Screen {
        let replies = Replies::default();
        let config = Config { scrolling_history: SCROLLBACK, ..Config::default() };
        let mut screen = Screen { term: Term::new(config, &size, replies.clone()), parser: Processor::new(), replies, rows: Vec::new(), versions: Vec::new(), cursor: None, caret: (0, 0), selection: Vec::new(), size };
        screen.refresh();
        screen
    }

    /// Takes output from the shell. Returns the replies the program asked for, to send back as input.
    pub fn feed(&mut self, bytes: &[u8]) -> String {
        self.parser.advance(&mut self.term, bytes);
        self.refresh();
        std::mem::take(&mut *self.replies.0.lock().unwrap())
    }

    pub fn resize(&mut self, size: Size) {
        if size != self.size {
            self.size = size;
            self.term.resize(size);
            self.refresh();
        }
    }

    /// Scrolls the view by `lines`, up when positive.
    pub fn scroll(&mut self, lines: i32) {
        self.term.scroll_display(Scroll::Delta(lines));
        self.refresh();
    }

    pub fn mode(&self) -> TermMode {
        *self.term.mode()
    }

    /// Starts a selection at `spot`: by characters, or by words on a double click and lines on a triple.
    pub fn select_from(&mut self, spot: Spot, clicks: u32) {
        let kind = match clicks {
            2 => SelectionType::Semantic,
            3.. => SelectionType::Lines,
            _ => SelectionType::Simple,
        };
        let (point, side) = self.point(spot);
        self.term.selection = Some(Selection::new(kind, point, side));
        self.read_selection();
    }

    /// Moves the selection's end to `spot`.
    pub fn select_to(&mut self, spot: Spot) {
        let (point, side) = self.point(spot);
        if let Some(selection) = &mut self.term.selection {
            selection.update(point, side);
        }
        self.read_selection();
    }

    /// Drops a selection that holds no text, as a click without a drag leaves.
    pub fn drop_empty_selection(&mut self) {
        if self.term.selection.as_ref().is_some_and(Selection::is_empty) {
            self.term.selection = None;
            self.read_selection();
        }
    }

    pub fn selected_text(&self) -> Option<String> {
        self.term.selection_to_string().filter(|t| !t.is_empty())
    }

    /// The grid point under a spot on screen, counting the lines scrolled back.
    fn point(&self, spot: Spot) -> (Point, Side) {
        let at = Point::new(spot.row.min(self.size.rows - 1), Column(spot.col.min(self.size.cols - 1)));
        (viewport_to_point(self.term.grid().display_offset(), at), if spot.right { Side::Right } else { Side::Left })
    }

    /// Reads which cells on screen are selected. Output and resizes move or drop the selection in the terminal.
    fn read_selection(&mut self) {
        self.selection.clear();
        let Some(range) = self.term.selection.as_ref().and_then(|s| s.to_range(&self.term)) else { return };
        let offset = self.term.grid().display_offset() as i32;
        let last = self.size.cols - 1;
        for row in 0..self.size.rows {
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

    /// Reads the screen into rows, and bumps the version of each row that changed.
    fn refresh(&mut self) {
        let rows = rows::read(&self.term, self.size);
        let content = self.term.renderable_content();
        let offset = content.display_offset as i32;
        let cursor = content.cursor.point;
        let y = cursor.line.0 + offset;
        let on_screen = y >= 0 && (y as usize) < self.size.rows;
        self.caret = (cursor.column.0, y.clamp(0, self.size.rows as i32 - 1) as usize);
        self.cursor = (self.term.mode().contains(TermMode::SHOW_CURSOR) && on_screen).then_some(self.caret);
        self.versions.resize(rows.len(), 0);
        for (y, row) in rows.iter().enumerate() {
            if self.rows.get(y) != Some(row) {
                self.versions[y] += 1;
            }
        }
        self.rows = rows;
        self.read_selection();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_text_fill_rows_and_replies_go_back() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        let reply = screen.feed(b"hi \x1b[31mred\x1b[0m\r\nnext\x1b[6n");
        assert_eq!(screen.rows[0].text.trim_end(), "hi red");
        let red = screen.rows[0].runs.iter().find(|r| &screen.rows[0].text[r.start..r.end] == "red").expect("a run for the red word");
        assert_eq!(red.style.fg, Paint::Named(1));
        assert_eq!(screen.rows[1].text.trim_end(), "next");
        assert_eq!(reply, "\x1b[2;5R", "the cursor report answers the program");
        assert_eq!(screen.cursor, Some((4, 1)));
    }

    #[test]
    fn only_changed_rows_move_their_version() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(b"a\r\nb");
        let before = screen.versions.clone();
        screen.feed(b"c");
        assert_eq!(screen.versions[0], before[0]);
        assert!(screen.versions[1] > before[1]);
    }

    #[test]
    fn a_drag_selects_text_and_a_double_click_a_word() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.feed(b"one two\r\nthree four");
        let at = |col, row| Spot { col, row, right: false };
        screen.select_from(at(4, 0), 1);
        screen.select_to(at(5, 1));
        assert_eq!(screen.selected_text().as_deref(), Some("two\nthree"));
        assert_eq!(screen.selection, [(0, 4, 19), (1, 0, 4)]);
        screen.select_from(at(7, 1), 2);
        assert_eq!(screen.selected_text().as_deref(), Some("four"));
    }

    #[test]
    fn a_click_without_a_drag_leaves_no_selection() {
        let mut screen = Screen::new(Size { cols: 10, rows: 2 });
        screen.feed(b"hello");
        screen.select_from(Spot { col: 2, row: 0, right: false }, 1);
        screen.drop_empty_selection();
        assert_eq!(screen.selected_text(), None);
        assert!(screen.selection.is_empty());
    }
}
