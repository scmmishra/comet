//! The cursor: its shape, its colour and its blink.

use super::cell::Cell;
use super::rows::{Look, cursor_paint, cursor_row};
use crate::terminal::{Cursor, Screen};
use alacritty_terminal::vte::ansi::CursorShape;
use rune::{El, Live, Tx, el};
use std::rc::Rc;

/// The bar's width and the underline's height, in points.
const BAR: f32 = 1.5;
const UNDERLINE: f32 = 2.0;
/// The outline the cursor is while the terminal has no keyboard.
const OUTLINE: f32 = 1.0;
/// How long a blinking cursor shows, and how long it then hides, in seconds.
const HALF: f64 = 0.5;
/// How long it blinks with nothing happening. It then rests, so a Comet left alone stops waking, as Rune's own
/// caret does.
const RESTS_AFTER: f64 = 60.0;

/// The blink of the terminal with the keyboard. It sets the cursor's opacity alone, so no flip builds the view.
pub struct Blink {
    pub opacity: Live<f32>,
    /// The cursor that blinks: its terminal and its cell.
    of: Option<(String, (usize, usize))>,
    /// When it last started, with the cursor showing.
    since: f64,
}

impl Default for Blink {
    fn default() -> Blink {
        Blink { opacity: Live::new(1.0), of: None, since: 0.0 }
    }
}

impl Blink {
    /// Shows or hides the cursor as of now, and asks to be woken for the next flip. A cursor that moved shows again
    /// at once.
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

/// The cursor, over the grid. Without the keyboard it is an outline, whatever its shape.
pub fn cursor(screen: &Screen, look: Look, has_keyboard: bool, blink: &Blink) -> Option<El> {
    let at = screen.cursor?;
    let Cell { width, height, .. } = look.cell;
    let row = &screen.rows[at.row];
    let color = look.color(cursor_paint(row, at, look));
    let whole = width * at.cols as f32;
    let shape = match at.shape {
        _ if !has_keyboard => el().size(whole, height).border(OUTLINE, color),
        CursorShape::Beam => el().size(BAR, height).fill(color),
        CursorShape::Underline => el().absolute(0.0, height - UNDERLINE).size(whole, UNDERLINE).fill(color),
        _ => block(row, at, look),
    };
    Some(el().absolute(super::PAD + at.col as f32 * width, at.row as f32 * height).size(whole, height).live_opacity(&blink.opacity).child(shape).a11y_hidden())
}

/// The block, with the character under it drawn again in a colour that reads on it.
fn block(row: &crate::terminal::Row, at: Cursor, look: Look) -> El {
    let Cell { width, height, .. } = look.cell;
    rune::grid(at.cols as u16, width, height, vec![Rc::new(cursor_row(row, at, look))]).size(width * at.cols as f32, height)
}
