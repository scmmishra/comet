//! How the core last said Comet looks, so the first frame, which draws before the core answers, looks that way.
//! Each Comet keeps it in a small file of its folder. The core's settings win as soon as they come, and nothing
//! is ever saved to them from here.

use crate::protocol::AppearanceSettings;
use crate::shell::Comet;
use rune::Tx;
use std::path::PathBuf;
use std::time::{Duration, Instant};

const APPEARANCE_FILE: &str = "appearance.json";
/// How long after a change it is saved, so the frame that shows the change does not wait for the disk.
const SAVE_DELAY: Duration = Duration::from_millis(1000);

/// The appearance the file holds, and the newer one until that is saved.
#[derive(Default)]
pub struct LastAppearance {
    /// None in a headless run and in tests, which read and save nothing.
    file: Option<PathBuf>,
    saved: Option<AppearanceSettings>,
    changed: Option<(AppearanceSettings, Instant)>,
}

impl LastAppearance {
    pub fn load() -> LastAppearance {
        LastAppearance::load_from(crate::instance::home().join(APPEARANCE_FILE))
    }

    /// A missing or broken file gives none, so Comet opens as it does the first time.
    fn load_from(file: PathBuf) -> LastAppearance {
        let saved = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok());
        LastAppearance { file: Some(file), saved, changed: None }
    }

    /// The appearance as the file has it.
    pub fn get(&self) -> Option<&AppearanceSettings> {
        self.saved.as_ref()
    }

    /// Notes what the core says.
    pub fn heard(&mut self, now: &AppearanceSettings) {
        self.changed = (self.saved.as_ref() != Some(now)).then(|| (now.clone(), Instant::now()));
    }

    fn save(&mut self) {
        let Some((appearance, _)) = self.changed.take() else { return };
        if let Some(file) = &self.file {
            crate::instance::write(file, &appearance);
        }
        self.saved = Some(appearance);
    }
}

/// Saves the appearance a while after it changed.
pub fn poll(s: &mut Comet, tx: &mut Tx) {
    let last = &mut s.account.last_appearance;
    let Some((_, at)) = &last.changed else { return };
    match SAVE_DELAY.checked_sub(at.elapsed()) {
        Some(left) if !left.is_zero() => tx.wake_after(left),
        _ => last.save(),
    }
}

/// Saves what the delay has not saved yet, as Comet quits.
pub fn quitting(s: &mut Comet) {
    s.account.last_appearance.save();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::keyboard::tests::message;
    use crate::protocol::{ColorTheme, ThemeChoice};
    use serde_json::json;

    fn folder(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("comet-appearance-{test}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn opened(file: &std::path::Path) -> Comet {
        let mut s = Comet::default();
        s.account.last_appearance = LastAppearance::load_from(file.to_owned());
        s
    }

    fn settings(appearance: serde_json::Value) -> Event {
        message(json!({ "type": "settings", "settings": { "appearance": appearance, "threads": { "agent": "claude", "followUp": "steer" }, "agents": {}, "projects": {} } }))
    }

    fn verdigris() -> serde_json::Value {
        json!({ "theme": "light", "colorTheme": "verdigris", "fontSize": 16.0, "uiFont": "Avenir", "codeFont": "Menlo" })
    }

    #[test]
    fn comet_opens_as_the_core_last_said_it_looks_and_takes_that_for_no_settings() {
        let dir = folder("opens");
        let file = dir.join(APPEARANCE_FILE);
        let mut s = opened(&file);
        s.receive(settings(verdigris())).unwrap();
        quitting(&mut s);
        let written: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(written, verdigris(), "as the core names it");

        let mut s = opened(&file);
        let (sans, mono) = crate::theme::FAMILIES;
        assert_eq!((s.account.theme(), s.account.color_theme(), s.account.text_size()), (ThemeChoice::Light, ColorTheme::Verdigris, 16.0));
        assert_eq!(s.account.color_scheme(), rune::ColorScheme::Light);
        assert_eq!(s.account.font_families(), (format!("Avenir, {sans}"), format!("Menlo, {mono}")));
        assert!(s.account.settings.is_none());
        assert!(s.sent().is_empty());

        s.receive(settings(json!({ "theme": "dark", "fontSize": 14 }))).unwrap();
        assert_eq!((s.account.theme(), s.account.color_theme(), s.account.text_size()), (ThemeChoice::Dark, ColorTheme::Comet, 14.0), "the core's win");
        assert_eq!(s.account.font_families(), (sans.to_owned(), mono.to_owned()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn it_is_saved_a_while_after_it_changed_and_only_then() {
        let dir = folder("saves");
        let file = dir.join(APPEARANCE_FILE);
        std::fs::write(&file, "{ broken").unwrap();
        let mut s = opened(&file);
        assert!(s.account.last_appearance.get().is_none());
        assert_eq!(s.account.theme(), ThemeChoice::Auto);
        let tx = &mut Tx::default();
        s.receive(settings(verdigris())).unwrap();
        poll(&mut s, tx);
        assert!(opened(&file).account.last_appearance.get().is_none(), "it waits");
        s.account.last_appearance.changed.as_mut().unwrap().1 -= SAVE_DELAY;
        poll(&mut s, tx);
        assert!(opened(&file).account.last_appearance.get().is_some());

        s.receive(settings(verdigris())).unwrap();
        assert!(s.account.last_appearance.changed.is_none(), "it is the same");
        s.receive(settings(json!({ "theme": "dark", "fontSize": 14 }))).unwrap();
        s.receive(settings(verdigris())).unwrap();
        assert!(s.account.last_appearance.changed.is_none(), "it is the same again");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_headless_run_saves_nothing() {
        let mut s = Comet::default();
        s.receive(settings(verdigris())).unwrap();
        quitting(&mut s);
        assert!(s.account.last_appearance.file.is_none());
    }
}
