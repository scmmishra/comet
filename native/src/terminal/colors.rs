
use crate::theme::TerminalColors;
use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paint {
    Foreground,
    Background,
    Named(u8),
    Rgb(Rgb),
}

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

pub fn of_theme(theme: &TerminalColors, index: usize) -> Rgb {
    let rgb = |c: rune::Color| {
        let part = |v: f32| (rune::color::srgb_encode(v) * 255.0).round() as u8;
        Rgb { r: part(c.r), g: part(c.g), b: part(c.b) }
    };
    match index {
        0..16 => rgb(theme.named[index]),
        16..256 => xterm(index as u8),
        i if i == NamedColor::Background as usize => rgb(theme.bg),
        _ => rgb(theme.fg),
    }
}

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
