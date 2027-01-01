mod cell;
mod cell_art;
mod cursor;
mod find;
mod keys;
mod lines;
mod links;
mod menu;
mod paste;
mod pointer;
mod rows;
mod scroll_bar;

use crate::protocol::{CellPixels, ClientMessage, TERMINAL_ANSWERS, TabInfo, TerminalHostColors, ThemeChoice};
use crate::shell::Comet;
use crate::terminal::{Button, Host, Screen, Size, Spot};
use cell::Cell as CellSize;
use rows::{BuiltRow, Look};
use rune::{Drag, El, KeyEvent, PointerButton, Span, Tx, el, text};
use rune_kit::Kit;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

pub use paste::paste_dialog;

const PAD: f32 = 12.0;
// A core that answers its terminals writes how a program ended into the terminal, and one from before does not. Ghostty
// restores the saved cursor on leaving the alternate screen even outside it, so the cursor is saved where it is first.
const LEFT_ON: &str = "\x1b7\x1b[?1049l\x1b[?1000;1002;1003l\x1b[0m\x1b]2;\x07";
const TAKEN_STEP: usize = 32 * 1024;
const START: Size = Size { cols: 80, rows: 24 };
const OTHER_BUTTONS: [PointerButton; 4] = [PointerButton::Secondary, PointerButton::Middle, PointerButton::Back, PointerButton::Forward];
const KEY_PREFIX: &str = "terminal-";

#[derive(Clone, Copy, PartialEq)]
enum Shell {
    Waiting,
    Started,
    Used,
    Ended,
}

#[derive(Default)]
pub struct Terminals {
    screens: HashMap<String, Screen>,
    shells: HashMap<String, Shell>,
    taken: HashMap<String, usize>,
    wheel: HashMap<String, f32>,
    cell: CellSize,
    measured: Option<(f32, u64)>,
    room: Option<(f32, f32)>,
    areas: HashMap<String, (f32, f32)>,
    updates: HashMap<String, (u64, f64)>,
    blink: cursor::Blink,
    drawn_dark: Cell<Option<bool>>,
    told_host: Option<Host>,
    reported: Option<(usize, usize)>,
    pressed: Option<Button>,
    edge: Option<pointer::Edge>,
    menu: Option<menu::Menu>,
    find: Option<find::FindBar>,
    pub(crate) pointed: links::Pointed,
    scroll_bar: scroll_bar::ScrollBar,
    focused: Option<String>,
    used: Vec<String>,
    in_use: Option<String>,
    behind: bool,
    preedit: String,
    asked: Option<paste::Asked>,
    built: RefCell<HashMap<String, Vec<BuiltRow>>>,
}

pub fn key(id: &str) -> String {
    format!("{KEY_PREFIX}{id}")
}

pub fn id(key: &str) -> Option<&str> {
    key.strip_prefix(KEY_PREFIX)
}

impl Terminals {
    pub fn clear_drag(&mut self) {
        self.edge = None;
        self.pressed = None;
    }

    // A new core has none of the old one's shells, so each one opens again.
    pub fn on_reconnect(&mut self) {
        self.screens.clear();
        self.shells.clear();
        self.taken.clear();
        self.told_host = None;
        self.reported = None;
        self.updates.clear();
        self.clear_drag();
        self.built.get_mut().clear();
        self.pointed.clear_checks();
    }

    // Set on every frame, since the core answers colour questions while no terminal is drawn.
    pub fn drawn(&self, dark: bool) {
        self.drawn_dark.set(Some(dark));
    }

    fn host(&self, dark: bool) -> Host {
        let dark = self.drawn_dark.get().unwrap_or(dark);
        Host { colors: crate::theme::terminal_colors(dark), cell: self.cell.pixels(), dark }
    }

    fn blinking(&self) -> Option<(String, (usize, usize))> {
        let id = self.in_use.as_ref()?;
        let cursor = self.screens.get(id)?.cursor().filter(|cursor| cursor.blinks)?;
        Some((id.clone(), (cursor.col, cursor.row)))
    }

    pub fn names(&self, tab: &TabInfo) -> HashMap<String, String> {
        let mut names: HashMap<String, String> = HashMap::new();
        for terminal in &tab.terminals {
            let title = self.screens.get(&terminal.id).and_then(|s| s.title.as_ref()).unwrap_or(&terminal.title);
            let numbered = (2..).map(|n| format!("{title} ({n})"));
            let name = std::iter::once(title.clone()).chain(numbered).find(|name| names.values().all(|taken| taken != name)).expect("a number is free");
            names.insert(terminal.id.clone(), name);
        }
        names
    }

    #[cfg(test)]
    pub fn held(&self) -> [usize; 3] {
        [self.screens.len(), self.shells.len(), self.built.borrow().len()]
    }

    #[cfg(test)]
    pub fn row_text(&self, id: &str, row: usize) -> Option<String> {
        self.screens.get(id).and_then(|s| s.shown().rows.get(row).map(|r| r.text.clone()))
    }

    pub fn keep(&mut self, tabs: &[TabInfo]) {
        let listed = |id: &String| tabs.iter().any(|t| t.terminals.iter().any(|x| x.id == *id));
        self.screens.retain(|id, _| listed(id));
        self.shells.retain(|id, _| listed(id));
        self.areas.retain(|id, _| listed(id));
        self.used.retain(listed);
        self.taken.retain(|id, _| listed(id));
        self.wheel.retain(|id, _| listed(id));
        self.updates.retain(|id, _| listed(id));
        self.menu.take_if(|menu| !listed(&menu.id));
        self.find.take_if(|find| !listed(&find.id));
        self.pointed.keep(listed);
        self.scroll_bar.keep(listed);
        self.edge.take_if(|edge| !listed(&edge.id));
        self.asked.take_if(|asked| !listed(&asked.id));
        self.built.get_mut().retain(|id, _| listed(id));
    }

    fn fit(&self, (width, height): (f32, f32)) -> Size {
        let CellSize { width: cw, height: ch, .. } = self.cell;
        Size { cols: (((width - 2.0 * PAD) / cw).floor() as usize).max(2), rows: (((height - PAD) / ch).floor() as usize).max(1) }
    }

    fn spot(&self, x: f32, y: f32) -> Spot {
        let (cw, ch) = (self.cell.width, self.cell.height);
        let across = ((x - PAD) / cw).max(0.0);
        Spot { col: across as usize, row: (y / ch).max(0.0) as usize, right: across.fract() >= 0.5 }
    }
}

impl Comet {
    pub fn open_terminals(&mut self) {
        let Some(tab) = self.workspace.active_tab() else { return };
        for terminal in tab.terminals.clone() {
            if !self.terminals.shells.contains_key(&terminal.id) {
                match self.terminals.room {
                    None if self.terminal_shows(&terminal.id) => {
                        self.terminals.screens.insert(terminal.id.clone(), Screen::new(START));
                        self.terminals.shells.insert(terminal.id, Shell::Waiting);
                    }
                    room => self.start_shell(&terminal.id, room.map_or(START, |room| self.terminals.fit(room))),
                }
            }
        }
    }

    fn start_shell(&mut self, id: &str, size: Size) {
        self.terminals.shells.insert(id.to_owned(), Shell::Started);
        self.terminals.taken.remove(id);
        self.terminals.screens.entry(id.to_owned()).or_insert_with(|| Screen::new(size)).resize(size);
        self.tell(ClientMessage::TerminalOpen { id: id.to_owned(), cols: size.cols, rows: size.rows });
    }

    fn type_to_shell(&mut self, id: &str, data: String) {
        match self.terminals.shells.get_mut(id) {
            Some(Shell::Ended) => {
                if data == "\r" && let Some(ended) = self.terminals.screens.remove(id) {
                    self.terminals.built.get_mut().remove(id);
                    self.terminals.find.take_if(|find| find.id == id);
                    self.start_shell(id, ended.size);
                }
                return;
            }
            Some(Shell::Waiting) => self.start_shell(id, START),
            _ => {}
        }
        match self.terminals.shells.get_mut(id) {
            Some(shell) if data.contains(['\r', '\n', '\x04']) => *shell = Shell::Used,
            _ => {}
        }
        self.send_terminal_input(id, data.as_bytes());
    }

    pub fn take_output_bytes(&mut self, id: &str, data: &[u8], replay: bool, tx: &mut Tx) -> bool {
        let title = |s: &Comet| s.terminals.screens.get(id).and_then(|screen| screen.title.clone());
        let before = title(self);
        self.terminal_output_bytes(id, data, replay);
        self.terminal_shows(id) | (title(self) != before) | self.end_updates(tx)
    }

    pub fn terminal_shows(&self, id: &str) -> bool {
        self.workspace.settings_page.is_none() && self.pane_shows(id)
    }

    pub fn terminal_output(&mut self, id: &str, data: &str) {
        self.terminal_output_bytes(id, data.as_bytes(), false);
    }

    pub fn terminal_output_bytes(&mut self, id: &str, data: &[u8], replay: bool) {
        let host = self.terminals.host(self.account.theme() != ThemeChoice::Light);
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        screen.set_host(host);
        // A replay is the core's snapshot of the screen, and no output of the program, so the flow does not count it.
        // A replay that does not decode is the output a core from before snapshots kept.
        if replay && screen.restore(data) {
            return;
        }
        let reply = screen.feed(data);
        // Told here, where it is taken in, and not where it is drawn, or a hidden terminal would wait forever.
        let taken = self.terminals.taken.entry(id.to_owned()).or_default();
        *taken += data.len();
        if *taken >= TAKEN_STEP {
            let bytes = std::mem::take(taken);
            self.send_terminal_taken(id, bytes.min(u32::MAX as usize) as u32);
        }
        // Replayed bytes asked their questions before this app saw them, and the program heard back then.
        // A core that answers the program itself gets no second answer from here.
        if !replay && !self.core_answers_terminals() {
            self.reply_to_program(id, reply);
        }
    }

    fn core_answers_terminals(&self) -> bool {
        self.core_has(TERMINAL_ANSWERS)
    }

    // The core answers what a program asks about colours and pixels from what this app draws with.
    fn tell_host(&mut self) -> bool {
        let host = self.terminals.host(self.account.theme() != ThemeChoice::Light);
        if self.terminals.told_host != Some(host) && self.core_answers_terminals() {
            self.terminals.told_host = Some(host);
            self.tell(host_message(host));
        }
        false
    }

    // The core keeps a screen of its own to answer the program, so it clears that one too.
    // A core that answers the program clears its own screen and sends every window the clear, in its place in the
    // output, so the screens clear the same lines. The core drops the screen of a shell that ended.
    pub fn clear_terminal(&mut self, id: &str) {
        let by_core = self.core_answers_terminals() && self.terminals.shells.get(id) != Some(&Shell::Ended);
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        if !by_core {
            return screen.clear();
        }
        screen.deselect();
        self.tell(ClientMessage::TerminalClear { id: id.to_owned() });
    }

    fn reply_to_program(&mut self, id: &str, data: String) {
        if !data.is_empty() {
            self.send_terminal_input(id, data.as_bytes());
        }
    }

    fn end_updates(&mut self, tx: &mut Tx) -> bool {
        let now = tx.clock();
        let mut late = Vec::new();
        let terminals = &mut self.terminals;
        for (id, screen) in &terminals.screens {
            let Some((update, allowed)) = screen.open_update() else {
                terminals.updates.remove(id);
                continue;
            };
            let end = match terminals.updates.get(id) {
                Some((of, end)) if *of == update => *end,
                _ => now + allowed.as_secs_f64(),
            };
            terminals.updates.insert(id.clone(), (update, end));
            if now >= end { late.push(id.clone()) } else { tx.wake_at(end) }
        }
        for id in &late {
            self.terminals.updates.remove(id);
            if let Some(screen) = self.terminals.screens.get_mut(id) {
                screen.end_update();
            }
        }
        !late.is_empty()
    }

    pub fn terminal_exit(&mut self, id: &str, code: i32, killed: bool, stopped: bool) {
        let command = self.workspace.is_command_terminal(id);
        let used = self.terminals.shells.get(id) == Some(&Shell::Used);
        if !command && used && !killed && let Some(tab) = self.workspace.tab_of_terminal(id).map(|t| t.id.clone()) {
            return self.close_pane_tab(&tab, id);
        }
        let by_core = self.core_answers_terminals();
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        if !by_core {
            screen.end_update();
            let end = if stopped { "[Stopped]".to_owned() } else { format!("[Process exited with code {code}]") };
            let next = if command { "" } else { "\r\nPress Return to start a new shell." };
            screen.feed(format!("{LEFT_ON}\r\n\x1b[2m{end}\x1b[0m{next}\x1b[?25l").as_bytes());
        }
        // A command's terminal runs the command again from its card, never a shell, so it stays open to the next run.
        if !command {
            self.terminals.shells.insert(id.to_owned(), Shell::Ended);
        }
    }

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

    pub fn go_to_terminal(&mut self, tx: &mut Tx) {
        if self.terminals.focused.is_some() {
            return tx.focus(crate::keyboard::COMPOSER, false);
        }
        let Some(tab) = self.workspace.active_tab() else { return };
        let shell = |id: &&String| tab.terminals.iter().any(|t| t.id == **id && !t.command);
        let last = self.terminals.used.iter().rev().find(shell).or_else(|| tab.panel_active.as_ref().filter(shell)).or_else(|| tab.terminals.iter().rev().find(|t| !t.command).map(|t| &t.id));
        let Some(id) = last.cloned() else { return self.new_terminal(tx) };
        let tab = tab.id.clone();
        self.edit(|w| w.show_terminal(&tab, &id));
        self.type_in_terminal(&id, tx);
    }

    pub fn terminal_with_keyboard(&self, tx: &Tx) -> Option<String> {
        let id = tx.focused().and_then(id).or_else(|| self.find_bar_with_keyboard(tx))?;
        self.workspace.active_tab()?.terminals.iter().any(|t| t.id == id).then(|| id.to_owned())
    }

    fn resize_terminal(&mut self, id: &str, width: f32, height: f32) {
        self.terminals.areas.insert(id.to_owned(), (width, height));
        self.terminals.room = Some((width, height));
        let size = self.terminals.fit((width, height));
        if self.terminals.shells.get(id) == Some(&Shell::Waiting) {
            return self.start_shell(id, size);
        }
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        if screen.size != size {
            screen.resize(size);
            self.tell(ClientMessage::TerminalResize { id: id.to_owned(), cols: size.cols, rows: size.rows });
        }
    }

    fn measure_cell(&mut self, scale: f32) -> bool {
        let of = (scale, rune::text::font_epoch());
        if self.terminals.measured == Some(of) {
            return false;
        }
        self.terminals.measured = Some(of);
        let cell = CellSize::measure(scale);
        if std::mem::replace(&mut self.terminals.cell, cell) == cell {
            return false;
        }
        for (id, (width, height)) in self.terminals.areas.clone() {
            self.resize_terminal(&id, width, height);
        }
        true
    }

    fn follow_focus(&mut self, focused: Option<&str>) -> bool {
        let id = focused.and_then(id).filter(|id| self.terminals.screens.contains_key(*id));
        if self.terminals.focused.as_deref() == id {
            return false;
        }
        self.terminals.focused = id.map(str::to_owned);
        if let Some(id) = id {
            self.terminals.used.retain(|used| used != id);
            self.terminals.used.push(id.to_owned());
        }
        self.terminals.preedit.clear();
        true
    }

    pub fn terminals_window_focus(&mut self, focused: bool) {
        self.terminals.behind = !focused;
        if !focused {
            self.terminals.clear_drag();
        }
    }

    fn follow_use(&mut self) -> bool {
        let now = self.terminals.focused.clone().filter(|_| !self.terminals.behind);
        if self.terminals.in_use == now {
            return false;
        }
        let before = std::mem::replace(&mut self.terminals.in_use, now.clone());
        for (id, report) in [(before, "\x1b[O"), (now, "\x1b[I")] {
            if let Some(id) = id.filter(|id| self.terminals.screens.get(id).is_some_and(|s| s.mode().focus)) {
                self.reply_to_program(&id, report.to_owned());
            }
        }
        true
    }
}

pub fn terminal(s: &Comet, id: &str, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(screen) = s.terminals.screens.get(id) else { return el().grow(1.0) };
    rune::col().w_full().grow(1.0).min_h(0.0).child(screen_view(s, id, screen, k, layer)).children(find::bar(s, id, screen, k))
}

fn screen_view(s: &Comet, id: &str, screen: &Screen, k: &Kit, layer: &mut Vec<El>) -> El {
    let shown = screen.shown();
    let cell = s.terminals.cell;
    let (cw, ch) = (cell.width, cell.height);
    let ink = k.c.text_base;
    let look = Look { colors: crate::theme::terminal_colors(k.dark), tint: crate::theme::accent_soft(k.dark), found: k.c.warning.fg, cell };
    let rows = s.terminals.grid_rows(id, &shown, look);
    let mut grid = rune::grid(screen.size.cols as u16, cw, ch, rows).absolute(PAD, 0.0).size(screen.size.cols as f32 * cw, screen.size.rows as f32 * ch);
    if let Some(at) = shown.cursor {
        grid = grid.grid_caret(at.col as u16, at.row as u16);
    }
    // While the terminal has the keyboard, the input method works at the caret, and what it composes
    // shows there, underlined, until it is typed. On macOS the caret also makes Option the Alt key, so
    // Option+B reaches `key_bytes` as Alt+B (Esc b). Otherwise the input method composes it into "∫" and
    // commits that, with no key for `terminal_key`.
    let cursor = cursor::cursor(&shown, look, s.terminals.in_use.as_deref() == Some(id), &s.terminals.blink);
    let (cx, cy) = shown.caret;
    let caret = (s.terminals.focused.as_deref() == Some(id)).then(|| {
        let at = el().key("caret").absolute(PAD + cx as f32 * cw, cy as f32 * ch).h(ch).ime_cursor().ime_option_as_alt(true);
        let preedit = &s.terminals.preedit;
        if preedit.is_empty() {
            return at.w(1.0);
        }
        at.fill(k.c.bg_base).child(text(preedit.clone()).font(cell.font).color(ink).spans(vec![Span::new(0, preedit.len()).underline(ink)]))
    });
    let buttons: &[PointerButton] = if screen.mode().mouse { &OTHER_BUTTONS } else { &[] };
    let menu_id = id.to_owned();
    let (resize_id, key_id, drop_id, wheel_id, drag_id, hover_id) = (id.to_owned(), id.to_owned(), id.to_owned(), id.to_owned(), id.to_owned(), id.to_owned());
    let link = links::pointed(s, id);
    let terminal = crate::keyboard::returning(el());
    let terminal = if link.is_some() { terminal.cursor(rune::Cursor::Pointer) } else { terminal };
    terminal
        .key(key(id))
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .clip_rounded(0.0)
        .focusable(true)
        .no_focus_ring()
        .role("textbox")
        .label("Terminal")
        .fill(shown.background.map_or(rune::Color::TRANSPARENT, rows::rgb))
        .on_layout(move |s: &mut Comet, r| s.resize_terminal(&resize_id, r[2], r[3]))
        .on_key(move |s: &mut Comet, event: &KeyEvent, tx| s.terminal_key(&key_id, event, tx))
        .on_drop_files(move |s: &mut Comet, files: &[std::path::PathBuf], tx| s.drop_into_terminal(&drop_id, files, tx))
        .on_drag(move |s: &mut Comet, d: &mut Drag, tx| {
            if !s.press_link(&drag_id, d, tx) {
                s.terminal_drag(&drag_id, d.phase, (d.x, d.y), d.clicks, tx.button(), tx.mods());
            }
        })
        .on_secondary_press_local(move |s: &mut Comet, p, tx| s.open_terminal_menu(&menu_id, p, tx.mods()))
        .pointer_buttons(buttons.iter().copied())
        .on_pointer_move_local(move |s: &mut Comet, p, tx| {
            s.terminal_hover(&hover_id, p.x, p.y);
            if !s.point_at(&hover_id, p.x, p.y) {
                tx.live_only();
            }
        })
        .on_hover_change(|s: &mut Comet, over, tx| {
            if over || !s.point_away() {
                tx.live_only();
            }
        })
        .on_wheel(move |s: &mut Comet, e, _| {
            s.terminal_wheel(&wheel_id, &e);
            true
        })
        .child(grid)
        .children(cursor)
        .children(caret)
        .children(link.into_iter().flat_map(|link| links::underline(s, link, k)))
        .children(menu::menu(s, id, screen, k, layer))
        .children(scroll_bar::scroll_bar(s, id, screen, k))
}

fn host_message(host: Host) -> ClientMessage {
    let hex: Vec<String> = host.rgb().chunks(3).map(|c| format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])).collect();
    let colors = TerminalHostColors { foreground: hex[0].clone(), background: hex[1].clone(), palette: hex[2..].to_vec() };
    let (width, height) = host.cell;
    ClientMessage::TerminalHost { colors, cell: CellPixels { width, height }, dark: host.dark }
}

pub fn poll(s: &mut Comet, tx: &mut Tx) -> bool {
    let changed = s.follow_focus(tx.focused()) | s.follow_use() | s.measure_cell(tx.scale()) | s.tell_host() | s.end_updates(tx) | s.scroll_at_edge(tx) | s.terminals.scroll_bar.poll(tx) | s.follow_link() | s.find_on(tx);
    let blinking = if tx.window_visible() { s.terminals.blinking() } else { None };
    s.terminals.blink.poll(blinking, tx);
    changed
}

mod live;

#[cfg(test)]
mod tests {
    use super::*;

    pub fn comet(output: &[u8]) -> Comet {
        let mut s = Comet::default();
        s.terminals.cell = CellSize { width: 10.0, height: 20.0, ..CellSize::default() };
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
            terminal(s, "t", crate::theme::kit(true), &mut Vec::new())
        }
        let mut rt = rune::Runtime::new(comet(b"$ ls\r\n\xe6\x97\xa5x"), view, (400.0, 200.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.frame(0.0);
        let tree = rt.accessibility_tree();
        let lines: Vec<&str> = tree.nodes.iter().filter_map(|(_, n)| (format!("{:?}", n.role()) == "TextRun").then(|| n.value()).flatten()).collect();
        assert_eq!(lines[..2], ["$ ls\n", "\u{65e5}x\n"], "a line per row, the wide character once");
        let caret = tree.nodes.iter().find_map(|(_, n)| n.text_selection()).expect("the cursor is the caret");
        assert_eq!(caret.focus.character_index, 2, "after the wide character and the x");
    }

    pub fn running(output: &[u8]) -> rune::Runtime<Comet> {
        fn view(s: &Comet, _: &mut rune::Cx<Comet>) -> El {
            terminal(s, "t", crate::theme::kit(true), &mut Vec::new())
        }
        let mut rt = rune::Runtime::new(comet(output), view, (400.0, 200.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(|s, _, tx| poll(s, tx));
        rt.frame(0.0);
        rt
    }

    #[test]
    fn a_cursor_blinks_only_while_its_terminal_has_the_keyboard_and_rests_when_left_alone() {
        let mut rt = running(b"\x1b[5 q");
        let shown_after = |rt: &mut rune::Runtime<Comet>, seconds: f64| {
            rt.frame(seconds);
            rt.state.terminals.blink.opacity.get()
        };
        assert_eq!(shown_after(&mut rt, 0.6), 1.0, "no keyboard, no blink");
        rt.update(|_, tx| tx.focus("terminal-t", false));
        rt.frame(0.0);
        rt.frame(0.0);
        assert_eq!(shown_after(&mut rt, 0.6), 0.0);
        assert_eq!(shown_after(&mut rt, 0.5), 1.0);
        assert_eq!(shown_after(&mut rt, 0.5), 0.0);
        rt.update(|s, _| s.terminal_output("t", "x"));
        assert_eq!(shown_after(&mut rt, 0.0), 1.0, "a cursor that moved shows");
        assert_eq!((shown_after(&mut rt, 60.6), shown_after(&mut rt, 0.5)), (1.0, 1.0), "left alone, it rests");
        rt.update(|s, _| s.terminal_output("t", "x"));
        assert_eq!((shown_after(&mut rt, 0.0), shown_after(&mut rt, 0.6)), (1.0, 0.0), "until something moves it");
        rt.update(|s, _| s.terminal_output("t", "\x1b[6 q"));
        assert_eq!(shown_after(&mut rt, 0.6), 1.0, "a steady cursor stays");
    }

    #[test]
    fn a_synchronized_update_left_open_shows_what_it_held_back_and_answers() {
        let mut rt = running(b"");
        let text = |rt: &rune::Runtime<Comet>| rt.state.terminals.screens["t"].shown().rows[0].text.trim_end().to_owned();
        // A resize ends a hold, so the terminal takes its size first.
        rt.frame(0.0);
        rt.update(|s, _| s.terminal_output("t", "\x1b[?2026hheld\x1b[6n"));
        rt.frame(0.0);
        rt.frame(0.1);
        assert_eq!(text(&rt), "");
        rt.update(|s, _| s.terminal_output("t", "\x1b[?2026h back"));
        rt.frame(0.0);
        rt.frame(0.1);
        assert_eq!(text(&rt), "held back", "a second start inside an update gives it no more time");
        assert_eq!(sent(&rt.state), ["\x1b[1;5R"]);
        rt.update(|s, _| s.terminal_output("t", "\x1b[?2026h!"));
        rt.frame(0.0);
        rt.update(|s, _| s.terminal_exit("t", 1, false, false));
        assert_eq!(text(&rt), "held back!", "nothing ends it once the program has ended");
        assert!(rt.state.terminals.screens["t"].shown().rows[1].text.contains("[Process exited wit"));
    }

    #[test]
    fn a_program_that_asks_hears_its_terminal_come_into_use_and_leave_it() {
        use crate::keyboard::tests::{click, run, sent, settle, window};
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let reports = |rt: &rune::Runtime<Comet>| -> Vec<String> { sent(rt, "terminal.input").iter().map(|m| m["data"].as_str().unwrap().to_owned()).collect() };
        rt.window_focus(false);
        settle(&mut rt);
        rt.window_focus(true);
        settle(&mut rt);
        assert!(reports(&rt).is_empty(), "nothing until it asks");
        let of = id.clone();
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, "\x1b[?1004h\x1b[5 q"));
        settle(&mut rt);
        rt.window_focus(false);
        settle(&mut rt);
        assert_eq!(reports(&rt), ["\x1b[O"]);
        assert_eq!((rt.state.terminals.in_use.clone(), rt.state.terminals.blinking()), (None, None));
        assert_eq!(rt.state.terminals.focused, Some(id), "the input method stays with it");
        rt.window_focus(true);
        settle(&mut rt);
        assert_eq!(reports(&rt), ["\x1b[I"]);
        assert!(rt.state.terminals.blinking().is_some());
        click(&mut rt, "composer-input");
        assert_eq!(reports(&rt), ["\x1b[O"]);
    }

    #[test]
    fn replayed_output_draws_but_never_answers_the_program() {
        let mut s = comet(b"");
        s.terminal_output_bytes("t", b"hi\x1b[6n", true);
        assert!(s.terminals.row_text("t", 0).is_some_and(|r| r.contains("hi")), "a replay still draws");
        assert!(sent(&s).is_empty(), "the program heard back when it first asked");
        s.terminal_output_bytes("t", b"\x1b[6n", false);
        assert_eq!(sent(&s), ["\x1b[1;3R"]);
    }

    fn answering_core() -> crate::protocol::CoreInfo {
        crate::protocol::CoreInfo { features: vec![TERMINAL_ANSWERS.into()], ..Default::default() }
    }

    fn row(s: &Comet, y: usize) -> Option<String> {
        s.terminals.row_text("t", y).map(|t| t.trim_end().to_owned())
    }

    #[test]
    fn a_core_that_answers_the_program_gets_no_second_answer_from_the_app() {
        let mut s = comet(b"");
        s.terminal_output_bytes("t", b"\x1b[6n", false);
        assert_eq!(sent(&s), ["\x1b[1;1R"], "a core that does not answer leaves it to the app");
        s.core_info = Some(answering_core());
        s.terminal_output_bytes("t", b"\x1b[6n\x1b]11;?\x07\x1b[c", false);
        assert!(sent(&s).is_empty());
    }

    #[test]
    fn a_core_that_answers_clears_the_terminal_for_every_window() {
        let mut s = comet(b"");
        s.terminal_output_bytes("t", b"old\r\nnew", false);
        s.clear_terminal("t");
        assert!(s.sent().is_empty(), "a core that does not answer keeps no screen to clear");
        assert_eq!(row(&s, 0).as_deref(), Some("new"));

        s.terminal_output_bytes("t", b"\r\nnext", false);
        s.core_info = Some(answering_core());
        s.terminals.screens.get_mut("t").unwrap().select_all();
        s.clear_terminal("t");
        assert_eq!(s.sent(), vec![serde_json::json!({ "type": "terminal.clear", "id": "t" })]);
        assert!(!s.terminals.screens["t"].has_selection());
        assert_eq!(row(&s, 0).as_deref(), Some("new"), "the screen waits for the core's clear");

        s.terminals.shells.insert("t".into(), Shell::Ended);
        s.clear_terminal("t");
        assert!(s.sent().is_empty(), "the core holds no screen of a shell that ended");
        assert_eq!(row(&s, 0).as_deref(), Some("next"));
    }

    #[test]
    fn a_core_that_answers_writes_how_a_program_ended_and_the_app_adds_nothing() {
        let mut s = comet(b"");
        s.terminals.screens.insert("t".into(), Screen::new(Size { cols: 40, rows: 6 }));
        s.terminal_output_bytes("t", b"out-1\r\nout-2\r\n", false);
        s.terminal_exit("t", 3, true, false);
        assert_eq!(row(&s, 1).as_deref(), Some("out-2"), "the line goes below the output");
        assert_eq!(row(&s, 3).as_deref(), Some("[Process exited with code 3]"));
        s.core_info = Some(answering_core());
        s.terminals.screens.insert("t".into(), Screen::new(Size { cols: 40, rows: 6 }));
        s.terminal_output_bytes("t", b"out-1", false);
        s.terminal_exit("t", 3, true, false);
        assert_eq!(row(&s, 1).as_deref(), Some(""));
    }

    #[test]
    fn a_replay_takes_the_place_of_the_screen_and_a_replay_from_an_older_core_draws_as_output() {
        let mut core = Screen::new(Size { cols: 30, rows: 4 });
        core.feed(b"\x1b]0;made\x07from the core\r\n$ ");
        let snapshot = core.snapshot();
        let mut s = comet(b"");
        s.terminal_output_bytes("t", b"what the app had", false);
        s.terminal_output_bytes("t", &snapshot, true);
        assert_eq!(row(&s, 0).as_deref(), Some("from the core"));
        assert_eq!(s.terminals.screens["t"].title.as_deref(), Some("made"));
        assert_eq!(s.terminals.taken["t"], "what the app had".len(), "a snapshot is no output");
        s.terminal_output_bytes("t", b"\x1b[2J\x1b[Hkept\x1b[6n", true);
        assert_eq!(row(&s, 0).as_deref(), Some("kept"));
        assert!(sent(&s).is_empty());
    }

    #[test]
    fn a_core_that_answers_hears_the_colours_and_cell_size_once_and_again_after_each_change() {
        let mut s = comet(b"");
        assert!(!s.tell_host());
        assert!(s.sent().is_empty(), "a core that does not answer is not told");
        s.core_info = Some(answering_core());
        s.terminals.drawn(false);
        s.tell_host();
        let told = s.sent();
        assert_eq!(told.len(), 1);
        let rgb = s.terminals.host(false).rgb();
        assert_eq!(told[0]["type"], "terminal.host");
        assert_eq!(told[0]["colors"]["background"], format!("#{:02x}{:02x}{:02x}", rgb[3], rgb[4], rgb[5]));
        assert_eq!(told[0]["colors"]["palette"].as_array().map(Vec::len), Some(16));
        assert_eq!(told[0]["dark"], false);
        let (width, height) = s.terminals.cell.pixels();
        assert_eq!(told[0]["cell"], serde_json::json!({ "width": width, "height": height }));
        s.tell_host();
        assert!(s.sent().is_empty(), "nothing changed");
        s.terminals.drawn(true);
        s.tell_host();
        let dark = s.sent();
        assert_ne!(dark[0]["colors"]["background"], told[0]["colors"]["background"]);
        assert_eq!(dark[0]["dark"], true);
        s.terminals.on_reconnect();
        s.tell_host();
        assert_eq!(s.sent().len(), 1, "a new connection hears it again");
    }

    #[test]
    fn the_core_hears_how_much_output_was_taken_in_as_utf_8() {
        let mut s = comet(b"");
        s.terminal_output("t", &"é".repeat(TAKEN_STEP / 4));
        assert!(s.sent().is_empty());
        s.terminal_output("t", &"é".repeat(TAKEN_STEP / 4));
        s.terminal_output("t", "x");
        let sent = s.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0]["type"].as_str(), sent[0]["bytes"].as_u64()), (Some("terminal.taken"), Some(TAKEN_STEP as u64)));
    }

    #[test]
    fn a_terminal_closes_as_the_user_ends_its_shell_and_else_stays_and_starts_another_on_return() {
        use crate::keyboard::tests::{message, press, run, sent, settle, type_words, window};
        use rune::Key;
        let exit = |rt: &mut rune::Runtime<Comet>, id: &str, code: i32, killed: bool| {
            let event = message(serde_json::json!({ "type": "terminal.exit", "id": id, "code": code, "killed": killed }));
            rt.update(|s, tx| s.receive_in(event, tx));
            settle(rt);
        };
        for (typed, code, killed, closes) in [("exit\n", 0, false, true), ("exit\n", 130, false, true), ("exit\n", 129, true, false), ("exi", 1, false, false), ("", 0, false, false)] {
            let mut rt = window();
            run(&mut rt, crate::shell::commands::new_terminal);
            let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
            type_words(&mut rt, typed.trim_end());
            if typed.ends_with('\n') {
                press(&mut rt, Key::Enter);
            }
            exit(&mut rt, &id, code, killed);
            assert_eq!(rt.state.workspace.tabs[0].terminals.is_empty(), closes, "{typed:?} {code} {killed}");
            let focused = if closes { "composer-input".to_owned() } else { key(&id) };
            assert_eq!(rt.presented_focus_key(), Some(focused.as_str()));
            if closes {
                continue;
            }
            let text: String = rt.state.terminals.screens[&id].shown().rows.iter().map(|row| row.text.trim_end()).collect();
            assert!(text.contains(&format!("[Process exited with code {code}]")), "{text}");
            let _ = rt.state.sent();
            type_words(&mut rt, "l");
            assert!(sent(&rt, "terminal.input").is_empty());
            press(&mut rt, Key::Enter);
            assert_eq!(sent(&rt, "terminal.open").iter().map(|m| m["id"].as_str().unwrap()).collect::<Vec<_>>(), [&id]);
            assert_eq!(rt.state.terminals.screens[&id].shown().rows[0].text.trim_end(), "");
            type_words(&mut rt, "l");
            assert_eq!(sent(&rt, "terminal.input").len(), 1);
        }
    }

    #[test]
    fn a_shell_started_again_draws_nothing_of_the_one_before() {
        use crate::keyboard::tests::{run, settle, window};
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        run(&mut rt, |s, _| s.edit(|w| w.front_pane_tab("t", crate::pane_tabs::REVIEW)));
        rt.update(|s, _| {
            let id = s.workspace.tabs[0].terminals[0].id.clone();
            s.terminals.screens.insert(id.clone(), Screen::new(START));
            s.terminals.built.get_mut().clear();
            s.terminal_output(&id, "what it printed");
            s.terminal_exit(&id, 1, false, false);
        });
        run(&mut rt, crate::shell::commands::terminal);
        let draws = |rt: &rune::Runtime<Comet>| rt.accessibility_tree().nodes.iter().any(|(_, n)| n.value().is_some_and(|text| text.contains("what it printed")));
        assert!(draws(&rt));
        rt.update(|s, _| {
            let id = s.workspace.tabs[0].terminals[0].id.clone();
            s.type_to_shell(&id, "\r".into());
        });
        settle(&mut rt);
        assert!(!draws(&rt));
    }

    #[test]
    fn a_shell_starts_at_the_size_of_its_terminal() {
        use crate::keyboard::tests::{run, sent, window};
        let mut rt = window();
        for at in 0..2 {
            run(&mut rt, crate::shell::commands::new_terminal);
            let id = rt.state.workspace.tabs[0].terminals[at].id.clone();
            let size = rt.state.terminals.screens[&id].size;
            assert!(size != START);
            let sent = sent(&rt, "terminal.open");
            assert_eq!(sent.iter().map(|m| (m["cols"].as_u64(), m["rows"].as_u64())).collect::<Vec<_>>(), [(Some(size.cols as u64), Some(size.rows as u64))]);
        }
    }

    #[test]
    fn a_terminal_s_tab_shows_the_title_its_program_sets_and_no_name_twice() {
        use crate::keyboard::tests::{run, settle, window};
        let mut rt = window();
        for _ in 0..2 {
            run(&mut rt, crate::shell::commands::new_terminal);
        }
        let ids: Vec<String> = rt.state.workspace.tabs[0].terminals.iter().map(|t| t.id.clone()).collect();
        let names = |rt: &rune::Runtime<Comet>| {
            let names = rt.state.terminals.names(&rt.state.workspace.tabs[0]);
            ids.iter().map(|id| names[id].clone()).collect::<Vec<_>>()
        };
        let output = |rt: &mut rune::Runtime<Comet>, at: usize, data: &str| {
            let event = crate::core::Event::Message(crate::protocol::CoreMessage::TerminalBytes { id: ids[at].clone(), data: data.as_bytes().to_vec(), replay: false });
            let drawn = rt.update_if(|s, tx| s.receive_if(event, tx));
            settle(rt);
            drawn
        };
        assert_eq!(names(&rt), ["Terminal", "Terminal 2"]);
        assert!(!output(&mut rt, 0, "out of sight"));
        assert!(output(&mut rt, 0, "\x1b]2;~/code\x07"), "its tab shows, though its screen does not");
        output(&mut rt, 1, "\x1b]2;~/code\x07");
        assert_eq!(names(&rt), ["~/code", "~/code (2)"]);
        let _ = rt.state.sent();
        output(&mut rt, 0, "\x1b]2;\x07");
        assert_eq!(names(&rt), ["Terminal", "~/code"]);
        assert!(rt.state.sent().iter().all(|m| m["type"] != "tabs.save"), "a title is not the tab's to save");
    }

    #[test]
    fn the_shortcut_goes_to_the_terminal_used_last_and_back_to_the_composer() {
        use crate::keyboard::tests::{click, run, window};
        use crate::shell::commands;
        let mut rt = window();
        run(&mut rt, commands::terminal);
        let ids = |rt: &rune::Runtime<Comet>| rt.state.workspace.tabs[0].terminals.iter().map(|t| key(&t.id)).collect::<Vec<_>>();
        assert_eq!(ids(&rt).len(), 1, "a tab with none gets one");
        assert_eq!(rt.presented_focus_key(), Some(ids(&rt)[0].as_str()));
        run(&mut rt, commands::new_terminal);
        let ids = ids(&rt);
        for at in [1, 0] {
            click(&mut rt, &ids[at].replace("terminal-", "panel-"));
            run(&mut rt, commands::terminal);
            assert_eq!(rt.presented_focus_key(), Some("composer-input"));
            let tab = &rt.state.workspace.tabs[0];
            assert_eq!((tab.panel_open, tab.terminals.len()), (Some(true), 2), "nothing closes");
            click(&mut rt, "panel-review");
            if at == 0 {
                run(&mut rt, commands::toggle_panel);
                run(&mut rt, commands::settings);
            }
            run(&mut rt, commands::terminal);
            assert_eq!(rt.presented_focus_key(), Some(ids[at].as_str()));
        }
        assert_eq!(rt.state.workspace.tabs[0].terminals.len(), 2);
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        crate::keyboard::tests::settle(&mut rt);
        run(&mut rt, commands::terminal);
        let tab = &rt.state.workspace.tabs[1];
        assert_eq!(tab.terminals.len(), 1, "each tab has its own");
        assert_eq!(rt.presented_focus_key(), Some(key(&tab.terminals[0].id).as_str()));
    }

    #[test]
    fn output_to_a_terminal_out_of_sight_draws_nothing_and_its_program_still_hears_back() {
        use crate::keyboard::tests::{run, window};
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let output = |rt: &mut rune::Runtime<Comet>, data: &str| {
            let event = crate::core::Event::Message(crate::protocol::CoreMessage::TerminalBytes { id: id.clone(), data: data.as_bytes().to_vec(), replay: false });
            rt.update_if(|s, tx| s.receive_if(event, tx))
        };
        assert!(output(&mut rt, "seen\r\n"));
        run(&mut rt, crate::shell::commands::settings);
        assert!(!output(&mut rt, "behind Settings\r\n"));
        rt.update(|s, _| s.edit(|w| w.show_tab("u")));
        let _ = rt.state.sent();
        assert!(!output(&mut rt, "another tab\r\n\x1b[6n"));
        assert_eq!(sent(&rt.state), ["\x1b[4;1R"], "at once");
        let shown = rt.state.terminals.screens[&id].shown();
        let rows: Vec<&str> = shown.rows[..3].iter().map(|row| row.text.trim_end()).collect();
        assert_eq!(rows, ["seen", "behind Settings", "another tab"], "all of it, once something looks");
    }

    #[test]
    fn another_code_font_gives_the_terminal_new_cells_rows_and_size() {
        let mut rt = running(b"hello");
        let (sans, mono) = crate::theme::FAMILIES;
        rt.update(move |_, tx| tx.set_font_families(sans, mono));
        rt.frame(0.1);
        rt.frame(0.1);
        let (cell, size) = (rt.state.terminals.cell, rt.state.terminals.screens["t"].size);
        let row = rt.state.terminals.built.borrow()["t"][0].row();
        let _ = rt.state.sent();
        rt.update(move |_, tx| tx.set_font_families(mono, sans));
        rt.frame(0.1);
        rt.frame(0.1);
        assert!(rt.state.terminals.cell.width > cell.width);
        assert!(rt.state.terminals.screens["t"].size.cols < size.cols, "fewer of them fit");
        assert!(rt.state.sent().iter().any(|m| m["type"] == "terminal.resize"), "and the shell hears");
        assert!(!std::rc::Rc::ptr_eq(&row, &rt.state.terminals.built.borrow()["t"][0].row()), "a kept row would draw in the old font");
    }
}
