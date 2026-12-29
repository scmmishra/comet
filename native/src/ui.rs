use crate::format::grouped;
use rune::{Color, El, Icon, TextStyle, col, el, icon, row, text};
use std::sync::Mutex;
use rune_kit::Kit;

pub fn diff_changes(k: &Kit, added: u32, removed: u32) -> El {
    let font = TextStyle::new(11.0, 440.0).lh(11.0).tracking(0.05);
    row().gap(8.0).items_center().child(text(format!("+{}", grouped(added.into()))).font(font).color(k.c.success.fg)).child(text(format!("-{}", grouped(removed.into()))).font(font).color(k.c.danger.fg))
}

/// `@opencode/ui`'s ProgressCircle: a 2 point ring, its arc in the muted text colour on a `layer-04`
/// track. rune-kit's draws both in its muted icon colour, so Comet draws its own.
pub fn progress_circle(k: &Kit, value: f32, size: f32, label: &str) -> El {
    el().role("progressbar")
        .label(label.to_owned())
        .size(size, size)
        .child(icon(&RING, size).absolute(0.0, 0.0).color(k.c.layer_04))
        .child(icon(arc(value), size).absolute(0.0, 0.0).color(k.c.text_muted))
}

static RING: Icon = Icon { name: "comet-progress-ring", view: 16.0, body: r#"<circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2" fill="none"/>"# };

fn arc(value: f32) -> &'static Icon {
    static ARCS: Mutex<Vec<Option<&'static Icon>>> = Mutex::new(Vec::new());
    let step = (value.clamp(0.0, 1.0) * 50.0).round() as usize;
    let mut arcs = ARCS.lock().unwrap_or_else(|e| e.into_inner());
    arcs.resize(51, None);
    if let Some(arc) = arcs[step] {
        return arc;
    }
    let angle = step as f32 / 50.0 * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
    let (x, y) = (8.0 + 6.0 * angle.cos(), 8.0 + 6.0 * angle.sin());
    let body = match step {
        0 => String::new(),
        50 => RING.body.to_owned(),
        _ => format!(r#"<path d="M8 2A6 6 0 {} 1 {x:.3} {y:.3}" stroke="currentColor" stroke-width="2" fill="none"/>"#, u8::from(step > 25)),
    };
    let name: &'static str = Box::leak(format!("comet-progress-arc-{step}").into_boxed_str());
    let arc: &'static Icon = Box::leak(Box::new(Icon { name, view: 16.0, body: Box::leak(body.into_boxed_str()) }));
    arcs[step] = Some(arc);
    arc
}

/// What stands in for content that is not there: a title, why, and the button that goes on.
pub fn notice(k: &Kit, title: &str, reason: Option<&str>, button: El) -> El {
    col()
        .items_center()
        .gap(6.0)
        .max_w(420.0)
        .child(text(title.to_owned()).font(crate::theme::medium(14.0)).color(k.c.text_base))
        .children(reason.map(|reason| text(reason.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap()))
        .child(button)
}

/// A plugin row's badge needs tints such as blue and orange, which rune-kit's Badge variants do not have.
pub fn tinted_badge(label: impl Into<String>, fill: Color, ink: Color) -> El {
    row()
        .h(16.0)
        .px(4.0)
        .radius(2.0)
        .items_center()
        .fill(fill)
        .child(text(label.into()).font(TextStyle::new(11.0, 530.0).lh(11.0).tracking(0.05)).color(ink))
}

/// rune-kit's raised surface takes a brighter border and its own radius.
pub fn popover(k: &Kit, content: El) -> El {
    const RADIUS: f32 = 4.875;
    // The border takes a point of room in CSS, which Rune's does not.
    let surface = col().radius(RADIUS).fill(k.c.layer_02).border(1.0, crate::theme::outline(k.dark)).padding(1.0).child(content);
    k.elevate(surface, &k.elevation.md)
}

/// A row's shortcut as one word, such as ⌘T, as T3 Code prints it: a ghost Keybind's keys with no gap
/// between them, which rune-kit's Keybind does not offer.
pub fn shortcut(keys: &str, k: &Kit) -> El {
    text(rune::Chord::parse(keys).expect("a shortcut").label()).font(rune::TextStyle::new(11.0, 530.0).lh(14.0).tracking(0.05)).color(k.c.text_faint).px(1.0)
}
