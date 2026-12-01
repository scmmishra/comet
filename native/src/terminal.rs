//! A terminal's screen, kept by `alacritty_terminal` until Rune has a terminal of its own. The shell runs
//! in the core: its output arrives here, and keys go back as `terminal.input`.

mod colors;
mod keys;
mod mouse;
mod paste;
mod rows;
mod sync;

use alacritty_terminal::event::{Event as TermEvent, EventListener, WindowSize};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Flags, LineLength};
use alacritty_terminal::term::{Config, Term, TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::{CursorShape, CursorStyle, NamedColor, Processor, Rgb};
use crate::theme::TerminalColors;
use std::cell::{Cell, Ref, RefCell};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use colors::Paint;
pub use keys::key_bytes;
pub use mouse::{Button, Mouse, mouse_bytes};
pub use paste::{Paste, paste, paste_bytes, path_words, shown_lines};
pub use rows::{Pin, Row, RowCell, Run, Style, Underline};

/// A title keeps this many characters.
const TITLE_LENGTH: usize = 40;

/// Lines kept above the screen.
const SCROLLBACK: usize = 10_000;

/// The cursor until a program asks for another.
const CURSOR: CursorStyle = CursorStyle { shape: CursorShape::Beam, blinking: false };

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

/// What a program can ask of the terminal that the engine does not know: the theme's colours, and a cell's size
/// in device pixels.
#[derive(Clone, Copy)]
pub struct Host {
    pub colors: TerminalColors,
    pub cell: (u16, u16),
}

/// What the program asked of the terminal, in order.
#[derive(Clone, Default)]
struct Asked(Arc<Mutex<Vec<TermEvent>>>);

impl EventListener for Asked {
    fn send_event(&self, event: TermEvent) {
        if let TermEvent::PtyWrite(_) | TermEvent::ColorRequest(..) | TermEvent::TextAreaSizeRequest(_) | TermEvent::Title(_) | TermEvent::ResetTitle = event {
            self.0.lock().unwrap().push(event);
        }
    }
}

pub struct Screen {
    term: Term<Asked>,
    parser: Processor<sync::Sync>,
    asked: Asked,
    host: Host,
    /// What was last read of the terminal, which is out of date while `stale`.
    shown: RefCell<Shown>,
    stale: Cell<bool>,
    /// The title the program gave its terminal, while it has one.
    pub title: Option<String>,
    pub size: Size,
}

/// What the view draws of a terminal.
#[derive(Default)]
pub struct Shown {
    pub rows: Vec<Row>,
    /// Bumps when a row changes, by row, so the view redraws only those.
    pub versions: Vec<u64>,
    /// The cursor, when it shows on screen.
    pub cursor: Option<Cursor>,
    /// Where typed text goes, on screen, even while the program hides the cursor: the input method's
    /// candidate window and the text it composes sit there.
    pub caret: (usize, usize),
    /// The selected cells on screen, by row: the row, then its first and last selected column.
    pub selection: Vec<(usize, usize, usize)>,
    /// The ground, when the program set one of its own.
    pub background: Option<Rgb>,
}

/// The cursor as the program asks for it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cursor {
    pub col: usize,
    pub row: usize,
    /// How many columns it covers: two on a wide character.
    pub cols: usize,
    pub shape: CursorShape,
    pub blinks: bool,
    /// Its colour, when the program set one. Else it draws in the text's.
    pub color: Option<Rgb>,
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
        let asked = Asked::default();
        let config = Config { scrolling_history: SCROLLBACK, default_cursor_style: CURSOR, ..Config::default() };
        Screen { term: Term::new(config, &size, asked.clone()), parser: Processor::new(), asked, host: Host { colors: crate::theme::terminal_colors(true), cell: (0, 0) }, shown: RefCell::default(), stale: Cell::new(true), title: None, size }
    }

    /// What to draw. It is read from the terminal here, once however much came since the last time, so output costs
    /// no more than its parse until a frame draws it.
    pub fn shown(&self) -> Ref<'_, Shown> {
        if self.stale.replace(false) {
            self.shown.borrow_mut().read(&self.term, self.size);
        }
        self.shown.borrow()
    }

    /// The cursor alone. The blink asks for it between frames, which must not read the rows.
    pub fn cursor(&self) -> Option<Cursor> {
        cursor(&self.term, self.size).0
    }

    pub fn set_host(&mut self, host: Host) {
        self.host = host;
    }

    /// Takes output from the shell. Returns the replies the program asked for, to send back as input.
    pub fn feed(&mut self, bytes: &[u8]) -> String {
        let mut replies = String::new();
        // A program may ask for a colour and then set it at once. Each request ends in one of these two bytes, so
        // it is answered before what follows is read.
        for part in bytes.split_inclusive(|byte| matches!(byte, b'\x07' | b'\\')) {
            self.parser.advance(&mut self.term, part);
            replies += &self.replies();
        }
        self.stale.set(true);
        replies
    }

    /// The synchronized update a program has open: which one it is, and how long it may stay open.
    pub fn open_update(&self) -> Option<(u64, Duration)> {
        let sync = self.parser.sync_timeout();
        sync.allowed.map(|allowed| (sync.opened, allowed))
    }

    /// Ends a synchronized update the program left open, and shows what it held back. Returns the replies, as `feed`
    /// does.
    pub fn end_update(&mut self) -> String {
        self.parser.stop_sync(&mut self.term);
        self.stale.set(true);
        self.replies()
    }

    fn replies(&mut self) -> String {
        let asked = std::mem::take(&mut *self.asked.0.lock().unwrap());
        asked.into_iter().filter_map(|event| self.reply(event)).collect()
    }

    fn reply(&mut self, event: TermEvent) -> Option<String> {
        match event {
            TermEvent::PtyWrite(text) => Some(text),
            TermEvent::ColorRequest(index, format) => Some(format(self.term.colors()[index].unwrap_or_else(|| colors::of_theme(&self.host.colors, index)))),
            TermEvent::TextAreaSizeRequest(format) => {
                let (cell_width, cell_height) = self.host.cell;
                Some(format(WindowSize { num_lines: self.size.rows as u16, num_cols: self.size.cols as u16, cell_width, cell_height }))
            }
            TermEvent::Title(title) => {
                self.title = one_line(&title);
                None
            }
            TermEvent::ResetTitle => {
                self.title = None;
                None
            }
            _ => None,
        }
    }

    pub fn resize(&mut self, size: Size) {
        if size != self.size {
            self.size = size;
            self.term.resize(size);
            self.stale.set(true);
        }
    }

    /// Scrolls the view by `lines`, up when positive.
    pub fn scroll(&mut self, lines: i32) {
        self.term.scroll_display(Scroll::Delta(lines));
        self.stale.set(true);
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
        self.stale.set(true);
    }

    /// Selects all the text: the history and the screen, down to the last line that holds any.
    pub fn select_all(&mut self) {
        let grid = self.term.grid();
        let (top, mut last) = (grid.topmost_line(), grid.bottommost_line());
        while last > top && grid[last].line_length() == 0 {
            last -= 1;
        }
        let mut selection = Selection::new(SelectionType::Simple, Point::new(top, Column(0)), Side::Left);
        selection.update(Point::new(last, grid.last_column()), Side::Right);
        self.term.selection = Some(selection);
        self.stale.set(true);
    }

    /// Moves the selection's end to `spot`.
    pub fn select_to(&mut self, spot: Spot) {
        let (point, side) = self.point(spot);
        if let Some(selection) = &mut self.term.selection {
            selection.update(point, side);
        }
        self.stale.set(true);
    }

    /// Drops a selection that holds no text, as a click without a drag leaves.
    pub fn drop_empty_selection(&mut self) {
        if self.term.selection.as_ref().is_some_and(Selection::is_empty) {
            self.term.selection = None;
            self.stale.set(true);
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
}

/// The cursor, when it shows on screen, and the cell it is nearest.
fn cursor(term: &Term<Asked>, size: Size) -> (Option<Cursor>, (usize, usize)) {
    let content = term.renderable_content();
    let (point, shape, color) = (content.cursor.point, content.cursor.shape, content.colors[NamedColor::Cursor]);
    let y = point.line.0 + content.display_offset as i32;
    let on_screen = y >= 0 && (y as usize) < size.rows;
    let (col, row) = (point.column.0, y.clamp(0, size.rows as i32 - 1) as usize);
    let cols = if term.grid()[point].flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 };
    let blinks = term.cursor_style().blinking;
    let cursor = (shape != CursorShape::Hidden && on_screen).then_some(Cursor { col, row, cols, shape, blinks, color });
    (cursor, (col, row))
}

impl Shown {
    /// Reads the screen, and bumps the version of each row that changed.
    fn read(&mut self, term: &Term<Asked>, size: Size) {
        let rows = rows::read(term, size);
        let content = term.renderable_content();
        self.background = content.colors[NamedColor::Background];
        (self.cursor, self.caret) = cursor(term, size);
        self.versions.resize(rows.len(), 0);
        for (y, row) in rows.iter().enumerate() {
            if self.rows.get(y) != Some(row) {
                self.versions[y] += 1;
            }
        }
        self.rows = rows;
        self.read_selection(term, size);
    }

    /// Reads which cells on screen are selected. Output and resizes move or drop the selection in the terminal.
    fn read_selection(&mut self, term: &Term<Asked>, size: Size) {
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

/// A title as one line of words, if it holds any.
fn one_line(title: &str) -> Option<String> {
    let words: Vec<&str> = title.split(|c: char| c.is_whitespace() || c.is_control()).filter(|word| !word.is_empty()).collect();
    let line = words.join(" ");
    match line.char_indices().nth(TITLE_LENGTH) {
        Some((end, _)) => Some(format!("{}…", &line[..end])),
        None => Some(line).filter(|line| !line.is_empty()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_text_fill_rows_and_replies_go_back() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        let reply = screen.feed(b"hi \x1b[31mred\x1b[0m\r\nnext\x1b[6n");
        assert_eq!(screen.shown().rows[0].text.trim_end(), "hi red");
        let row = screen.shown().rows[0].clone();
        let red = row.runs.iter().find(|r| &row.text[r.start..r.end] == "red").expect("a run for the red word");
        assert_eq!(red.style.fg, Paint::Named(1));
        assert_eq!(screen.shown().rows[1].text.trim_end(), "next");
        assert_eq!(reply, "\x1b[2;5R", "the cursor report answers the program");
        assert_eq!(screen.shown().cursor.map(|c| (c.col, c.row)), Some((4, 1)));
    }

    fn host(dark: bool) -> Host {
        Host { colors: crate::theme::terminal_colors(dark), cell: (14, 30) }
    }

    #[test]
    fn a_program_that_asks_for_colours_hears_the_theme_s_until_it_sets_its_own() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.set_host(host(false));
        assert_eq!(screen.feed(b"\x1b]11;?\x07"), "\x1b]11;rgb:ffff/ffff/ffff\x07", "a light ground");
        assert_eq!(screen.feed(b"\x1b]10;?\x1b\\"), "\x1b]10;rgb:1c1c/1d1d/2020\x1b\\");
        assert_eq!(screen.feed(b"\x1b]12;?\x07"), "\x1b]12;rgb:1c1c/1d1d/2020\x07");
        assert_eq!(screen.feed(b"\x1b]4;4;?;196;?\x07"), "\x1b]4;4;rgb:2b2b/6b6b/e0e0\x07\x1b]4;196;rgb:ffff/0000/0000\x07");
        screen.set_host(host(true));
        assert_eq!(screen.feed(b"\x1b]11;?\x07\x1b]11;#102030\x07"), "\x1b]11;rgb:0f0f/1010/1111\x07", "asked before it was set");
        assert_eq!(screen.shown().background, Some(Rgb { r: 0x10, g: 0x20, b: 0x30 }));
        assert_eq!(screen.feed(b"\x1b]11;?\x07"), "\x1b]11;rgb:1010/2020/3030\x07");
        screen.feed(b"\x1b]11\x07\x1b]111\x07");
        assert_eq!(screen.shown().background, None);
        screen.feed(b"\x1b]4;1;#ff0000\x07\x1b]10;#00ff00\x07\x1b[31mred\x1b[0m x");
        let fg: Vec<Paint> = screen.shown().rows[0].runs.iter().map(|r| r.style.fg).collect();
        assert_eq!(fg, [Paint::Rgb(Rgb { r: 255, g: 0, b: 0 }), Paint::Rgb(Rgb { r: 0, g: 255, b: 0 })]);
        screen.feed(b"\x1b]104\x07\x1b]110\x07");
        let fg: Vec<Paint> = screen.shown().rows[0].runs.iter().map(|r| r.style.fg).collect();
        assert_eq!(fg, [Paint::Named(1), Paint::Foreground]);
    }

    #[test]
    fn the_cursor_is_a_steady_bar_until_the_program_asks_for_another() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        let mut after = |bytes: &str| {
            screen.feed(bytes.as_bytes());
            screen.shown().cursor.map(|c| (c.shape, c.blinks))
        };
        assert_eq!(after("x"), Some((CursorShape::Beam, false)));
        assert_eq!(after("\x1b[1 q"), Some((CursorShape::Block, true)));
        assert_eq!(after("\x1b[4 q"), Some((CursorShape::Underline, false)));
        assert_eq!(after("\x1b[?12h"), Some((CursorShape::Underline, true)));
        assert_eq!(after("\x1b[?25l"), None);
        assert_eq!(after("\x1b[?25h\x1b[0 q"), Some((CursorShape::Beam, false)));
        screen.feed("\x1b]12;#ff0000\x07\r\u{65e5}\x1b[2D".as_bytes());
        let cursor = screen.shown().cursor.unwrap();
        assert_eq!((cursor.cols, cursor.color), (2, Some(Rgb { r: 255, g: 0, b: 0 })));
        screen.feed(b"\x1b]112\x07");
        assert_eq!(screen.shown().cursor.unwrap().color, None);
    }

    #[test]
    fn a_program_titles_its_terminal_until_it_clears_the_title() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        for (osc, title) in [("2;vim  notes\t.md ", Some("vim notes.md")), ("0;~/code", Some("~/code")), ("1;icon", Some("~/code")), ("2;", None), ("2;\u{85} ", None)] {
            screen.feed(format!("\x1b]{osc}\x07").as_bytes());
            assert_eq!(screen.title.as_deref(), title, "{osc:?}");
        }
        screen.feed(format!("\x1b]2;{}\x1b\\", "é".repeat(50)).as_bytes());
        assert_eq!(screen.title, Some(format!("{}…", "é".repeat(40))));
    }

    #[test]
    fn a_program_hears_the_size_of_the_text_area() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.set_host(host(true));
        assert_eq!(screen.feed(b"\x1b[14t\x1b[18t"), "\x1b[4;90;280t\x1b[8;3;20t");
    }

    #[test]
    fn only_changed_rows_move_their_version() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(b"a\r\nb");
        let before = screen.shown().versions.clone();
        screen.feed(b"c");
        assert_eq!(screen.shown().versions[0], before[0]);
        assert!(screen.shown().versions[1] > before[1]);
    }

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
        screen.drop_empty_selection();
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
}
