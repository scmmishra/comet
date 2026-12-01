//! What keys and pasted text send to the shell.

use rune::Key;

/// The bytes a key sends to the shell, as xterm sends them. Ctrl and Alt follow the usual rules, and the
/// arrows follow the program's cursor mode. None for a key the terminal leaves alone.
pub fn key_bytes(key: &Key, ctrl: bool, alt: bool, app_cursor: bool) -> Option<String> {
    let arrow = |c: char| Some(if app_cursor { format!("\x1bO{c}") } else { format!("\x1b[{c}") });
    let bytes = match key {
        Key::Text(t) if ctrl => {
            let c = t.chars().next()?.to_ascii_lowercase();
            match c {
                'a'..='z' => ((c as u8 - b'a' + 1) as char).to_string(),
                ' ' | '@' => "\0".into(),
                '[' => "\x1b".into(),
                '\\' => "\x1c".into(),
                ']' => "\x1d".into(),
                _ => t.clone(),
            }
        }
        Key::Text(t) => t.clone(),
        Key::Enter => "\r".into(),
        Key::Backspace => "\x7f".into(),
        Key::Tab => "\t".into(),
        Key::Escape => "\x1b".into(),
        Key::Up => return arrow('A').map(|s| alt_prefix(s, alt)),
        Key::Down => return arrow('B').map(|s| alt_prefix(s, alt)),
        Key::Right => return arrow('C').map(|s| alt_prefix(s, alt)),
        Key::Left => return arrow('D').map(|s| alt_prefix(s, alt)),
        Key::Home => "\x1b[H".into(),
        Key::End => "\x1b[F".into(),
        Key::PageUp => "\x1b[5~".into(),
        Key::PageDown => "\x1b[6~".into(),
        Key::Delete => "\x1b[3~".into(),
        Key::Insert => "\x1b[2~".into(),
        Key::Function(n) => match n {
            1 => "\x1bOP".into(),
            2 => "\x1bOQ".into(),
            3 => "\x1bOR".into(),
            4 => "\x1bOS".into(),
            5 => "\x1b[15~".into(),
            6..=10 => format!("\x1b[{}~", n + 11),
            11 | 12 => format!("\x1b[{}~", n + 12),
            _ => return None,
        },
        _ => return None,
    };
    Some(alt_prefix(bytes, alt))
}

/// Alt sends Escape before the key, as with Option as Meta.
fn alt_prefix(bytes: String, alt: bool) -> String {
    if alt { format!("\x1b{bytes}") } else { bytes }
}

/// Pasted text, bracketed when the program asks for it, so a shell does not run it line by line.
pub fn paste_bytes(text: &str, bracketed: bool) -> String {
    let text = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed { format!("\x1b[200~{}\x1b[201~", text.replace("\x1b[201~", "")) } else { text }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_encode_as_xterm_sends_them() {
        assert_eq!(key_bytes(&Key::Text("c".into()), true, false, false).as_deref(), Some("\x03"));
        assert_eq!(key_bytes(&Key::Up, false, false, false).as_deref(), Some("\x1b[A"));
        assert_eq!(key_bytes(&Key::Up, false, false, true).as_deref(), Some("\x1bOA"));
        assert_eq!(key_bytes(&Key::Text("b".into()), false, true, false).as_deref(), Some("\x1bb"));
        assert_eq!(key_bytes(&Key::Function(5), false, false, false).as_deref(), Some("\x1b[15~"));
        assert_eq!(paste_bytes("a\nb", true), "\x1b[200~a\rb\x1b[201~");
    }
}
