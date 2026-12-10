
use alacritty_terminal::vte::ansi::Timeout;
use std::time::Duration;

#[derive(Default)]
pub struct Sync {
    pub allowed: Option<Duration>,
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
