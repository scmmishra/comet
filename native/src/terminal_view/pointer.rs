//! The pointer over a terminal: selecting, scrolling, and what a program that tracks the mouse hears.

use crate::protocol::ClientMessage;
use crate::shell::Comet;
use crate::terminal::{Mouse, Spot, key_bytes, mouse_bytes};
use alacritty_terminal::term::TermMode;
use rune::{Key, Mods, Phase};

impl Comet {
    /// A press and drag selects text: by characters, or by words and lines after a double or triple click.
    /// A program that tracks the mouse hears the press instead, unless Shift is held, as in xterm.
    pub(super) fn terminal_drag(&mut self, id: &str, phase: Phase, x: f32, y: f32, clicks: u32, mods: Mods) {
        let spot = self.terminals.spot(x, y);
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        let tracking = screen.mode().intersects(TermMode::MOUSE_MODE) && !mods.shift;
        let event = match phase {
            Phase::Down if tracking => Mouse::Press,
            Phase::Move | Phase::Up if self.terminals.pressed => if phase == Phase::Up { Mouse::Release } else { Mouse::Drag },
            Phase::Down => return screen.select_from(spot, clicks),
            Phase::Move => return screen.select_to(spot),
            Phase::Up => return screen.drop_empty_selection(),
        };
        self.terminals.pressed = event != Mouse::Release;
        self.report_mouse(id, event, spot, mods);
    }

    /// The pointer over the terminal, for a program that tracks every move.
    pub(super) fn terminal_hover(&mut self, id: &str, x: f32, y: f32) {
        let spot = self.terminals.spot(x, y);
        if !self.terminals.pressed {
            self.report_mouse(id, Mouse::Move, spot, Mods::default());
        }
    }

    /// The wheel scrolls back through the output. A program that tracks the mouse hears it instead, and a
    /// full-screen program such as `less` gets arrow keys, as xterm's alternate scroll sends.
    pub(super) fn terminal_wheel(&mut self, id: &str, lines: i32, x: f32, y: f32, mods: Mods) {
        let spot = self.terminals.spot(x, y);
        let Some(screen) = self.terminals.screens.get_mut(id) else { return };
        let mode = screen.mode();
        if mode.intersects(TermMode::MOUSE_MODE) {
            let event = if lines > 0 { Mouse::WheelUp } else { Mouse::WheelDown };
            for _ in 0..lines.unsigned_abs() {
                self.terminals.reported = None;
                self.report_mouse(id, event, spot, mods);
            }
        } else if mode.contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL) {
            let key = if lines > 0 { Key::Up } else { Key::Down };
            let bytes = key_bytes(&key, false, false, mode.contains(TermMode::APP_CURSOR)).unwrap_or_default().repeat(lines.unsigned_abs() as usize);
            self.tell(ClientMessage::TerminalInput { id: id.to_owned(), data: bytes });
        } else {
            screen.scroll(lines);
        }
    }

    /// Sends a pointer event to the program, when it tracks that kind. A move reports only a new cell.
    fn report_mouse(&mut self, id: &str, event: Mouse, spot: Spot, mods: Mods) {
        let Some(screen) = self.terminals.screens.get(id) else { return };
        let cell = (spot.col.min(screen.size.cols - 1), spot.row.min(screen.size.rows - 1));
        if matches!(event, Mouse::Drag | Mouse::Move) && self.terminals.reported == Some(cell) {
            return;
        }
        if let Some(data) = mouse_bytes(screen.mode(), event, cell.0, cell.1, mods) {
            self.terminals.reported = Some(cell);
            self.tell(ClientMessage::TerminalInput { id: id.to_owned(), data });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::{comet, sent};
    use super::super::PAD;

    /// The middle of a cell, in the terminal's own points.
    fn at(col: usize, row: usize) -> (f32, f32) {
        (PAD + col as f32 * 10.0 + 2.0, row as f32 * 20.0 + 10.0)
    }

    #[test]
    fn a_program_that_tracks_the_mouse_hears_the_press_and_shift_still_selects() {
        let mut s = comet(b"one two\x1b[?1000h\x1b[?1006h");
        let (x, y) = at(2, 1);
        s.terminal_drag("t", Phase::Down, x, y, 1, Mods::default());
        s.terminal_drag("t", Phase::Up, x, y, 1, Mods::default());
        assert_eq!(sent(&s), ["\x1b[<0;3;2M", "\x1b[<0;3;2m"]);
        let shift = Mods { shift: true, ..Mods::default() };
        let (x0, y0) = at(0, 0);
        let (x1, y1) = at(3, 0);
        s.terminal_drag("t", Phase::Down, x0, y0, 1, shift);
        s.terminal_drag("t", Phase::Move, x1, y1, 1, shift);
        s.terminal_drag("t", Phase::Up, x1, y1, 1, shift);
        assert!(sent(&s).is_empty(), "Shift selects instead of reporting");
        assert_eq!(s.terminals.screens["t"].selected_text().as_deref(), Some("one"));
    }

    #[test]
    fn a_drag_reports_each_new_cell_once() {
        let mut s = comet(b"\x1b[?1002h\x1b[?1006h");
        let points = [at(1, 0), at(1, 0), at(2, 0)];
        s.terminal_drag("t", Phase::Down, points[0].0, points[0].1, 1, Mods::default());
        for (x, y) in &points[1..] {
            s.terminal_drag("t", Phase::Move, *x, *y, 1, Mods::default());
        }
        assert_eq!(sent(&s), ["\x1b[<0;2;1M", "\x1b[<32;3;1M"]);
    }

    #[test]
    fn the_wheel_scrolls_back_or_sends_arrows_to_a_full_screen_program() {
        let mut s = comet(b"");
        let (x, y) = at(0, 0);
        s.terminal_wheel("t", 2, x, y, Mods::default());
        assert!(sent(&s).is_empty(), "the shell's own screen scrolls back");
        s.terminals.screens.get_mut("t").unwrap().feed(b"\x1b[?1049h");
        s.terminal_wheel("t", 2, x, y, Mods::default());
        s.terminal_wheel("t", -1, x, y, Mods::default());
        assert_eq!(sent(&s), ["\x1b[A\x1b[A", "\x1b[B"]);
    }
}
