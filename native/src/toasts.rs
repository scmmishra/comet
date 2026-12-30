use crate::shell::Comet;
use rune::{El, Tx, icon};
use rune_kit::{Kit, Toast, ToastRegion};
use rune_theme_opencode::icons as ic;
use std::time::{Duration, Instant};

pub const SHOWN_FOR: Duration = Duration::from_secs(5);

struct Item {
    id: u64,
    message: String,
    detail: Option<String>,
    error: bool,
    at: Instant,
    /// Since when the pointer is on it, which stops its time.
    held: Option<Instant>,
}

impl Item {
    fn left(&self) -> Option<Duration> {
        SHOWN_FOR.checked_sub(self.held.unwrap_or_else(Instant::now) - self.at).filter(|left| !left.is_zero())
    }
}

#[derive(Default)]
pub struct Toasts {
    items: Vec<Item>,
    next: u64,
    shown: Vec<u64>,
}

impl Toasts {
    pub fn show(&mut self, message: impl Into<String>, error: bool) {
        self.push(message.into(), None, error);
    }

    pub fn error(&mut self, message: String, detail: Option<String>) {
        self.push(message, detail, true);
    }

    fn push(&mut self, message: String, detail: Option<String>, error: bool) {
        self.next += 1;
        self.items.push(Item { id: self.next, message, detail, error, at: Instant::now(), held: None });
    }

    pub fn shows(&self, message: &str) -> bool {
        self.items.iter().any(|t| t.message == message && t.left().is_some())
    }

    #[cfg(test)]
    pub fn age(&mut self, by: Duration) {
        self.items.iter_mut().for_each(|t| t.at -= by);
    }

    #[cfg(test)]
    pub fn messages(&self) -> Vec<&str> {
        self.items.iter().map(|t| t.message.as_str()).collect()
    }

    fn hold(&mut self, id: u64, over: bool) {
        let Some(item) = self.items.iter_mut().find(|t| t.id == id) else { return };
        if over {
            item.held.get_or_insert_with(Instant::now);
        } else if let Some(since) = item.held.take() {
            item.at += since.elapsed();
        }
    }

    pub fn poll(&mut self, tx: &mut Tx) -> bool {
        self.items.retain(|t| t.left().is_some());
        if let Some(next) = self.items.iter().filter(|t| t.held.is_none()).filter_map(Item::left).min() {
            tx.wake_after(next);
        }
        let shown: Vec<u64> = self.items.iter().map(|t| t.id).collect();
        let changed = shown != self.shown;
        if changed {
            self.shown = shown;
            tx.animated();
        }
        changed
    }
}

pub fn region(s: &Comet, k: &Kit) -> Option<El> {
    if s.toasts.items.is_empty() {
        return None;
    }
    let toasts = s.toasts.items.iter().map(|t| {
        let id = t.id;
        let toast = Toast::new(format!("toast-{id}"), t.message.clone()).closable().on_close(move |s: &mut Comet| s.toasts.items.retain(|x| x.id != id));
        let toast = if t.error { toast.lead(icon(&ic::CIRCLE_EXCLAMATION, 16.0).color(k.c.danger.fg)) } else { toast };
        let toast = match &t.detail {
            Some(detail) => toast.description(detail.clone()),
            None => toast,
        };
        crate::keyboard::returning(toast.build(k)).on_hover_change(move |s: &mut Comet, over, tx| {
            s.toasts.hold(id, over);
            tx.live_only();
        })
    });
    Some(toasts.fold(ToastRegion::new(), |region, t| region.toast(t)).build(k))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_toast_waits_while_the_pointer_is_on_it() {
        let mut toasts = Toasts::default();
        toasts.show("Saved", false);
        let ago = |seconds: u64| Instant::now() - Duration::from_secs(seconds);
        toasts.items[0].at = ago(20);
        toasts.items[0].held = Some(ago(17));
        assert!(toasts.shows("Saved"), "it was up for 3 of its 5 seconds when the pointer came");
        toasts.hold(1, false);
        let left = toasts.items[0].left().unwrap();
        assert!(left > Duration::from_millis(1500) && left <= Duration::from_secs(2), "{left:?}");
        toasts.items[0].at -= left;
        assert!(!toasts.shows("Saved"));
    }
}
