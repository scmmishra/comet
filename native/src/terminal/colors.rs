//! The colours of a terminal's cells.

use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

/// The theme's foreground, which plain text takes. The view draws it in Comet's own colour.
pub const FOREGROUND: Rgb = Rgb { r: 0xe3, g: 0xe4, b: 0xe8 };

/// A cell's colour: the program's own, else the 256-colour palette. None is the default, which the
/// theme draws: the panel for backgrounds, `FOREGROUND` for text.
pub fn resolve(colors: &alacritty_terminal::term::color::Colors, color: Color, foreground: bool) -> Option<Rgb> {
    match color {
        Color::Spec(rgb) => Some(rgb),
        Color::Indexed(i) => Some(colors[i as usize].unwrap_or_else(|| palette(i))),
        Color::Named(NamedColor::Foreground | NamedColor::BrightForeground) if foreground => None,
        Color::Named(NamedColor::Background) => None,
        Color::Named(named) if (named as usize) < 16 => Some(colors[named as usize].unwrap_or_else(|| palette(named as u8))),
        Color::Named(_) => None,
    }
}

/// xterm's 256 colours: the 16 named, a 6×6×6 cube, then 24 greys.
pub fn palette(i: u8) -> Rgb {
    const NAMED: [(u8, u8, u8); 16] = [
        (0x1d, 0x1f, 0x21), (0xe8, 0x77, 0x7e), (0x62, 0xc2, 0x8a), (0xf5, 0xc5, 0x42), (0x6e, 0xa8, 0xfe), (0xc6, 0x8a, 0xf0), (0x5f, 0xc8, 0xd8), (0xc5, 0xc8, 0xc6),
        (0x62, 0x66, 0x6d), (0xff, 0x8f, 0x96), (0x7e, 0xdc, 0xa4), (0xff, 0xd8, 0x6b), (0x8c, 0xbe, 0xff), (0xd8, 0xa4, 0xff), (0x7c, 0xdc, 0xea), (0xff, 0xff, 0xff),
    ];
    let rgb = |(r, g, b)| Rgb { r, g, b };
    match i {
        0..16 => rgb(NAMED[i as usize]),
        16..232 => {
            let n = i - 16;
            let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            rgb((level(n / 36), level(n / 6 % 6), level(n % 6)))
        }
        _ => {
            let v = 8 + (i - 232) * 10;
            rgb((v, v, v))
        }
    }
}
