

use std::path::Path;

const OPEN: &str = "comet://open?";
const INSTALL: &str = "comet://plugin/install?";

pub fn folder_from_url(url: &str) -> Option<String> {
    let dir = query_value(url, "dir=")?;
    folder(&percent_decoded(dir)?)
}

pub fn prompt_id_from_url(url: &str) -> Option<String> {
    let id = query_value(url, "prompt=")?;
    plain_id(id).then(|| id.to_owned())
}

fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

// The `comet` command writes the prompt on this Mac. A core under another user or HOME cannot read it.
pub fn take_prompt(id: &str) -> Option<String> {
    take_prompt_in(&crate::instance::comet_home().join("launch"), id)
}

fn take_prompt_in(launch_dir: &Path, id: &str) -> Option<String> {
    if !plain_id(id) {
        return None;
    }
    let file = launch_dir.join(format!("{id}.txt"));
    let text = std::fs::read_to_string(&file).ok()?;
    let _ = std::fs::remove_file(&file);
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn query_value<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    url.strip_prefix(OPEN)?.split('&').find_map(|pair| pair.strip_prefix(key))
}

pub fn plugin_source_from_url(url: &str) -> Option<String> {
    let query = url.strip_prefix(INSTALL)?;
    let source = percent_decoded(&query.split('&').find_map(|pair| pair.strip_prefix("source="))?.replace('+', " "))?;
    let source = source.trim();
    (!source.is_empty() && !source.chars().any(char::is_control)).then(|| source.to_owned())
}

// The core checks that a folder is there, since it may run on another machine.
pub fn folder_from_env() -> Option<String> {
    let dir = std::env::var("COMET_DIR").ok()?;
    if dir.starts_with('/') {
        return folder(&dir);
    }
    let absolute = std::env::current_dir().ok()?.join(dir);
    folder(absolute.to_str()?)
}

fn folder(path: &str) -> Option<String> {
    (path.starts_with('/') && !path.chars().any(char::is_control)).then(|| path.to_owned())
}

pub fn percent_decoded(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_comet_link_names_an_absolute_folder_and_nothing_else() {
        assert_eq!(folder_from_url("comet://open?dir=%2FUsers%2Fme%2Fcomet%20open%20%C3%BC").as_deref(), Some("/Users/me/comet open ü"));
        assert_eq!(folder_from_url("comet://open?prompt=abc&dir=%2Fno%2Fsuch%2Ffolder").as_deref(), Some("/no/such/folder"), "the core checks the folder is there");
        for url in ["comet://open?dir=relative", "comet://open?dir=", "comet://open?dir=%2Ftmp%00x", "comet://open?dir=%2Ftmp%0Ax", "comet://other?dir=%2Ftmp", "https://open?dir=%2Ftmp", "comet://open?dir=%ZZ", "comet://open?name=x"] {
            assert_eq!(folder_from_url(url), None, "{url}");
        }
    }

    #[test]
    fn an_install_link_names_one_line_of_source_and_nothing_else() {
        assert_eq!(plugin_source_from_url("comet://plugin/install?source=github%3Asomeone%2Fcomet-plugin-reviews").as_deref(), Some("github:someone/comet-plugin-reviews"));
        assert_eq!(plugin_source_from_url("comet://plugin/install?x=1&source=comet-plugin-reviews").as_deref(), Some("comet-plugin-reviews"));
        for url in ["comet://plugin/install?source=", "comet://plugin/install?source=a%0Ab", "comet://plugin/install?name=x", "comet://open?source=x", "https://plugin/install?source=x"] {
            assert_eq!(plugin_source_from_url(url), None, "{url}");
        }
    }

    #[test]
    fn a_link_names_a_prompt_by_a_plain_id() {
        assert_eq!(prompt_id_from_url("comet://open?dir=%2Ftmp&prompt=0b5c1d2e-3f40").as_deref(), Some("0b5c1d2e-3f40"));
        let longest = "x".repeat(64);
        assert_eq!(prompt_id_from_url(&format!("comet://open?prompt={longest}")), Some(longest), "an id of 64 characters is plain");
        let long = format!("comet://open?prompt={}", "x".repeat(65));
        for url in ["comet://open?dir=%2Ftmp", "comet://open?prompt=", "comet://open?prompt=a/b", "comet://open?prompt=..%2Fsecret", "comet://open?prompt=secret.txt", long.as_str(), "https://open?prompt=abc"] {
            assert_eq!(prompt_id_from_url(url), None, "{url}");
        }
    }

    fn launch_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("comet-launch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_launch_prompt_is_read_trimmed_once() {
        let dir = launch_dir("read");
        std::fs::write(dir.join("ab-12.txt"), "  What's up\n").unwrap();
        assert_eq!(take_prompt_in(&dir, "ab-12").as_deref(), Some("What's up"));
        assert!(!dir.join("ab-12.txt").exists(), "the prompt is taken once");
        assert_eq!(take_prompt_in(&dir, "ab-12"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_launch_prompt_needs_a_plain_id_and_some_text() {
        let dir = launch_dir("bad");
        std::fs::write(dir.join("secret.txt"), "keep").unwrap();
        std::fs::write(dir.join("blank.txt"), " \n").unwrap();
        for id in ["", "secret.txt", "../secret", "a/b", &"x".repeat(65)] {
            assert_eq!(take_prompt_in(&dir.join("sub"), id), None, "{id}");
        }
        assert_eq!(take_prompt_in(&dir, "../secret"), None);
        assert!(dir.join("secret.txt").exists(), "a bad id touches no file");
        assert_eq!(take_prompt_in(&dir, "blank"), None, "a blank prompt is no prompt");
        assert_eq!(take_prompt_in(&dir, "missing"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
