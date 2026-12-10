use rune::{Color, El, Icon, TextStyle, col, el, icon, row, text};
use std::sync::Mutex;
use rune_kit::Kit;

pub fn diff_changes(k: &Kit, added: u32, removed: u32) -> El {
    let font = TextStyle::new(11.0, 440.0).lh(11.0).tracking(0.05);
    row().gap(8.0).items_center().child(text(format!("+{added}")).font(font).color(k.c.success.fg)).child(text(format!("-{removed}")).font(font).color(k.c.danger.fg))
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

pub struct Segment {
    pub icon: Option<&'static Icon>,
    pub words: Option<&'static str>,
    pub name: &'static str,
}

/// rune-kit's SegmentedControl takes words only, so Comet draws this one.
pub fn segmented<S: 'static>(k: &Kit, name: &str, segments: &[Segment], selected: usize, pick: impl Fn(&mut S, usize) + Clone + 'static) -> El {
    let c = &k.c;
    let outline = |e: El, color: Color| e.box_shadow(rune::Shadow { spread: 0.5, color, ..Default::default() });
    let items = segments.iter().enumerate().map(|(i, segment)| {
        let on = i == selected;
        let ink = if on { c.text_base } else { c.text_muted };
        let pick = pick.clone();
        let item = row()
            .key(format!("segment{i}"))
            .role("radio")
            .checked(on)
            .label(segment.name)
            .position_in_set(i + 1, segments.len())
            .h(28.0)
            .px(12.0)
            .gap(6.0)
            .center()
            .radius(6.0)
            .on_press(move |s: &mut S| pick(s, i))
            .children(segment.icon.map(|mark| icon(mark, crate::icons::SIZE).color(ink)))
            .children(segment.words.map(|words| text(words).font(TextStyle { line_height: 13.0, ..k.ty.ui }).color(ink)));
        if on { outline(item.fill(c.bg_base), c.border_strong) } else { item }
    });
    outline(row().role("radiogroup").label(name.to_owned()).h(28.0).items_center().radius(6.0).fill(c.layer_01), c.border_base).children(items)
}
