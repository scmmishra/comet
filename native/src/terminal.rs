mod colors;
mod find;
mod ghostty;
mod keys;
mod links;
mod mouse;
mod paste;
mod rows;
mod selection;
mod vt;

use crate::theme::TerminalColors;
use std::cell::{Cell, Ref, RefCell};
use std::time::Duration;
use vt::Vt;

pub use colors::{Paint, Rgb};
pub use find::Found;
pub use links::{Cells, Link, Target};
pub use mouse::{Button, Mouse, mouse_bytes};
pub use paste::{Paste, paste, paste_bytes, path_words, shown_lines};
pub use rows::{Pin, Row, RowCell, Run, Style, Underline};
pub use vt::snapshot_format;

const TITLE_LENGTH: usize = 40;
// How long a program may hold its output back for one frame, with synchronized output, before Comet draws anyway.
const HOLD: Duration = Duration::from_millis(150);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    pub cols: usize,
    pub rows: usize,
}

#[derive(Clone, Copy, PartialEq)]
pub struct Host {
    pub colors: TerminalColors,
    pub cell: (u16, u16),
    pub dark: bool,
}

impl Host {
    // The foreground, the background and the 16 named colours, as a program that asks hears them.
    pub fn rgb(&self) -> [u8; 54] {
        colors::host_rgb(&self.colors)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Mode {
    pub app_cursor: bool,
    pub focus: bool,
    pub mouse: bool,
    pub mouse_drag: bool,
    pub mouse_motion: bool,
    pub sgr_mouse: bool,
    pub utf8_mouse: bool,
    pub alt_screen: bool,
    pub alt_scroll: bool,
    pub bracketed_paste: bool,
    pub kitty: u8,
}

pub struct Screen {
    vt: Vt,
    host: Option<Host>,
    shown: RefCell<Shown>,
    stale: Cell<bool>,
    find: Option<find::Find>,
    selecting: Option<selection::Selecting>,
    pub changes: u64,
    pub title: Option<String>,
    pub size: Size,
}

#[derive(Default)]
pub struct Shown {
    pub rows: Vec<Row>,
    pub versions: Vec<u64>,
    pub cursor: Option<Cursor>,
    pub caret: (usize, usize),
    pub selection: Vec<(usize, usize, usize)>,
    pub matches: Vec<Cells>,
    pub background: Option<Rgb>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CursorShape {
    Bar,
    Block,
    Underline,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cursor {
    pub col: usize,
    pub row: usize,
    pub cols: usize,
    pub shape: CursorShape,
    pub blinks: bool,
    pub color: Option<Rgb>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct History {
    pub lines: usize,
    pub offset: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spot {
    pub col: usize,
    pub row: usize,
    pub right: bool,
}

impl Screen {
    pub fn new(size: Size) -> Screen {
        Screen { vt: Vt::new(size.cols as u16, size.rows as u16), host: None, shown: RefCell::default(), stale: Cell::new(true), find: None, selecting: None, changes: 0, title: None, size }
    }

    pub fn shown(&self) -> Ref<'_, Shown> {
        if self.stale.replace(false) {
            self.vt.update();
            let mut shown = self.shown.borrow_mut();
            shown.read(&self.vt, self.size);
            shown.matches = self.find.as_ref().map(|find| find.on_screen(&self.vt, self.size)).unwrap_or_default();
            shown.selection = self.selection_rows();
        }
        self.shown.borrow()
    }

    /// The cursor alone. The blink asks for it between frames, which must not read the rows.
    pub fn cursor(&self) -> Option<Cursor> {
        if self.stale.get() {
            self.vt.update();
        }
        cursor(&self.vt, &self.vt.colors(), self.size).0
    }

    pub fn set_host(&mut self, host: Host) {
        if self.host == Some(host) {
            return;
        }
        self.host = Some(host);
        self.vt.set_host(&host.rgb(), (host.cell.0.into(), host.cell.1.into()), host.dark);
        self.stale.set(true);
    }

    pub fn feed(&mut self, bytes: &[u8]) -> String {
        self.changes += 1;
        let answers = self.vt.write(bytes);
        if self.vt.retitled() {
            self.title = one_line(&self.vt.title());
        }
        self.stale.set(true);
        String::from_utf8_lossy(&answers).into_owned()
    }

    // Takes the core's snapshot of the terminal in place of what this screen shows, and says whether it decoded.
    pub fn restore(&mut self, snapshot: &[u8]) -> bool {
        self.changes += 1;
        self.selecting = None;
        let restored = self.vt.restore(snapshot);
        if restored && self.vt.retitled() {
            self.title = one_line(&self.vt.title());
        }
        if restored {
            // The snapshot has the colours the core had, and the screen draws with its own.
            if let Some(host) = self.host.take() {
                self.set_host(host);
            }
        }
        self.find_anew();
        self.stale.set(true);
        restored
    }

    #[cfg(test)]
    pub fn snapshot(&mut self) -> Vec<u8> {
        self.vt.snapshot()
    }

    // While the program holds its output back, which hold it is and how long it may last.
    pub fn open_update(&self) -> Option<(u64, Duration)> {
        Some(self.vt.hold()).filter(|&hold| hold > 0).map(|hold| (hold, HOLD))
    }

    pub fn end_update(&mut self) {
        self.changes += 1;
        self.vt.release();
        self.stale.set(true);
    }

    pub fn resize(&mut self, size: Size) {
        if size != self.size {
            self.size = size;
            self.changes += 1;
            self.vt.resize(size.cols as u16, size.rows as u16);
            self.stale.set(true);
        }
    }

    pub fn scroll(&mut self, lines: i32) {
        self.vt.scroll(-lines as isize);
        self.stale.set(true);
    }

    pub fn history(&self) -> History {
        let bar = self.vt.scrollbar();
        let lines = bar.total.saturating_sub(bar.len) as usize;
        History { lines, offset: lines.saturating_sub(bar.offset as usize) }
    }

    pub fn clear(&mut self) {
        self.changes += 1;
        self.vt.clear();
        self.end_selecting();
        self.stale.set(true);
    }

    pub fn mode(&self) -> Mode {
        use ghostty::*;
        let on = |mode| self.vt.mode(mode);
        Mode {
            app_cursor: on(GHOSTTY_MODE_DECCKM),
            focus: on(GHOSTTY_MODE_FOCUS_EVENT),
            mouse: on(GHOSTTY_MODE_NORMAL_MOUSE) || on(GHOSTTY_MODE_BUTTON_MOUSE) || on(GHOSTTY_MODE_ANY_MOUSE),
            mouse_drag: on(GHOSTTY_MODE_BUTTON_MOUSE),
            mouse_motion: on(GHOSTTY_MODE_ANY_MOUSE),
            sgr_mouse: on(GHOSTTY_MODE_SGR_MOUSE),
            utf8_mouse: on(GHOSTTY_MODE_UTF8_MOUSE),
            alt_screen: self.vt.alt_screen(),
            alt_scroll: on(GHOSTTY_MODE_ALT_SCROLL),
            bracketed_paste: on(GHOSTTY_MODE_BRACKETED_PASTE),
            kitty: self.vt.kitty_flags(),
        }
    }

    // The cell of the whole screen at a spot of the view.
    fn at(&self, spot: Spot) -> vt::At {
        let (row, col) = (spot.row.min(self.size.rows - 1), spot.col.min(self.size.cols - 1));
        self.vt.screen_at(row, col).unwrap_or_default()
    }

    // The row of the view a row of the whole screen shows on, if it shows.
    fn shown_row(&self, row: usize) -> Option<usize> {
        let top = self.vt.scrollbar().offset as usize;
        row.checked_sub(top).filter(|&row| row < self.size.rows)
    }
}

fn cursor(vt: &Vt, colors: &vt::Colors, size: Size) -> (Option<Cursor>, (usize, usize)) {
    use ghostty::*;
    let at = vt.cursor();
    let (col, row) = (at.viewport_x as usize, (at.viewport_y as usize).min(size.rows.saturating_sub(1)));
    let col = if at.wide_tail { col.saturating_sub(1) } else { col };
    let cols = vt.screen_at(row, col).map_or(1, |cell| if vt.wide(cell) == GHOSTTY_CELL_WIDE_WIDE { 2 } else { 1 });
    let shape = match at.visual_style {
        GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BAR => CursorShape::Bar,
        GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_UNDERLINE => CursorShape::Underline,
        _ => CursorShape::Block,
    };
    let color = colors.cursor.0.filter(|&set| Some(set) != colors.cursor.1).map(Rgb::from);
    let cursor = (at.visible && at.viewport_has_value).then_some(Cursor { col, row, cols, shape, blinks: at.blinking, color });
    (cursor, (col, row))
}

impl Shown {
    fn read(&mut self, vt: &Vt, size: Size) {
        let colors = vt.colors();
        let rows = rows::read(vt, &colors, size);
        self.background = (colors.bg.0 != colors.bg.1).then(|| colors.bg.0.into());
        (self.cursor, self.caret) = cursor(vt, &colors, size);
        self.versions.resize(rows.len(), 0);
        for (y, row) in rows.iter().enumerate() {
            if self.rows.get(y) != Some(row) {
                self.versions[y] += 1;
            }
        }
        self.rows = rows;
    }
}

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
        Host { colors: crate::theme::terminal_colors(dark), cell: (14, 30), dark }
    }

    fn snapshot_of(size: Size, host: Host, output: &[u8]) -> Vec<u8> {
        let mut core = Screen::new(size);
        core.set_host(host);
        core.feed(output);
        core.snapshot()
    }

    #[test]
    fn a_restored_screen_answers_the_program_with_its_own_cursor_colours_and_theme() {
        let snapshot = snapshot_of(Size { cols: 30, rows: 4 }, host(true), b"a\r\nbc");
        let mut screen = Screen::new(Size { cols: 30, rows: 4 });
        screen.set_host(Host { cell: (8, 16), ..host(false) });
        assert!(screen.restore(&snapshot));
        assert_eq!(screen.feed(b"\x1b[6n"), "\x1b[2;3R");
        assert_eq!(screen.feed(b"\x1b]11;?\x07"), "\x1b]11;rgb:ffff/ffff/ffff\x07", "the screen's light ground, not the core's dark one");
        assert_eq!(screen.feed(b"\x1b[?996n"), "\x1b[?997;2n");
        assert_eq!(screen.feed(b"\x1b[16t\x1b[18t"), "\x1b[6;16;8t\x1b[8;4;30t");
        assert!(!screen.restore(b"not a snapshot"));
        assert_eq!(screen.feed(b"\x1b[6n"), "\x1b[2;3R", "a snapshot that does not decode leaves the screen as it was");
    }

    #[test]
    fn a_hold_survives_a_restore_at_the_screen_s_own_size_and_cell_and_ends_at_another() {
        let snapshot = snapshot_of(Size { cols: 30, rows: 4 }, host(true), b"\x1b[?2026hpart");
        let mut same = Screen::new(Size { cols: 30, rows: 4 });
        same.set_host(host(true));
        assert!(same.restore(&snapshot));
        assert!(same.open_update().is_some());
        let mut taller = Screen::new(Size { cols: 30, rows: 5 });
        taller.set_host(host(true));
        assert!(taller.restore(&snapshot));
        assert!(taller.open_update().is_none(), "a resize ends a hold");
        assert_eq!(taller.feed(b"\x1b[18t"), "\x1b[8;5;30t", "the screen keeps its own size");
    }

    #[test]
    fn a_restore_drops_the_selection_and_starts_a_find_again_over_what_it_brings() {
        let snapshot = snapshot_of(Size { cols: 30, rows: 4 }, host(true), b"needle one\r\nneedle two\r\nhay");
        let mut screen = Screen::new(Size { cols: 30, rows: 4 });
        screen.feed(b"no match here");
        screen.select_all();
        screen.find("needle");
        while !screen.find_is_done() {
            screen.find_more();
        }
        assert_eq!(screen.found().map(|found| found.total), Some(0));
        assert!(screen.restore(&snapshot));
        assert!(!screen.has_selection());
        while !screen.find_is_done() {
            screen.find_more();
        }
        assert_eq!(screen.found().map(|found| found.total), Some(2));
    }

    #[test]
    fn new_colours_keep_a_program_s_hold_and_a_new_cell_size_ends_it() {
        let mut screen = Screen::new(Size { cols: 20, rows: 3 });
        screen.set_host(host(false));
        screen.feed(b"\x1b[?2026hheld");
        screen.set_host(host(true));
        assert!(screen.open_update().is_some());
        screen.set_host(Host { cell: (9, 18), ..host(true) });
        assert!(screen.open_update().is_none());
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
        assert_eq!(after("x"), Some((CursorShape::Bar, false)));
        assert_eq!(after("\x1b[1 q"), Some((CursorShape::Block, true)));
        assert_eq!(after("\x1b[4 q"), Some((CursorShape::Underline, false)));
        assert_eq!(after("\x1b[?12h"), Some((CursorShape::Underline, true)));
        assert_eq!(after("\x1b[?25l"), None);
        assert_eq!(after("\x1b[?25h\x1b[0 q"), Some((CursorShape::Bar, false)));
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

    #[test]
    fn a_program_that_asks_for_many_keyboard_modes_goes_on_working() {
        let mut screen = Screen::new(Size { cols: 10, rows: 3 });
        screen.feed(&b"\x1b[>1u".repeat(5000));
        screen.feed(&b"\x1b[<1u".repeat(5000));
        screen.feed(b"still here");
        assert_eq!(screen.shown().rows[0].text.trim_end(), "still here");
    }
}
