//! What keys and pasted text send to the shell.

use alacritty_terminal::term::TermMode;
use rune::{Key, Mods};

/// The bytes a key sends to the shell, as xterm sends them, and as Mac terminals do where xterm has no answer:
/// Option and ⌘ with the arrows and the delete keys edit the line. None for a key the terminal leaves alone, such
/// as any other with ⌘, which is Comet's.
pub fn key_bytes(key: &Key, mods: Mods, mode: TermMode) -> Option<String> {
    let Mods { shift, ctrl, alt, cmd, .. } = mods;
    if cmd {
        let line = match key {
            _ if shift || ctrl || alt => return None,
            Key::Left => "\x01",
            Key::Right => "\x05",
            Key::Backspace => "\x15",
            _ => return None,
        };
        return Some(line.into());
    }
    let option = alt && !shift && !ctrl;
    let bytes = match key {
        Key::Left if option => return Some("\x1bb".into()),
        Key::Right if option => return Some("\x1bf".into()),
        Key::Delete if option => return Some("\x1bd".into()),
        Key::Up => return Some(letter('A', mods, mode)),
        Key::Down => return Some(letter('B', mods, mode)),
        Key::Right => return Some(letter('C', mods, mode)),
        Key::Left => return Some(letter('D', mods, mode)),
        Key::Home => return Some(letter('H', mods, mode)),
        Key::End => return Some(letter('F', mods, mode)),
        Key::Insert => return Some(number(2, mods)),
        Key::Delete => return Some(number(3, mods)),
        Key::PageUp => return Some(number(5, mods)),
        Key::PageDown => return Some(number(6, mods)),
        // The first four send `SS3` while plain, whatever the cursor mode.
        Key::Function(n @ 1..=4) => return Some(letter(['P', 'Q', 'R', 'S'][*n as usize - 1], mods, TermMode::APP_CURSOR)),
        Key::Function(5) => return Some(number(15, mods)),
        Key::Function(n @ 6..=10) => return Some(number(n + 11, mods)),
        Key::Function(n @ 11..=12) => return Some(number(n + 12, mods)),
        Key::Text(t) if ctrl => with_ctrl(t),
        Key::Text(t) => t.clone(),
        // Shift+Enter starts a new line in a shell and in an agent's prompt, as Option+Enter does.
        Key::Enter if shift => return Some("\x1b\r".into()),
        Key::Enter => "\r".into(),
        Key::Backspace if ctrl => "\x08".into(),
        Key::Backspace => "\x7f".into(),
        Key::Tab if shift => "\x1b[Z".into(),
        Key::Tab => "\t".into(),
        Key::Escape => "\x1b".into(),
        _ => return None,
    };
    // Option sends Escape before the key, as with Option as Meta.
    Some(if alt { format!("\x1b{bytes}") } else { bytes })
}

/// A modifier as xterm counts it, when there is one.
fn modifier(mods: Mods) -> Option<u8> {
    let held = mods.shift as u8 + 2 * mods.alt as u8 + 4 * mods.ctrl as u8;
    (held > 0).then_some(held + 1)
}

/// A key that ends in a letter: an arrow, Home, End, or one of the first four function keys.
fn letter(end: char, mods: Mods, mode: TermMode) -> String {
    match modifier(mods) {
        Some(m) => format!("\x1b[1;{m}{end}"),
        None if mode.contains(TermMode::APP_CURSOR) => format!("\x1bO{end}"),
        None => format!("\x1b[{end}"),
    }
}

/// A key that has a number.
fn number(n: u8, mods: Mods) -> String {
    match modifier(mods) {
        Some(m) => format!("\x1b[{n};{m}~"),
        None => format!("\x1b[{n}~"),
    }
}

/// Text typed with Ctrl. A key that has no control character sends its own.
fn with_ctrl(text: &str) -> String {
    let mut chars = text.chars();
    let (Some(c), None) = (chars.next(), chars.next()) else { return text.to_owned() };
    let control = match c.to_ascii_lowercase() {
        c @ 'a'..='z' => c as u8 - b'a' + 1,
        ' ' | '@' | '2' => 0,
        '[' | '3' => 0x1b,
        '\\' | '4' => 0x1c,
        ']' | '5' => 0x1d,
        '^' | '~' | '6' => 0x1e,
        // Terminal.app's Ctrl+- is Ctrl+_ too.
        '_' | '/' | '-' | '7' => 0x1f,
        '?' | '8' => 0x7f,
        _ => return text.to_owned(),
    };
    char::from(control).to_string()
}

/// Pasted text, bracketed when the program asks for it, so a shell does not run it line by line.
pub fn paste_bytes(text: &str, bracketed: bool) -> String {
    let text = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed { format!("\x1b[200~{}\x1b[201~", text.replace("\x1b[201~", "")) } else { text }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: Mods = Mods { shift: false, ctrl: false, alt: false, cmd: false, logo: false };
    const SHIFT: Mods = Mods { shift: true, ..NONE };
    const CTRL: Mods = Mods { ctrl: true, ..NONE };
    const ALT: Mods = Mods { alt: true, ..NONE };
    const CMD: Mods = Mods { cmd: true, ..NONE };

    fn text(t: &str) -> Key {
        Key::Text(t.into())
    }

    /// Checks what keys send while the cursor mode is normal.
    fn sends(keys: &[(Key, Mods, &str)]) {
        for (key, mods, bytes) in keys {
            assert_eq!(key_bytes(key, *mods, TermMode::empty()).as_deref(), Some(*bytes), "{key:?} {mods:?}");
        }
    }

    #[test]
    fn keys_encode_as_xterm_sends_them() {
        sends(&[
            (text("c"), CTRL, "\x03"),
            (text("b"), ALT, "\x1bb"),
            (text("å"), ALT, "\x1bå"),
            (text("@"), NONE, "@"),
            (text("c"), Mods { alt: true, ..CTRL }, "\x1b\x03"),
            (Key::Tab, NONE, "\t"),
            (Key::Tab, SHIFT, "\x1b[Z"),
            (Key::Escape, NONE, "\x1b"),
            (Key::Enter, NONE, "\r"),
            (Key::Enter, SHIFT, "\x1b\r"),
            (Key::Enter, ALT, "\x1b\r"),
            (Key::Backspace, NONE, "\x7f"),
            (Key::Backspace, CTRL, "\x08"),
            (Key::Backspace, ALT, "\x1b\x7f"),
            (Key::Up, NONE, "\x1b[A"),
            (Key::Home, NONE, "\x1b[H"),
            (Key::Delete, NONE, "\x1b[3~"),
        ]);
        assert_eq!(key_bytes(&Key::ContextMenu, NONE, TermMode::empty()), None);
    }

    #[test]
    fn ctrl_and_punctuation_is_a_control_character() {
        for (keys, byte) in [(" @2", "\0"), ("[3", "\x1b"), ("\\4", "\x1c"), ("]5", "\x1d"), ("^~6", "\x1e"), ("_/-7", "\x1f"), ("?8", "\x7f")] {
            for key in keys.chars() {
                sends(&[(text(&key.to_string()), CTRL, byte)]);
            }
        }
        sends(&[(text("9"), CTRL, "9"), (text("é"), CTRL, "é"), (text("Z"), Mods { shift: true, ..CTRL }, "\x1a")]);
    }

    #[test]
    fn modifiers_go_with_the_keys_that_have_a_place_for_them() {
        sends(&[
            (Key::Up, SHIFT, "\x1b[1;2A"),
            (Key::Up, ALT, "\x1b[1;3A"),
            (Key::Left, Mods { shift: true, ..ALT }, "\x1b[1;4D"),
            (Key::Right, CTRL, "\x1b[1;5C"),
            (Key::Left, Mods { shift: true, ..CTRL }, "\x1b[1;6D"),
            (Key::Left, Mods { alt: true, ..CTRL }, "\x1b[1;7D"),
            (Key::Down, Mods { shift: true, alt: true, ..CTRL }, "\x1b[1;8B"),
            (Key::End, SHIFT, "\x1b[1;2F"),
            (Key::PageUp, CTRL, "\x1b[5;5~"),
            (Key::Delete, SHIFT, "\x1b[3;2~"),
            (Key::Insert, CTRL, "\x1b[2;5~"),
            (Key::Function(1), SHIFT, "\x1b[1;2P"),
            (Key::Function(5), CTRL, "\x1b[15;5~"),
        ]);
    }

    #[test]
    fn function_keys_have_their_numbers() {
        let plain = ["\x1bOP", "\x1bOQ", "\x1bOR", "\x1bOS", "\x1b[15~", "\x1b[17~", "\x1b[18~", "\x1b[19~", "\x1b[20~", "\x1b[21~", "\x1b[23~", "\x1b[24~"];
        for (n, bytes) in (1..).zip(plain) {
            sends(&[(Key::Function(n), NONE, bytes)]);
        }
    }

    #[test]
    fn a_program_s_cursor_mode_changes_the_plain_arrows_home_and_end() {
        let app = |key, mods| key_bytes(&key, mods, TermMode::APP_CURSOR).unwrap();
        assert_eq!([app(Key::Up, NONE), app(Key::Home, NONE), app(Key::End, NONE)], ["\x1bOA", "\x1bOH", "\x1bOF"]);
        assert_eq!(app(Key::Up, CTRL), "\x1b[1;5A", "not with a modifier");
        assert_eq!(app(Key::Delete, NONE), "\x1b[3~");
    }

    #[test]
    fn option_moves_by_word_and_command_by_line_as_on_a_mac() {
        sends(&[(Key::Left, ALT, "\x1bb"), (Key::Right, ALT, "\x1bf"), (Key::Delete, ALT, "\x1bd")]);
        sends(&[(Key::Left, CMD, "\x01"), (Key::Right, CMD, "\x05"), (Key::Backspace, CMD, "\x15")]);
        for key in [Key::Command('t'), Key::Enter, Key::Up, text(" ")] {
            assert_eq!(key_bytes(&key, CMD, TermMode::empty()), None, "{key:?} is Comet's");
            assert_eq!(key_bytes(&key, Mods { ctrl: true, ..CMD }, TermMode::empty()), None);
        }
    }

    #[test]
    fn a_paste_is_bracketed() {
        assert_eq!(paste_bytes("a\nb", true), "\x1b[200~a\rb\x1b[201~");
    }
}
