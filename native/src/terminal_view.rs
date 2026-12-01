//! A terminal in the view pane. `rows.rs` puts its screen on Rune's grid of cells, `keys.rs` sends what is
//! typed and `pointer.rs` is the mouse. The screen comes from `terminal.rs`, and the shell runs in the core.

mod keys;
mod lines;
mod pointer;
mod rows;

use crate::protocol::{ClientMessage, TabInfo, ThemeChoice};
use crate::shell::Comet;
use crate::terminal::{Host, Screen, Size, Spot};
use rows::{BuiltRow, Look};
use rune::{Drag, El, KeyEvent, Span, TextStyle, Tx, el, text};
use rune_kit::Kit;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

/// Comet's terminal font size.
const FONT_SIZE: f32 = 12.0;
/// The room around the grid, Comet's `px-3 pb-3`.
const PAD: f32 = 12.0;
/// What a shell shows when it ends.
const EXITED: &[u8] = b"\r\n\x1b[2m[Process exited]\x1b[0m\r\n";
const START: Size = Size { cols: 80, rows: 24 };
/// The prefix of a terminal's element key, which tells it apart when it has focus.
const KEY_PREFIX: &str = "terminal-";

/// Every terminal's screen, by id, and the cell size the font gives.
#[derive(Default)]
pub struct Terminals {
    screens: HashMap<String, Screen>,
    /// Terminals the core was asked to open, so each opens once.
    opened: HashSet<String>,
    /// Wheel travel not yet a whole line.
    wheel: f32,
    cell: Option<(f32, f32)>,
    /// The window's device pixels a point, as the last poll read them.
    scale: Option<f32>,
    /// The appearance the last terminal drew in. Only the view knows what Auto comes to.
    drawn_dark: Cell<Option<bool>>,
    /// The cell last reported to a program that tracks the mouse, so a move reports only a new cell.
    reported: Option<(usize, usize)>,
    /// A press went to the program rather than starting a selection.
    pressed: bool,
    /// The terminal with the keyboard, which the input method types into.
    focused: Option<String>,
    /// What the input method has composed and not yet typed, drawn at the caret.
    preedit: String,
    /// Each terminal's rows as last given to the grid, by id. The view reads `&Comet`, so it keeps them
    /// behind a `RefCell`.
    built: RefCell<HashMap<String, Vec<BuiltRow>>>,
}

/// The key of a terminal's element.
pub fn key(id: &str) -> String {
    format!("{KEY_PREFIX}{id}")
}

/// The terminal whose element has `key`, if it is one.
pub fn id(key: &str) -> Option<&str> {
    key.strip_prefix(KEY_PREFIX)
}

fn font() -> TextStyle {
    TextStyle { size: FONT_SIZE, line_height: (FONT_SIZE * 1.25).ceil(), ..crate::theme::mono(12.0) }
}

impl Terminals {
    /// One cell's width and height. A long run gives the true advance, since one glyph rounds to whole points.
    fn cell(&mut self) -> (f32, f32) {
        *self.cell.get_or_insert_with(|| {
            let f = font();
            let (w, _) = rune::text::measure(&"M".repeat(1000), &[], f, None);
            (w / 1000.0, f.line_height)
        })
    }

    /// What a program that asks is told. `dark` is for a Comet that has drawn no terminal yet.
    fn host(&mut self, dark: bool) -> Host {
        let ((width, height), dark) = (self.cell(), self.drawn_dark.get().unwrap_or(dark));
        let pixels = |points: f32| (points * self.scale()).round() as u16;
        Host { colors: crate::theme::terminal_colors(dark), cell: (pixels(width), pixels(height)) }
    }

    /// The window's device pixels a point.
    fn scale(&self) -> f32 {
        self.scale.unwrap_or(1.0)
    }

    /// How many screens, opened terminals and built grids are held.
    #[cfg(test)]
    pub fn held(&self) -> [usize; 3] {
        [self.screens.len(), self.opened.len(), self.built.borrow().len()]
    }

    /// Frees the terminals no tab lists, whose shells the core ends.
    pub fn keep(&mut self, tabs: &[TabInfo]) {
        let listed = |id: &String| tabs.iter().any(|t| t.terminals.iter().any(|x| x.id == *id));
        self.screens.retain(|id, _| listed(id));
        self.opened.retain(listed);
        self.built.get_mut().retain(|id, _| listed(id));
    }

    /// The spot on screen under a point of the terminal's own layout.
    fn spot(&mut self, x: f32, y: f32) -> Spot {
        let (cw, ch) = self.cell();
        let across = ((x - PAD) / cw).max(0.0);
        Spot { col: across as usize, row: (y / ch).max(0.0) as usize, right: across.fract() >= 0.5 }
    }
}

impl Comet {
    /// Opens the active tab's terminals in the core, once each. The core replays what a running one showed.
    pub fn open_terminals(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        for terminal in tab.terminals.clone() {
            if self.terminals.opened.insert(terminal.id.clone()) {
                self.terminals.screens.entry(terminal.id.clone()).or_insert_with(|| Screen::new(START));
                self.tell(ClientMessage::TerminalOpen { id: terminal.id.clone(), cols: START.cols, rows: START.rows });
            }
        }
    }

    pub fn terminal_output(&mut self, id: &str, data: &str) {
        let host = self.terminals.host(self.account.theme() != ThemeChoice::Light);
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        screen.set_host(host);
        let reply = screen.feed(data.as_bytes());
        if !reply.is_empty() {
            self.tell(ClientMessage::TerminalInput { id: id.to_owned(), data: reply });
        }
    }

    pub fn terminal_exit(&mut self, id: &str) {
        if let Some(screen) = self.terminals.screens.get_mut(id) {
            screen.feed(EXITED);
        }
    }

    /// Opens a terminal in the active tab's pane, as the user asks. Settings close, so it shows.
    pub fn new_terminal(&mut self, tx: &mut Tx) {
        let Some(tab) = self.workspace.active.clone() else { return };
        let mut id = None;
        self.edit(|w| {
            w.settings_page = None;
            id = w.new_terminal(&tab);
        });
        if let Some(id) = id {
            self.type_in_terminal(&id, tx);
        }
    }

    fn resize_terminal(&mut self, id: &str, width: f32, height: f32) {
        let (cw, ch) = self.terminals.cell();
        let size = Size { cols: (((width - 2.0 * PAD) / cw).floor() as usize).max(2), rows: (((height - PAD) / ch).floor() as usize).max(1) };
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        if screen.size != size {
            screen.resize(size);
            self.tell(ClientMessage::TerminalResize { id: id.to_owned(), cols: size.cols, rows: size.rows });
        }
    }

    /// Notes which terminal has the keyboard. A composition ends when the terminal loses it.
    /// Returns true when that changed.
    fn follow_focus(&mut self, focused: Option<&str>) -> bool {
        let id = focused.and_then(id).filter(|id| self.terminals.screens.contains_key(*id));
        if self.terminals.focused.as_deref() == id {
            return false;
        }
        self.terminals.focused = id.map(str::to_owned);
        self.terminals.preedit.clear();
        true
    }
}

/// A terminal's screen, filling the pane, sized to whole cells.
pub fn terminal(s: &Comet, id: &str, k: &Kit) -> El {
    let Some(screen) = s.terminals.screens.get(id) else { return el().grow(1.0) };
    let f = font();
    let (cw, ch) = s.terminals.cell.unwrap_or((7.2, f.line_height));
    s.terminals.drawn_dark.set(Some(k.dark));
    let ink = k.c.text_base;
    let look = Look { colors: crate::theme::terminal_colors(k.dark), tint: crate::theme::accent_soft(k.dark), cell: (cw, ch), scale: s.terminals.scale() };
    let rows = s.terminals.grid_rows(id, screen, look);
    let mut grid = rune::grid(screen.size.cols as u16, cw, ch, rows).absolute(PAD, 0.0).size(screen.size.cols as f32 * cw, screen.size.rows as f32 * ch);
    if let Some((x, y)) = screen.cursor {
        grid = grid.grid_caret(x as u16, y as u16);
    }
    let cursor = screen.cursor.map(|(x, y)| el().absolute(PAD + x as f32 * cw, y as f32 * ch).size(1.5, ch).fill(ink));
    // While the terminal has the keyboard, the input method works at the caret, and what it composes
    // shows there, underlined, until it is typed. On macOS the caret also makes Option the Alt key, so
    // Option+B reaches `key_bytes` as Alt+B (Esc b). Otherwise the input method composes it into "∫" and
    // commits that, with no key for `terminal_key`.
    let has_keyboard = s.terminals.focused.as_deref() == Some(id);
    let (cx, cy) = screen.caret;
    let caret = has_keyboard.then(|| {
        let at = el().key("caret").absolute(PAD + cx as f32 * cw, cy as f32 * ch).h(ch).ime_cursor().ime_option_as_alt(true);
        let preedit = &s.terminals.preedit;
        if preedit.is_empty() {
            return at.w(1.0);
        }
        at.fill(k.c.bg_base).child(text(preedit.clone()).font(f).color(ink).spans(vec![Span::new(0, preedit.len()).underline(ink)]))
    });
    let (resize_id, key_id, wheel_id, drag_id, hover_id) = (id.to_owned(), id.to_owned(), id.to_owned(), id.to_owned(), id.to_owned());
    crate::keyboard::returning(el())
        .key(key(id))
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .clip_rounded(0.0)
        .focusable(true)
        .no_focus_ring()
        .role("textbox")
        .label("Terminal")
        .fill(screen.background.map_or(rune::Color::TRANSPARENT, rows::rgb))
        .on_layout(move |s: &mut Comet, r| s.resize_terminal(&resize_id, r[2], r[3]))
        .on_key(move |s: &mut Comet, event: &KeyEvent, tx| s.terminal_key(&key_id, event, tx))
        .on_drag(move |s: &mut Comet, d: &mut Drag, tx| s.terminal_drag(&drag_id, d.phase, d.x, d.y, d.clicks, tx.mods()))
        .on_pointer_move_local(move |s: &mut Comet, p, tx| {
            s.terminal_hover(&hover_id, p.x, p.y);
            // A move only reaches the program. Nothing on screen changes, so the view is not built again.
            tx.live_only();
        })
        .on_wheel(move |s: &mut Comet, e, _| {
            let (_, ch) = s.terminals.cell.unwrap_or((7.2, 15.0));
            s.terminals.wheel += e.dy;
            let lines = (s.terminals.wheel / ch).trunc();
            if lines != 0.0 {
                s.terminals.wheel -= lines * ch;
                s.terminal_wheel(&wheel_id, lines as i32, e.x, e.y, e.mods);
            }
            true
        })
        .child(grid)
        .children(cursor)
        .children(caret)
}

/// Notes which terminal has the keyboard, from `shell::poll`. True when that changed.
pub fn poll(s: &mut Comet, tx: &Tx) -> bool {
    let scale = Some(tx.scale());
    let scaled = std::mem::replace(&mut s.terminals.scale, scale) != scale;
    s.follow_focus(tx.focused()) | scaled
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Comet with one 20×5 terminal, "t", on 10×20 cells.
    pub fn comet(output: &[u8]) -> Comet {
        let mut s = Comet::default();
        s.terminals.cell = Some((10.0, 20.0));
        let mut screen = Screen::new(Size { cols: 20, rows: 5 });
        screen.feed(output);
        s.terminals.screens.insert("t".into(), screen);
        s
    }

    pub fn sent(s: &Comet) -> Vec<String> {
        s.sent().into_iter().filter(|m| m["type"] == "terminal.input").map(|m| m["data"].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn the_grid_reads_each_row_and_puts_the_caret_on_the_cursor() {
        fn view(s: &Comet, _: &mut rune::Cx<Comet>) -> El {
            terminal(s, "t", crate::theme::kit(true))
        }
        let mut rt = rune::Runtime::new(comet(b"$ ls\r\n\xe6\x97\xa5x"), view, (400.0, 200.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let tree = rt.accessibility_tree();
        let lines: Vec<&str> = tree.nodes.iter().filter_map(|(_, n)| (format!("{:?}", n.role()) == "TextRun").then(|| n.value()).flatten()).collect();
        assert_eq!(lines[..2], ["$ ls\n", "\u{65e5}x\n"], "a line per row, the wide character once");
        let caret = tree.nodes.iter().find_map(|(_, n)| n.text_selection()).expect("the cursor is the caret");
        assert_eq!(caret.focus.character_index, 2, "after the wide character and the x");
    }
}
