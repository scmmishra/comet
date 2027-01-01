
use crate::shell::Comet;
use crate::terminal::{Button, Mouse, Spot, mouse_bytes};
use rune::{Key, Mods, Phase, PointerButton, Tx, WheelEvent};

const EDGE_STEP: f64 = 0.05;
const EDGE_LINES: f32 = 10.0;

pub struct Edge {
    pub id: String,
    at: (f32, f32),
    past: f32,
    due: Option<f64>,
}

impl Comet {
    pub(super) fn terminal_drag(&mut self, id: &str, phase: Phase, (x, y): (f32, f32), clicks: u32, button: PointerButton, mods: Mods) {
        if phase == Phase::Up {
            self.terminals.edge = None;
        }
        let spot = self.terminals.spot(x, y);
        let host = self.core_info.as_ref().map(|c| c.hostname.as_str());
        let Some(screen) = self.terminals.screens.get_mut(id) else {
            if phase == Phase::Up {
                self.terminals.pressed = None;
            }
            return;
        };
        let tracks = screen.mode().mouse;
        let tracking = tracks && !mods.shift;
        let event = match (phase, self.terminals.pressed) {
            (Phase::Down, _) if tracking => Button::of(button).map(Mouse::Press),
            (Phase::Move, Some(pressed)) => Some(Mouse::Drag(pressed)),
            (Phase::Up, Some(pressed)) => Some(Mouse::Release(pressed)),
            _ if button != PointerButton::Primary => return,
            (Phase::Down, _) if mods.shift && !tracks && screen.has_selection() => return screen.select_to(spot),
            (Phase::Down, _) if mods.alt => return screen.select_block_from(spot),
            (Phase::Down, _) => return screen.select_from(spot, clicks, host),
            (Phase::Move, _) => {
                screen.select_to(spot);
                return self.drag_past_edge(id, x, y);
            }
            (Phase::Up, _) => {
                screen.end_selecting();
                self.terminals.edge = None;
                return;
            }
        };
        let Some(event) = event else { return };
        self.terminals.pressed = match event {
            Mouse::Press(button) | Mouse::Drag(button) => Some(button),
            _ => None,
        };
        self.report_mouse(id, event, spot, mods);
    }

    fn drag_past_edge(&mut self, id: &str, x: f32, y: f32) {
        let Some(screen) = self.terminals.screens.get(id) else { return };
        let height = screen.size.rows as f32 * self.terminals.cell.height;
        let due = self.terminals.edge.take().map(|edge| edge.due);
        let past = if y < 0.0 { y } else { (y - height).max(0.0) };
        if past != 0.0 {
            self.terminals.edge = Some(Edge { id: id.to_owned(), at: (x, y), past, due: due.flatten() });
        }
    }

    pub(super) fn scroll_at_edge(&mut self, tx: &mut Tx) -> bool {
        let Some(edge) = &mut self.terminals.edge else { return false };
        if !tx.window_visible() || !self.terminals.screens.contains_key(&edge.id) {
            self.terminals.edge = None;
            return false;
        }
        let now = tx.clock();
        let due = *edge.due.get_or_insert(now);
        if now < due {
            tx.wake_at(due);
            return false;
        }
        edge.due = Some(now + EDGE_STEP);
        tx.wake_at(now + EDGE_STEP);
        let (id, (x, y), past) = (edge.id.clone(), edge.at, edge.past);
        let lines = (past.abs() / self.terminals.cell.height).ceil().min(EDGE_LINES) as i32;
        let spot = self.terminals.spot(x, y);
        self.scroll_terminal(&id, if past < 0.0 { lines } else { -lines });
        if let Some(screen) = self.terminals.screens.get_mut(&id) {
            screen.select_to(spot);
        }
        true
    }

    pub(super) fn terminal_hover(&mut self, id: &str, x: f32, y: f32) {
        let spot = self.terminals.spot(x, y);
        if self.terminals.pressed.is_none() {
            self.report_mouse(id, Mouse::Move, spot, Mods::default());
        }
    }

    pub(super) fn terminal_wheel(&mut self, id: &str, e: &WheelEvent) {
        let line = self.terminals.cell.height;
        // macOS turns a mouse's wheel sideways while Shift is held.
        let moved = if e.mods.shift && e.dy == 0.0 { e.dx } else { e.dy };
        let travel = self.terminals.wheel.entry(id.to_owned()).or_default();
        *travel += moved;
        let lines = (*travel / line).trunc();
        *travel -= lines * line;
        if lines != 0.0 {
            self.wheel_lines(id, lines as i32, e.x, e.y, e.mods);
        }
    }

    fn wheel_lines(&mut self, id: &str, lines: i32, x: f32, y: f32, mods: Mods) {
        let spot = self.terminals.spot(x, y);
        let Some(screen) = self.terminals.screens.get(id) else { return };
        let mode = screen.mode();
        if mode.mouse && !mods.shift {
            let event = if lines > 0 { Mouse::WheelUp } else { Mouse::WheelDown };
            for _ in 0..lines.unsigned_abs() {
                self.terminals.reported = None;
                self.report_mouse(id, event, spot, mods);
            }
        } else if mode.alt_screen && mode.alt_scroll {
            let key = if lines > 0 { Key::Up } else { Key::Down };
            let bytes = screen.key_bytes(&key, Mods::default()).unwrap_or_default().repeat(lines.unsigned_abs() as usize);
            self.send_terminal_input(id, bytes.as_bytes());
        } else {
            self.scroll_terminal(id, lines);
        }
    }

    fn report_mouse(&mut self, id: &str, event: Mouse, spot: Spot, mods: Mods) {
        let Some(screen) = self.terminals.screens.get(id) else { return };
        let cell = (spot.col.min(screen.size.cols - 1), spot.row.min(screen.size.rows - 1));
        if matches!(event, Mouse::Drag(_) | Mouse::Move) && self.terminals.reported == Some(cell) {
            return;
        }
        if let Some(data) = mouse_bytes(screen.mode(), event, cell.0, cell.1, mods) {
            self.terminals.reported = Some(cell);
            self.send_terminal_input(id, data.as_bytes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::{comet, sent};
    use super::super::PAD;

    fn at(col: usize, row: usize) -> (f32, f32) {
        (PAD + col as f32 * 10.0 + 2.0, row as f32 * 20.0 + 10.0)
    }

    #[test]
    fn a_program_that_tracks_the_mouse_hears_the_press_and_shift_still_selects() {
        let mut s = comet(b"one two\x1b[?1000h\x1b[?1006h");
        let (x, y) = at(2, 1);
        s.terminal_drag("t", Phase::Down, (x, y), 1, PointerButton::Primary, Mods::default());
        s.terminal_drag("t", Phase::Up, (x, y), 1, PointerButton::Primary, Mods::default());
        assert_eq!(sent(&s), ["\x1b[<0;3;2M", "\x1b[<0;3;2m"]);
        let shift = Mods { shift: true, ..Mods::default() };
        let (x0, y0) = at(0, 0);
        let (x1, y1) = at(3, 0);
        s.terminal_drag("t", Phase::Down, (x0, y0), 1, PointerButton::Primary, shift);
        s.terminal_drag("t", Phase::Move, (x1, y1), 1, PointerButton::Primary, shift);
        s.terminal_drag("t", Phase::Up, (x1, y1), 1, PointerButton::Primary, shift);
        assert!(sent(&s).is_empty(), "Shift selects instead of reporting");
        assert_eq!(s.terminals.screens["t"].selected_text().as_deref(), Some("one"));
    }

    #[test]
    fn a_drag_reports_each_new_cell_once() {
        let mut s = comet(b"\x1b[?1002h\x1b[?1006h");
        let points = [at(1, 0), at(1, 0), at(2, 0)];
        s.terminal_drag("t", Phase::Down, (points[0].0, points[0].1), 1, PointerButton::Primary, Mods::default());
        for (x, y) in &points[1..] {
            s.terminal_drag("t", Phase::Move, (*x, *y), 1, PointerButton::Primary, Mods::default());
        }
        assert_eq!(sent(&s), ["\x1b[<0;2;1M", "\x1b[<32;3;1M"]);
    }

    #[test]
    fn the_wheel_scrolls_back_or_sends_arrows_to_a_full_screen_program() {
        let mut s = comet(b"");
        let (x, y) = at(0, 0);
        s.wheel_lines("t", 2, x, y, Mods::default());
        assert!(sent(&s).is_empty(), "the shell's own screen scrolls back");
        s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?1049h");
        s.wheel_lines("t", 2, x, y, Mods::default());
        s.wheel_lines("t", -1, x, y, Mods::default());
        assert_eq!(sent(&s), ["\x1b[A\x1b[A", "\x1b[B"]);
    }

    #[test]
    fn another_button_reaches_a_program_that_tracks_the_mouse_and_nothing_else() {
        let drag = |s: &mut Comet, button, mods| {
            for (phase, (x, y)) in [(Phase::Down, at(0, 0)), (Phase::Move, at(2, 0)), (Phase::Up, at(2, 0))] {
                s.terminal_drag("t", phase, (x, y), 1, button, mods);
            }
        };
        let shift = Mods { shift: true, ..Mods::default() };
        let mut s = comet(b"one two");
        drag(&mut s, PointerButton::Primary, Mods::default());
        for button in [PointerButton::Middle, PointerButton::Secondary, PointerButton::Back] {
            drag(&mut s, button, Mods::default());
        }
        s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?1002h\x1b[?1006h");
        drag(&mut s, PointerButton::Secondary, shift);
        assert!(sent(&s).is_empty());
        assert!(s.terminals.screens["t"].selected_text().is_some(), "the selection stays");
        drag(&mut s, PointerButton::Secondary, Mods::default());
        assert_eq!(sent(&s), ["\x1b[<2;1;1M", "\x1b[<34;3;1M", "\x1b[<2;3;1m"]);
        drag(&mut s, PointerButton::Other(9), Mods::default());
        assert!(sent(&s).is_empty() && s.terminals.pressed.is_none());
    }

    #[test]
    fn rune_gives_the_terminal_a_right_press_only_while_the_program_tracks_the_mouse() {
        let mut rt = super::super::tests::running(b"");
        let right_click = |rt: &mut rune::Runtime<Comet>| {
            rt.secondary_down(50.0, 30.0);
            rt.secondary_up(50.0, 30.0);
            rt.frame(0.1);
            sent(&rt.state)
        };
        assert!(right_click(&mut rt).is_empty());
        rt.update(|s, _| s.terminal_output("t", "\x1b[?1000h\x1b[?1006h"));
        rt.frame(0.1);
        assert_eq!(right_click(&mut rt).len(), 2, "the press and its release");
    }

    #[test]
    fn shift_and_the_wheel_scroll_back_over_a_program_that_tracks_the_mouse() {
        for (dx, dy) in [(0.0, 20.0), (20.0, 0.0)] {
            let mut s = comet("line\r\n".repeat(20).as_bytes());
            s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?1000h\x1b[?1006hlast");
            let shift = Mods { shift: true, ..Mods::default() };
            s.terminal_wheel("t", &WheelEvent::new(dx, dy).mods(shift));
            assert!(sent(&s).is_empty());
            assert_eq!(s.terminals.screens["t"].shown().cursor, None, "the last line is below the screen");
        }
    }

    #[test]
    fn wheel_travel_of_one_terminal_moves_no_other() {
        let mut s = comet(b"\x1b[?1000h\x1b[?1006h");
        let mut other = crate::terminal::Screen::new(crate::terminal::Size { cols: 20, rows: 5 });
        other.feed(b"\x1b[?1000h\x1b[?1006h");
        s.terminals.screens.insert("u".into(), other);
        s.terminal_wheel("t", &WheelEvent::new(0.0, 15.0));
        s.terminal_wheel("u", &WheelEvent::new(0.0, 15.0));
        assert!(sent(&s).is_empty());
        s.terminal_wheel("t", &WheelEvent::new(0.0, 5.0));
        assert_eq!(sent(&s), ["\x1b[<64;1;1M"]);
        s.terminals.keep(&[]);
        assert!(s.terminals.wheel.is_empty());
    }

    fn at_once(s: &mut Comet, phase: Phase, (x, y): (f32, f32), mods: Mods) {
        s.terminal_drag("t", phase, (x, y), 1, PointerButton::Primary, mods);
    }

    #[test]
    fn shift_and_a_click_move_the_selection_s_end_and_option_selects_a_block() {
        let mut s = comet(b"one two\r\nred tan");
        let text = |s: &Comet| s.terminals.screens["t"].selected_text();
        let (none, shift, alt) = (Mods::default(), Mods { shift: true, ..Mods::default() }, Mods { alt: true, ..Mods::default() });
        for (phase, col) in [(Phase::Down, 0), (Phase::Move, 2), (Phase::Up, 2)] {
            at_once(&mut s, phase, at(col, 0), none);
        }
        assert_eq!(text(&s).as_deref(), Some("on"));
        at_once(&mut s, Phase::Down, at(3, 1), shift);
        at_once(&mut s, Phase::Up, at(3, 1), shift);
        assert_eq!(text(&s).as_deref(), Some("one two\nred"));
        for (phase, col, row) in [(Phase::Down, 1, 0), (Phase::Move, 3, 1), (Phase::Up, 3, 1)] {
            at_once(&mut s, phase, at(col, row), alt);
        }
        assert_eq!(text(&s).as_deref(), Some("ne\ned"));
        s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?1000h\x1b[?1006h");
        at_once(&mut s, Phase::Down, at(0, 0), alt);
        assert_eq!(sent(&s), ["\x1b[<8;1;1M"], "a program that tracks the mouse has Option");
    }

    #[test]
    fn a_drag_held_past_the_edge_scrolls_until_it_ends() {
        let mut rt = super::super::tests::running("line\r\n".repeat(20).as_bytes());
        let offset = |rt: &rune::Runtime<Comet>| rt.state.terminals.screens["t"].history().offset;
        rt.frame(0.1);
        rt.update(|s, _| at_once(s, Phase::Down, at(3, 2), Mods::default()));
        rt.update(|s, _| at_once(s, Phase::Move, (PAD, -5.0), Mods::default()));
        rt.frame(0.0);
        assert_eq!(offset(&rt), 1);
        rt.frame(0.06);
        assert_eq!(offset(&rt), 2, "with the pointer at rest");
        assert_eq!(rt.state.terminals.screens["t"].selected_text().unwrap().lines().count(), 6, "the press was in the fourth row");
        rt.update(|s, _| at_once(s, Phase::Up, (PAD, -5.0), Mods::default()));
        rt.frame(0.06);
        assert_eq!(offset(&rt), 2);
    }

    #[test]
    fn reconnect_missing_screen_and_hidden_window_clear_edge_drag() {
        let mut rt = super::super::tests::running("line\r\n".repeat(20).as_bytes());
        rt.frame(0.1);
        rt.update(|s, _| at_once(s, Phase::Down, at(3, 2), Mods::default()));
        rt.update(|s, _| at_once(s, Phase::Move, (PAD, -5.0), Mods::default()));
        assert!(rt.state.terminals.edge.is_some());
        rt.update(|s, _| s.terminals.on_reconnect());
        assert!(rt.state.terminals.edge.is_none());

        rt.update(|s, _| s.terminals.edge = Some(Edge { id: "t".into(), at: (PAD, -5.0), past: -5.0, due: None }));
        rt.update(|s, _| at_once(s, Phase::Up, (PAD, -5.0), Mods::default()));
        assert!(rt.state.terminals.edge.is_none());

        let mut hidden = super::super::tests::running("line\r\n".repeat(20).as_bytes());
        hidden.set_live_visible(false);
        hidden.state.terminals.edge = Some(Edge { id: "t".into(), at: (PAD, -5.0), past: -5.0, due: None });
        hidden.frame(0.1);
        assert!(hidden.state.terminals.edge.is_none());
        hidden.schedule_pending_wakes();
        assert!(hidden.wake_deadline().is_none(), "hidden window schedules no wake for edge drag");
    }

    #[test]
    fn window_blur_clears_edge_drag_but_preserves_pressed_mouse_release() {
        let mut s = comet(b"\x1b[?1000h\x1b[?1006h");
        let (x, y) = at(2, 1);
        s.terminal_drag("t", Phase::Down, (x, y), 1, PointerButton::Primary, Mods::default());
        assert_eq!(sent(&s), ["\x1b[<0;3;2M"]);
        s.terminals.edge = Some(Edge { id: "t".into(), at: (PAD, -5.0), past: -5.0, due: None });
        s.terminals_window_focus(false);
        assert!(s.terminals.edge.is_none());
        assert!(s.terminals.pressed.is_some());
        s.terminal_drag("t", Phase::Up, (x, y), 1, PointerButton::Primary, Mods::default());
        assert_eq!(sent(&s), ["\x1b[<0;3;2m"]);
        assert!(s.terminals.pressed.is_none());
    }
}
