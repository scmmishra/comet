//! The colours of a terminal's cells. A cell names its colour, and the view reads the theme's colour of that
//! name as it draws, so a theme change needs nothing from the terminal.

use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

/// A cell's colour.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paint {
    /// The theme's text colour.
    Foreground,
    /// The theme's ground.
    Background,
    /// One of the 16 colours a theme names.
    Named(u8),
    /// A colour of the program's own, or one of xterm's 240 after the 16.
    Rgb(Rgb),
}

/// A cell's colour as the program set it. A program can also redefine a colour, which `colors` holds.
pub fn paint(colors: &Colors, color: Color) -> Paint {
    let defined = |index: usize, paint: Paint| colors[index].map_or(paint, Paint::Rgb);
    match color {
        Color::Spec(rgb) => Paint::Rgb(rgb),
        Color::Indexed(i) => defined(i as usize, if i < 16 { Paint::Named(i) } else { Paint::Rgb(xterm(i)) }),
        Color::Named(named) if (named as usize) < 16 => defined(named as usize, Paint::Named(named as u8)),
        Color::Named(NamedColor::Background) => defined(NamedColor::Background as usize, Paint::Background),
        Color::Named(_) => defined(NamedColor::Foreground as usize, Paint::Foreground),
    }
}

/// xterm's colours past the 16 named: a 6×6×6 cube, then 24 greys.
pub fn xterm(i: u8) -> Rgb {
    if i < 232 {
        let n = i.saturating_sub(16);
        let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
        Rgb { r: level(n / 36), g: level(n / 6 % 6), b: level(n % 6) }
    } else {
        let v = 8 + (i - 232) * 10;
        Rgb { r: v, g: v, b: v }
    }
}
