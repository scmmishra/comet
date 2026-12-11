use crate::shell::{Comet, CoreState};
use rune::{Color, El, col, el, row, text};
use rune_kit::{ButtonVariant, Kit, Placement, popover};

const BUTTON_KEY: &str = "core-status-button";
const DOT: f32 = 6.0;

pub fn button(s: &Comet, k: &Kit, layer: &mut Vec<El>) -> El {
    let (label, color) = trigger_label(s, k);
    let button = row()
        .key(BUTTON_KEY)
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .items_center()
        .radius(k.radius.md)
        .hover(k.c.hover)
        .fill(if s.core_popover_open { k.c.hover } else { Color::TRANSPARENT })
        .role("button")
        .label("Core status")
        .expanded(s.core_popover_open)
        .on_press(|s: &mut Comet| s.core_popover_open = !s.core_popover_open)
        .child(el().w(DOT).h(DOT).radius(DOT / 2.0).fill(dot_color(s, k)))
        .child(text(label).font(crate::theme::text(12.0)).color(color));
    if s.core_popover_open {
        let body = crate::ui::popover(k, popover_body(s, k)).modal(true, |s: &mut Comet| s.core_popover_open = false);
        layer.push(popover::anchored(k, body, BUTTON_KEY, Placement::BottomEnd, 8.0));
    }
    button
}

fn draining(s: &Comet) -> bool {
    s.core_status.as_ref().is_some_and(|st| st.draining)
}

fn active_turns(s: &Comet) -> u32 {
    s.core_status.as_ref().map_or(0, |st| st.active_turns)
}

fn dot_color(s: &Comet, k: &Kit) -> Color {
    match &s.status {
        CoreState::Ready if draining(s) => k.c.warning.fg,
        CoreState::Ready => k.c.success.fg,
        CoreState::Starting | CoreState::Reconnecting { .. } => k.c.warning.fg,
        CoreState::Stopped => k.c.text_faint,
        CoreState::Incompatible(_) | CoreState::Failed(_) => k.c.danger.fg,
    }
}

fn trigger_label(s: &Comet, k: &Kit) -> (String, Color) {
    let label = match &s.status {
        CoreState::Ready if draining(s) => "Stopping…".to_owned(),
        CoreState::Ready if active_turns(s) > 0 => format!("{} active", active_turns(s)),
        CoreState::Ready => return ("Core".to_owned(), k.c.text_faint),
        CoreState::Reconnecting { .. } => "Reconnecting…".to_owned(),
        CoreState::Stopped => "Core stopped".to_owned(),
        CoreState::Starting => "Starting…".to_owned(),
        CoreState::Incompatible(_) => "Version mismatch".to_owned(),
        CoreState::Failed(_) => "Core error".to_owned(),
    };
    (label, k.c.text_muted)
}

fn status_text(s: &Comet) -> &'static str {
    match &s.status {
        CoreState::Ready if draining(s) => "Draining",
        CoreState::Ready => "Connected",
        CoreState::Starting => "Starting…",
        CoreState::Reconnecting { .. } => "Reconnecting…",
        CoreState::Stopped => "Stopped",
        CoreState::Incompatible(_) => "Version mismatch",
        CoreState::Failed(_) => "Error",
    }
}

fn popover_body(s: &Comet, k: &Kit) -> El {
    let header = row()
        .w_full()
        .items_center()
        .child(text("Comet Core").font(crate::theme::medium(13.0)).color(k.c.text_base).grow(1.0))
        .child(text(status_text(s)).font(crate::theme::text(12.0)).color(k.c.text_muted));
    let reason = match &s.status {
        CoreState::Incompatible(reason) | CoreState::Failed(reason) | CoreState::Reconnecting { reason, .. } => Some(text(reason.clone()).font(crate::theme::text(12.0)).color(k.c.text_faint).wrap()),
        _ => None,
    };
    col().key("core-status-popover").w(260.0).padding(12.0).gap(8.0).child(header).children(details(s, k)).children(reason).children(actions(s, k))
}

fn details(s: &Comet, k: &Kit) -> Vec<El> {
    let mut rows = Vec::new();
    if let Some(host) = s.core_hostname() {
        rows.push(kv_row("Host", host.to_owned(), k));
    }
    if let Some(info) = s.core_info.as_ref().filter(|i| !i.core_version.is_empty()) {
        rows.push(kv_row("Version", format!("v{}", info.core_version), k));
    }
    if let Some(status) = &s.core_status {
        rows.push(kv_row("PID", status.pid.to_string(), k));
        rows.push(kv_row("Active turns", status.active_turns.to_string(), k));
        rows.push(kv_row("Clients", status.clients.to_string(), k));
    }
    rows
}

fn actions(s: &Comet, k: &Kit) -> Option<El> {
    let action = |words: &str, variant: ButtonVariant, key: &str, press: fn(&mut Comet)| {
        crate::theme::small_button(words)
            .variant(variant)
            .on_press(move |s: &mut Comet| {
                s.core_popover_open = false;
                press(s);
            })
            .build(k)
            .key(key)
    };
    let stop_now = |words: &str, variant| action(words, variant, "core-stop-now", |s| s.stop_core(false));
    let buttons = match &s.status {
        CoreState::Ready if draining(s) => vec![text("Will stop once active turns finish.").font(crate::theme::text(12.0)).color(k.c.text_faint).wrap().grow(1.0), stop_now("Stop now", ButtonVariant::Danger)],
        CoreState::Ready if active_turns(s) > 0 => vec![action("Stop when idle", ButtonVariant::Ghost, "core-stop-idle", |s| s.stop_core(true)), stop_now("Stop now", ButtonVariant::Danger)],
        CoreState::Ready => vec![stop_now("Stop Core", ButtonVariant::Ghost)],
        CoreState::Stopped => vec![action("Start Core", ButtonVariant::Contrast, "core-popover-start", Comet::start_core)],
        CoreState::Reconnecting { .. } => vec![action("Retry now", ButtonVariant::Ghost, "core-popover-retry", |s| s.retry_core())],
        CoreState::Starting | CoreState::Incompatible(_) | CoreState::Failed(_) => return None,
    };
    Some(row().w_full().gap(6.0).items_center().justify_end().pt(4.0).children(buttons))
}

fn kv_row(label: &str, value: String, k: &Kit) -> El {
    row().w_full().items_center().child(text(label.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_muted).grow(1.0)).child(text(value).font(crate::theme::text(12.0)).color(k.c.text_base))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{CoreInfo, CoreStatus};
    use crate::keyboard::tests::{click, sent, settle};
    use crate::shell::view;
    use rune::{Env, Runtime};

    fn runtime(status: CoreState, active_turns: u32) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = status;
        s.core_info = Some(CoreInfo { hostname: "studio.local".into(), core_version: "0.4.2".into(), ..Default::default() });
        s.core_status = Some(CoreStatus { pid: 4242, version: "0.4.2".into(), started_at: 0.0, active_turns, clients: 1, draining: false });
        let mut rt = Runtime::new(s, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        settle(&mut rt);
        let _ = rt.state.sent();
        rt
    }

    fn open(rt: &mut Runtime<Comet>) {
        click(rt, BUTTON_KEY);
        assert!(rt.state.core_popover_open);
        assert!(rt.find("core-status-popover").is_some());
    }

    fn texts(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    #[test]
    fn an_idle_core_stops_now() {
        let mut rt = runtime(CoreState::Ready, 0);
        assert!(texts(&rt).contains(&"Core".to_owned()));
        open(&mut rt);
        let shown = texts(&rt);
        for words in ["studio.local", "v0.4.2", "4242", "Connected", "Stop Core"] {
            assert!(shown.contains(&words.to_owned()), "missing {words}");
        }
        assert!(rt.find("core-stop-idle").is_none());
        click(&mut rt, "core-stop-now");
        assert!(!rt.state.core_popover_open);
        let sent = sent(&rt, "core.stop");
        assert_eq!(sent.len(), 1);
        assert_ne!(sent[0]["whenIdle"], true);
    }

    #[test]
    fn a_busy_core_can_stop_when_idle() {
        let mut rt = runtime(CoreState::Ready, 2);
        assert!(texts(&rt).contains(&"2 active".to_owned()));
        open(&mut rt);
        assert!(texts(&rt).contains(&"Stop when idle".to_owned()));
        assert!(texts(&rt).contains(&"Stop now".to_owned()));
        assert!(rt.find("core-stop-now").is_some());
        click(&mut rt, "core-stop-idle");
        assert!(!rt.state.core_popover_open);
        let sent = sent(&rt, "core.stop");
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["whenIdle"], true);
    }

    #[test]
    fn a_stopped_core_starts_again() {
        let mut rt = runtime(CoreState::Stopped, 0);
        assert!(texts(&rt).contains(&"Core stopped".to_owned()));
        open(&mut rt);
        assert!(rt.find("core-stop-now").is_none());
        click(&mut rt, "core-popover-start");
        assert!(!rt.state.core_popover_open);
        assert_eq!(rt.state.status, CoreState::Starting);
    }
}
