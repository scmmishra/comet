//! The window's tabs: 210 point tabs with the
//! project's mark, the title in 12 point text, and a spinner while the agent works or a dot for what the user has
//! not seen, and a close button
//! on the active tab and the one under the pointer. Rune's TabStrip sets its titles in the kit's
//! medium weight and shrinks its tabs to fit, so Comet draws its own.

use crate::shell::{Comet, tab_mark};
use crate::threads::{Thread, ThreadState};
use crate::workspace::Place;
use rune::{Anim, Color, Drag, El, Phase, Tx, el, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Spinner};
use rune_theme_opencode::icons as ic;

const TAB_WIDTH: f32 = 210.0;
const TAB_HEIGHT: f32 = 32.0;
const TAB_RADIUS: f32 = 8.0;
/// The space between tabs, and around the strip.
pub const GAP: f32 = 4.0;
/// How far a pressed tab moves before it drags. A press that moves less stays a click.
const DRAG_THRESHOLD: f32 = 4.0;
/// The distance from one tab's start to the next.
const PITCH: f32 = TAB_WIDTH + GAP;
/// The title fades out over its last fifth when it runs long, as `.comet-fade-end` masks it.
const TITLE_FADE: f32 = 30.0;

/// The room a thread's state takes in its tab, and the dot in it.
const MARK: f32 = 14.0;
const DOT: f32 = 7.0;

/// The tab being dragged, and the tab the strip last scrolled to.
#[derive(Default)]
pub struct TabBar {
    drag: Option<TabDrag>,
    /// Whether a tab is pressed, from the button going down until it comes up.
    pressed: bool,
    shown: Option<String>,
}

/// A tab dragged along the strip. The tabs keep their order until the drop: the dragged tab
/// follows the pointer and the tabs it passes step aside, as Rune's TabStrip does.
#[derive(Clone, Debug, PartialEq)]
struct TabDrag {
    id: String,
    /// The tab's place at the press.
    from: usize,
    /// The place it takes if it is dropped now.
    to: usize,
    /// How far the pointer moved along the strip, held to the strip's ends.
    dx: f32,
}

impl TabDrag {
    /// How far the tab at `index` sits from its place: the dragged tab with the pointer, and the
    /// tabs between its place and its target one pitch toward the gap it left.
    fn shift(&self, index: usize) -> f32 {
        let (from, to) = (self.from, self.to);
        if index == from {
            self.dx
        } else if from < index && index <= to {
            -PITCH
        } else if to <= index && index < from {
            PITCH
        } else {
            0.0
        }
    }
}

/// Keeps the active tab in sight: a tab opened, reopened or chosen past the strip's edge scrolls in.
pub fn follow_active(s: &mut Comet, tx: &mut Tx) {
    // A pressed tab stays under the pointer.
    if s.workspace.active != s.tab_bar.shown && !s.tab_bar.pressed {
        s.tab_bar.shown = s.workspace.active.clone();
        if let Some(id) = &s.tab_bar.shown {
            tx.scroll_into_view_in("tabs", format!("tab-{id}"));
        }
    }
}

/// A thread's state at the end of its tab: the spinner, or a dot in its place.
fn mark(state: ThreadState, k: &Kit) -> El {
    let dot = |color| el().size(MARK, MARK).center().child(el().size(DOT, DOT).radius(DOT / 2.0).fill(color));
    match state {
        ThreadState::Waiting => dot(k.c.warning.fg),
        ThreadState::Working => Spinner::new().size(MARK).color(k.c.text_accent).build(k),
        ThreadState::Finished => dot(k.c.icon_muted),
    }
}

/// What a screen reader says of a thread's state, after the tab's title.
fn words(state: ThreadState) -> &'static str {
    match state {
        ThreadState::Waiting => "waiting for you",
        ThreadState::Working => "working",
        ThreadState::Finished => "finished",
    }
}

/// The strip of tabs and the new tab button, for the window's title bar.
pub fn tab_bar(s: &Comet, k: &Kit) -> El {
    let w = &s.workspace;
    // Settings show in place of the active tab, so while they are open no tab is marked active.
    let shown = w.active.as_deref().filter(|_| w.settings_page.is_none());
    let dragging = s.tab_bar.drag.as_ref();
    // While the model picker is open, ⌘1 to ⌘9 pick models, so the tabs show no numbers.
    let numbered = s.tab_numbers.shown() && !s.digits_pick_models();
    let tabs = w.tabs.iter().enumerate().map(|(index, tab)| {
        let active = shown == Some(tab.id.as_str());
        let state = s.threads.get(&tab.id).and_then(Thread::state);
        let close_id = tab.id.clone();
        let middle_id = tab.id.clone();
        let close = IconButton::new(&ic::XMARK_SMALL)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Close tab")
            .on_press_tx(move |s: &mut Comet, tx: &mut Tx| s.close_tab_in(&close_id, tx))
            .build(k)
            // Tab does not stop at each tab's, as in Rune's TabStrip. ⌘W closes a tab from the keyboard.
            .focusable(false)
            .preserve_focus_on_press(true)
            .key(format!("close-{}", tab.id));
        let close = row().absolute(TAB_WIDTH - 20.0 - 6.0, (TAB_HEIGHT - 20.0) / 2.0).child(close);
        let close = if active { close } else { close.group_opacity(0.0, 1.0) };
        let title = text(tab.title.clone())
            .font(crate::theme::text(12.0))
            .color(if active { k.c.text_base } else { k.c.text_faint })
            .truncate_fade_width(TITLE_FADE / 12.0)
            .grow(1.0)
            .min_w(0.0);
        let body = row()
            .w_full()
            .h_full()
            .gap(8.0)
            .items_center()
            .pl(8.0)
            .pr(28.0)
            .child(tab_mark(s, &tab.project, crate::workspace::tab_number(index), numbered, k))
            .child(title)
            .children(state.map(|state| mark(state, k)));
        let id = tab.id.clone();
        let lifted = dragging.is_some_and(|d| d.id == tab.id);
        let mut slot = row()
            .key(format!("tab-{}", tab.id))
            .w(TAB_WIDTH)
            .h(TAB_HEIGHT)
            .radius(TAB_RADIUS)
            .hover_group()
            .role("tab")
            .checked(active)
            .label(match state {
                Some(state) => format!("{}, {}", tab.title, words(state)),
                None => tab.title.clone(),
            })
            .no_window_drag()
            // A press of the tab in front leaves the keyboard where it is.
            .preserve_focus_on_press(true)
            .opacity(if lifted { 0.7 } else { 1.0 })
            // Tabs step aside on a quick spring while a tab drags. A drop, and tabs that open,
            // close or move otherwise, reflow.
            .motion(if dragging.is_some() { rune::tok::motion::SNAP } else { rune::tok::motion::REFLOW })
            .offset(dragging.map_or(0.0, |d| d.shift(index)), 0.0)
            .on_drag(move |s: &mut Comet, d: &mut Drag, _: &mut Tx| drag(s, &id, index, d))
            // A middle click closes the tab, as the close button does.
            .on_middle_press(move |s: &mut Comet, tx: &mut Tx| s.close_tab_in(&middle_id, tx))
            .child(body)
            .child(close);
        if lifted {
            // It follows the pointer exactly, over its neighbours.
            slot = slot.raise().offset_motion(Anim::INSTANT);
        }
        slot = if active {
            slot.fill(crate::theme::tab(k.dark)).border(1.0, crate::theme::outline(k.dark))
        } else {
            slot.hover(crate::theme::tab_hover(k.dark))
        };
        slot
    });
    let plus = IconButton::new(&ic::PLUS)
        .control_size(ControlSize::Large)
        .variant(IconButtonVariant::GhostMuted)
        .label("New tab")
        .help("New tab. ⌘-click opens it next to this one.")
        .on_press_tx(|s: &mut Comet, tx: &mut Tx| s.new_session(if s.cmd_held() { Place::Next } else { Place::End }, tx))
        .build(k)
        .key("new-tab")
        .no_window_drag();
    row()
        .key("tabs")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .gap(GAP)
        .px(GAP)
        .items_center()
        .scroll_x()
        .children(tabs)
        .child(plus)
        .child(el().grow(1.0).h_full().fill(Color::TRANSPARENT))
}

/// A press selects the tab as the button goes down, as Rune's TabStrip does, so a tab that drags is the one in
/// front. A press that moves past the threshold drags it along the strip, and a drop moves it to the place it was
/// over. A drag that is cancelled leaves it in front, where it was.
fn drag(s: &mut Comet, id: &str, index: usize, d: &mut Drag) {
    match d.phase {
        Phase::Down => {
            s.tab_bar.pressed = true;
            s.edit(|w| w.show_tab(id));
        }
        Phase::Move => {
            if s.tab_bar.drag.is_none() && d.dx.abs() < DRAG_THRESHOLD {
                return;
            }
            s.tab_bar.drag = Some(follow(index, s.workspace.tabs.len(), id, d.dx));
        }
        Phase::Up => {
            s.tab_bar.pressed = false;
            let Some(drag) = s.tab_bar.drag.take().filter(|_| !d.cancelled()) else { return };
            // A tab opened or closed during the drag leaves `from` stale, so find the tab again.
            if let Some(from) = s.workspace.tabs.iter().position(|t| t.id == drag.id) {
                let to = drag.to.min(s.workspace.tabs.len().saturating_sub(1));
                s.edit(|w| w.reorder(from, to));
            }
        }
    }
}

/// The drag of the tab at `from`, among `count` tabs, `dx` from the press. The tab takes the place
/// of each tab it passes the middle of.
fn follow(from: usize, count: usize, id: &str, dx: f32) -> TabDrag {
    let last = count.saturating_sub(1);
    let dx = dx.clamp(-(from as f32) * PITCH, last.saturating_sub(from) as f32 * PITCH);
    let to = (from as f32 + (dx / PITCH).round()).clamp(0.0, last as f32) as usize;
    TabDrag { id: id.to_owned(), from, to, dx }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_between_the_place_and_the_target_step_aside() {
        let d = follow(1, 5, "t", 1.6 * PITCH);
        assert_eq!(d.to, 3);
        let shifts: Vec<f32> = (0..5).map(|i| d.shift(i)).collect();
        assert_eq!(shifts, [0.0, 1.6 * PITCH, -PITCH, -PITCH, 0.0]);
        let d = follow(3, 5, "t", -1.4 * PITCH);
        assert_eq!(d.to, 2, "a tab moves once it passes the middle of the next");
        assert_eq!(d.shift(2), PITCH);
    }

    #[test]
    fn the_dragged_tab_stays_inside_the_strip() {
        let d = follow(1, 3, "t", -5.0 * PITCH);
        assert_eq!((d.to, d.dx), (0, -PITCH));
        let d = follow(1, 3, "t", 5.0 * PITCH);
        assert_eq!((d.to, d.dx), (2, PITCH));
    }

    use crate::keyboard::tests::{press, run, settle, window};
    use rune::{PointerButton, Runtime};

    fn active(rt: &Runtime<Comet>) -> &str {
        rt.state.workspace.active.as_deref().unwrap()
    }

    fn down(rt: &mut Runtime<Comet>, key: &str) -> (f32, f32) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} shows"));
        rt.pointer_down(x, y);
        settle(rt);
        (x, y)
    }

    #[test]
    fn a_tab_shows_as_the_button_goes_down() {
        let mut rt = window();
        let (x, y) = down(&mut rt, "tab-u");
        assert_eq!(active(&rt), "u");
        rt.pointer_up(x, y);
        settle(&mut rt);
        assert_eq!(rt.presented_focus_key(), Some("composer-input"));
        run(&mut rt, crate::shell::commands::settings);
        let (x, y) = down(&mut rt, "tab-u");
        assert_eq!(rt.state.workspace.settings_page, None, "the tab behind Settings shows too");
        rt.pointer_up(x, y);
        settle(&mut rt);
        down(&mut rt, "tab-u");
        assert_eq!(rt.presented_focus_key(), Some("composer-input"), "a press of the tab in front takes nothing");
    }

    #[test]
    fn a_drag_moves_the_tab_it_showed_and_a_cancelled_one_moves_none() {
        for cancelled in [false, true] {
            let mut rt = window();
            let (x, y) = down(&mut rt, "tab-u");
            rt.pointer_move(x - PITCH, y);
            settle(&mut rt);
            if cancelled {
                press(&mut rt, rune::Key::Escape);
            }
            rt.pointer_up(x - PITCH, y);
            settle(&mut rt);
            assert_eq!(active(&rt), "u");
            let first = if cancelled { "t" } else { "u" };
            assert_eq!(rt.state.workspace.tabs[0].id, first);
        }
    }

    #[test]
    fn the_close_button_and_the_other_buttons_show_no_tab() {
        let mut rt = window();
        let (x, y) = down(&mut rt, "close-u");
        assert_eq!(active(&rt), "t");
        rt.pointer_up(x, y + 100.0);
        settle(&mut rt);
        assert_eq!((active(&rt), rt.state.workspace.tabs.len()), ("t", 2));
        for button in [PointerButton::Secondary, PointerButton::Middle] {
            let (x, y) = rt.find("tab-u").unwrap();
            rt.button_down(x, y, button);
            settle(&mut rt);
            assert_eq!((active(&rt), rt.state.workspace.tabs.len()), ("t", 2));
            rt.button_up(x, y, button);
            settle(&mut rt);
            assert_eq!(active(&rt), "t");
        }
        assert_eq!(rt.state.workspace.tabs.len(), 1, "the middle click closed it");
    }

    #[test]
    fn a_tab_cut_off_at_the_strip_s_edge_stays_under_the_pointer_until_the_button_is_up() {
        let mut rt = window();
        for _ in 0..8 {
            run(&mut rt, crate::shell::commands::new_session);
        }
        let bar = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("tabs")).unwrap().rect;
        let edge = rt.elements().into_iter().find(|e| e.key.as_deref().is_some_and(|k| k.starts_with("tab-")) && e.rect[0] < bar[0] && e.rect[0] + e.rect[2] > bar[0] + 40.0).expect("a tab cut off on the left");
        let key = edge.key.unwrap();
        let at = bar[0] + 20.0;
        rt.pointer_down(at, 20.0);
        settle(&mut rt);
        assert_eq!(format!("tab-{}", active(&rt)), key);
        let place = |rt: &Runtime<Comet>| rt.presented(&key).unwrap().0[0];
        assert!((place(&rt) - edge.rect[0]).abs() < 1.0, "it stays");
        rt.pointer_up(at, 20.0);
        settle(&mut rt);
        assert!(place(&rt) >= bar[0] - 1.0, "then it scrolls into sight");
    }

    #[test]
    fn a_tab_says_that_it_waits_works_or_finished_until_it_shows() {
        use crate::core::Event;
        use serde_json::json;
        let mut rt = window();
        let tell = |rt: &mut Runtime<Comet>, event: serde_json::Value| {
            let message = json!({ "type": "session.event", "tabId": "u", "event": event });
            crate::keyboard::tests::get(rt, Event::Message(serde_json::from_value(message).unwrap()));
        };
        let says = |rt: &Runtime<Comet>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("tab-u")).unwrap().label.unwrap();
        let request = |answered: bool| json!({ "kind": "item", "item": { "type": "permission", "id": "p", "requestId": "p", "tool": "Bash", "kind": "command", "detail": "ls", "allowSession": false, "answered": answered } });
        let title = says(&rt);
        tell(&mut rt, json!({ "kind": "status", "busy": true }));
        assert_eq!(says(&rt), format!("{title}, working"));
        tell(&mut rt, request(false));
        assert_eq!(says(&rt), format!("{title}, waiting for you"));
        tell(&mut rt, request(true));
        assert_eq!(says(&rt), format!("{title}, working"));
        tell(&mut rt, json!({ "kind": "status", "busy": false }));
        assert_eq!(says(&rt), format!("{title}, finished"));
        run(&mut rt, |s, _| s.edit(|w| w.show_tab("u")));
        run(&mut rt, |s, _| s.edit(|w| w.show_tab("t")));
        assert_eq!(says(&rt), title);
        // A task the thread handed on asks after its turn ended, and a turn that ends in front is seen.
        run(&mut rt, |s, _| s.edit(|w| w.show_tab("u")));
        tell(&mut rt, json!({ "kind": "status", "busy": true }));
        tell(&mut rt, json!({ "kind": "status", "busy": false }));
        assert_eq!(says(&rt), title);
        tell(&mut rt, request(false));
        assert_eq!(says(&rt), format!("{title}, waiting for you"));
        tell(&mut rt, json!({ "kind": "items.remove", "ids": ["p"] }));
        assert_eq!(says(&rt), title);
        // Settings cover the tab.
        run(&mut rt, crate::shell::commands::settings);
        tell(&mut rt, json!({ "kind": "status", "busy": true }));
        tell(&mut rt, json!({ "kind": "status", "busy": false }));
        assert_eq!(says(&rt), format!("{title}, finished"));
    }

    #[test]
    fn a_pressed_tab_that_closes_lets_the_strip_follow_again() {
        let mut rt = window();
        let (x, y) = down(&mut rt, "tab-u");
        rt.update(|s, _| s.close_tab("u").unwrap());
        settle(&mut rt);
        rt.pointer_up(x, y);
        settle(&mut rt);
        assert!(!rt.state.tab_bar.pressed);
    }
}
