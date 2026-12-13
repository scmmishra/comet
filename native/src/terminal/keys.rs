
use super::ghostty::*;
use super::{Mode, Screen};
use rune::{Key, Mods};
use std::ffi::c_int;

impl Screen {
    // The bytes a key sends. Once a program asks for the Kitty keyboard protocol, Ghostty encodes the keys for it.
    pub fn key_bytes(&self, key: &Key, mods: Mods) -> Option<String> {
        if mods.cmd || self.vt.kitty_flags() == 0 {
            return key_bytes(key, mods, self.mode());
        }
        let Mods { shift, ctrl, alt, .. } = mods;
        let (code, text, unshifted) = match key {
            Key::Text(t) => {
                let mut chars = t.chars();
                let first = chars.next()?;
                match chars.next() {
                    None => {
                        let (code, unshifted) = of_char(first);
                        (code, if ctrl || alt { "" } else { t.as_str() }, unshifted)
                    }
                    Some(_) => (GHOSTTY_KEY_UNIDENTIFIED, t.as_str(), first as u32),
                }
            }
            Key::Enter => (GHOSTTY_KEY_ENTER, "", '\r' as u32),
            Key::Backspace => (GHOSTTY_KEY_BACKSPACE, "", 0x7f),
            Key::Tab => (GHOSTTY_KEY_TAB, "", '\t' as u32),
            Key::Escape => (GHOSTTY_KEY_ESCAPE, "", 0x1b),
            Key::Delete => (GHOSTTY_KEY_DELETE, "", 0),
            Key::Insert => (GHOSTTY_KEY_INSERT, "", 0),
            Key::Up => (GHOSTTY_KEY_ARROW_UP, "", 0),
            Key::Down => (GHOSTTY_KEY_ARROW_DOWN, "", 0),
            Key::Left => (GHOSTTY_KEY_ARROW_LEFT, "", 0),
            Key::Right => (GHOSTTY_KEY_ARROW_RIGHT, "", 0),
            Key::Home => (GHOSTTY_KEY_HOME, "", 0),
            Key::End => (GHOSTTY_KEY_END, "", 0),
            Key::PageUp => (GHOSTTY_KEY_PAGE_UP, "", 0),
            Key::PageDown => (GHOSTTY_KEY_PAGE_DOWN, "", 0),
            Key::Function(n @ 1..=12) => (GHOSTTY_KEY_F1 + c_int::from(*n) - 1, "", 0),
            _ => return None,
        };
        let held = [(shift, GHOSTTY_MODS_SHIFT), (ctrl, GHOSTTY_MODS_CTRL), (alt, GHOSTTY_MODS_ALT)].iter().filter(|(on, _)| *on).fold(0, |mods, (_, bit)| mods | bit);
        // Shift that makes the text, as in "P" or "!", is spent on it, so the protocol sends the text.
        let spent = if shift && !text.is_empty() && !text.chars().any(char::is_control) { GHOSTTY_MODS_SHIFT } else { 0 };
        let bytes = self.vt.key(code, held, spent, text, unshifted);
        (!bytes.is_empty()).then(|| String::from_utf8_lossy(&bytes).into_owned())
    }
}

// The bytes a key sends as xterm sends them, with a Mac's Command and Option keys. Ghostty's own encoding of these
// keys follows fixterms, which sends Ctrl+[ as `CSI 91;5u` and not as Esc, and a shell reads none of that.
pub fn key_bytes(key: &Key, mods: Mods, mode: Mode) -> Option<String> {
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
        Key::Function(n @ 1..=4) => return Some(letter(['P', 'Q', 'R', 'S'][*n as usize - 1], mods, Mode { app_cursor: true, ..mode })),
        Key::Function(5) => return Some(number(15, mods)),
        Key::Function(n @ 6..=10) => return Some(number(n + 11, mods)),
        Key::Function(n @ 11..=12) => return Some(number(n + 12, mods)),
        Key::Text(t) if ctrl => with_ctrl(t),
        Key::Text(t) => t.clone(),
        Key::Enter if shift => return Some("\x1b\r".into()),
        Key::Enter => "\r".into(),
        Key::Backspace if ctrl => "\x08".into(),
        Key::Backspace => "\x7f".into(),
        Key::Tab if shift => "\x1b[Z".into(),
        Key::Tab => "\t".into(),
        Key::Escape => "\x1b".into(),
        _ => return None,
    };
    Some(if alt { format!("\x1b{bytes}") } else { bytes })
}

fn modifier(mods: Mods) -> Option<u8> {
    let held = mods.shift as u8 + 2 * mods.alt as u8 + 4 * mods.ctrl as u8;
    (held > 0).then_some(held + 1)
}

fn letter(end: char, mods: Mods, mode: Mode) -> String {
    match modifier(mods) {
        Some(m) => format!("\x1b[1;{m}{end}"),
        None if mode.app_cursor => format!("\x1bO{end}"),
        None => format!("\x1b[{end}"),
    }
}

fn number(n: u8, mods: Mods) -> String {
    match modifier(mods) {
        Some(m) => format!("\x1b[{n};{m}~"),
        None => format!("\x1b[{n}~"),
    }
}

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
        '_' | '/' | '-' | '7' => 0x1f,
        '?' | '8' => 0x7f,
        _ => return text.to_owned(),
    };
    char::from(control).to_string()
}

// The key of a US keyboard that types `c`, and what it types without Shift. Rune names the text, not the key.
fn of_char(c: char) -> (c_int, u32) {
    let key = |code, base: char| (code, base as u32);
    match c.to_ascii_lowercase() {
        l @ 'a'..='z' => key(GHOSTTY_KEY_A + (l as c_int - 'a' as c_int), l),
        d @ '0'..='9' => key(GHOSTTY_KEY_DIGIT_0 + (d as c_int - '0' as c_int), d),
        ')' => key(GHOSTTY_KEY_DIGIT_0, '0'),
        '!' => key(GHOSTTY_KEY_DIGIT_0 + 1, '1'),
        '@' => key(GHOSTTY_KEY_DIGIT_0 + 2, '2'),
        '#' => key(GHOSTTY_KEY_DIGIT_0 + 3, '3'),
        '$' => key(GHOSTTY_KEY_DIGIT_0 + 4, '4'),
        '%' => key(GHOSTTY_KEY_DIGIT_0 + 5, '5'),
        '^' => key(GHOSTTY_KEY_DIGIT_0 + 6, '6'),
        '&' => key(GHOSTTY_KEY_DIGIT_0 + 7, '7'),
        '*' => key(GHOSTTY_KEY_DIGIT_0 + 8, '8'),
        '(' => key(GHOSTTY_KEY_DIGIT_0 + 9, '9'),
        ' ' => key(GHOSTTY_KEY_SPACE, ' '),
        '-' | '_' => key(GHOSTTY_KEY_MINUS, '-'),
        '=' | '+' => key(GHOSTTY_KEY_EQUAL, '='),
        '[' | '{' => key(GHOSTTY_KEY_BRACKET_LEFT, '['),
        ']' | '}' => key(GHOSTTY_KEY_BRACKET_RIGHT, ']'),
        '\\' | '|' => key(GHOSTTY_KEY_BACKSLASH, '\\'),
        ';' | ':' => key(GHOSTTY_KEY_SEMICOLON, ';'),
        '\'' | '"' => key(GHOSTTY_KEY_QUOTE, '\''),
        ',' | '<' => key(GHOSTTY_KEY_COMMA, ','),
        '.' | '>' => key(GHOSTTY_KEY_PERIOD, '.'),
        '/' | '?' => key(GHOSTTY_KEY_SLASH, '/'),
        '`' | '~' => key(GHOSTTY_KEY_BACKQUOTE, '`'),
        _ => (GHOSTTY_KEY_UNIDENTIFIED, c as u32),
    }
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

    fn sends(keys: &[(Key, Mods, &str)]) {
        for (key, mods, bytes) in keys {
            assert_eq!(key_bytes(key, *mods, Mode::default()).as_deref(), Some(*bytes), "{key:?} {mods:?}");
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
        assert_eq!(key_bytes(&Key::ContextMenu, NONE, Mode::default()), None);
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
        let app = |key, mods| key_bytes(&key, mods, Mode { app_cursor: true, ..Mode::default() }).unwrap();
        assert_eq!([app(Key::Up, NONE), app(Key::Home, NONE), app(Key::End, NONE)], ["\x1bOA", "\x1bOH", "\x1bOF"]);
        assert_eq!(app(Key::Up, CTRL), "\x1b[1;5A", "not with a modifier");
        assert_eq!(app(Key::Delete, NONE), "\x1b[3~");
    }

    #[test]
    fn option_moves_by_word_and_command_by_line_as_on_a_mac() {
        sends(&[(Key::Left, ALT, "\x1bb"), (Key::Right, ALT, "\x1bf"), (Key::Delete, ALT, "\x1bd")]);
        sends(&[(Key::Left, CMD, "\x01"), (Key::Right, CMD, "\x05"), (Key::Backspace, CMD, "\x15")]);
        for key in [Key::Command('t'), Key::Enter, Key::Up, text(" ")] {
            assert_eq!(key_bytes(&key, CMD, Mode::default()), None, "{key:?} is Comet's");
            assert_eq!(key_bytes(&key, Mods { ctrl: true, ..CMD }, Mode::default()), None);
        }
    }

    #[test]
    fn a_program_that_asks_for_the_kitty_protocol_hears_its_keys() {
        let mut screen = Screen::new(crate::terminal::Size { cols: 20, rows: 3 });
        screen.feed(b"\x1b[>1u");
        let keys = [(text("c"), CTRL), (Key::Escape, NONE), (Key::Enter, SHIFT), (text("a"), NONE), (text("A"), SHIFT), (Key::Left, ALT)];
        let sent = keys.map(|(key, mods)| screen.key_bytes(&key, mods).unwrap());
        assert_eq!(sent, ["\x1b[99;5u", "\x1b[27u", "\x1b[13;2u", "a", "A", "\x1b[1;3D"]);
        assert_eq!(screen.key_bytes(&Key::Left, CMD).as_deref(), Some("\x01"), "Command keys stay Comet's");
        screen.feed(b"\x1b[<u");
        assert_eq!(screen.key_bytes(&Key::Escape, NONE).as_deref(), Some("\x1b"));
    }
}
