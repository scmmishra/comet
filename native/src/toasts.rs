use crate::shell::Comet;
use rune::{El, icon};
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
}

#[derive(Default)]
pub struct Toasts {
    items: Vec<Item>,
    next: u64,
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
        self.items.push(Item { id: self.next, message, detail, error, at: Instant::now() });
    }

    pub fn shows(&self, message: &str) -> bool {
        self.items.iter().any(|t| t.message == message && t.at.elapsed() < SHOWN_FOR)
    }

    #[cfg(test)]
    pub fn age(&mut self, by: Duration) {
        self.items.iter_mut().for_each(|t| t.at -= by);
    }

    #[cfg(test)]
    pub fn messages(&self) -> Vec<&str> {
        self.items.iter().map(|t| t.message.as_str()).collect()
    }

    pub fn expire(&mut self) -> (bool, Option<Duration>) {
        let before = self.items.len();
        self.items.retain(|t| t.at.elapsed() < SHOWN_FOR);
        let next = self.items.iter().map(|t| SHOWN_FOR - t.at.elapsed()).min();
        (self.items.len() != before, next)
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
        crate::keyboard::returning(toast.build(k))
    });
    Some(toasts.fold(ToastRegion::new(), |region, t| region.toast(t)).build(k))
}
