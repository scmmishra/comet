//! The scroll bar over a terminal's right edge. rune-kit's bar belongs to a viewport that Rune scrolls, and a terminal
//! scrolls by lines in its engine, so this draws the thumb of `ScrollBarStyle::scroll_view` by itself.

use super::PAD;
use crate::shell::Comet;
use crate::terminal::{History, Screen};
use rune::{Drag, El, Phase, Tx, el};
use rune_kit::Kit;

/// The thumb: its width, its shortest length and how far it stays from the ends.
const WIDTH: f32 = 4.0;
const SHORTEST: f32 = 32.0;
const INSET: f32 = 8.0;
/// How long it shows after the user scrolled, in seconds.
const HOLD: f64 = 0.8;

/// What makes a bar show, each with its terminal. While nothing does, a terminal has no thumb.
#[derive(Default)]
pub struct ScrollBar {
    /// The pointer is over the strip it runs in.
    pub over: Option<String>,
    /// It is dragged, from how far back.
    held: Option<(String, usize)>,
    /// The user scrolled, and until when that shows it.
    scrolled: Option<(String, Option<f64>)>,
}

impl ScrollBar {
    /// The user scrolled a terminal.
    pub fn scrolled(&mut self, id: &str) {
        self.scrolled = Some((id.to_owned(), None));
    }

    fn shows(&self, id: &str) -> bool {
        let of = |other: Option<&String>| other.is_some_and(|other| other == id);
        of(self.over.as_ref()) || of(self.held.as_ref().map(|h| &h.0)) || of(self.scrolled.as_ref().map(|s| &s.0))
    }

    /// Hides it a while after the user scrolled. True when that changed what shows.
    pub fn poll(&mut self, tx: &mut Tx) -> bool {
        let Some((_, until)) = &mut self.scrolled else { return false };
        let now = tx.clock();
        let until = *until.get_or_insert(now + HOLD);
        if now < until {
            tx.wake_at(until);
            return false;
        }
        self.scrolled = None;
        true
    }

    pub fn keep(&mut self, listed: impl Fn(&String) -> bool) {
        self.over.take_if(|id| !listed(id));
        self.held.take_if(|(id, _)| !listed(id));
        self.scrolled.take_if(|(id, _)| !listed(id));
    }
}

/// Where the thumb is: its top, its length, and how far it can move.
#[derive(Debug, PartialEq)]
struct Thumb {
    top: f32,
    length: f32,
    travel: f32,
}

impl Thumb {
    fn of(history: History, rows: usize, height: f32) -> Thumb {
        let track = (height - 2.0 * INSET).max(0.0);
        let length = (track * rows as f32 / (rows + history.lines) as f32).max(SHORTEST).min(track);
        let travel = track - length;
        Thumb { top: INSET + travel * (1.0 - history.offset as f32 / history.lines as f32), length, travel }
    }
}

impl Comet {
    /// Scrolls a terminal as the user asks, by `lines`, up when positive.
    pub(super) fn scroll_terminal(&mut self, id: &str, lines: i32) {
        if let Some(screen) = self.terminals.screens.get_mut(id) {
            screen.scroll(lines);
            self.terminals.scroll_bar.scrolled(id);
        }
    }

    /// The thumb follows the pointer, from where the press took it.
    fn drag_thumb(&mut self, id: &str, d: &Drag, travel: f32) {
        let Some(history) = self.terminals.screens.get(id).map(Screen::history) else { return };
        match (d.phase, &self.terminals.scroll_bar.held) {
            (Phase::Down, _) => self.terminals.scroll_bar.held = Some((id.to_owned(), history.offset)),
            (Phase::Move, Some((_, from))) if travel > 0.0 => {
                let to = *from as f32 - d.dy / travel * history.lines as f32;
                self.scroll_terminal(id, to.round() as i32 - history.offset as i32);
            }
            (Phase::Move, _) => {}
            (Phase::Up, _) => self.terminals.scroll_bar.held = None,
        }
    }
}

/// The strip beside the last column, with the thumb while it shows. A terminal without a history has none.
pub fn scroll_bar(s: &Comet, id: &str, screen: &Screen, k: &Kit) -> Option<El> {
    let history = screen.history();
    if history.lines == 0 {
        return None;
    }
    let height = screen.size.rows as f32 * s.terminals.cell.height;
    let hover_id = id.to_owned();
    let strip = el().key("scroll-bar").pin(None, Some(0.0), Some(0.0), None).size(PAD, height).a11y_hidden().on_hover_change(move |s: &mut Comet, over, _| {
        s.terminals.scroll_bar.over = over.then(|| hover_id.clone());
    });
    if !s.terminals.scroll_bar.shows(id) {
        return Some(strip);
    }
    let Thumb { top, length, travel } = Thumb::of(history, screen.size.rows, height);
    let held = s.terminals.scroll_bar.held.is_some();
    // A step stronger than the kit's, which is hard to see on the panel.
    let pill = el().absolute((PAD - WIDTH) / 2.0, 0.0).size(WIDTH, length).radius(WIDTH / 2.0).fill(if held { k.c.text_faint } else { k.c.border_strong }).hover(k.c.text_faint);
    let drag_id = id.to_owned();
    let thumb = el()
        .key("scroll-thumb")
        .absolute(0.0, top)
        .size(PAD, length)
        .cursor(rune::Cursor::Default)
        .preserve_focus_on_press(true)
        .on_drag(move |s: &mut Comet, d: &mut Drag, _| s.drag_thumb(&drag_id, d, travel))
        .child(pill);
    Some(strip.child(thumb))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::running;

    #[test]
    fn the_thumb_shows_how_much_is_above_and_below() {
        let of = |lines, offset| Thumb::of(History { lines, offset }, 10, 216.0);
        assert_eq!(of(10, 0), Thumb { top: 108.0, length: 100.0, travel: 100.0 });
        assert_eq!(of(10, 10).top, 8.0);
        assert_eq!(of(10_000, 0), Thumb { top: 176.0, length: 32.0, travel: 168.0 });
        assert_eq!(Thumb::of(History { lines: 5, offset: 0 }, 1, 10.0).length, 0.0, "no room for it");
    }

    #[test]
    fn it_shows_as_the_user_scrolls_or_points_at_it_and_drags_the_history() {
        let mut rt = running("line\r\n".repeat(50).as_bytes());
        rt.frame(0.1);
        rt.frame(0.1);
        let shows = |rt: &mut rune::Runtime<Comet>, seconds: f64| {
            rt.frame(seconds);
            rt.frame(0.0);
            rt.find("scroll-thumb").is_some()
        };
        assert!(!shows(&mut rt, 0.0), "output shows no bar");
        rt.update(|s, _| s.scroll_terminal("t", 1));
        assert!(shows(&mut rt, 0.0));
        assert!(!shows(&mut rt, 1.0));
        rt.pointer_move(395.0, 100.0);
        assert!(shows(&mut rt, 0.0));
        let (x, y) = rt.find("scroll-thumb").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_move(x, 0.0);
        rt.frame(0.0);
        rt.pointer_up(x, 0.0);
        let history = rt.state.terminals.screens["t"].history();
        assert_eq!(history.offset, history.lines, "the thumb is at the top");
        rt.pointer_move(100.0, 100.0);
        assert!(!shows(&mut rt, 1.0));
    }

    #[test]
    fn a_full_screen_program_has_no_bar() {
        let rt = running("line\r\n".repeat(50).as_bytes());
        assert!(rt.find("scroll-bar").is_some());
        assert!(running(b"a\x1b[?1049h").find("scroll-bar").is_none());
    }
}
