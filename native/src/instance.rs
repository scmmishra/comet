use std::fs::File;
use std::path::{Path, PathBuf};

const DESK_FOLDER: &str = ".desk";
const LOCK_FILE: &str = "app.lock";

fn user_home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").expect("HOME is set"))
}

pub fn comet_home() -> PathBuf {
    match std::env::var_os("COMET_HOME") {
        Some(home) => home.into(),
        None => user_home().join(".comet"),
    }
}

pub fn home() -> PathBuf {
    match crate::core::setup().instance {
        Some(instance) => comet_home().join(instance),
        None => comet_home(),
    }
}

pub fn lock() -> Option<File> {
    let dir = home();
    std::fs::create_dir_all(&dir).ok()?;
    let file = File::create(dir.join(LOCK_FILE)).ok()?;
    file.try_lock().ok()?;
    Some(file)
}

pub fn write(file: &Path, value: &impl serde::Serialize) {
    let temporary = file.with_extension("json.tmp");
    if std::fs::write(&temporary, serde_json::to_string(value).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(temporary, file);
    }
}

pub fn move_desk_home() -> Result<(), String> {
    if std::env::var_os("COMET_HOME").is_some() {
        return Ok(());
    }
    move_home(&user_home().join(DESK_FOLDER), &comet_home())
}

fn move_home(old: &Path, new: &Path) -> Result<(), String> {
    if new.exists() || !old.is_dir() {
        return Ok(());
    }
    if desk_running(old) {
        return Err(format!("Quit Desk first. Comet moves Desk's data from {} on its first start.", old.display()));
    }
    std::fs::rename(old, new).map_err(|error| format!("Comet could not move {} to {}: {error}", old.display(), new.display()))
}

fn desk_running(old: &Path) -> bool {
    let instances = std::fs::read_dir(old).into_iter().flatten().flatten().map(|entry| entry.path().join(LOCK_FILE));
    std::iter::once(old.join(LOCK_FILE)).chain(instances).filter(|lock| lock.is_file()).any(|lock| {
        File::options().write(true).open(&lock).map_or(true, |file| file.try_lock().is_err())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(test: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("comet-instance-{test}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".desk/native")).unwrap();
        std::fs::write(dir.join(".desk/settings.json"), "{}").unwrap();
        dir
    }

    #[test]
    fn desk_home_moves_to_comet_home_once() {
        let dir = folder("moves");
        let (old, new) = (dir.join(".desk"), dir.join(".comet"));
        std::fs::write(old.join(LOCK_FILE), "").unwrap();
        move_home(&old, &new).unwrap();
        assert!(!old.exists());
        assert!(new.join("settings.json").is_file());
        assert!(new.join("native").is_dir());

        std::fs::create_dir_all(old.join("later")).unwrap();
        move_home(&old, &new).unwrap();
        assert!(old.join("later").is_dir(), "a Comet folder that exists is never replaced");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_running_desk_keeps_its_folder() {
        let dir = folder("running");
        let (old, new) = (dir.join(".desk"), dir.join(".comet"));
        let held = File::create(old.join("native").join(LOCK_FILE)).unwrap();
        held.try_lock().unwrap();
        assert!(move_home(&old, &new).is_err());
        assert!(old.is_dir() && !new.exists());
        drop(held);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
