//! The thread's minimap, after T3 Code: a mark per message the
//! user sent, evenly spaced down a rail in the thread's left gutter. A mark is darker while its turn is on
//! screen. Marks near the pointer grow, the nearest previews the message and the start of the agent's answer,
//! and a click jumps to it. A wide gutter shows the minimap all the time, and a narrow one on hover.

use crate::protocol::ThreadItem;
use crate::shell::Comet;
use crate::threads::Thread;
use rune::{El, col, el, text};
use rune_kit::Kit;

/// What a mark previews: a message the user sent, and the start of the agent's final answer to it.
#[derive(Debug, PartialEq)]
struct Preview {
    text: String,
    answer: Option<String>,
}

/// The fewest messages a thread needs before its minimap shows.
const MIN_MARKS: usize = 2;
/// The gap between marks.
const SPACING: f32 = 8.0;
/// The rail leaves this much of the session's height free, `calc(100vh - 18rem)`.
const RAIL_SPARE: f32 = 288.0;
/// A gutter at least this wide shows the minimap all the time.
const PERSISTENT_GUTTER: f32 = 48.0;
/// The rail sits this far into the gutter.
const RAIL_LEFT: f32 = 12.0;
/// The preview's width, `w-80`.
const PREVIEW_WIDTH: f32 = 320.0;

/// How much of a text the preview reads, which fills its three lines.
const PREVIEW_CHARS: usize = 400;

/// The preview of the mark at `index`: its message, with the last text the agent wrote before the next one. The
/// marks are the thread's messages. A turn the agent started itself gets no mark.
fn preview(thread: &Thread, index: usize) -> Option<Preview> {
    let start = *thread.messages().get(index)?;
    let end = thread.messages().get(index + 1).copied().unwrap_or(thread.items.len());
    let line = |text: &str| crate::format::one_line(&text.chars().take(PREVIEW_CHARS).collect::<String>());
    let ThreadItem::User { text, .. } = &thread.items[start] else { return None };
    let message = line(text);
    let answer = thread.items[start..end].iter().rev().find_map(|item| match item {
        ThreadItem::Text { text, .. } => Some(line(text)),
        _ => None,
    });
    Some(Preview { text: if message.is_empty() { "User message".into() } else { message }, answer })
}

/// The mark nearest a point down the rail, given as a fraction of its height.
fn mark_at(fraction: f32, count: usize) -> usize {
    ((fraction.clamp(0.0, 1.0) * (count - 1) as f32).round() as usize).min(count - 1)
}

/// The marks of the turns on screen, and the minimap's pointer, which the view reads.
#[derive(Default)]
pub struct Minimap {
    on_screen: Vec<usize>,
    active: Option<usize>,
}

impl Minimap {
    /// Takes the rows of `thread` on screen, and says whether other marks are on screen than before. A turn is on
    /// screen when its message's row is.
    pub fn shows(&mut self, thread: &Thread, rows: std::ops::Range<usize>) -> bool {
        let mark = |id: &str| thread.place_of(id).and_then(|place| thread.messages().binary_search(&place).ok());
        let on_screen: Vec<usize> = thread.rows.get(rows).into_iter().flatten().filter_map(|row| mark(row.id())).collect();
        let changed = self.on_screen != on_screen;
        self.on_screen = on_screen;
        changed
    }
}

/// The minimap of `tab`, in a gutter `gutter` wide, over a thread `height` tall.
pub fn minimap(s: &Comet, tab: &str, thread: &Thread, gutter: f32, height: f32, k: &Kit) -> Option<El> {
    let count = thread.messages().len();
    if count < MIN_MARKS || gutter < RAIL_LEFT {
        return None;
    }
    let rail_height = ((count - 1) as f32 * SPACING).min(height - RAIL_SPARE).max(SPACING);
    let top_of = |i: usize| i as f32 / (count - 1) as f32 * rail_height;
    let active = s.minimap.active;
    let strip = (gutter - RAIL_LEFT).clamp(0.0, 40.0);
    let rail_marks = (0..count).map(|i| {
        let distance = active.map(|a| a.abs_diff(i));
        let scale = match distance {
            Some(0) => 1.0,
            Some(1) => 0.667,
            Some(2) => 0.417,
            _ => 0.333,
        };
        let on_screen = s.minimap.on_screen.contains(&i);
        let alpha = if distance == Some(0) || on_screen { 0.6 } else { 0.25 };
        el().absolute(0.0, top_of(i) - 1.0).size(24.0 * scale, 2.0).radius(1.0).fill(k.c.text_faint.alpha(alpha))
    });
    let preview = active.and_then(|i| preview(thread, i)).map(|preview| {
        let y = match active {
            Some(0) => 0.0,
            Some(i) if i == count - 1 => -1.0,
            _ => -0.5,
        };
        col()
            .absolute(32.0, top_of(active.unwrap_or(0)) + y * 64.0)
            .w(PREVIEW_WIDTH)
            .padding(12.0)
            .radius(12.0)
            .fill(k.c.layer_01.alpha(0.95))
            .child(text(preview.text).font(k.ty.body_medium).color(k.c.text_base).truncate())
            .children(preview.answer.map(|a| text(a).font(k.ty.body).color(k.c.text_faint).wrap().max_lines(3).mt(4.0)))
    });
    let press_tab = tab.to_owned();
    let hit = el()
        .key("minimap-rail")
        .w(if active.is_some() { 352.0 } else { strip })
        .h(rail_height)
        .role("button")
        .label("Jump to a message")
        .on_pointer_move_local(move |s: &mut Comet, p, tx| {
            let next = Some(mark_at(p.y / rail_height, count));
            if s.minimap.active != next {
                s.minimap.active = next;
            } else {
                tx.live_only();
            }
        })
        .on_hover_change(|s: &mut Comet, hovered, _| {
            if !hovered {
                s.minimap.active = None;
            }
        })
        .on_press_tx(move |s: &mut Comet, tx| {
            let mark = s.minimap.active.zip(s.threads.get(&press_tab)).and_then(|(i, thread)| Some(thread.items[*thread.messages().get(i)?].id()));
            if let Some(id) = mark {
                tx.scroll_key_to(crate::thread_view::row_key(&press_tab, id), 0.0);
            }
        })
        .child(el().absolute(12.0, 0.0).size(1.0, rail_height).fill(k.c.border_base.alpha(0.15)))
        .children(rail_marks)
        .children(preview);
    let rail = el().pin(Some(RAIL_LEFT), Some((height - rail_height) / 2.0), None, None).child(hit);
    let shown = col().key("minimap").pin(Some(0.0), Some(0.0), None, Some(0.0)).w(72.0).child(rail);
    Some(if gutter >= PERSISTENT_GUTTER { shown } else { shown.hover_group().group_opacity(0.0, 1.0) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str, text: &str, self_started: bool) -> ThreadItem {
        ThreadItem::User { id: id.into(), text: text.into(), images: vec![], at: None, steered: false, waiting: false, self_started }
    }

    #[test]
    fn a_mark_per_message_with_the_last_answer_before_the_next() {
        let reply = |id: &str, text: &str| ThreadItem::Text { id: id.into(), text: text.into(), done: true, at: None, interrupted: false };
        let long = format!("Done,  fixed. {}", "word ".repeat(1000));
        let mut threads = crate::threads::Threads::default();
        threads.history("t", vec![user("u1", "Fix  the\nform", false), reply("x1", "first"), reply("x2", "Done,  fixed."), user("u2", "A task ended", true), user("u3", "  ", false), reply("x3", &long)], None);
        let thread = threads.get("t").unwrap();
        assert_eq!(thread.messages(), [0, 4]);
        assert_eq!(preview(thread, 0), Some(Preview { text: "Fix the form".into(), answer: Some("Done, fixed.".into()) }));
        let last = preview(thread, 1).unwrap();
        assert_eq!(last.text, "User message");
        assert!(last.answer.is_some_and(|a| a.starts_with("Done, fixed. word") && a.len() < PREVIEW_CHARS), "it reads only the start of a long answer");
        assert_eq!(preview(thread, 2), None);
        assert_eq!(mark_at(0.49, 3), 1);
        assert_eq!(mark_at(2.0, 3), 2);
        threads.apply("t", crate::protocol::ThreadEvent::ItemsRemove { ids: vec!["x1".into()] });
        threads.apply("t", crate::protocol::ThreadEvent::Item { item: user("u4", "More", false) });
        threads.apply("t", crate::protocol::ThreadEvent::Item { item: user("u4", "More", false) });
        assert_eq!(threads.get("t").unwrap().messages(), [0, 3, 5]);
    }
}
