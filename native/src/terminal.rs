//! A terminal's screen, kept by `alacritty_terminal` until Rune has a terminal of its own. The shell runs
//! in the core: output and keystrokes travel over binary PTY frames (`core/pty_frame.rs`).

mod colors;
mod find;
mod keys;
mod links;
mod mouse;
mod paste;
mod rows;
mod selection;
mod sync;

use alacritty_terminal::event::{Event as TermEvent, EventListener, WindowSize};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Point, Side};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config, Term, TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::{ClearMode, CursorShape, CursorStyle, Handler, NamedColor, Processor, Rgb};
use crate::theme::TerminalColors;
use std::cell::{Cell, Ref, RefCell};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use colors::Paint;
pub use find::Found;
pub use keys::key_bytes;
pub use links::{Cells, Link, Target};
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
struct Asked {
    has_events: Arc<AtomicBool>,
    events: Arc<Mutex<Vec<TermEvent>>>,
}

impl Asked {
    fn has_any(&self) -> bool {
        self.has_events.load(Ordering::Acquire)
    }

    fn drain(&self) -> Vec<TermEvent> {
        if !self.has_any() {
            return Vec::new();
        }
        let mut guard = self.events.lock().unwrap();
        self.has_events.store(false, Ordering::Release);
        std::mem::take(&mut *guard)
    }
}

impl EventListener for Asked {
    fn send_event(&self, event: TermEvent) {
        if let TermEvent::PtyWrite(_) | TermEvent::ColorRequest(..) | TermEvent::TextAreaSizeRequest(_) | TermEvent::Title(_) | TermEvent::ResetTitle = event {
            self.events.lock().unwrap().push(event);
            self.has_events.store(true, Ordering::Release);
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
    /// What is searched for, while the user finds something.
    find: RefCell<Option<find::Find>>,
    /// Goes up as what a search read changes.
    pub changes: u64,
    /// The link a double click selected, while its button is down.
    clicked: Option<selection::Clicked>,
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
    /// The cells of the matches on screen, while the user finds something.
    pub matches: Vec<Cells>,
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

/// The lines above the screen, and how many of them the view is scrolled back by.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct History {
    pub lines: usize,
    pub offset: usize,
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
        Screen { term: Term::new(config, &size, asked.clone()), parser: Processor::new(), asked, host: Host { colors: crate::theme::terminal_colors(true), cell: (0, 0) }, shown: RefCell::default(), stale: Cell::new(true), find: RefCell::default(), changes: 0, clicked: None, title: None, size }
    }

    /// What to draw. It is read from the terminal here, once however much came since the last time, so output costs
    /// no more than its parse until a frame draws it.
    pub fn shown(&self) -> Ref<'_, Shown> {
        if self.stale.replace(false) {
            let mut shown = self.shown.borrow_mut();
            shown.read(&self.term, self.size);
            shown.matches = self.find.borrow_mut().as_mut().map(|find| find.on_screen(&self.term, self.size)).unwrap_or_default();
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
        self.changes += 1;
        // Output may move the link's cells.
        self.clicked = None;
        // A program may ask for a colour and then set it at once. Each OSC/DCS query ends in BEL (\x07)
        // or ST (\x1b\\), so split only on BEL or ST (never on plain backslashes in JSON/paths/logs).
        let mut start = 0;
        for (i, &byte) in bytes.iter().enumerate() {
            let is_st = byte == b'\\' && (i == 0 || bytes[i - 1] == b'\x1b');
            if byte == b'\x07' || is_st {
                self.parser.advance(&mut self.term, &bytes[start..=i]);
                if self.asked.has_any() {
                    replies += &self.replies();
                }
                start = i + 1;
            }
        }
        if start < bytes.len() {
            self.parser.advance(&mut self.term, &bytes[start..]);
            if self.asked.has_any() {
                replies += &self.replies();
            }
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
        self.changes += 1;
        self.parser.stop_sync(&mut self.term);
        self.stale.set(true);
        self.replies()
    }

    fn replies(&mut self) -> String {
        let asked = self.asked.drain();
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
            self.changes += 1;
            self.term.resize(size);
            self.stale.set(true);
        }
    }

    /// Scrolls the view by `lines`, up when positive.
    pub fn scroll(&mut self, lines: i32) {
        self.term.scroll_display(Scroll::Delta(lines));
        self.stale.set(true);
    }

    /// How much there is above the screen, and how far back the view is.
    pub fn history(&self) -> History {
        let grid = self.term.grid();
        History { lines: grid.history_size(), offset: grid.display_offset() }
    }

    /// Drops the history and the screen above the line being typed, which moves to the top. The engine does it, not its
    /// parser, which may be in the middle of a sequence.
    pub fn clear(&mut self) {
        self.changes += 1;
        let cursor = self.term.grid().cursor.point;
        let above = self.term.line_search_left(cursor).line.0.max(0) as usize;
        if above > 0 {
            self.term.scroll_up(above);
            self.term.move_up(above);
        }
        self.term.clear_screen(ClearMode::Saved);
        self.term.selection = None;
        self.clicked = None;
        self.stale.set(true);
    }

    pub fn mode(&self) -> TermMode {
        *self.term.mode()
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
    fn clearing_keeps_the_line_being_typed_at_the_top() {
        let mut screen = Screen::new(Size { cols: 10, rows: 4 });
        screen.feed(b"one\r\ntwo\r\nthree\r\nfour\r\n$ a long line\x1b[D");
        screen.scroll(1);
        screen.clear();
        let rows = |screen: &Screen| screen.shown().rows.iter().map(|row| row.text.trim_end().to_owned()).collect::<Vec<_>>();
        assert_eq!(rows(&screen), ["$ a long l", "ine", "", ""]);
        assert_eq!((screen.history(), screen.shown().cursor.map(|c| (c.col, c.row))), (History { lines: 0, offset: 0 }, Some((2, 1))));
        screen.feed(b"E\r\nnext");
        assert_eq!(rows(&screen), ["$ a long l", "inE", "next", ""]);
        screen.feed(b"\x1b[31");
        screen.clear();
        screen.feed(b"mred");
        assert_eq!(rows(&screen), ["nextred", "", "", ""], "in the middle of a sequence too");
    }

    /// alacritty_terminal panics at its limit of keyboard modes when the Kitty keyboard protocol is on, so it stays off.
    #[test]
    fn a_program_that_asks_for_many_keyboard_modes_goes_on_working() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(&b"\x1b[>1u".repeat(5000));
        screen.feed(&b"\x1b[<1u".repeat(5000));
        screen.feed(b"still here");
        assert_eq!(screen.shown().rows[0].text.trim_end(), "still here");
    }
}
