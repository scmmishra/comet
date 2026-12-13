use super::ghostty::{GHOSTTY_STYLE_COLOR_PALETTE, GHOSTTY_STYLE_COLOR_RGB, GhosttyColorRgb, GhosttyStyleColor};
use super::vt::Colors;
use crate::theme::TerminalColors;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl From<GhosttyColorRgb> for Rgb {
    fn from(GhosttyColorRgb { r, g, b }: GhosttyColorRgb) -> Rgb {
        Rgb { r, g, b }
    }
}

// The theme's colours stay named, so the view draws them in the theme it has, until the program sets its own.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paint {
    Foreground,
    Background,
    Named(u8),
    Rgb(Rgb),
}

// What `color` is drawn in, or None for the terminal's own colour, which `of_ground` names.
pub fn paint(colors: &Colors, color: GhosttyStyleColor) -> Option<Paint> {
    // SAFETY: the tag names the union's field that is set.
    match color.tag {
        GHOSTTY_STYLE_COLOR_RGB => Some(Paint::Rgb(unsafe { color.value.rgb }.into())),
        GHOSTTY_STYLE_COLOR_PALETTE => {
            let i = unsafe { color.value.palette } as usize;
            let set = colors.palette[i] != colors.default_palette[i];
            Some(if i < 16 && !set { Paint::Named(i as u8) } else { Paint::Rgb(colors.palette[i].into()) })
        }
        _ => None,
    }
}

pub fn foreground(colors: &Colors) -> Paint {
    if colors.fg.0 != colors.fg.1 { Paint::Rgb(colors.fg.0.into()) } else { Paint::Foreground }
}

pub fn background(colors: &Colors) -> Paint {
    if colors.bg.0 != colors.bg.1 { Paint::Rgb(colors.bg.0.into()) } else { Paint::Background }
}

// The foreground, the background and the 16 named colours of the theme, as the shim takes them.
pub fn host_rgb(theme: &TerminalColors) -> [u8; 54] {
    let part = |v: f32| (rune::color::srgb_encode(v) * 255.0).round() as u8;
    let mut rgb = [0u8; 54];
    for (i, color) in [theme.fg, theme.bg].iter().chain(&theme.named).enumerate() {
        rgb[3 * i..3 * i + 3].copy_from_slice(&[part(color.r), part(color.g), part(color.b)]);
    }
    rgb
}
