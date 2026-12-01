//! A synchronized update, which holds back what a program draws until the program ends it. One left open holds back
//! everything, so it ends by itself after a while. The engine knows how long, and leaves the clock to the app.

use alacritty_terminal::vte::ansi::Timeout;
use std::time::Duration;

/// How long the update now open may stay open, while one is.
#[derive(Default)]
pub struct Sync {
    pub allowed: Option<Duration>,
    /// Bumps when a program opens or extends an update, so the app starts its time again.
    pub opened: u64,
}

impl Timeout for Sync {
    fn set_timeout(&mut self, duration: Duration) {
        self.allowed = Some(duration);
        self.opened += 1;
    }

    fn clear_timeout(&mut self) {
        self.allowed = None;
    }

    fn pending_timeout(&self) -> bool {
        self.allowed.is_some()
    }
}
