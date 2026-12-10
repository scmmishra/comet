use super::cell::Cell;
use super::rows::{Look, cursor_paint, cursor_row};
use crate::terminal::{Cursor, Shown};
use alacritty_terminal::vte::ansi::CursorShape;
use rune::{El, Live, Tx, el};
use std::rc::Rc;

const BAR: f32 = 1.5;
const UNDERLINE: f32 = 2.0;
const OUTLINE: f32 = 1.0;
const HALF: f64 = 0.5;
const RESTS_AFTER: f64 = 60.0;

pub struct Blink {
    pub opacity: Live<f32>,
    of: Option<(String, (usize, usize))>,
    since: f64,
}

impl Default for Blink {
    fn default() -> Blink {
        Blink { opacity: Live::new(1.0), of: None, since: 0.0 }
    }
}

impl Blink {
    pub fn poll(&mut self, of: Option<(String, (usize, usize))>, tx: &mut Tx) {
        let now = tx.clock();
        if self.of != of {
            (self.of, self.since) = (of, now);
        }
        let halves = ((now - self.since) / HALF + 1e-6).floor();
        let blinking = self.of.is_some() && halves * HALF < RESTS_AFTER;
        let opacity = if blinking && halves % 2.0 == 1.0 { 0.0 } else { 1.0 };
        if self.opacity.get() != opacity {
            self.opacity.set(opacity);
        }
        if blinking {
            tx.wake_at(self.since + (halves + 1.0) * HALF);
        }
    }
}

pub fn cursor(shown: &Shown, look: Look, in_use: bool, blink: &Blink) -> Option<El> {
    let at = shown.cursor?;
    let Cell { width, height, .. } = look.cell;
    let row = &shown.rows[at.row];
    let color = look.color(cursor_paint(row, at, look));
    let whole = width * at.cols as f32;
    let shape = match at.shape {
        _ if !in_use => el().size(whole, height).border(OUTLINE, color),
        CursorShape::Beam => el().size(BAR, height).fill(color),
        CursorShape::Underline => el().absolute(0.0, height - UNDERLINE).size(whole, UNDERLINE).fill(color),
        _ => block(row, at, look),
    };
    Some(el().absolute(super::PAD + at.col as f32 * width, at.row as f32 * height).size(whole, height).live_opacity(&blink.opacity).child(shape).a11y_hidden())
}

fn block(row: &crate::terminal::Row, at: Cursor, look: Look) -> El {
    let Cell { width, height, .. } = look.cell;
    rune::grid(at.cols as u16, width, height, vec![Rc::new(cursor_row(row, at, look))]).size(width * at.cols as f32, height)
}
