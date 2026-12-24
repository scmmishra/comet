
use rune::{Color, Icon, Pixels};
use std::cell::RefCell;
use std::collections::HashMap;

macro_rules! glyph {
    ($name:ident, $id:literal, $path:literal) => {
        pub static $name: Icon = Icon { name: $id, view: 16.0, body: concat!(r#"<path d=""#, $path, r#"" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>"#) };
    };
}

glyph!(PULL_REQUEST, "pull-request", "M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5M9 3 7.5 4.5 9 6M5.6 3.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0M5.6 12.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0M13.6 12.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0");
glyph!(GAUGE, "gauge", "M2.5 11a5.5 5.5 0 1 1 11 0M8 11l2.5-3");
glyph!(BOLT, "bolt", "M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z");
glyph!(PLAY, "play", "M5 3.5v9l7.5-4.5z");
glyph!(SPARKLE, "sparkle", "M8 2.5l1.4 4.1 4.1 1.4-4.1 1.4L8 13.5l-1.4-4.1L2.5 8l4.1-1.4z");
glyph!(SUN, "sun", "M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05");
glyph!(MOON, "moon", "M13.5 9.6A5.75 5.75 0 1 1 6.4 2.5a4.6 4.6 0 0 0 7.1 7.1");
glyph!(SHIELD_OFF, "shield-off", "M8 1.5l5 2v4c0 3-2.2 5.3-5 6-2.8-.7-5-3-5-6v-4zM2.5 2.5l11 11");
glyph!(LINEAGE, "lineage", "M3 3h10M7.5 8h5.5M7.5 13h5.5M3.5 5.5V12a1 1 0 0 0 1 1h.75M3.5 8h1.75");

pub static BOLT_FILLED: Icon = Icon { name: "bolt-filled", view: 16.0, body: r#"<path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" fill="currentColor"/>"# };

// Google's Antigravity mark, as Google publishes it. Its colours are blurred shapes under a mask, which only
// the full SVG renderer draws.
pub static ANTIGRAVITY: Icon = Icon::svg("antigravity", include_str!("../../assets/agents/antigravity.svg"));

macro_rules! panel_body {
    ($fill:literal) => {
        concat!(
            r#"<rect x="9.5" y="2.5" width="4" height="11" fill="currentColor" fill-opacity=""#, $fill, r#""/>"#,
            r#"<path d="M2.5 2.5H13.5V13.5H2.5ZM9.5 2.5V13.5" fill="none" stroke="currentColor" stroke-miterlimit="10" stroke-linecap="square"/>"#,
        )
    };
}

pub static PANEL: Icon = Icon { name: "panel", view: 16.0, body: panel_body!("0.16") };
pub static PANEL_OPEN: Icon = Icon { name: "panel-open", view: 16.0, body: panel_body!("1") };

pub fn file_icon(path: &str) -> &'static Icon {
    let icon = rune_theme_opencode::file_icons::file(path);
    if icon.name == "readme" { rune_theme_opencode::file_icons::file("file.md") } else { icon }
}

pub const SIZE: f32 = 15.0;

/// Four times the points a chip draws its icon at, so it stays sharp at any thread text size.
const FILE_IMAGE_SIDE: u32 = 56;

/// A file's icon as an image. A chip in text tints a glyph with one colour, and file icons have their own.
pub fn file_image(path: &str, ink: Color) -> Option<Pixels> {
    thread_local! {
        static DRAWN: RefCell<HashMap<(&'static str, String), Option<Pixels>>> = RefCell::default();
    }
    let icon = file_icon(path);
    let [r, g, b] = [ink.r, ink.g, ink.b].map(|part| (part.clamp(0.0, 1.0) * 255.0).round() as u8);
    let ink = format!("#{r:02x}{g:02x}{b:02x}");
    DRAWN.with_borrow_mut(|drawn| drawn.entry((icon.name, ink)).or_insert_with_key(|(_, ink)| image(icon, ink)).clone())
}

fn image(icon: &Icon, ink: &str) -> Option<Pixels> {
    let view = icon.view;
    let svg = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {view} {view}">{}</svg>"#, icon.body.replace("currentColor", ink));
    let (width, height, rgba) = rune::svg_rgba_with_options(svg.as_bytes(), &rune::SvgRasterOptions::new(FILE_IMAGE_SIDE)).ok()?;
    Some(Pixels::from_rgba(width, height, rgba))
}

pub fn chevron(k: &rune_kit::Kit, open: bool) -> rune::El {
    rune::icon(&rune_theme_opencode::icons::CHEVRON_RIGHT, SIZE).color(k.c.text_faint).rotate(if open { std::f32::consts::FRAC_PI_2 } else { 0.0 }).motion(k.motion.control)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_readme_takes_the_markdown_mark() {
        assert_eq!(super::file_icon("README.md").name, super::file_icon("notes.md").name);
        assert_ne!(super::file_icon("README.md").name, "readme");
    }

    #[test]
    fn a_file_icon_that_takes_the_text_s_colour_is_drawn_again_for_another_colour() {
        let of = |ink| super::file_image("notes.unknown", ink).expect("it draws").signature();
        assert_eq!(of(rune::Color::WHITE), of(rune::Color::WHITE));
        assert_ne!(of(rune::Color::WHITE), of(rune::Color::BLACK));
    }
}
